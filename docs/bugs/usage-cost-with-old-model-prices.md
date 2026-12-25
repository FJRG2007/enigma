# Estimated Claude cost used the prices of older models

## Symptom

The Usage view showed a cost for current Claude models that did not match Anthropic's price list.

## Cause

`PRICING` in `packages/enigma-cli/src/usage.ts` ended at Opus 5 and Fable 5.1. An id it did not list fell back to a fixed older model of its family:

| Model | Priced as | Input charged / real | Cache read charged / real |
| --- | --- | --- | --- |
| Opus 5.5, 5.6 | Opus 4.8 | $5 / $4 | $0.50 / $0.20 |
| Sonnet 5 | Sonnet 4.6 | $3 / $2 | $0.30 / $0.20 |
| Sonnet 5.5, 5.6 | Sonnet 4.6 | $3 / $2 | $0.30 / $0.10 |
| Haiku 5.5 (prompt up to 100k) | Haiku 4.5 | $1 / $0.10 | $0.10 / $0.01 |
| Fable 5.2 | nothing | $0 / $8 | $0 / $0.20 |

Cache reads are most of an agent session's tokens, so the total was too high for Opus and Sonnet and missing for Fable. In the other direction, cache writes were always priced at the 5-minute rate (1.25x input), while Claude Code writes with the 1-hour TTL (2x input) in the sessions checked here.

Costs are stored in `~/.enigma/usage-cache.json` per transcript, so a new table alone would not have changed any past session.

## Fix

The table follows the official pricing page, read on 2026-12-25. An unlisted id takes the price of the newest listed model of its family, 1-hour writes use the `cache_creation` split of the transcript, and Haiku 5.5's higher tier applies per message. Each cached aggregate records a fingerprint of the table and is recomputed when it changes.

## What this does not cover

A price change still needs an edit to the table. Fast mode and US-only inference cost more and are not told apart.
