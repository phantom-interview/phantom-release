# v2 release channel — Cloudflare R2

The `v2` branch is the v2 release pipeline. `main` remains the v1 pipeline.

## Buckets (private)

- `phantom-release-staging`
- `phantom-release-prod`

Separate buckets because R2 tokens are bucket-scoped, not prefix-scoped.

## Layout

```
v2/latest.json
v2/windows/<version>/Phantom-Windows-x64-<version>.zip
v2/windows/<version>/Phantom-Windows-x64-<version>.zip.sha256
v2/macos/<version>/Phantom-macOS-<version>.zip
v2/android/<version>/Phantom-Android-<version>.apk
```

- versioned keys are immutable; never overwrite;
- `latest.json` is the only mutable object and is uploaded last;
- staging uses pre-release versions (`1.5.0-rc.1`), prod uses clean SemVer;
- keep last 5 staging / 10 prod versions per platform.

## Manifest

```json
{
  "schemaVersion": 1,
  "channel": "staging|prod",
  "publishedAt": "2026-12-09T…Z",
  "git": {"repo": "phantom-interview/phantom-windows-app", "sha": "…", "tag": "…"},
  "platforms": {
    "windows": {
      "version": "1.5.0",
      "key": "v2/windows/1.5.0/Phantom-Windows-x64-1.5.0.zip",
      "sha256": "…",
      "sizeBytes": 123456789,
      "minimumVersion": "1.4.0",
      "mandatory": false,
      "notes": "…"
    }
  }
}
```

## Environment secrets

GitHub Environments `staging` and `production`:

```
R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET
```

CI tokens are write-only to their own bucket.
The API uses separate read/presign tokens, configured in Render.

## Workflows

- `release-staging.yml`: push to `v2` or tag `v2-staging-*`; builds, uploads, updates staging manifest; no approval.
- `release-prod.yml`: tag `v2-prod-*`; GitHub Environment `production` with reviewers; uploads and updates prod manifest.

Publish order: asset → verify HEAD/size/hash → sidecar → manifest last.
Use `If-None-Match: *` for immutable keys and a workflow concurrency group per environment.

## API

`phantom-api` reads the private manifest and presigns the exact object for 60s.
The account-bound API download token remains the entitlement/audit layer.
See the API downloads module once the presigner lands.
