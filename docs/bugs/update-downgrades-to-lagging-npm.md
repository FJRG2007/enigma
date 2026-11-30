# `enigma update` downgrades to a lagging npm

**Symptom.** On 2026-11-30 an `enigma update --yes` run right after publishing 1.82.0 replaced the installed 1.81.0 with 1.72.2, and the sync that follows an update redeployed 1.72.2's skills and always-on memory into every agent config dir. Nothing reported a downgrade: the command printed "Done."

## Cause

Two channels serve enigma: the npm registry and the GitHub release (its tarball verified against the release's SHA256SUMS). npm's `latest` has been stuck on 1.72.2 since the npm account was suspended on 2026-11-21, while releases kept shipping.

`runUpdate` (`packages/enigma-cli/src/update.ts`) tried the release first only when it could read it AND it was newer than the registry; otherwise it went to `npm i -g enigma-cli@latest`. It never compared either channel with the version already running. The update ran before the 1.82.0 release had uploaded its assets, so the release read failed, the registry was the only channel left, and `latest` was 1.72.2.

## Fix

`updateChannels(current, registry, releaseVersion)` decides the channels and their order, and a channel behind the running version is never offered. Once the running version is known, an unreadable registry counts as behind too. When no channel is left, the update installs nothing and says which versions it saw. An equal version is still offered, so an explicit `enigma update` can still reinstall the current release. Both callers (`enigma update` and the interactive update prompt) pass the running version.

Covered by `packages/enigma-cli/tests/update-channels.test.ts`, which includes the exact case above (running 1.81.0, npm 1.72.2, release unreadable).

## What this does not cover

- An update run before the release assets are up still installs nothing new; it no longer downgrades, but it has to be run again once the release is complete.
- The standalone (GitHub-release) install path was never affected: it reads only the release.
