# Stopped subagents keep holding their slots

**Symptom.** On 2026-12-08, under `subagent-limit 2`, a Claude Code session that had stopped its subagents with TaskStop was refused every new launch: enigma said 2-3 subagents were still running when none were. The agent asked the user to raise the limit. Earlier forms of the same bug are in `docs/notes/subagents.md` (SUBAGENTSTOP IS NOT RELIABLE, THE 30 MIN WAIT WAS STILL TOO LONG).

## Cause

Claude Code fires no SubagentStop for a subagent that is stopped, so `src/subagents.ts` frees its slot from records Claude Code leaves behind. Before this fix there were two such records. The first is `finished: true` in the agent's `.meta.json`. The second is a transcript whose last line is a user entry containing exactly `[Request interrupted by user]`. With neither, the slot stayed held until 30 minutes of transcript silence.

Measured over this machine's subagent transcripts on Claude Code 2.1.339, a stop leaves one of three shapes:

| How it was stopped | What the subagent transcript ends with | Matched before |
| --- | --- | --- |
| Between calls | `[Request interrupted by user]` (61 transcripts) | yes |
| Inside a tool call | `[Request interrupted by user for tool use]` (52 transcripts) | no |
| Mid model call | an `api-request` / `api-request-blob` record, no interrupt entry at all | no |

The session in the symptom had two subagents in the second shape. Its transcripts ended on the "for tool use" entry. The parent had run TaskStop on both 40 minutes earlier, yet both slots were still counted.

## Fix

- The interrupt is matched by its prefix `[Request interrupted by user`.
- The last *conversation* entry decides (the last `user` or `assistant` record). Bookkeeping records appended after it are skipped.
- A TaskStop of the agent id in the parent's transcript (last 1 MB) frees the slot. The TaskStop counts only if it comes after the slot's marker, so a resumed subagent is not freed by its earlier stop.

All three are covered by `packages/enigma-cli/tests/subagents.test.ts`, in "a subagent stopped inside a tool call or mid model call frees its slot at once". That test fails without the fix.

## What this does not cover

- A subagent left behind when its session is closed gets no TaskStop and no interrupt. It is still freed only after 30 minutes of transcript silence.
- These records are undocumented Claude Code behavior. A future shape would fall back to the 30-minute expiry again, so re-measure when a stop is reported as still counted.
