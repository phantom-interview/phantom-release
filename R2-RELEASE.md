# v2 release channel — Cloudflare R2

The `v2` branch is the v2 release pipeline. `main` remains the v1 pipeline. For the R2 release
workflows, R2 + `v2/latest.json` are the runtime contract; they do **not** create GitHub Releases
and the clients do not read them. (The separate unified `build-and-release.yml` still creates
GitHub Releases for desktop and Android; it is not part of the R2 path.)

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
v2/android/<version>/Phantom-Android-<version>.apk.sha256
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
| `release-android-staging.yml` | manual | required `version` and `version_code` inputs | `android-staging` (signing) + `staging` (R2) |
| `release-android-prod.yml` | manual | required `version` and `version_code` inputs, clean SemVer only | `android-prod` (signing) + `production` (R2/approval) |

The two Android wrappers are thin callers of `_release-android.yml` (`workflow_call`). The Windows
workflows above are unchanged.

Both Windows workflows use `permissions: contents: read`, a per-channel concurrency group
(`release-staging` / `release-prod`) with `cancel-in-progress: false`, and no GitHub Release API
calls. The Android wrappers use `release-android-staging` / `release-android-prod` the same way.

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
- For the Windows workflow, the `publish` job is the only job in the `production` environment.
  Required reviewers approve that job before any R2 write; the read-only build runs first and has no
  R2 credentials. Android production uses `android-prod` for signing and `production` for the R2
  publish.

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

### Android

The Android source is `phantom-interview/phantom-android`, checked out read-only at `source_ref` (default
`main`) into `phantom-android`. `_release-android.yml` builds and signs it in one job because both
steps need the same per-channel environment:

```
./phantom-android/gradlew --no-daemon -p phantom-android :app:assembleStagingRelease \
  -PphantomSkipSigning=true \
  -PphantomVersionName=<version> \
  -PphantomVersionCode=<version_code>
```

Use `:app:assembleProdRelease` for prod. The job sets up JDK 21, Gradle (wrapper), and Android SDK
platform `platforms;android-36.1`. Signing is the same `apksigner` sequence as the unified
workflow's `android-sign` job: decode `ANDROID_KEYSTORE_BASE64`, assert the APK is 16 KB
`zipalign`-aligned, sign with `--ks-pass env:STORE_PASSWORD --key-pass env:KEY_PASSWORD`, then
`apksigner verify --print-certs`. The signed APK and `android-release-metadata.json` are uploaded as
the `android-release` artifact; the build log is suppressed because the Android source is private.

`version_code` is required and must be positive and at most `2100000000`. It is written into the
`platforms.android` manifest entry so clients can compare upgrade codes without parsing the APK.

## Publish order

The publish job is the only job that writes to R2 (the staging plan job can read the manifest to
auto-version a push). It performs, in order (Windows zip and Android APK alike):

1. verify the downloaded asset's size and SHA-256 against the build metadata;
2. `HEAD` the asset and sidecar keys; fail if either exists;
3. generate the manifest (read the current `v2/latest.json`, preserve other platforms, reject a
   channel mismatch or downgrade; Android also passes `--version-code`); no R2 write happens here;
4. upload the asset with `If-None-Match: *` and `x-amz-meta-sha256`;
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

There is no multi-object transaction in S3/R2. If a run dies after uploading the asset but before the
manifest, the version is **consumed**: publish a new version. Do not delete and reuse an immutable
key. Use **Re-run failed jobs** (the plan/artifact pins the version), not **Re-run all jobs** after a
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
    },
    "android": {
      "version": "1.5.0-rc.1",
      "versionCode": 15001,
      "key": "v2/android/1.5.0-rc.1/Phantom-Android-1.5.0-rc.1.apk",
      "sha256": "<64 hex>",
      "sizeBytes": 23456789,
      "minimumVersion": "0.0.0",
      "mandatory": false,
      "notes": "Android APK from main (…) for the staging channel."
    }
  }
}
```

`platforms.android` always includes `versionCode`; other platform entries are unchanged. If a
manifest contains both, the Android workflow rewrites only `platforms.android` and preserves the
Windows entry (and vice versa).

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

Android calls add `--version-code` (required for `--platform android`, rejected for other platforms):

```bash
node scripts/make-manifest.mjs \
  --channel staging \
  --version 1.5.0-rc.1 \
  --version-code 15001 \
  --platform android \
  --key v2/android/1.5.0-rc.1/Phantom-Android-1.5.0-rc.1.apk \
  --sha256 "$SHA256" \
  --size "$SIZE" \
  --repo phantom-interview/phantom-android \
  --git-sha "$SOURCE_SHA" \
  --notes "Android APK" \
  --bucket "$R2_BUCKET" \
  --endpoint "$R2_ENDPOINT" \
  --out latest.json
