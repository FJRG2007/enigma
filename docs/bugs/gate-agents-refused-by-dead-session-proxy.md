# Gate agents were refused by a closed session proxy

## Symptom

Every gate run on the machine failed at its first agent step (review, test, lint) with `claude exited: exit status 1:` and nothing after the colon. Each failed review took about ten minutes (618 s measured). `enigma gate doctor` reported the daemon and claude as healthy, and the same `claude -p ... --output-format stream-json` command run from a shell answered in four seconds.

## Measurement

- The review agent's own transcript (`~/.claude/projects/<gate worktree>/<session>.jsonl`) ended on `api_error` records: `ECONNREFUSED`, `isNetworkDown: true`, `retryAttempt: 8` of 10.
- Reproduced by pointing claude at a closed loopback port: `ANTHROPIC_BASE_URL=http://127.0.0.1:1 claude -p "reply OK" --verbose --output-format stream-json` exits 1, writes 0 bytes to stderr, and its `result` event carries `is_error: true` and `"API Error: Connection refused ... (ECONNREFUSED)"`.

## Cause

With `proxy` (or the prompt secret guard) on, every `enigma claude` launch starts its own loopback proxy on an ephemeral port and points `ANTHROPIC_BASE_URL` at it. The proxy closes when that session ends. The gate daemon is started on demand by whichever session pushes first, and it copied that session's whole environment (`spawnDetachedDaemon`, `daemonCmd.ts`). Once the starting session closed, every agent the daemon launched for any session went to a closed port, retried for about ten minutes and exited 1. The gate kept only stderr, so the reason never reached the step log.

The dashboard daemon is spawned the same way and runs agents too (playground, sessions), so it carried the same defect.

## Fix

- `pointAtProxy` marks the URL it injects (`ENIGMA_SESSION_PROXY`), and `withoutSessionProxy` (`proxy.ts`) drops it from the environment of every process that outlives its session: the gate daemon and both dashboard daemon spawns. Agents then reach api.anthropic.com directly, which is the only place the proxy forwards to. A base URL the user set (a provider override, their own proxy) is kept. A session launched before the marker existed is recognized by the proxy's URL form (`http://127.0.0.1:<port>`) together with the `ENABLE_TOOL_SEARCH=true` that `pointAtProxy` sets.
- When claude exits non-zero with empty stderr, the agent logs the `result` event's text (`claude result: ...`) to the step log. It is logged, not added to the error, because the error text decides retries: "connection refused" would add three more ten-minute attempts.

## The restart was the second wall

Restarting the poisoned daemon then failed on its own: startup recovery deleted the previous daemon's eight orphaned worktrees (dependencies installed in each) before opening the socket, took over 180 s with the antivirus scanning every file, and the CLI's health check killed it, so nothing could start. Recovery now moves the worktrees root aside with one rename and deletes it in the background after the daemon serves (`parkOrphanedWorktrees`, `deleteParkedWorktrees` in `daemon.ts`). When the rename fails (a file inside still open), it deletes in place as before.

## Not covered

- A daemon already running with a dead proxy URL stays broken until it restarts (`enigma gate daemon stop`; the next push starts a clean one).
- Gate agents no longer pass through the prompt secret guard, which only ever applied by accident, through a proxy that belonged to another session.
- A user's own loopback proxy at `http://127.0.0.1:<port>` with `ENABLE_TOOL_SEARCH=true` set by hand is read as a session proxy and dropped for daemons.
