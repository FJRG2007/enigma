# The 120k subagent window made subagents compact every few calls

**Symptom.** From 2026-12-07 (enigma 1.88, `subagent-compact-window` default 120k), a large project's weekly plan limit ran out within an afternoon. On that project, subagent compactions went from 0 a day to 427 on 2026-12-07 and 865 on 2026-12-08, up to 55 in a single subagent.

## Cause

A Claude Code subagent starts near 56k tokens of context before its first tool call. That covers the system prompt and tool schemas, the always-on memory, the project's auto-memory index and the skill listing. Measured over 198 subagents: minimum 55,261, median 56,217.

Under `autoCompactWindow: 120000`, the boundary records show compaction at `preTokens` of about 87-90k. That leaves roughly 30k of room for the actual work. Each compaction is a summary call: `durationMs` of 43-49 s, and no usage record for it was found in the transcript. The next call then rewrites 50-65k tokens of cache, and the subagent re-reads the files it had lost.

The visible cost per call fell about 20%. The compaction work outweighed that saving, and every compaction stalled the subagent.

## Fix

`subagent-compact-window` defaults to `auto` again (1.90.3), so subagents use the session's `compact-window` (default 400k). The reasoning and numbers are in `docs/notes/subagents.md` ("THE 120K SUBAGENT WINDOW WAS A REGRESSION").

## What this does not cover

- A user who sets the value explicitly keeps it. Any value has to sit well above the ~56k starting context to pay off.
- The cost of the summary call itself was not measured. The cost is inferred from its duration and the cache writes that follow it.
