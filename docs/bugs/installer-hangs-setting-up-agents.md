# The Windows installer hangs while setting up the agents

**Symptom.** Reported on 2026-12-07, and seen more than once on several devices: the README one-liner `irm https://raw.githubusercontent.com/FJRG2007/enigma/main/scripts/install.ps1 | iex` reached "setting up your agents..." and then kept spinning. It never finished, or finished hours later. It happened both with Claude Code running and on a device where it was not running.

## Measurements

On a machine where the network to GitHub was healthy, the hang did not happen:

| Run | Result |
| --- | --- |
| Full `install.ps1` via `irm \| iex`, fresh home, interactive (ConPTY driver pressing Enter every 5s) | exit 0 at 89.6s: 37s download, 1.6s skill check, the rest waiting on prompts, 2s of writes |
| Full `install.ps1`, fresh home, non-interactive | exit 0 at 33s |
| `enigma install --all --yes` on a home already in use | 15s |
| `enigma install --all --yes --dry-run` | 3s |

So the installer is not slow by design. A wait that never ends takes a response that stops arriving partway.

## Cause

Two network waits had no bound on the transfer itself:

1. **The skill update check** (`refreshRemoteSkills` in `packages/enigma-cli/src/skills-remote.ts`). This is the spinner shown during agent setup ("Checking GitHub for skill updates"). `fetchWithTimeout` cleared its 8s timer as soon as the response headers arrived. The body was read afterwards (`res.json()`, `.text()`, `.arrayBuffer()`) with no deadline, and the largest body is the recursive repo tree, ~2.7 MB. If a connection stalled after the headers, the spinner kept animating until the operating system gave up on the socket, which can take hours. Reproduced with a stubbed fetch whose body stops after the first bytes: the old code was still waiting when the test was killed at 120s.
2. **The installer downloads** (the PowerShell and POSIX shell installers in `scripts/`). `curl` had only `--connect-timeout` (PowerShell) or no limit at all (POSIX), so a stalled transfer of the ~126 MB binary also never ended.

## Fix

- `fetchWithTimeout` reads the whole body inside the deadline and returns it. The tree request gets 30s, because 8s would need ~340 KB/s on a 2.7 MB response. A stalled check now fails in at most a few dozen seconds, reports "Skill update check failed (timed out); using bundled skills." and the install carries on with the bundled skills.
- Both installers pass `--speed-limit 1024 --speed-time 60` to `curl`: a transfer below 1 KB/s for 60s is aborted (exit 28), while a slow download that is still moving completes. The ps1 then falls back to `Invoke-WebRequest`, whose read timeout bounds each stalled read.

Covered by "a response whose body stalls after the headers times out instead of hanging" in `packages/enigma-cli/tests/skills-remote.test.ts`.

## What this does not cover

- The hang was not reproduced on the reporting devices themselves. The stalled transfer is the cause found in the code that fits the symptom (a spinner that never stops, sometimes resolving hours later), not a capture from those devices. If it happens again after this fix, record which line the installer last printed and how long it waited.
- A slow but moving connection still makes the install slow. The fix only stops waits that never end.
- Up-to-date installs still print some "Claude Code: ..." lines on every run, which suggests a few settings writes are not idempotent. That is unrelated to the hang and is not addressed here.
