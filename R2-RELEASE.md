# v2 release channel — Cloudflare R2

The `v2` branch is the v2 release pipeline. `main` remains the v1 pipeline. R2 + `v2/latest.json`
are the runtime contract; the workflows do **not** create GitHub Releases and the clients do not
read them.

## Buckets (private)

- `phantom-release-staging`
- `phantom-release-prod`

Separate buckets because R2 tokens are bucket-scoped, not prefix-scoped. Both buckets stay private;
there is no public bucket and no public custom domain for objects. Downloads go through the API
presigner.

## Layout

```
v2/latest.json
v2/windows/<version>/Phantom-Windows-x64-<version>.zip
v2/windows/<version>/Phantom-Windows-x64-<version>.zip.sha256
v2/macos/<version>/Phantom-macOS-<version>.zip
v2/android/<version>/Phantom-Android-<version>.apk
```

- versioned keys are immutable; CI uses `If-None-Match: *` and fails if an object already exists;
- `v2/latest.json` is the only mutable object and is uploaded last;
- staging uses pre-release versions (`1.5.0-rc.1`) by convention; prod uses clean SemVer (`1.5.0`);
- keep the last 5 staging / 10 prod versions per platform (cleanup is not automated yet).

## Workflows

| Workflow | Triggers | Version source | Gate |
| --- | --- | --- | --- |
| `release-staging.yml` | push to `v2`; tag `v2-staging-*`; manual | tag, required input, or auto-advance on push | environment `staging` (no reviewers) |
| `release-prod.yml` | tag `v2-prod-*`; manual | tag or required input, clean SemVer only | environment `production` (reviewers) |

Both workflows use `permissions: contents: read`, a per-channel concurrency group
(`release-staging` / `release-prod`) with `cancel-in-progress: false`, and no GitHub Release API
calls.

### Staging versions

- `v2-staging-1.5.0-rc.1` → `1.5.0-rc.1` (pre-release allowed; build metadata is rejected).
- Manual dispatch requires `version`; for example `1.5.0-rc.1`.
- A push to `v2` has no version input. It advances the current staging pre-release:
  `1.5.0-rc.1` → `1.5.0-rc.2`, `1.5.0` → `1.5.1-rc.1`. If no manifest exists it starts from the
  newest `v2-staging-*` tag, then `1.0.0-rc.1`. If a candidate's R2 key already exists it advances
  again, so a failed earlier run cannot wedge the next push.
- A push whose `HEAD` already has a `v2-staging-*` tag is skipped; the tag run owns that release,
  which avoids two versions from one `git push --follow-tags`.

### Production versions

- `v2-prod-1.5.0` → `1.5.0`. Only clean `X.Y.Z`; `-rc.1`, `+build`, and `X.Y` are rejected.
- Manual dispatch requires `version`.
- The `publish` job is the only job in the `production` environment. Required reviewers approve
  that job before any R2 write; the read-only build runs first and has no R2 credentials.

## Build

The Windows source is `phantom-interview/phantom-windows-app` at a resolved commit. The plan job
resolves `source_ref` (manual input, otherwise the repository default branch) to a 40-character
SHA, and the build checks out that SHA with `PRIVATE_REPO_TOKEN`.

```
dotnet publish SecureOverlay.csproj \
  -c Release \
  -r win-x64 \
  --self-contained true \
  -p:PublishSingleFile=true \
  -p:IncludeNativeLibrariesForSelfExtract=true \
  -p:EnableCompressionInSingleFile=true \
  -p:PhantomProductVersion=<version> \
  -p:PhantomEnvironment=Staging|Production \
  -p:IncludeSourceRevisionInInformationalVersion=false \
  -o <publish-dir>
```

`PhantomEnvironment` is the v2 addition: staging binaries point at `phantom-api-dev`, production
binaries at `phantom-api`. The build strips `*.pdb` files, zips the publish output as
`Phantom-Windows-x64-<version>.zip`, and computes `sha256` and `sizeBytes`. Build output is
suppressed because the source repository is private; debug compile failures in that repo's CI.