```

`node --test scripts/make-manifest.test.mjs` covers the versionCode validation and entry.

## Setup

### GitHub Environments

Create these environments in the release repository:

- `staging`: no required reviewers (a push to `v2` publishes Windows without approval); also used by
  the Android staging publish job for its R2 credentials.
- `production`: required reviewers; used by the Windows prod publish job and the Android prod publish
  job, and gates every prod R2 write.
- `android-staging`: Android staging signing keystore; no required reviewers.
- `android-prod`: Android production signing keystore; add required reviewers to gate the prod
  build/sign job.

The Windows staging workflow's plan job also uses `staging` because a push auto-versions from the R2
manifest. If a protection rule is added to `staging`, expect a second approval. A production Android
release can therefore require approval on both `android-prod` (build/sign) and `production`
(publish); put reviewers on whichever gate you need.

### Secrets

Environment secrets (separate values per environment; never repository secrets). The R2 set lives in
`staging` / `production`:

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

The Android signing set lives in `android-staging` / `android-prod`:

```
ANDROID_KEYSTORE_BASE64
ANDROID_KEYSTORE_PASSWORD
ANDROID_KEY_PASSWORD
ANDROID_KEY_ALIAS        # optional, defaults to "upload"
```

`ANDROID_KEYSTORE_BASE64` is the base64-encoded upload keystore for that channel's applicationId
(`com.phantom.companion` for prod, the staging id for staging). Staging and prod must not share a
signing key.

Repository secret:

```
PRIVATE_REPO_TOKEN
```

A fine-grained token with **Contents: Read-only** on `phantom-interview/phantom-windows-app` and
`phantom-interview/phantom-android`, used only by `actions/checkout` and the Windows plan job's `gh api`
lookup. It is not stored in the environments.

The workflows assert that `R2_BUCKET` is the expected bucket for their channel, so copying the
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

# Android staging (explicit version and versionCode)
gh workflow run release-android-staging.yml --ref v2 \
  -f version=1.5.0-rc.1 -f version_code=15001

# Android production (waits for android-prod / production approval when configured)
gh workflow run release-android-prod.yml --ref v2 \
  -f version=1.5.0 -f version_code=15002 -f source_ref=main

# Tag-driven Windows releases
git tag v2-staging-1.5.0-rc.1 <sha> && git push origin v2-staging-1.5.0-rc.1
git tag v2-prod-1.5.0 <sha> && git push origin v2-prod-1.5.0
```

The workflows never create tags or releases (`contents: read`). The tag is only a version/trigger
selector; the manifest records the built source commit (Windows or Android), not the release-repo
commit. The Android workflows are manual only: they have no tag or push trigger.

## Verify

```bash
R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

aws s3api head-object --bucket "$R2_BUCKET" \
  --key "v2/windows/1.5.0-rc.1/Phantom-Windows-x64-1.5.0-rc.1.zip" \
  --endpoint-url "$R2_ENDPOINT" \
  --query '{size:ContentLength,sha256:Metadata.sha256,etag:ETag}'

aws s3api head-object --bucket "$R2_BUCKET" \
  --key "v2/android/1.5.0-rc.1/Phantom-Android-1.5.0-rc.1.apk" \
  --endpoint-url "$R2_ENDPOINT" \
  --query '{size:ContentLength,sha256:Metadata.sha256,etag:ETag}'

aws s3api get-object --bucket "$R2_BUCKET" --key v2/latest.json \
  --endpoint-url "$R2_ENDPOINT" /tmp/latest.json >/dev/null \
  && jq '.platforms.android | {version, versionCode, key, sizeBytes}' /tmp/latest.json
```

Do not print credentials. AWS CLI reads them from the standard environment variables; the workflows
map `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` to `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` and set
`AWS_DEFAULT_REGION=auto`.

## Not implemented yet

- **macOS**: no build/notarization job. A future `macos` job must produce
  `Phantom-macOS-<version>.zip`, upload it to `v2/macos/<version>/…`, verify it, and call
  `make-manifest.mjs --platform macos`. The disabled job in each Windows workflow is the placeholder.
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
