# phantom-release

Release workflows for Phantom desktop clients. The `v2` branch publishes Windows builds to private
Cloudflare R2 buckets and updates `v2/latest.json`; `main` remains the v1 pipeline.

- [R2-RELEASE.md](R2-RELEASE.md) — buckets, layout, manifest, workflows, setup, and verification.
- [.github/workflows/release-staging.yml](.github/workflows/release-staging.yml) — staging.
- [.github/workflows/release-prod.yml](.github/workflows/release-prod.yml) — production (approval).
- [scripts/make-manifest.mjs](scripts/make-manifest.mjs) — manifest writer.
