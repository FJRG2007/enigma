# A new release breaks every install until its assets are uploaded

**Symptom.** On 2026-12-23, right after `v1.92.1` was created, `enigma update` answered `download failed: .../releases/latest/download/SHA256SUMS ... 404`, and a fresh install would have failed the same way.

## Cause

GitHub makes a release "latest" the moment it is published. The assets are built afterwards by `publish.yml`, which takes minutes. Every installer and `enigma update` downloads from `releases/latest/download/`, so each release had a window with nothing to download. It was usually short enough to go unnoticed.

This time the macOS build never got a runner (`The job was not acquired by Runner of type hosted`). The `release` job was skipped and "latest" stayed on a release with no assets.

## Recovery

`gh release edit v1.92.1 --prerelease` and `gh release edit v1.92.0 --latest`. The `releases/latest/download/...` redirect kept pointing at the broken release for a while after the API and the release page had changed, so check the download URL itself rather than the page.

## Fix

In `.github/workflows/publish.yml`:

- The `hold` job turns a new release without assets into a prerelease, which "latest" ignores.
- The `release` job promotes it with `--prerelease=false --latest` only after uploading the assets.

`/publish` also creates the release with `--prerelease`, so there is no window before `hold` runs.

## What this does not cover

- A release created by hand without `--prerelease` is still "latest" for the seconds until `hold` runs, plus the redirect delay above.
- A missing runner still delays the new version. It no longer affects the previous one.
