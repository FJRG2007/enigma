# Every hook fails with `enigma: command not found` on Windows

**Symptom.** Reported on 2026-12-23 on a Windows machine installed with the PowerShell one-liner. Every Claude Code tool call showed:

```
PreToolUse:Bash hook failed
/usr/bin/bash: line 1: enigma: command not found
Exit 127, likely a missing program
```

Restarting the session, the terminal, or adding the folder to PATH changed nothing. `enigma` itself worked in PowerShell, so the install looked healthy.

**Impact.** Exit 127 does not block a tool call, so work continued, but no enigma hook ran on that machine: the push, browser and attribution guards, the post-edit checks and the completion gate were all off.

## Cause

`scripts/install.ps1` wrote only `enigma.cmd`. Claude Code on Windows runs hook commands through Git Bash, and Git Bash does not resolve `enigma` to `enigma.cmd`: it needs a file named exactly `enigma`.

The other install routes were not affected. npm writes both files, and `scripts/install.sh` run under Git Bash writes both too. The two installers were meant to leave the same layout and did not. Nothing caught it because no test or CI job ran `install.ps1`, and the development machine uses the npm install.

## Measurements

Release 1.92.0 installed with the real `install.ps1` into an isolated folder, then called from Git Bash:

| Command folder | `enigma --version` in Git Bash |
| --- | --- |
| As installed (`enigma.cmd` only) | `enigma: command not found`, exit 127 |
| With an extensionless `enigma` added | `1.92.0`, exit 0 |

With the file added, the push, browser and attribution guards accepted a harmless command (exit 0), and the attribution guard refused a commit with an AI trailer (exit 2).

## Ruled out

- **PATH.** `install.ps1` does add its folder to the user PATH. This was the first diagnosis, and it was wrong.
- **Testing with a bare `bash -c "enigma --version"` from PowerShell.** That can start WSL's bash (`/bin/bash`) rather than Git Bash (`/usr/bin/bash`), and it keeps failing after the fix. Use `& "$env:ProgramFiles\Git\bin\bash.exe" -c "enigma --version"`.

## Fix

- `install.ps1` writes `enigma` beside `enigma.cmd`: LF line endings, no BOM, calling Node or the binary directly.
- Existing installs repair themselves (`packages/enigma-cli/src/bash-shim.ts`): `enigma update`, or any `enigma` command a person runs on the fixed version, adds the missing file. It never replaces an existing one.
- `packages/enigma-cli/tests/bash-shim.test.ts` runs the real `install.ps1` against a local release and calls `enigma` from Git Bash. It fails with the old installer. The `windows-installer` CI job runs it on Windows for every push and pull request.

## What this does not cover

- An affected machine has to reach the fixed version once. Its hooks cannot repair themselves, because they never start: run `enigma update` in PowerShell, or run the installer again.
- A machine without Git Bash. Nothing here installs it.
- A custom `ENIGMA_PREFIX` or `ENIGMA_BIN_DIR` with non-ASCII characters, when the two folders are not side by side (see the follow-up).

## Follow-up (2026-12-24): `enigma` does not start for an accented account name

Found while checking this fix. With the install under a folder named `José Muñoz`, Git Bash answered `1.92.1`, but `enigma` in PowerShell and cmd failed with "The system cannot find the path specified". The installer wrote the full path into `enigma.cmd` as ASCII, which turned it into `Jos? Mu?oz`.

Both installers now name the folder relative to the shim (`%~dp0..\cli`), so no account name is written into it. The installer test runs under such a folder and calls `enigma` from both shells. An install already broken this way cannot run `enigma update`: run the installer again.
