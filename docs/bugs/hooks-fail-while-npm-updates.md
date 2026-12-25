# Hooks fail while npm replaces enigma

**Symptom.** With Claude Code open, `PostToolUse:Bash hook failed` and `Error: Cannot find module '<node prefix>/node_modules/enigma-cli/bin/enigma.mjs'`, although the file is there when looked for afterwards.

## Cause

`enigma update` on an npm install ran `npm i -g`. npm moves the installed package directory away and writes a new one, so for several seconds the launcher does not exist. Every hook an open agent session starts in that time dies in Node before any enigma code runs.

The CI hook is asynchronous, and Claude Code reports an asynchronous failure on the session's next turn. That is why the message kept appearing, session by session, long after the update: one recorded failure surfaced 41 minutes after the last update before it.

Measured on Windows 11 by launching a hook in a loop while a real 1.92.3 install was updated to 1.93.0:

| Update | Hook runs | Failed |
| --- | --- | --- |
| `npm install -g` | 31 | 6, all with the error above |
| In place | 30 | 0 |

## Fix

`src/inplace-update.ts`: the verified release tarball is unpacked beside the package and each file is renamed over the one it replaces, so no path is ever absent. The new version's binary is put in `~/.enigma/bin/<version>` first, `package.json` and `bin/checksums.json` change last, and a failure restores what was replaced. npm is not needed; it stays as the fallback, and as the only way when the running enigma is not a global package.

Two related defects went with it:

- Copies outside nvm (a system Node, `%APPDATA%\npm`) were never updated by `enigma update`. Every npm prefix on PATH is now covered, and none needs its own node or npm.
- `parkRunningBinary` moved the running binary out of `~/.enigma/bin/<version>`, so any install still on that version downloaded it again. It now only touches a binary inside the package, where releases up to 1.46.3 kept it.

Covered by `packages/enigma-cli/tests/inplace-update.test.ts`, which reads the launcher from another process during 40 consecutive updates.

## What this does not cover

- The update TO the first version with this fix is still done by the old code, so it has the gap one last time.
- `npm i -g` typed by hand, and the installers when they bring an npm copy found on PATH up to date.
- A failure already queued in an open session is still shown once, on its next turn.
