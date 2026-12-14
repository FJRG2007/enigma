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

## Follow-up (2026-12-14): an old npm install shadows a fresh standalone install

**Symptom.** Right after `curl ... install.sh | sh` installed 1.90.4, `enigma --version` printed 1.72.2, offered `npm i -g enigma-cli@latest` (which reinstalls 1.72.2), and crashed with `EPIPE: broken pipe, write` in the update prompt.

**Cause.** Three separate defects:

- An npm-global enigma-cli 1.72.2 sat in a folder earlier on PATH. On Windows the Machine PATH (nvm4w, `Program Files\nodejs`) always precedes the user PATH the installer edits, so the standalone install never ran. Both installers only printed a one-line "note".
- The update notice and every manual fallback named `npm i -g enigma-cli@latest`, which is a downgrade while the registry is stuck.
- The EPIPE belongs to 1.72.2 alone: it bundled `@clack/core` 0.3.5, whose prompt hands readline a `tty.WriteStream(0)` with an overridden `_write`, and Bun 1.4 on Windows bypasses that override and writes to the console input handle (oven-sh/bun#46030). `@clack/core` 0.5.0, bundled since, uses a plain `Writable` and is not affected.

**Fix.** `scripts/install.sh` (`update_other_installs`) and `scripts/install.ps1` (`Update-OtherInstalls`) update every npm-global enigma-cli on PATH to the version just installed, from the same verified tarball, and name any install they cannot update with the `npm uninstall` command to remove it. The notice says `enigma update` on both install methods (it picks the newest channel), and the manual npm fallback is the release tarball URL. Covered by `packages/enigma-cli/tests/install-script-other-installs.test.ts` and `update-runtimes.test.ts`.

**Not covered.** An already-installed 1.72.2 still shows its own notice until it is replaced, which the installers now do.
