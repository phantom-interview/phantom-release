# phantom-release

Release workflows for Phantom desktop (Windows and macOS) and Android clients. The `v2` branch
publishes Windows, macOS, and Android builds to private Cloudflare R2 buckets and updates
`v2/latest.json`; `main` remains the v1 pipeline.

## Release workflows

| Workflow | Display name | Channel | Output |
| --- | --- | --- | --- |
| [`build-and-release-apps.yml`](.github/workflows/build-and-release-apps.yml) | **Build and Release apps** | staging / prod | Dispatches the selected Windows, macOS, and Android R2 releases |
| [`release-staging.yml`](.github/workflows/release-staging.yml) | Release Windows staging (v2) | staging | R2 `phantom-release-staging` + `v2/latest.json` |
| [`release-prod.yml`](.github/workflows/release-prod.yml) | Release Windows production (v2) | prod | R2 `phantom-release-prod` + `v2/latest.json` |
| [`release-android-staging.yml`](.github/workflows/release-android-staging.yml) | Release Android staging (R2) | staging | R2 `phantom-release-staging` + `v2/latest.json` |
| [`release-android-prod.yml`](.github/workflows/release-android-prod.yml) | Release Android production (R2) | prod | R2 `phantom-release-prod` + `v2/latest.json` |
| [`release-macos-staging.yml`](.github/workflows/release-macos-staging.yml) | Release macOS staging (R2) | staging | R2 `phantom-release-staging` + `v2/latest.json` |
| [`release-macos-prod.yml`](.github/workflows/release-macos-prod.yml) | Release macOS production (R2) | prod | R2 `phantom-release-prod` + `v2/latest.json` |

The Windows R2 workflows are unchanged. The unified **Build and Release apps** dispatcher can now
also dispatch the macOS workflows; its Windows dispatch behavior is the same. See
[R2-RELEASE.md](R2-RELEASE.md) for the R2 contract.

## macOS R2 releases

[`_release-macos.yml`](.github/workflows/_release-macos.yml) is a reusable (`workflow_call`)
workflow. The staging and production wrappers only supply the channel and inputs; all build and
publish logic lives in the reusable file, so the two channels cannot drift.

The macOS artifact is **unsigned**: there is no Developer ID certificate, no provisioning profile,
and no notarization. `Scripts/build-app.sh` ad-hoc signs the bundle (`codesign --sign -`) so the
app runs locally, but Gatekeeper still warns on first open for an internet-downloaded copy. Publish
a signed/notarized build before treating macOS as a normal consumer download.

### Inputs

| Input | Required | Default | Notes |
| --- | --- | --- | --- |
| `version` | yes | — | SemVer. prod requires clean `X.Y.Z`; staging may use a pre-release such as `1.5.0-rc.1`. |
| `source_ref` | no | `main` | Branch, tag, or commit SHA in `phantom-interview/phantom-mac-app`. |

`version` is explicit: each run publishes exactly one immutable R2 key set, and there is no
auto-advance.

### Build

The build job runs on `macos-latest`, selects the standard `/Applications/Xcode.app` toolchain
when present (otherwise the runner's default Xcode selection), checks out
`phantom-interview/phantom-mac-app` at `source_ref` into `phantom-macos`, and runs:

```bash
PHANTOM_PRODUCT_VERSION=<version> ./phantom-macos/Scripts/build-app.sh
```

The script pins a Command Line Tools SDK for SwiftUI macro compatibility and ad-hoc signs
`dist/Phantom.app`. If the Xcode runner does not carry that SDK and the script fails, the workflow
falls back to `swift build -c release --disable-sandbox --product Phantom` and assembles the same
bundle layout manually (Info.plist version fields, optional `phantom.hosted.json`, ad-hoc
`codesign`). The fallback and its reason are recorded in the job outputs and step summary.

The job then verifies `dist/Phantom.app` and its `CFBundleShortVersionString`, runs
`Phantom --self-check`, and creates `Phantom-macOS-<version>.zip` with `ditto` so the archive
extracts as `Phantom.app` with its executable bit and bundle resources intact. The zip and
`macos-release-metadata.json` are uploaded as the `macos-release` artifact.

### Publish

The publish job runs in the `staging` / `production` environment (so prod can require reviewers)
and:

1. downloads the zip and re-verifies its size, SHA-256, and `Phantom.app` structure;
2. `HEAD`s the asset and sidecar keys and fails if either exists;
3. generates `v2/latest.json` **before** uploading immutable objects, so a channel mismatch or
   downgrade fails without consuming the version;
4. uploads the zip and `<asset>.sha256` with `If-None-Match: *`, then verifies both with `HEAD`;
5. uploads `v2/latest.json` **last**, reads it back, and asserts the macOS pointer.

Exact key for version `<version>`:

```
v2/macos/<version>/Phantom-macOS-<version>.zip
v2/macos/<version>/Phantom-macOS-<version>.zip.sha256
```

The manifest entry is `platforms.macos` with `version`, `key`, `sha256`, `sizeBytes`,
`minimumVersion`, `mandatory`, and `notes`. Other platform entries are preserved.

### Environments and secrets

The macOS build needs no signing environment. The publish job uses the same R2 environments as
Windows:

| Environment | Used by | Purpose |
| --- | --- | --- |
| `staging` | macOS publish (staging) | `phantom-release-staging` R2 credentials |
| `production` | macOS publish (prod) | `phantom-release-prod` R2 credentials and approval |

Environment secrets:

```
R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET                # phantom-release-staging or phantom-release-prod
```

Repository secret `PRIVATE_REPO_TOKEN` must be able to read `phantom-interview/phantom-mac-app`.
The wrappers pass secrets with `secrets: inherit`; GitHub resolves the R2 environment secrets from
the environment named by the publish job. The publish job asserts that `R2_BUCKET` matches its
channel, so copying staging credentials into production fails before any upload.

### Manual runs

```bash
# Staging
gh workflow run release-macos-staging.yml --ref v2 -f version=1.5.0-rc.1

# Production (waits for the production approval if configured)
gh workflow run release-macos-prod.yml --ref v2 -f version=1.5.0 -f source_ref=main
```

The macOS R2 workflows run only on an explicit `workflow_dispatch` with a version; they have no tag
or push trigger.

The unified **Build and Release apps** dispatcher exposes `build_macos` (default `false`, so an
existing Windows/Android dispatch does not add a macOS release implicitly) and `macos_source_ref`;
selecting it dispatches the channel-appropriate macOS wrapper.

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
