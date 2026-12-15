import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "make-manifest.mjs");
const SHA = "a".repeat(64);
const SOURCE_SHA = "b".repeat(40);
const ANDROID_KEY = "v2/android/1.5.0-rc.1/Phantom-Android-1.5.0-rc.1.apk";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phantom-manifest-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function emptyManifest(channel = "staging") {
  return JSON.stringify(
    {
      schemaVersion: 1,
      channel,
      publishedAt: "2026-01-01T00:00:00Z",
      git: { repo: "phantom-interview/phantom-android", sha: SOURCE_SHA, tag: "" },
      platforms: {},
    },
    null,
    2,
  );
}

function androidArgs(dir, overrides = {}) {
  const input = path.join(dir, "input.json");
  if (!fs.existsSync(input)) {
    fs.writeFileSync(input, emptyManifest());
  }
  const args = [
    "--channel",
    "staging",
    "--version",
    "1.5.0-rc.1",
    "--version-code",
    "15001",
    "--platform",
    "android",
    "--key",
    ANDROID_KEY,
    "--sha256",
    SHA,
    "--size",
    "123456",
    "--repo",
    "phantom-interview/phantom-android",
    "--git-sha",
    SOURCE_SHA,
    "--input",
    input,
    "--out",
    path.join(dir, "latest.json"),
  ];
  for (const [name, value] of Object.entries(overrides)) {
    const index = args.indexOf(`--${name}`);
    assert.notEqual(index, -1, `test started from an args list that has --${name}`);
    args[index + 1] = value;
  }
  return args;
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "latest.json"), "utf8"));
}

test("android entries carry versionCode in the manifest", (t) => {
  const dir = tempDir(t);
  const result = run(androidArgs(dir));
  assert.equal(result.status, 0, result.stderr);

  const manifest = readManifest(dir);
  assert.equal(manifest.channel, "staging");
  assert.equal(manifest.platforms.android.version, "1.5.0-rc.1");
  assert.equal(manifest.platforms.android.versionCode, 15001);
  assert.equal(typeof manifest.platforms.android.versionCode, "number");
  assert.equal(manifest.platforms.android.key, ANDROID_KEY);
  assert.equal(manifest.platforms.android.sha256, SHA);
  assert.equal(manifest.platforms.android.sizeBytes, 123456);
});

test("android versionCode is accepted for clean production versions", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "input.json"), emptyManifest("prod"));
  const result = run(
    androidArgs(dir, {
      channel: "prod",
      version: "1.5.0",
      "version-code": "15002",
      key: "v2/android/1.5.0/Phantom-Android-1.5.0.apk",
    }),
  );
  assert.equal(result.status, 0, result.stderr);

  const manifest = readManifest(dir);
  assert.equal(manifest.channel, "prod");
  assert.equal(manifest.platforms.android.version, "1.5.0");
  assert.equal(manifest.platforms.android.versionCode, 15002);
});

test("android entries preserve other platforms and their versionCode", (t) => {
  const dir = tempDir(t);
  const existing = JSON.parse(emptyManifest());
  existing.platforms.windows = {
    version: "1.4.0",
    key: "v2/windows/1.4.0/Phantom-Windows-x64-1.4.0.zip",
    sha256: SHA,
    sizeBytes: 777,
    minimumVersion: "0.0.0",
    mandatory: false,
    notes: "previous",
  };
  fs.writeFileSync(path.join(dir, "input.json"), JSON.stringify(existing, null, 2));

  const result = run(androidArgs(dir));
  assert.equal(result.status, 0, result.stderr);

  const manifest = readManifest(dir);
  assert.deepEqual(manifest.platforms.windows, existing.platforms.windows);
  assert.equal(manifest.platforms.android.versionCode, 15001);
});

test("windows entries stay unchanged and carry no versionCode", (t) => {
  const dir = tempDir(t);
  const input = path.join(dir, "input.json");
  fs.writeFileSync(input, emptyManifest());

  const result = run([
    "--channel",
    "staging",
    "--version",
    "1.5.0-rc.1",
    "--platform",
    "windows",
    "--key",
    "v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip",
    "--sha256",
    SHA,
    "--size",
    "123456",
    "--input",
    input,
    "--out",
    path.join(dir, "latest.json"),
  ]);
  assert.equal(result.status, 0, result.stderr);

  const manifest = readManifest(dir);
  assert.equal(manifest.platforms.windows.version, "1.5.0-rc.1");
  assert.equal("versionCode" in manifest.platforms.windows, false);
});

test("--version-code is required for android", (t) => {
  const dir = tempDir(t);
  const args = androidArgs(dir);
  const index = args.indexOf("--version-code");
  args.splice(index, 2);

  const result = run(args);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--version-code is required for --platform android/);
});

test("--version-code is rejected for non-android platforms", (t) => {
  const dir = tempDir(t);
  const input = path.join(dir, "input.json");
  fs.writeFileSync(input, emptyManifest());

  const result = run([
    "--channel",
    "staging",
    "--version",
    "1.5.0-rc.1",
    "--version-code",
    "15001",
    "--platform",
    "windows",
    "--key",
    "v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip",
    "--sha256",
    SHA,
    "--size",
    "123456",
    "--input",
    input,
    "--out",
    path.join(dir, "latest.json"),
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--version-code is only valid with --platform android/);
});

test("--version-code must be a positive integer", (t) => {
  for (const value of ["0", "-1", "1.5", "abc", "01", " 1"]) {
    const dir = tempDir(t);
    const result = run(androidArgs(dir, { "version-code": value }));
    assert.equal(result.status, 1, `expected '${value}' to be rejected`);
    assert.match(result.stderr, /--version-code must be a positive integer/);
  }
});

test("help documents --version-code", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--version-code <int>/);
});
