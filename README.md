# phantom-release

Release workflows for Phantom desktop and Android clients. The `v2` branch publishes Windows and
Android builds to private Cloudflare R2 buckets and updates `v2/latest.json`; `main` remains the v1
pipeline.

## Release workflows

| Workflow | Display name | Channel | Output |
| --- | --- | --- | --- |
| [`build-and-release.yml`](.github/workflows/build-and-release.yml) | **Build and Release apps** | staging / prod | GitHub Releases for Windows, macOS, and Android |
| [`release-staging.yml`](.github/workflows/release-staging.yml) | Release Windows staging (v2) | staging | R2 `phantom-release-staging` + `v2/latest.json` |
| [`release-prod.yml`](.github/workflows/release-prod.yml) | Release Windows production (v2) | prod | R2 `phantom-release-prod` + `v2/latest.json` |
| [`release-android-staging.yml`](.github/workflows/release-android-staging.yml) | Release Android staging (R2) | staging | R2 `phantom-release-staging` + `v2/latest.json` |
| [`release-android-prod.yml`](.github/workflows/release-android-prod.yml) | Release Android production (R2) | prod | R2 `phantom-release-prod` + `v2/latest.json` |

The Windows R2 workflows are unchanged. The unified `build-and-release.yml` was only renamed to
**Build and Release apps**; its Windows build and publish behavior is the same. See
[R2-RELEASE.md](R2-RELEASE.md) for the R2 contract.

## Android R2 releases

[`_release-android.yml`](.github/workflows/_release-android.yml) is a reusable (`workflow_call`)
workflow. The staging and production wrappers only supply the channel and inputs; all build,
signing, and publish logic lives in the reusable file, so the two channels cannot drift.

### Inputs

| Input | Required | Default | Notes |
| --- | --- | --- | --- |
| `version` | yes | — | SemVer. prod requires clean `X.Y.Z`; staging may use a pre-release such as `1.5.0-rc.1`. |
| `version_code` | yes | — | Positive Android `versionCode` (max `2100000000`). It must grow across staging and prod. |
| `source_ref` | no | `main` | Branch, tag, or commit SHA in `phantom-interview/phantom-android`. |

`version` and `version_code` are explicit: each run publishes exactly one immutable R2 key set, and
there is no auto-advance. Every Android manifest entry stores `versionCode` alongside `version`.

### Build and sign

The build/sign job checks out `phantom-interview/phantom-android` at `source_ref` into `phantom-android`,
then:

- sets up JDK 21, Gradle (wrapper), and Android SDK platform `platforms;android-36.1`;
- runs `:app:assembleStagingRelease` for staging or `:app:assembleProdRelease` for prod with
  `-PphantomSkipSigning=true -PphantomVersionName=<version> -PphantomVersionCode=<version_code>`;
- signs the unsigned APK with `apksigner` exactly like the existing `android-sign` job in the
  unified workflow: decode `ANDROID_KEYSTORE_BASE64`, assert 16 KB `zipalign`, sign with the
  environment's keystore, and verify with `apksigner verify --print-certs`;
- uploads the signed APK plus `android-release-metadata.json` as the `android-release` artifact.

Signing secrets come from the `android-staging` / `android-prod` environment, not from the caller.

### Publish

The publish job runs in the `staging` / `production` environment (so prod can require reviewers)
and:

1. downloads and re-verifies the signed APK against the build metadata;
2. `HEAD`s the asset and sidecar keys and fails if either exists;
3. generates `v2/latest.json` **before** uploading immutable objects, so a channel mismatch or
   downgrade fails without consuming the version;
4. uploads the APK and `<asset>.sha256` with `If-None-Match: *`, then verifies both with `HEAD`;
5. uploads `v2/latest.json` **last**, reads it back, and asserts the Android pointer.

Exact key for version `<version>`:

```
v2/android/<version>/Phantom-Android-<version>.apk
v2/android/<version>/Phantom-Android-<version>.apk.sha256
```

The manifest entry is `platforms.android` with `version`, `versionCode`, `key`, `sha256`,
`sizeBytes`, `minimumVersion`, `mandatory`, and `notes`. Other platform entries are preserved.

### Environments and secrets

| Environment | Used by | Purpose |
| --- | --- | --- |
| `android-staging` | Android build/sign (staging) | Staging signing keystore |
| `android-prod` | Android build/sign (prod) | Production signing keystore; add required reviewers to gate prod |
| `staging` | Android publish (staging) | `phantom-release-staging` R2 credentials |
| `production` | Android publish (prod) | `phantom-release-prod` R2 credentials and approval |

Environment secrets:

```
ANDROID_KEYSTORE_BASE64
ANDROID_KEYSTORE_PASSWORD
ANDROID_KEY_PASSWORD
ANDROID_KEY_ALIAS        # optional, defaults to "upload"
R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET                # phantom-release-staging or phantom-release-prod
```

Repository secret `PRIVATE_REPO_TOKEN` must be able to read `phantom-interview/phantom-android`. The
wrappers pass secrets with `secrets: inherit`; GitHub resolves the environment secrets from the
environment named by each job in the reusable workflow. The publish job asserts that `R2_BUCKET`
matches its channel, so copying staging credentials into production fails before any upload.

### Manual runs

```bash
# Staging
gh workflow run release-android-staging.yml --ref v2 \
  -f version=1.5.0-rc.1 -f version_code=15001

# Production (waits for android-prod / production approvals if configured)
gh workflow run release-android-prod.yml --ref v2 \
  -f version=1.5.0 -f version_code=15002 -f source_ref=main
```

The Android R2 workflows run only on an explicit `workflow_dispatch` with a version and
versionCode; they have no tag or push trigger.

## Tests

```bash
node --test scripts/make-manifest.test.mjs
```

The tests cover `--version-code` validation and the Android manifest entry. They use `--input`, so
they never contact R2.