There is no installer project in `phantom-windows-app` yet, so the zip is the shippable Windows
artifact (the same portable shape as v1). See [Not implemented yet](#not-implemented-yet).

The zip and a small `windows-release-metadata.json` are uploaded as a GitHub Actions artifact
(`windows-release`, 7-day retention) so the publish job can re-verify them. This is internal to the
run, not a runtime download dependency.

## Publish order

The publish job is the only job that writes to R2 (the staging plan job can read the manifest to
auto-version a push). It performs, in order:

1. verify the downloaded zip's size and SHA-256 against the build metadata;
2. `HEAD` the asset and sidecar keys; fail if either exists;
3. generate the manifest (read the current `v2/latest.json`, preserve other platforms, reject a
   channel mismatch or downgrade); no R2 write happens here;
4. upload the zip with `If-None-Match: *` and `x-amz-meta-sha256`;
5. `HEAD` the asset and compare `ContentLength` + `Metadata.sha256`;
6. upload `<asset>.sha256` with `If-None-Match: *`, then `HEAD` and `GET` it to verify;
7. upload `v2/latest.json` **last**, then `GET` it and compare bytes.

Exact commands (the endpoint is built inside the step from `R2_ACCOUNT_ID`, so it is never printed):

```bash
R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

aws s3api head-object \
  --bucket "$R2_BUCKET" --key "$KEY" --endpoint-url "$R2_ENDPOINT"

aws s3api put-object \
  --bucket "$R2_BUCKET" --key "$KEY" --body "$ZIP" \
  --endpoint-url "$R2_ENDPOINT" \
  --content-type application/zip \
  --metadata "sha256=$SHA256" \
  --if-none-match "*"

aws s3api head-object \
  --bucket "$R2_BUCKET" --key "$KEY" --endpoint-url "$R2_ENDPOINT" \
  --query '{size:ContentLength,sha256:Metadata.sha256}' --output json

aws s3api put-object \
  --bucket "$R2_BUCKET" --key "$KEY.sha256" --body "$SIDECAR" \
  --endpoint-url "$R2_ENDPOINT" \
  --content-type text/plain \
  --metadata "sha256=$SIDECAR_SHA" \
  --if-none-match "*"

aws s3api put-object \
  --bucket "$R2_BUCKET" --key "v2/latest.json" --body latest.json \
  --endpoint-url "$R2_ENDPOINT" \
  --content-type application/json --cache-control "no-store"
```

`If-None-Match: *` is the atomic guard. The preceding `HEAD` gives a clearer error and avoids a
pointless upload; the conditional PUT still wins a race. The workflow checks that the installed AWS CLI
supports `put-object --if-none-match`.

There is no multi-object transaction in S3/R2. If a run dies after uploading the zip but before the
manifest, the version is **consumed**: publish a new version. Do not delete and reuse an immutable
key. Use **Re-run failed jobs** (the plan artifact pins the version), not **Re-run all jobs** after a
partial publish.

## Manifest

```json
{
  "schemaVersion": 1,
  "channel": "staging",
  "publishedAt": "2026-12-09T13:45:00Z",
  "git": {
    "repo": "phantom-interview/phantom-windows-app",
    "sha": "<40-char commit>",
    "tag": "v2-staging-1.5.0-rc.1"
  },
  "platforms": {
    "windows": {
      "version": "1.5.0-rc.1",
      "key": "v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip",
      "sha256": "<64 hex>",
      "sizeBytes": 123456789,
      "minimumVersion": "0.0.0",
      "mandatory": false,
      "notes": "Windows x64 build from main (…) for the staging channel."
    }
  }
}
```

`git.tag` is the release tag that triggered the run (`v2-staging-*` / `v2-prod-*`), or empty for a
manual/automatic release; `git.repo` and `git.sha` identify the built source. `minimumVersion`
defaults to the previous entry (or `0.0.0`) until an update policy exists. `mandatory` defaults to
`false`.

`scripts/make-manifest.mjs` writes this file. It reads the current manifest from R2 with the AWS CLI
(or `--input` for tests), preserves entries for other platforms, refuses a channel mismatch,
refuses malformed existing JSON, and refuses a per-platform version downgrade unless
`--allow-downgrade` is passed.

```bash
node scripts/make-manifest.mjs \
  --channel staging \
  --version 1.5.0-rc.1 \
  --platform windows \
  --key v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip \
  --sha256 "$SHA256" \
  --size "$SIZE" \
  --repo phantom-interview/phantom-windows-app \
  --git-sha "$SOURCE_SHA" \
  --git-tag v2-staging-1.5.0-rc.1 \
  --notes "Windows x64 build" \
  --bucket "$R2_BUCKET" \
  --endpoint "$R2_ENDPOINT" \
  --out latest.json
```

Use `--input existing.json` instead of `--bucket`/`--endpoint` for offline tests. `--help` lists
every option.

## Setup

### GitHub Environments

Create both environments in the release repository:

- `staging`: no required reviewers (a push to `v2` publishes without approval).
- `production`: required reviewers; this gates the only job that can write the prod bucket.

The staging workflow's plan job also uses `staging` because a push auto-versions from the R2
manifest. If a protection rule is added to `staging`, expect a second approval.

### Secrets

Environment secrets (separate values per environment; never repository secrets):

```
R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET
```

| Environment | `R2_BUCKET` |
| --- | --- |
| `staging` | `phantom-release-staging` |
| `production` | `phantom-release-prod` |

Repository secret:

```
PRIVATE_REPO_TOKEN
```

A fine-grained token with **Contents: Read-only** on
`phantom-interview/phantom-windows-app`, used only by `actions/checkout` and the plan job's `gh api`
lookup. It is not stored in the environments.

The workflow asserts that `R2_BUCKET` is the expected bucket for its channel, so copying the
staging secrets into production (or vice versa) fails before any upload.

### Cloudflare R2 API token

Create one R2 API token per environment, scoped to that environment's bucket, with **Object Read &
Write**. Read access is required: CI must `HEAD` keys and read `v2/latest.json` to preserve other
platform entries and to verify uploads. Do not use account-wide admin tokens in GitHub.

Both buckets remain private. The runtime download path is the API presigner; see the API downloads
module once the presigner lands.

## Manual runs

```bash
# Staging, explicit version
gh workflow run release-staging.yml --ref v2 -f version=1.5.0-rc.1

# Staging, build a specific branch of the Windows repo
gh workflow run release-staging.yml --ref v2 -f version=1.5.0-rc.1 -f source_ref=release/1.5

# Production (waits for the production environment approval)
gh workflow run release-prod.yml --ref v2 -f version=1.5.0

# Tag-driven
git tag v2-staging-1.5.0-rc.1 <sha> && git push origin v2-staging-1.5.0-rc.1
git tag v2-prod-1.5.0 <sha> && git push origin v2-prod-1.5.0
```

The workflows never create tags or releases (`contents: read`). The tag is only a version/trigger
selector; the manifest records the Windows source commit, not the release-repo commit.

## Verify

```bash
R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

aws s3api head-object --bucket "$R2_BUCKET" \
  --key "v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip" \
  --endpoint-url "$R2_ENDPOINT" \
  --query '{size:ContentLength,sha256:Metadata.sha256,etag:ETag}'

aws s3api get-object --bucket "$R2_BUCKET" --key v2/latest.json \
  --endpoint-url "$R2_ENDPOINT" /tmp/latest.json >/dev/null && jq . /tmp/latest.json
```

Do not print credentials. AWS CLI reads them from the standard environment variables; the workflows
map `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` to `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` and set
`AWS_DEFAULT_REGION=auto`.

## Not implemented yet

- **macOS**: no build/notarization job. A future `macos` job must produce
  `Phantom-macOS-<version>.zip`, upload it to `v2/macos/<version>/…`, verify it, and call
  `make-manifest.mjs --platform macos`. The disabled job in each workflow is the placeholder.
- **Android**: no build/signing job. A future `android` job must produce and sign
  `Phantom-Android-<version>.apk`, upload it to `v2/android/<version>/…`, verify it, and call
  `make-manifest.mjs --platform android`.
- **Windows installer**: there is no installer project in the v2 Windows repo yet. The portable
  zip is published until one exists (the installer will need a name, an R2 key, and a manifest
  entry).
- **Retention cleanup**: last 5 staging / 10 prod versions is a policy, not yet automated.
- **Download API presigner**: the API reads the private manifest and presigns the exact object for
  60s; the account-bound API download token remains the entitlement/audit layer.

## API

`phantom-api` reads the private manifest and presigns the exact object for 60s. The account-bound
API download token remains the entitlement/audit layer. See the API downloads module once the
presigner lands.
