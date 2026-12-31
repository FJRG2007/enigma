# A prompt hook holds every message

## Symptom

Messages to Claude Code took seconds to reach the model. `enigma doctor hooks` measured
`enigma __codegraph-hook prompt` at 2.7 s with an inert payload. With a real question in a
repository of 37,000 symbols, one call took 5.7 s and another 60.9 s on a busy machine, over its
25 s budget: the host waits the budget out and discards the answer.

## Cause

Claude Code holds the message until every `UserPromptSubmit` hook returns. This one parsed the
stored graph (96 MB of JSON there) and ranked it on each message, to suggest up to three locations.
Answering from Node instead of the compiled binary had removed the start-up cost, not this one.

## Fix

The hook is no longer installed, and re-asserting the wiring removes the entry older versions
wrote. The event still returns at once with nothing, for settings and sessions that outlive the
update. Agents are told about the graph's tools at session start.

## What it does not cover

The 60.9 s call was not reproduced: a second one took 5.7 s. The blast radius after an edit still
loads the graph.
