# The Docker block denies commands that run on a remote host

**Symptom.** On a workstation where Docker must never start, a PreToolUse hook (`~/.claude/hooks/block-docker.js`, registered in the default Claude config dir and in every enigma-managed account's `settings.json`) denies any shell command that runs Docker. It also denied commands that run Docker on a SERVER: `ssh <host> docker ps`, `ssh -t <host> "cd /srv/app && docker compose up -d"`, `enigma ssh <host> -- docker compose logs`, and a heredoc script sent with `ssh <host> bash <<'EOF'`. Agents doing deploy or diagnosis work on a server were blocked and told Docker was forbidden "on this machine".

This hook is machine-local, not part of enigma: it exists because agents (gate test agents first) kept starting Docker Desktop on the workstation. It lives here because it runs inside every enigma-managed account.

## Cause

The hook decided from the whole command line. Its only remote exception was a command PIPED into ssh (`printf '...' | ssh <host>`). Two of its four detectors match anywhere in the line - the launcher names, and `docker <subcommand>` - so `docker ps` as the remote argument of `ssh` looked exactly like a local `docker ps`.

## Fix

Before any detector runs, the remote part of every remote-shell invocation is removed: from `ssh`, `enigma ssh`, `plink` or `mosh` at command position (optionally behind `timeout N`, `sudo`, `nohup`, `command` or `exec`) up to the first `;`, `&`, `|` or newline outside quotes, plus the body of a heredoc that invocation opens. What runs locally around it is still read, so `ssh <host> docker ps && docker ps` is still denied for its second half. The pipe-into-ssh exception is kept.

Verified with a 21-case matrix (10 local commands that must be denied, 11 remote or mention-only commands that must pass), through the hook's real stdin JSON contract, and live: a `ssh <host> docker ps` Bash call now reaches ssh instead of being denied.

## What this does not cover

- A local command that only MENTIONS docker inside a string (`echo "docker ps"`, a JSON payload holding that text) is still denied: the subcommand detector cannot tell a string from a command. It errs toward blocking.
- Other remote channels (`kubectl exec`, `gh codespace ssh`, a remote run through a custom wrapper script) are not recognized as remote and are judged as local.
- The hook is still hand-installed. If something rewrites the settings files without it, the block disappears silently, as it did once before 2026-11-24.
