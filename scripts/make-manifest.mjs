#!/usr/bin/env node
/**
 * Build the v2 release manifest (`v2/latest.json`) for a Cloudflare R2 channel.
 *
 * The manifest is the only mutable object in the release bucket. It is written last, after the
 * immutable asset and its `.sha256` sidecar have been uploaded and verified.
 *
 * Inputs are deliberately explicit: the version, platform, object key, SHA-256, and size all come
 * from the caller. The current manifest is read from R2 with the AWS CLI (or from `--input` for
 * tests/offline use), so entries for other platforms are preserved instead of being dropped by a
 * platform-specific release job.
 *
 * Examples:
 *   node scripts/make-manifest.mjs \
 *     --channel staging --version 1.5.0-rc.1 --platform windows \
 *     --key v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip \
 *     --sha256 <64 hex> --size 123456789 \
 *     --repo phantom-interview/phantom-windows-app --git-sha <sha> --git-tag v2-staging-1.5.0-rc.1 \
 *     --bucket phantom-release-staging \
 *     --endpoint https://<account>.r2.cloudflarestorage.com \
 *     --out latest.json
 *
 *   # Offline / test: read an existing manifest from a file instead of R2.
 *   node scripts/make-manifest.mjs ... --input existing-latest.json
 *
 * Exit codes: 0 = manifest written, 1 = invalid input or R2/AWS failure.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const MANIFEST_KEY = "v2/latest.json";
const CHANNELS = new Set(["staging", "prod"]);
const PLATFORMS = new Set(["windows", "macos", "android"]);

// SemVer 2.0.0 without build metadata. Build metadata is rejected on purpose: the version is part
// of the immutable R2 key and `+` is an unnecessary URL/encoding hazard for download presigners.
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const CLEAN_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const KNOWN_OPTIONS = new Set([
  "channel",
  "version",
  "platform",
  "version-code",
  "key",
  "sha256",
  "size",
  "repo",
  "git-sha",
  "git-tag",
  "minimum-version",
  "mandatory",
  "notes",
  "bucket",
  "endpoint",
  "input",
  "manifest-key",
  "out",
  "allow-downgrade",
]);

const USAGE = `Usage: node scripts/make-manifest.mjs [options]

Required:
  --channel <staging|prod>   Release channel written to the manifest.
  --version <semver>         Version of the release being published.
  --platform <platform>      windows | macos | android.
  --key <r2-key>             Immutable object key under v2/<platform>/<version>/.
  --sha256 <hex>             SHA-256 of the uploaded asset.
  --size <bytes>             Size of the uploaded asset in bytes.

Release metadata:
  --repo <owner/name>        Source repository. Default: phantom-interview/phantom-windows-app.
  --git-sha <sha>            Commit that was built.
  --git-tag <tag>            Release tag, when the run came from a tag.
  --version-code <int>       Android versionCode. Required for --platform android; rejected for
                             other platforms.
  --minimum-version <semver> Minimum supported version. Default: previous entry or 0.0.0.
  --mandatory <true|false>   Force this update. Default: false.
  --notes <text>             Human-readable release note.

Current manifest:
  --bucket <name>            R2 bucket (required without --input).
  --endpoint <url>           R2 S3 endpoint (required without --input).
  --input <file>             Read the current manifest from a file instead of R2.
  --manifest-key <key>       Manifest object key. Default: v2/latest.json.

Output:
  --out <file>               Manifest output file. Default: latest.json.
  --allow-downgrade          Permit the platform pointer to move backwards (off by default).
  --help                     Show this help.

The AWS CLI must be on PATH for the R2 read. Credentials are taken from the standard AWS
environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_DEFAULT_REGION=auto).
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      values.set("help", "true");
      continue;
    }
    if (token === "--allow-downgrade") {
      values.set("allow-downgrade", "true");
      continue;
    }
    if (!token.startsWith("--")) {
      throw new UsageError(`Unexpected argument '${token}'.`);
    }
    const equals = token.indexOf("=");
    let name;
    let value;
    if (equals !== -1) {
      name = token.slice(2, equals);
      value = token.slice(equals + 1);
    } else {
      name = token.slice(2);
      const next = argv[index + 1];
      if (next === undefined) {
        throw new UsageError(`Missing value for --${name}.`);
      }
      value = next;
      index += 1;
    }
    if (!name) {
      throw new UsageError(`Invalid option '${token}'.`);
    }
    if (!KNOWN_OPTIONS.has(name)) {
      throw new UsageError(`Unknown option --${name}. Use --help for the accepted options.`);
    }
    values.set(name, value);
  }
  return values;
}

function required(values, name) {
  const value = values.get(name);
  if (value === undefined || value === "") {
    throw new UsageError(`--${name} is required.`);
  }
  return value;
}

function optional(values, name) {
  const value = values.get(name);
  return value === undefined ? "" : value;
}

function validateSemver(version, channel) {
  const pattern = channel === "prod" ? CLEAN_SEMVER_RE : SEMVER_RE;
  if (!pattern.test(version)) {
    throw new UsageError(
      channel === "prod"
        ? `Production versions must be clean SemVer (X.Y.Z); got '${version}'.`
        : `Staging versions must be SemVer with an optional pre-release; got '${version}'.`,
    );
  }
}

function parseSemver(version) {
  const match = SEMVER_RE.exec(version);
  if (!match) {
    return null;
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) {
    throw new UsageError(`Cannot compare invalid SemVer '${left}' and '${right}'.`);
  }
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) {
      return a.core[index] < b.core[index] ? -1 : 1;
    }
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) {
    return 0;
  }
  if (a.prerelease.length === 0) {
    return 1;
  }
  if (b.prerelease.length === 0) {
    return -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (index >= a.prerelease.length) {
      return -1;
    }
    if (index >= b.prerelease.length) {
      return 1;
    }
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const xi = Number(x);
      const yi = Number(y);
      if (xi !== yi) {
        return xi < yi ? -1 : 1;
      }
    } else if (xNumeric) {
      return -1;
    } else if (yNumeric) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function validateKey(key, platform, version) {
  if (key.includes("..") || key.includes("\\") || key.startsWith("/") || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new UsageError(`--key '${key}' is not a safe R2 object key.`);
  }
  const prefix = `v2/${platform}/${version}/`;
  if (!key.startsWith(prefix)) {
    throw new UsageError(`--key must start with '${prefix}'; got '${key}'.`);
  }
  if (key.length === prefix.length) {
    throw new UsageError("--key must name an object, not just the version prefix.");
  }
}

function validateRepo(repo) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new UsageError(`--repo must be owner/name; got '${repo}'.`);
  }
}

function validateGitSha(sha) {
  if (sha && !/^[0-9a-f]{7,40}$/i.test(sha)) {
    throw new UsageError(`--git-sha looks invalid: '${sha}'.`);
  }
}

function validateGitTag(tag) {
  if (tag && !/^[A-Za-z0-9._/-]+$/.test(tag)) {
    throw new UsageError(`--git-tag contains unsupported characters: '${tag}'.`);
  }
}

function parseBoolean(value, name) {
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new UsageError(`--${name} must be true or false.`);
}

function awsEnv() {
  return {
    ...process.env,
    AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION || "auto",
    AWS_EC2_METADATA_DISABLED: process.env.AWS_EC2_METADATA_DISABLED || "true",
    AWS_PAGER: "",
  };
}

function runAws(args) {
  try {
    return execFileSync("aws", args, {
      encoding: "utf8",
      env: awsEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(
        "The AWS CLI (aws) is required to read the current manifest from R2 but was not found on PATH.",
      );
    }
    throw error;
  }
}

function awsErrorText(error) {
  const stderr = error && error.stderr ? String(error.stderr).trim() : "";
  const message = stderr || (error && error.message ? String(error.message) : String(error));
  return message.split(/\r?\n/).filter(Boolean).slice(0, 4).join(" ");
}

function isNotFound(error) {
  const text = [
    error && error.stderr ? String(error.stderr) : "",
    error && error.message ? String(error.message) : "",
  ].join(" ");
  return /(?:^|\D)404(?:\D|$)|not found|no such key|nosuchkey|does not exist/i.test(text);
}

function readExistingManifest(options, tempDir) {
  if (options.input) {
    if (!fs.existsSync(options.input)) {
      throw new UsageError(`--input file does not exist: ${options.input}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(options.input, "utf8"));
    } catch (error) {
      throw new Error(`--input file is not valid JSON: ${error.message}`);
    }
    return { manifest: parsed, source: options.input };
  }

  if (!options.bucket || !options.endpoint) {
    throw new UsageError(
      "Provide --bucket and --endpoint to read the current manifest from R2, or --input for a local file.",
    );
  }

  const bucket = options.bucket;
  const endpoint = options.endpoint;
  const manifestKey = options["manifest-key"] || MANIFEST_KEY;
  const source = `R2 (${manifestKey})`;

  try {
    runAws(["s3api", "head-object", "--bucket", bucket, "--key", manifestKey, "--endpoint-url", endpoint]);
  } catch (error) {
    if (isNotFound(error)) {
      return { manifest: null, source };
    }
    throw new Error(`Could not read ${manifestKey} from R2 (HEAD): ${awsErrorText(error)}`);
  }

  const downloadPath = path.join(tempDir, "current-latest.json");
  try {
    runAws([
      "s3api",
      "get-object",
      "--bucket",
      bucket,
      "--key",
      manifestKey,
      "--endpoint-url",
      endpoint,
      downloadPath,
    ]);
  } catch (error) {
    throw new Error(`Could not download ${manifestKey} from R2: ${awsErrorText(error)}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(downloadPath, "utf8"));
  } catch (error) {
    throw new Error(`${manifestKey} is not valid JSON: ${error.message}`);
  }
  return { manifest: parsed, source };
}

function validateExistingManifest(manifest, channel) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("The current manifest is not a JSON object; refusing to replace it.");
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(
      `The current manifest has schemaVersion ${JSON.stringify(manifest.schemaVersion)}; this tool writes schemaVersion 1.`,
    );
  }
  if (manifest.channel !== channel) {
    throw new Error(
      `The current manifest is for channel '${manifest.channel}', not '${channel}'. Check the environment secrets and bucket.`,
    );
  }
  if (
    manifest.platforms !== undefined &&
    (manifest.platforms === null ||
      typeof manifest.platforms !== "object" ||
      Array.isArray(manifest.platforms))
  ) {
    throw new Error("The current manifest has a malformed platforms object; refusing to replace it.");
  }
}

function main() {
  const values = parseArgs(process.argv.slice(2));
  if (values.get("help") === "true") {
    process.stdout.write(USAGE);
    return;
  }

  const channel = required(values, "channel");
  if (!CHANNELS.has(channel)) {
    throw new UsageError(`--channel must be staging or prod; got '${channel}'.`);
  }

  const version = required(values, "version");
  validateSemver(version, channel);

  const platform = required(values, "platform");
  if (!PLATFORMS.has(platform)) {
    throw new UsageError(`--platform must be windows, macos, or android; got '${platform}'.`);
  }

  const key = required(values, "key");
  validateKey(key, platform, version);

  const sha256 = required(values, "sha256").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new UsageError("--sha256 must be 64 hexadecimal characters.");
  }

  const rawSize = required(values, "size");
  if (!/^[1-9]\d*$/.test(rawSize)) {
    throw new UsageError("--size must be a positive integer number of bytes.");
  }
  const sizeBytes = Number(rawSize);
  if (!Number.isSafeInteger(sizeBytes)) {
    throw new UsageError("--size is too large to represent safely.");
  }

  // Android clients compare versionCode, not just the SemVer string, so the manifest entry has to
  // carry it. Requiring it for android keeps every Android pointer upgrade-comparable.
  const rawVersionCode = optional(values, "version-code");
  let versionCode;
  if (rawVersionCode !== "") {
    if (platform !== "android") {
      throw new UsageError("--version-code is only valid with --platform android.");
    }
    if (!/^[1-9]\d*$/.test(rawVersionCode)) {
      throw new UsageError("--version-code must be a positive integer.");
    }
    versionCode = Number(rawVersionCode);
    if (!Number.isSafeInteger(versionCode)) {
      throw new UsageError("--version-code is too large to represent safely.");
    }
  } else if (platform === "android") {
    throw new UsageError("--version-code is required for --platform android.");
  }

  const repo = optional(values, "repo") || "phantom-interview/phantom-windows-app";
  validateRepo(repo);

  const gitSha = optional(values, "git-sha").toLowerCase();
  validateGitSha(gitSha);

  const gitTag = optional(values, "git-tag");
  validateGitTag(gitTag);

  const allowDowngrade = values.get("allow-downgrade") === "true";
  const inputPath = optional(values, "input");
  const bucket = optional(values, "bucket");
  const endpoint = optional(values, "endpoint");
  if (inputPath && (bucket || endpoint)) {
    throw new UsageError("Use either --input or --bucket/--endpoint, not both.");
  }
  if (endpoint && !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(endpoint)) {
    throw new UsageError("--endpoint must be an https URL, for example https://<account>.r2.cloudflarestorage.com.");
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "phantom-manifest-"));
  try {
    const { manifest: existing, source } = readExistingManifest(
      { input: inputPath, bucket, endpoint, "manifest-key": optional(values, "manifest-key") },
      tempDir,
    );

    let previousPlatforms = {};
    if (existing) {
      validateExistingManifest(existing, channel);
      previousPlatforms = existing.platforms || {};
    }

    const previous = previousPlatforms[platform];
    let minimumVersion = optional(values, "minimum-version");
    if (!minimumVersion) {
      minimumVersion =
        previous && typeof previous.minimumVersion === "string" && previous.minimumVersion
          ? previous.minimumVersion
          : "0.0.0";
    }
    validateSemver(minimumVersion, channel);

    const mandatory = values.has("mandatory")
      ? parseBoolean(values.get("mandatory"), "mandatory")
      : false;

    const notes = optional(values, "notes");

    if (!allowDowngrade && previous && typeof previous.version === "string" && previous.version) {
      validateSemver(previous.version, channel);
      if (compareSemver(version, previous.version) < 0) {
        throw new Error(
          `Refusing to move ${platform} backwards from ${previous.version} to ${version}. Pass --allow-downgrade to override.`,
        );
      }
    }

    const platforms = { ...previousPlatforms };
    platforms[platform] = {
      version,
      // Only Android entries carry versionCode; other platforms stay byte-for-byte compatible
      // with the existing manifest shape.
      ...(versionCode === undefined ? {} : { versionCode }),
      key,
      sha256,
      sizeBytes,
      minimumVersion,
      mandatory,
      notes,
    };

    const manifest = {
      schemaVersion: 1,
      channel,
      publishedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      git: {
        repo,
        sha: gitSha,
        tag: gitTag,
      },
      platforms,
    };

    const outputPath = path.resolve(optional(values, "out") || "latest.json");
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    process.stdout.write(
      `wrote ${outputPath}: schemaVersion=1 channel=${channel} platform=${platform} ` +
        `version=${version}${versionCode === undefined ? "" : ` versionCode=${versionCode}`} ` +
        `sizeBytes=${sizeBytes} sha256=${sha256}\n`,
    );
    process.stdout.write(`current manifest: ${source}\n`);
    process.stdout.write(`platforms: ${Object.keys(platforms).join(", ")}\n`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`make-manifest: ${error.message}\n`);
  if (error instanceof UsageError) {
    process.stderr.write(`\n${USAGE}`);
  }
  process.exitCode = 1;
}
