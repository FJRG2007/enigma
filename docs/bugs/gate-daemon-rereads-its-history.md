# The gate daemon rereads its whole history

## Symptom

The machine felt slow in bursts for as long as any gate run was being driven. The daemon had read
10.7 TB in six hours, at about 570 MB/s, and used one full core.

## Cause

`axi run` polls the daemon for the active run every 250 ms. Each answer reads the run's steps, and
then the rounds of every step twice (finding counts and fix summaries). `runs`, `step_results` and
`step_rounds` had no index on the columns those queries filter by, so each one scanned its table.

With 3,385 runs, 30,402 steps and 24,324 rounds (a 63 MB file, over SQLite's 2 MB page cache), one
answer cost 356 ms and most of the file several times over. The cost grew with the history, which
is why a new install never showed it.

## Fix

Three indexes (`indexSQL` in `src/gate/db/schema.ts`), created when the database is opened, so
existing databases get them too. Creating them on that database took under 70 ms, and the same
reads went from 356 ms to 0.44 ms. A test checks the query plans.

## What it does not cover

The client still polls four times a second instead of subscribing to the run's events.
