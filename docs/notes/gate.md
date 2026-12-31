# The AI quality gate (`enigma gate`)

A faithful TypeScript port of upstream `no-mistakes` (vendored for reference at
`references/repos/no-mistakes`). Read that repo's `docs/src/content/docs/` before changing
pipeline semantics: the port tracks it 1:1, and its `concepts/pipeline.md`,
`concepts/auto-fix.md` and `reference/repo-config.md` are the specification.

Layout under `packages/enigma-cli/src/gate/`: `pipeline/` (executor + the nine steps),
`agent/` (one adapter per coding agent), `daemon/` (the background process, crash recovery,
the status-line snapshot), `db/` (SQLite over `bun:sqlite`), `scm/` (GitHub/GitLab/Bitbucket),
`intent/` (transcript readers), `cli/` (`axi`, `daemon`, `doctor`, `init`).

## What the nine steps cost

`intent -> rebase -> review -> test -> document -> lint -> push -> pr -> ci`. The order is
fixed and not configurable, by upstream design. In practice **review is essentially the whole
wall-clock of a run**: the other local steps are a shell exec or a git operation, review is a
full agent pass over the diff, and every fix round is *two more* full passes (one to apply
fixes, one to re-review). A run parked on review for 40 minutes is normal, not stuck - check
`~/.enigma/gate/logs/<run-id>/review.log` mtime to tell the difference.

Measured over 72 runs of this repo (`state.sqlite`, `step_results` summed by `step_name`),
39h of gate time split: **review 46.8%** (avg 15.6m, median 8.7m, p90 37.3m, 1.57 rounds per
review), **ci 32.2%** (avg 47m but median ~9.5m - the mean is three stuck workflows, one of
430m), test 14%, document and lint 6.5% combined, everything else under 1%. Re-run that query
before optimizing anything; the shape is not what it feels like from the status line.

Re-measured at 93 runs: median run **22.8m**, p90 59.1m, mean 30.9m (max 465m, a stuck CI).
So the "the gate always takes an hour" complaint is the p90, not the floor - quote the median.

### Right-sizing a run

Two levers, and they answer different halves of "why did this take an hour".

- **The pipeline sizes itself by file class** (`pipeline/profile.ts`): a diff with no
  executable file in it skips `test` and `document`, because there is nothing for a suite to
  exercise and the change is itself documentation. Deliberately NOT by size - a three-line
  auth change gets every step - and an unrecognised extension counts as code, so the error
  goes towards over-running.
- **The caller sizes it by what the caller knows** (`--quick` / `-q` on `axi run`, which is
  `--skip test,document` in one flag, `parseRunSkips` in `cli/steps.ts`). The agent picks it
  rather than asking: a typo, a version bump, styles or copy, or code whose suite it just ran
  green. `review` is never in it - a quick run is still a gated one.
- **Below a size threshold there is no run at all** (`gate/triviality.ts`, setting
  `gate-trivial-lines`, default 20, 0 = off). Reported: agents opened a branch, a PR and a full
  run for a one-line duplicate-divider fix. Three levers were each insufficient alone, because
  the cause was deterministic: the turn-end check (`verify.ts` `gateGap`/`gateSkipped`) denied the
  stop over ANY unvalidated commit, so the kernel's "drive it automatically" was enforced even for
  a one-liner. Now one classifier decides for both sides: `axi run` declines a trivial change
  (`skipped: true`, exit 0, "push it as is, no branch or PR for it") BEFORE opening the gate
  environment - so it never inits a repo or starts the daemon for it - and the turn-end check does
  not expect a run for it. Trivial = at most 3 files, at most N changed lines, no binary, and NO
  sensitive path (auth/session/token/permission names, dependency manifests and lockfiles, CI
  workflows, migrations and SQL, Dockerfiles, `.env*`, infra, `.enigma.json`, `.githooks`): size
  never exempts the places a review earns its time. One-sided by design - unmeasurable means not
  trivial. `--full` overrides it when the user asked for a full validation; an in-flight run on
  the branch is never declined. The PR half lives in git-policy/kernel prose: no branch or PR is
  opened just for a trivial change.
- **A copy-only change is trivial at any breadth up to 400 lines** (`copyOnlyDiff`, `isTrivialChange`). Reported: the gate ran for an hour to change a couple of texts. When every changed line differs only inside string literals or tag text, or the file is prose/translations, and no path is sensitive, the size threshold does not apply. One changed token of code makes it non-trivial again. Both `axi run` and the turn-end check use `isTrivialChange`, so they cannot disagree.

The agent-facing rule lives in `assets/commands/gate.md` as a table, because the failure it
replaced was a turn spent asking the user which phases to skip - a decision the agent is
better placed to make, having just watched the tests pass.

### Head-to-head against upstream, on the same diff

Six runs over one 12-line diff (3 files), same agent and model, isolated gate homes,
`--skip push,pr,ci`, fresh clone each time, run sequentially so they never competed for the
API. Upstream binary was the `v1.45.3` release; the scaffolding is reproducible from this note.

|                       | no-mistakes            | enigma                 |
| --------------------- | ---------------------- | ---------------------- |
| total                 | 329 / 551 / 562 s      | 635 / 698 / 603 s      |
| review, initial pass  | 45.8 / 64.4 / 60.8 s   | 54.9 / 74.9 / 51.2 s   |
| review, fix round     | 228.3 / 198.8 (2 of 3) | 226.7 / 327 / 297 s    |
| test                  | 213.3 / 194.1 / 202.5  | 243.6 / 227.2 / 167.7  |
| document              | 63.8 / 59.4 / 95.1     | 106.5 / 65.4 / 83.7    |

**Per pass the two are indistinguishable** - the port costs what upstream costs, and the Go/TS
difference is noise next to an agent pass. The totals gap is entirely how often the review
returned `auto-fix` findings and bought a fix round (enigma 3 of 3, upstream 2 of 3); the
review prompt was byte-identical between `review.go` and `review.ts` at the time, so that is
model sampling, not drift (the prompt has since diverged - see "The review prompt" below). The same run legitimately costs 5.5 or 10.6 minutes depending on the draw.

Two facts worth keeping from that floor:

- On a 12-line diff, **`test` + `document` were 46% of the run** while the initial review - the
  only pass that does what the product claims - was ~1 minute. `--skip test,document` is the
  honest lever for a throwaway change.
- **`test` spends a full agent pass even when `commands.test` is a shell no-op.** `test.ts`
  gates the evidence agent on `testCmd === "" || cleanedUserIntent(sctx) !== ""`, and `--intent`
  is mandatory to start a run, so a configured test command makes the step thorough, not cheap.

### What `agent_step_args_override` actually bought

Same harness, two more runs with `claude-sonnet-5` mapped onto intent, rebase, test, document,
lint and pr, review deliberately left on the strong model as the control:

| step     | default model             | mechanical steps on Sonnet |
| -------- | ------------------------- | -------------------------- |
| review   | 281.6 / 401.9 / 348.2 s   | 360 / 333.9 s (unchanged)  |
| test     | 243.6 / 227.2 / 167.7 s   | **65.1 / 65.5 s**          |
| document | 106.5 / 65.4 / 83.7 s     | 78.2 / 81.9 s              |
| total    | 635 / 698 / 603 s         | **506 / 485 s**            |

`test` fell 69% and is where the whole win comes from - it was spending a strong-model pass on
gathering evidence. `document` did not move (its cost is the diff read, not the reasoning), and
review staying inside its baseline range is what proves the map only touched the steps named in
it. Net 23% off the run for no quality change on the step that finds things.

A failure found while building the harness, worth reading before trusting its error message:
with the gate home under a deep path, the run died at review with `git diff --name-only
<base>..<head>: exit status 128: fatal: failed to stat '<base>..<head>': Filename too long`.

That message names neither the real problem nor a real file, and the error *class* is the
useful part. Git has two distinct failure paths here, verified against git 2.54:

- **It never parsed the value as a revision.** Git falls back to treating the argument as a
  pathspec and stats it, which is `verify_filename`; errno alone decides the wording, so
  `failed to stat '<X>'` and `ambiguous argument '<X>'` are the *same* path. A long enough
  argument turns ENOENT into ENAMETOOLONG, which is where `Filename too long` came from: the
  worktree sits at roughly 194 chars (`<gate home>/worktrees/<repo id>/<run id>`) and a
  `<sha>..<sha>` range adds 83.
- **It parsed the range but an endpoint is not a known object.** That reports
  `Invalid revision range` and never stats anything, so it is unaffected by a trailing `--`.

That distinction narrows the root cause rather than explaining it away. A full 40-hex base that
is simply missing from the worktree yields `Invalid revision range`, so it **cannot** produce
the stat message we saw. The failing base was therefore a value git could not parse as a
revision at all - an abbreviated SHA, a ref name, or a value carrying stray whitespace such as
a trailing CR - which points at `run.baseSha` itself, not at object availability.

Two changes follow from that. The trailing `--` lives in `git.diffNameOnly`, which every
name-only listing goes through - `review.ts` (single-rev in fix mode, range otherwise),
`document.ts` and `intent.ts` (`--diff-filter=d` via `extraArgs`) - so a new call site gets the
separator for free rather than from a comment telling it to. `git.diff`, `git.log`, the `pr.ts`
diffstat and `verify.ts` pass it directly, being different command shapes. Git can therefore
never reinterpret a range as a pathspec, and the failure names the revision.

And `resolveBaseSHA` in `commonGit.ts` resolves the incoming base through `rev-parse --verify
<base>^{commit}` before returning it, falling back to merge-base and then the empty tree SHA.
That guard is the one that matters: an empty or unparseable base previously flowed straight
into `<base>..<head>`, and git reads an empty left side as HEAD, so `git diff --name-only
..HEAD --` exits 0 with no output and the review step passes having reviewed nothing.

Both substitutions are announced, and where matters. `log.warn` alone lands in the daemon log
file, which nobody opens unless they already suspect the problem, so the resolver takes an
optional `ScopeNotifier` and every step passes `sctx.log` - the run-visible channel the
dashboard and `axi query` read. The empty-tree fallback is the reason: it widens the diff to the
whole repository, so review reports every tracked file as changed and the run gets slower and
noisier without failing. The empty tree stays the correct base for a genuinely empty history;
what it must never be is a silent catch-all for a broken base. An unusable base is now either
corrected or loud where it is being paid for, never silently vacuous.

Every path into that fallback reports, not just the one where a non-zero base failed
`rev-parse`. The zero ref (new-branch push) reaching the empty tree - default branch never
fetched into the disposable worktree, orphan branch, or an empty `defaultBranch` - is the more
common trigger, and it says so in its own words rather than claiming a broken base. A zero ref
that does find a merge-base is the expected new-branch path and stays quiet. The same
`ScopeNotifier` threads through `resolveDefaultBranchTip`/`unresolvedDefaultBranchTip`, whose
substitution feeds the rebase target in `ciFix.ts`.

Two traps that fall out of "a failing git call means this revision is unusable". First, a
cancelled run fails every git call the same way, so the fallbacks would print `base commit does
not resolve` at an operator who merely pressed cancel - a false diagnosis of exactly the kind
this work exists to remove. Every catch in `commonGit.ts` rethrows when the signal is aborted.
That makes the CI monitor's bounded tip lookup (`AbortSignal.any` with a resolve-window timeout)
throw where it used to swallow, so `ci.ts` owns its own deadline: it catches, rethrows only when
the run signal aborted, and otherwise treats the window expiring as a skipped poll. Second,
`git.diffRange` refuses a blank base outright instead of emitting `..HEAD`. `resolveBaseSHA` is
what keeps a blank base from reaching it; the funnel is what makes a regression there loud.
`tests/gate/common-git.test.ts` pins both invariants against real temp repositories, because a
silent pass is the one failure mode a green pipeline cannot show you.

The base a step diffs against is now canonical (`resolveBaseSHA` returns what git resolved, so
a ref name or CR-tainted value is normalized), and `intent.ts` shares that resolver instead of
keeping its own copy. None of this reproduces the original failure: why `run.baseSha` held an
unparseable value is still unknown, so do not read a green run under a short path as evidence
it is fixed - the warning is what will identify it next time.

The levers that actually change a run's duration and token cost, in order:

1. **The model, per step.** Each adapter spawns its agent's CLI with no model flag, so the gate
   inherits whatever that CLI defaults to (Claude Code: your configured model). Set it globally
   with `agent_args_override.<agent>` - `["--model", "claude-sonnet-5"]` for claude/opencode,
   `["-m", ...]` for codex - or **per step** with `agent_step_args_override.<agent>.<step>`,
   which layers over it. Review is where the judgment is; test, document, lint, rebase, pr and
   intent are mechanical, so giving only those a smaller model cuts the run without touching
   review quality. A step absent from the map keeps the agent-wide args, and with neither key
   set `configForStep` returns the config object unchanged, so the unconfigured path is exactly
   the old one. `RESERVED_AGENT_ARGS` in `gate/config.ts` lists what a user may NOT override
   (the flags enigma manages); the model is not one of them.
   Mechanism: all five adapters read their extra args from `agentArgsOverride[agent]`, so
   `configForStep(cfg, step)` folds the step's args into a cloned config and no adapter needed
   changing. `manager.startRun` caches one backend per distinct arg set and closes them all
   with the run.
   **Rollout order matters**: `loadGlobal` THROWS on an unknown field (`config.ts`, the
   `GLOBAL_KNOWN_KEYS` check), so writing `agent_step_args_override` into
   `~/.enigma/gate/config.yaml` before the binary that knows it is installed breaks every gate
   command instantly. Install first, then write the config.
2. **Fix rounds.** `auto_fix.review` is 0 by default, so review pauses for approval. Every
   `axi respond --action fix` is another two passes. Batch every finding into ONE fix round.
   Note this is the PIPELINE's own fixing; who answers the resulting pause is `fix_policy`,
   below. WHICH findings can open a pause at all is `gateSeverity` (CLI key `gate-severity`,
   `.enigma.json`, default `warning`): `hasBlockingFindings` (pipeline/findings.ts) compares
   every finding against it and only a finding at or above the threshold sets `needsApproval`,
   on all four finding-driven steps (review, test, lint, document). This is a TIME knob, not a
   coverage one - a finding below the threshold is still found, still recorded on the step
   outcome and still reported; it just does not cost a round. The failure mode it was added
   for: a diff where each full re-review surfaces one more `info`, answered with `fix`,
   answered again - ten rounds and four hours of review on a run whose measured average is
   1.57 rounds. The threshold comes from `readConfigAt(sctx.repo.workingPath)`, the registered
   repo rather than the worktree, same as `gateCommitMessage`; config reads are uncached, so a
   change applies to the next step the running daemon evaluates. An unrecognized severity never
   blocks. Three things it deliberately does NOT govern, each a place a run can still stop:
   (a) `autoFixable` - the executor's unattended auto-fix costs no approval round, so test.ts
   keeps the fixed error-or-warning bar (`hasFixableSeverityFindings`) instead of following the
   threshold, otherwise raising it would silently drop coverage; (b) the infrastructure pauses
   in ciChecks.ts and rebase.ts and document.ts's unparsable-output fallback, which set
   `needsApproval` unconditionally because they report a broken run rather than a graded
   finding; (c) nothing else - the executor's second park path, an `ask-user` finding, DOES
   honor it through `hasBlockingAskUserFindingsJSON` (same file), which is what keeps a
   low-severity `ask-user` from re-opening the very loop the threshold closes. Tests:
   `tests/gate/severity-threshold.test.ts`.
3. **`ignore_patterns`** in the repo's `.enigma-gate.yaml`: review and document read the whole
   diff, so lockfiles, generated clients, migrations and snapshots are pure cost.
4. **Explicit `commands.test` / `commands.lint`.** Left empty, those steps spend an agent pass
   *detecting* the project's test and lint setup. Set, they become a shell exec plus an exit
   code. Note the trust boundary: the daemon reads `commands` and `agent` from the DEFAULT
   BRANCH, never the pushed SHA, so they only take effect once committed there.

## Config: two files, one validator

Global `~/.enigma/gate/config.yaml`, per-repo `.enigma-gate.yaml` merged over it
(`gate/config.ts: merge`). Both are parsed with `Bun.YAML` (`gate/yaml.ts`), so **nothing that
touches gate config works under a Node dev runtime** - `dashboard-gate.ts` gates every such
path behind `canValidateConfig()` and degrades instead of failing.

`loadGlobal` does NOT enumerate `agent` or `log_level`; it accepts any string and the daemon
only fails later, at run time. Any new writer must range-check those itself (see `ENUM_KEYS`).
`fix_policy` is the exception and deliberately so: it is range-checked IN `loadGlobal`, which
throws on anything else, because the failure mode of a typo there is the run silently deciding
not to ask the user - and every writer goes through that loader, so one check covers them all.

## Finding the agent in a sandbox (`ENIGMA_AGENT_<NAME>`)

`resolveAgent` probes claude, codex, opencode, rovodev, pi **by binary name on PATH**. A
harness that installs its agent into a private directory and launches it by absolute path
therefore got "no supported agent found in PATH" on a machine that was running one - the
workaround was to write a `claude` shim and put it on PATH.

`ENIGMA_AGENT_CLAUDE=/abs/path` (also `_CODEX`, `_OPENCODE`, `_ROVODEV`, `_PI`) feeds
`agentPathOverride`, applied in `loadGlobal` so it lands whether or not a config file exists
and wins over `agent_path_override` in the YAML. Two things follow from where it is read:

- **The daemon executes the pipeline**, so the daemon's environment is the one that counts.
  A container that sets it before the first `axi run` is fine (the CLI spawns the daemon and
  it inherits); an already-running daemon needs `enigma gate daemon stop` first.
- **A broken override is named, and fatal only when nothing else resolves.** An override is
  an explicit instruction, and silently skipping a typo'd one is what produced the original
  "no agent installed" on a machine with an agent - so `resolveAgent` collects every override
  that failed to resolve and, if the probe ends with no agent at all, fails with a message
  naming those paths and their variables instead of the generic "no supported agent found in
  PATH". It does NOT abort the probe: a stale `ENIGMA_AGENT_CLAUDE` in a shell profile must
  not break a run on a machine where codex or opencode would have been selected. `gate doctor`
  shows the same thing as an `✗` naming the path and the variable.

`gh` is NOT a system requirement. It is reached only by the push, pr and ci steps (see
`stepCLIAvailable` in `pipeline/steps/commonExec.ts`); `gate init` shells out to git only, so
`axi run --skip push,pr,ci` runs to completion in an image that has no forge CLI. `doctor`
lists it as optional and says which steps use it.

## Which account a run authenticates as (`src/gate/account-env.ts`)

There is one daemon per gate home and it outlives the session that spawned it, so its own
`CLAUDE_CONFIG_DIR` (and `CODEX_HOME`, opencode's XDG pair, `KIMI_CODE_HOME`) belongs to
whichever session ran `axi run` first. Agents used to inherit that: a run pushed from a
default-account session silently spent a managed account's quota, and nothing said so.

Now the pusher is authoritative. `__gate-notify` runs from the post-receive hook, which git
spawns with the pushing process's environment, so `captureAccountEnv()` there is the
session's account; `axi run`'s rerun fallback and `gate rerun` snapshot it the same way. The
snapshot rides `push_received`/`rerun` as `account_env` (every variable from `accountEnvKeys()`
in `accounts.ts`, `null` = unset in the pusher), is validated in `decodeAccountEnv` (only
account variables, absolute paths), and the manager pins it to the run's worktree before any
agent is built. `spawnConfigured` applies it to every child whose cwd is inside that
worktree - agents, agent servers and configured commands - removing a `null` variable so the
daemon's managed dir cannot leak into a default-account run. `releaseWorktree` unpins it.
`daemon.log` records `run account` with the resolved values per run.

Fail closed, both ends. The manager refuses a push or rerun without `account_env` (only an
older enigma, e.g. a stale post-receive hook, sends one), because the fallback is the daemon's
environment, i.e. possibly another account. An upgrade leaves the old binary's daemon serving,
so `health` advertises `account_env: true` and `ensureDaemon` replaces a daemon that lacks it -
unless that daemon has active runs, where replacing would cancel them: then it throws
`OutdatedDaemonError` naming the runs, and `__gate-notify` rethrows it instead of dialing the
old daemon anyway. The replacement refreshes every bare repo's hook to its own binary at
startup (`migrateGateConfigs`). Git passing the pusher's environment to `post-receive` was
checked on Windows, value set and unset.

`accountEnvKeys()` is not pinned to a fixed set - it is every key `TOOLS[*].envFor()` injects for a
managed dir (probed in `accounts.ts`), so a new one (e.g. the per-account Console store's
`ANTHROPIC_CONFIG_DIR`, see `multi-account.md`) appears in `account_env` the moment the CLI that
sends it knows about it, even against a daemon that is otherwise current and already advertises
`account_env: true`. That daemon rejects the unknown key with `account_env: unsupported variable
"<key>"` rather than refusing the whole snapshot, so replacing it would be wrong - the daemon
supports account_env, it is one key behind. `Client.callWithAccountEnv` (`gate/ipc/client.ts`)
catches that specific `RPCError`, drops the named variable with `withoutUnsupportedKey`
(`gate/account-env.ts`) and resends `push_received`/`rerun` without it, looping until the
daemon accepts or a different error surfaces. `encodeAccountEnv` only puts SET variables on the
wire, so an unset one an older daemon never heard of is never sent in the first place and cannot
trigger this at all.

## `fix_policy`: who answers a gate (an enigma extension)

Upstream's pipeline only knows "park and wait for a response"; WHO produces that response was
always the driving agent, guided by prose in the `/gate` command. Prose is skippable (this
repo's own thesis), and the user had no way to say "stop asking me about typos". So the global
config gained `fix_policy` - `ask` | `assisted` (default) | `auto` - and the DRIVE LOOP enforces
it, not the executor:

- The pipeline's semantics are untouched. `driveRun` already returned at the first gate without
  `--yes` and answered every gate with it; the policy just decides that per gate, through
  `canAutoResolve(policy, gate)` in `axiDrive.ts`.
- `assisted` is the only one that reads the findings: it hands the gate back when it carries an
  `ask-user` finding and answers it otherwise. So a review that only found mechanical nits is
  fixed and re-reviewed without a round trip through the user, and one carrying a judgment call
  still stops. Unparseable findings count as none - the same fallback `gateResolution` takes.
- `--yes` still wins for that run: an explicit flag is standing consent and outranks a setting.
- The gate object emitted to the agent carries `fix_policy` plus a `help` line saying what it
  means, because the agent's default instinct (authorize auto-fix, escalate ask-user) is exactly
  wrong under `ask`, where the user asked to see everything first.
- `canAutoResolve` is the COARSE half of `assisted`; the fine half is the agent's, and it is a
  bar, not a category. The dashboard sells `assisted` as "Fix, and ask about the rest", and the
  rest a user means is a genuine doubt - not permission to repair a defect the review just
  proved. So the `help` line, the `/gate` command and the memory kernel all state the same bar:
  escalate only when fixing it would contradict the request, undo a deliberate decision, change
  agreed behavior, or take a very large change. "Should I fix this?" is never escalated, because
  recommending a fix and then asking permission for it is the same question twice. Reported
  2026-08-06 by the user after two plain defects were relayed as questions. All four criteria
  travel together - the always-on kernel must never state a laxer bar than the skippable tiers,
  or the tier that always loads is the one that under-protects.
- `enigma verify` does NOT enforce that bar and is not meant to: `LEGITIMATE_STOP_RE` and
  `GATE_EXCUSE_RE` stand the stop-short block down on the bare `ask-user` token. Deliberate -
  an escalation that cleared the bar and one that should have been a `fix` read identically to
  a regex, and a false block lands on the turn that did everything right (verified-completion.md
  has the asymmetry). The bar lives in the tiers that can weigh a finding, not in the pattern.
- Same rule, one tier earlier: review's classification prompt (`steps/review.ts`) used to say
  "when in doubt, default to ask-user" and treated any user-visible finding as one, which is how
  a bug that DEFEATS the stated intent got marked `ask-user`. The test is now directional - would
  the fix contradict the author's intent, or carry it out - so a defect whose repair serves
  `--intent` is `auto-fix` and never parks the run.
- `readFixPolicy(p)` lives in `axiEnv.ts`, NOT `axiDrive.ts`: `axiQuery` needs it too and
  `axiDrive` already imports from `axiQuery`, so putting it there would close a cycle. It falls
  back to the default on any read failure - a config that will not parse must never be the
  reason the user stops being asked.

Note the gate reads one setting from the OTHER config (`.enigma.json`, not `.enigma-gate.yaml`):
`commitEmoji`. See the commit subjects section below.

## The review prompt (an enigma extension)

`buildReviewPrompt` in `steps/review.ts` is a pure function so its contract is testable without an
agent (`tests/gate/review-prompt.test.ts`). Beyond upstream it adds:

- A scope-drift pre-pass against the user intent: unrequested changes, and asks the diff leaves
  undone, are one `ask-user` finding each.
- Evidence per finding: the offending line quoted in `description`, ending "Confidence: high" or
  "Confidence: medium"; low-confidence findings are dropped, never padded.
- A clean result names the dimensions checked in `risk_rationale`.
- A copy/design lens, ONLY when `touchesUI(changedFiles)` (markup/style/component/site extensions,
  test files excluded, ignore patterns applied). A non-UI diff keeps upstream's "Do NOT report
  styling" line verbatim; a UI diff swaps it for "styling and copy only through the UI lens". The
  lens lists the tells from technical-writing-policy ("AI Tells") and frontend-design ("Template
  tells"); keep it in step when those catalogues change.

The wire contract did not move: evidence and confidence ride inside `description` and the checked
dimensions inside `risk_rationale`, so `reviewFindingsSchema` and `parseFindingsJSON` are unchanged
(the test pins both `required` lists). A new field would have to stay optional to keep older
findings parseable; none was needed.

## Waiting on the USER, and merging when they asked (an enigma extension)

Two things the pipeline could not say, and one it could not do.

**The run parks on a person and nothing said so.** After CI goes green the `ci` step keeps
polling until the PR is merged or closed (`CI_CHECKS_PASSED_MSG`, `steps/ci.ts`). The step stays
`running` the whole time, so every reader reported a busy pipeline: the status bar spun a blue
`ci` with a rising clock, `axi status` said `running`, and the agent told the user the gate was
"still working" while the gate was waiting for the user to click merge. The awaiting-agent
marker does not cover it - that one means a gate the DRIVING AGENT answers, and it clears when
the agent responds; nothing an agent does clears this one.

So runs carry a second marker, `blocked_reason` (`db/run.ts`, migration in `db/schema.ts`):

- A step declares it through `sctx.setBlocked(reason)` (`pipeline/types.ts`). The executor
  persists it AND emits `EventRunUpdated`, because the status bar reads a snapshot the daemon
  rewrites on non-log events only - a DB write alone would sit unseen until the next step
  transition, which for a step parked on a person can be hours away.
- The executor clears it whenever the step returns or throws, so no finished run can be left
  claiming it needs you. `recoverStaleRuns` clears it too, for the crash path.
- `ci.ts` sets `"merge the PR"` from what each poll observed (green checks on an open PR) and
  clears it on anything else - failures, re-running checks, an unreadable PR. It is derived per
  poll rather than latched, so a PR that goes red again stops claiming to be waiting on you.
- Readers: the bar renders `needs you: merge the PR` in yellow and holds a STEADY marker instead
  of the spinner (a step parked on a person must not animate like one that is working);
  `axi status` and the drive result carry `blocked_on_user`; the `checks-passed` help line now
  tells the agent to report the wait rather than the run.

**The user says "merge it" and the agent had no way to.** The guidance was a flat "never merge
the PR yourself", so an agent told to merge either disobeyed it or reached for raw `gh`. Now
there is `enigma gate axi merge` (`cli/axiMerge.ts`), and `--merge` on `axi run` and on
`axi respond` for the same thing asked up front. It is on BOTH drive entry points on purpose:
"merge it" is an instruction about the run, not about the one invocation that carried the flag,
and under the default `assisted` policy the drive that actually reaches CI-green is usually a
`respond`, not the `run` that started it - hence the shared `finishDrive` in `cli/axiDrive.ts`. The default is unchanged - the gate opens a PR and leaves it for the user - and
the kernel/`/gate`/`verify` texts all say the same thing: merge only when the user asked.

- The gate database is GLOBAL (`~/.enigma`), so `axi merge --run <id>` refuses an id whose
  `repo_id` is not the current repo's. The run supplies the PR number but the provider slug
  comes from the current repo's remote, so without that check `gh pr merge <N>` would land
  PR #N of the wrong repository - and no flag undoes a merge. Read-only `axi status --run`
  stays lax on purpose; only the irreversible surface refuses.
- The merge goes through the scm layer, not a shelled-out `gh`: `Host.mergePR` is implemented by
  all three providers (`gh pr merge --<method>`, `glab mr merge --yes`, Bitbucket's
  `POST /merge`). Bitbucket has no rebase strategy, so it refuses `rebase` rather than silently
  substituting `fast_forward`.
- `buildHost` was split so a caller with no StepContext can build one: `buildHostFor(target)`
  takes just workdir/env/urls (`HostTarget`), and `stepCmd`/`stepCLIAvailable` widened from
  `StepContext` to `CmdEnv`. That is why merging on request does not reimplement provider
  detection, repo-slug resolution or Bitbucket credential loading.
- The bar for merging is the PROVIDER's view of the PR, not the run's logs: failing or still
  running checks refuse the merge unless `--force`, and a closed PR or a known conflict refuses
  it either way (no flag makes those true). Default method is squash - a gate PR carries the
  original commits plus every fix round the pipeline pushed.
- After the merge the CLI just waits: the `ci` step sees `PR_STATE_MERGED` and closes the run.
  Nothing tells the daemon to stop; the pipeline ends exactly where it would have ended had a
  human clicked merge.

**A merge sat unnoticed for up to two minutes.** The full poll ramps to 120s, so a user who
merged in the browser kept seeing `needs you: merge the PR` long after doing it. While the run
is blocked on the merge, the sleep between full polls is now `watchPRSettle` (`steps/ci.ts`):
it re-reads ONLY the PR's state every 5s (`MERGE_WATCH_INTERVAL_CONDITIONAL`) and ends the step
the moment it reads merged or closed. That is cheap only because GitHub's `getPRState` is a
conditional REST read (`gh api --include` with the last ETag as `If-None-Match`): an unchanged
PR answers 304, which does not count against the rate limit - measured, `X-RateLimit-Used`
stays put on the 304 and moves on the next 200. `gh` exits non-zero on a 304, so the status line
in the included headers decides, never the exit code. Providers without that
(`capabilities().conditionalPRState` false: GitLab, Bitbucket - whose 1000 requests/hour would
not absorb several parked runs at 5s) are re-read every 30s. Worst case from merge to a cleared
bar is now one watch step plus one status-bar refresh (statusline.md), instead of two minutes.
The REST API reports a merged PR as `state: "closed"` with `merged: true`; reading only `state`
would end the run as CLOSED.

## Waiting on a run: background, never a status loop

`axi run` and `axi respond` block until the next decision point, which on a real run is tens of
minutes. Driven in the foreground, the agent's thread is held for all of it and the user cannot
talk to the session. The /gate doc used to say "check progress with `axi status` from a separate
call", and agents read that as a cue to write `for i in $(seq 1 55); do ... axi status ...; sleep
10; done` - the same lock, now self-inflicted, and it only re-reads what the run will report on
exit anyway. Observed: 8m45s blocked on one such loop.

The rule now reaches the agent on every channel that leads into a wait: the /gate doc (start them
as a background command, `run_in_background` on Claude Code), the kernel's gate block, the
`enigma verify` message that orders a run, and the `axi` output itself - `axi status` and the home
view print `runningHelp()` while a run is in progress, and a waiting-on-the-user hint instead when
`blocked_on_user` is set, since "wait for it" would be wrong there.

## Commit subjects (`pipeline/steps/commitMessage.ts`)

A run commits into the same history the user's agent does, so its subjects honor the same
`commitEmoji` setting git-policy gives the agent: `<emoji> enigma(<step>): <summary>`, or the
bare `enigma(<step>): <summary>` when the user turned emojis off. The `enigma(<step>)` type is
kept from upstream so a pipeline commit stays recognizable, and the step is what the emoji is
picked from (review -> the `fix` emoji, document -> `docs`, lint -> `style`, and so on).

Every commit site goes through `gateCommitMessage`: the agent-fix rounds all commit through
the single exported `commitAgentFixes` in `commonFix.ts` (document.ts and lint.ts import it
rather than keeping their own copies), AND the two that used to be hardcoded strings,
`push.ts` ("apply agent fixes") and `ciFix.ts` ("apply CI fixes"). A new commit site must call
it too, or the setting silently stops holding for that step.

PR text is the exception: it stays emoji-free, title and body. `pr.ts` runs a candidate title
through `stripSubjectEmoji` before `tightenTitle`, since a leading emoji makes the
conventional-commit regex miss and would otherwise yield `chore: <emoji> fix(...): ...`; a title
that was only an emoji strips to empty and drops to `fallbackPRContent` rather than reaching
`gh pr create --title ""`. The body is covered at the source: the `git log --oneline` range is
passed through `stripCommitLogEmoji` the moment it is read, so neither the fallback
"## What Changed" section nor the commit history handed to the PR-content agent carries one.

The setting is read from `sctx.repo.workingPath`, not `sctx.workDir`: the worktree only carries
a `.enigma.json` that is committed, while the user's own may be untracked in the repo itself.

## The dashboard bridge (`dashboard-gate.ts`)

Two halves with independent availability: the config half is plain filesystem work, the run
half needs `bun:sqlite` and is imported dynamically.

- **Structured settings.** The form edits ONE dotted key per request *in place* - the config
  ships with more explanatory comments than settings, and regenerating it from parsed values
  would erase the only documentation most people read. `agent_args_override` is the exception:
  it is a nested list with no hand-written comments, so it is regenerated wholesale (preserving
  every other flag and every other agent). Every write, structured or raw, ends at
  `saveGateConfig`, which stages a temp file, parses it with the daemon's own loader, and only
  then renames it into place.
- **Liveness.** The daemon PID file is JSON (`{"pid":...,"started_at":...}`), not a bare
  integer - read it with `readDaemonPIDFile` from `gate/daemon/recover.ts`, never `parseInt`.
- **Live runs.** A step's `duration_ms` is only written when a round ENDS, so a step that is
  `running` or `fixing` would otherwise show a frozen number for its whole life. The view sends
  `started_at` plus a `serverNow` stamp and the browser ticks the active step against that,
  polling every 3s while a run is in flight and 20s when idle. Polling stops when the tab is
  hidden or the view is left, and a poll refresh repaints only the run strip - never an editor,
  or it would overwrite what is being typed.
- **What a run is DOING**, not just which step it is on. A run carries `activity` = the step in
  flight plus the tail of `<gate home>/logs/<run-id>/<step>.log`, which is the only place the
  pipeline says what it is actually working on. Computed ONLY for a live run (`LIVE_RUN_STATUS`),
  so a page listing twelve finished runs reads no log files at all; the tail is capped at 8 lines
  of 300 chars. The 1s tick repaints the elapsed counters only (`.gate-steps` and `.gate-act-h`),
  never the log block - replacing it every second would drop a text selection and reset its
  scroll.
- **Stopping a run.** `abortGateRun(runId)` is `axi abort --run <id>` without the CLI: a run
  lives in the DAEMON's memory, so this is an IPC `cancelRun` over `Paths.socket()`, and a dead
  daemon means there is nothing in flight. Idempotent on purpose - by the time a click lands the
  run may have finished, so "no active run" reports success, not an error. The button only
  renders on a run the payload marked `live`, and it confirms first (naming the branch, not the
  run id) because a stopped pipeline cannot be resumed.

## The run ledger (`src/gate-ledger.ts` + `daemon/ledger.ts`)

- WHY: the reported failure was agents SKIPPING the gate while it was on - either handing it
  back ("the gate has not run, tell me if you want me to launch it") or ending the turn
  silently with commits nothing reviewed. The memory kernel already said to drive it, which is
  this repo's own thesis again: rules persuade, gates enforce. So the completion gate
  (`verify.ts`) now checks it, and to check it, it has to know whether any run ever saw those
  commits.
- MECHANISM: same Bun/Node split that forced the status-line snapshot - the turn-end hook runs
  on the Node launcher and cannot open `bun:sqlite`. `daemon/ledger.ts` writes
  `<gate home>/last-runs.json` (repo path -> branch, head, status, `updatedAt`) from the same
  `broadcast` that refreshes the snapshot; `gate-ledger.ts` is the Node-safe half both sides
  share, so the filename and shape have ONE definition: `Paths.runLedgerFile()` delegates to it
  and is what the writer PASSES (the record/read functions take the file, not a home to
  re-derive it from), so nothing under a resolved gate home names `last-runs.json` twice.
  Unlike the snapshot it must OUTLIVE the run: a gate that finished an hour ago is exactly
  what makes the next completion claim legitimate.
- Every state change is recorded, in-flight runs included. A turn that ends while the pipeline
  is parked awaiting the driving agent did NOT skip the gate, and blocking it would be a false
  block - the one thing that gets a gate switched off.
- The STATUS is read, though, and `failed`/`cancelled` vouch for nothing (`validatingRun`).
  `broadcast` records the `EventRunCompleted` the executor emits for a run it failed or
  aborted too, so without that rule `axi run` followed by `axi abort` left a fresh entry that
  stood both checks down permanently - the enforcement cleared by the two commands that do the
  least work. The catch is that an abort must not erase the run that DID clear the work, so a
  record carries the run it displaced as `prior` (flattened to one generation) and a `runId`,
  which is what keeps a run's own `pending`/`running` stamps from vouching for it after it dies.
- The `branch` a record carries is READ, not decoration: the pipeline reviews, fixes and pushes
  one branch, so `verify.ts` only lets a run vouch for the branch it ran on. Without that a run
  on `feature` stood the check down over commits sitting on `main` that nothing ever looked at.
- Still a derived cache: deleting it costs one extra gate run, not correctness. A repository
  with no entry reads as "never validated here", which is the honest answer.

## Gotchas

- A RUN ON THE DEFAULT BRANCH WHOSE HEAD IS ALREADY PUSHED VALIDATES NOTHING AND STILL REPORTS
  `outcome: passed`. The signature is unmistakable once you know it: `intent` and `rebase`
  complete, every other step is `skipped`, and `findings: none`. It is not right-sizing
  (`profile.ts` returns `skip: []` for an empty path list and never touches `review`/`push`),
  not a broken base, and not a broken install - `gate doctor` reports green throughout. The
  mechanism is one line: `updateHeadSHA` (`steps/rebase.ts:489`) diffs the branch base against
  HEAD and, when that diff is empty, logs `empty diff after rebase, skipping remaining steps`
  and returns `newStepOutcome({ skipRemaining: true })` (`rebase.ts:512`, the ONLY place in the
  gate that ever sets it); `executor.ts:178-189` then marks every remaining step `skipped` and
  breaks. The check is right for what it was written for - a branch already merged has nothing
  left to review - and on the default branch that condition is STRUCTURAL rather than
  informative: the work is already in `main`, so the diff is always empty and the pipeline
  always short-circuits. Observed three times in one session on `main`, including a run that
  reported `passed` over `d292f337` while that same commit's CI was failing on
  `check:hooks`. So driving the gate AFTER pushing to the default branch buys nothing, and
  `axi run` exposes no base or range flag to aim it at an already-pushed commit: run it on a
  working branch before the merge, where the diff is real. Anything else is a green stamp
  nobody earned.
- Windows: worktree teardown routinely logs `git worktree remove failed, falling back to
  recursive delete`. The fallback removes the directory, but it is NOT cosmetic: the bare repo
  keeps an administrative entry for a worktree deleted that way, which git then reports forever
  as `prunable gitdir file points to non-existent location` (6 such entries across 5 bare repos
  were measured). `worktreePrune` runs after every removal, in both teardown paths, for that
  reason.
- A RUN'S DISPOSABLE PATH IS A LEAK SURFACE, because it is unique per run and never revisited.
  Three things accumulated one directory per run: (1) `worktrees/<repo id>/` itself, which
  `removeOrphanedWorktrees` did try to delete - with `removeQuietly`, which is `unlinkSync` and
  cannot remove a directory, so it threw EPERM into a silent catch and 17 empty directories
  survived every daemon restart for two months; (2) the prunable entries above; (3) whatever the
  agent keyed on its working directory inside the machine's temp dir - Claude Code writes a
  per-cwd scratchpad under `%LOCALAPPDATA%\Temp\claude\<cwd with every separator turned into
  `-`>` (the dots of a dotted path segment included, so `.enigma` becomes `-enigma`), and 316 of
  them totalling 52 MB were left behind. That path is undocumented and unstable, so enigma does
  not derive it: `startRun` provisions `paths.agentTmpDir(repoID, runID)` and `gitSafeEnv` points
  the child's `TMPDIR`/`TEMP`/`TMP` at it, which works for all six backends without knowing where
  any of them puts its state. The redirect is conditional on the directory existing - a `TEMP`
  aimed at nothing breaks every tool that writes a temp file, a worse failure than the leak.
  `tests/gate/worktree-teardown.test.ts` covers all three.
- The temp redirect reads the layout the daemon PINNED (`setAgentTmpPaths(p)`, next to
  `setServerPIDsDir`), never `Paths.resolve()` at spawn time. The daemon chooses its root and
  only then applies the login shell's environment, which can define `ENIGMA_GATE_HOME` where the
  process had none, so resolving per spawn would hand the child a directory under a root this
  daemon never provisions and never reclaims - the leak back, silently. Same reason teardown uses
  the injected `this.paths`.
- Teardown deletes the worktree directory itself when `git worktree remove` fails, matching the
  startup path, but only for a path `agentTmpDirForWorktree` maps to a run - that is the one
  check proving it is exactly `worktrees/<repo id>/<run id>` and therefore inside the gate home.
- `spawnDetachedDaemon` re-execs `process.argv[1]` under node/bun and takes no subcommand under
  the compiled binary. Testing `startDaemon` by importing it from a scratch script therefore
  re-runs that script, not the daemon - verify daemon start/stop through the real binary
  (`enigma gate daemon start` with an isolated `ENIGMA_GATE_HOME`).
- THE TEST STEP HAS A SECOND PHASE and it can fail a run whose tests all passed. `commands.test`
  runs first and its exit code is not the end: whenever user intent was extracted (any `--intent`
  run), `useEvidenceAgent` is also true, and an agent is asked to explore the repository and
  produce end-user evidence. Four consecutive runs on `verify.ts` died there with
  `Autocompact is thrashing ... claude exited: exit status 1` while `npm run verify` passed inside
  the same step every time - so `outcome: failed, error: step test failed` can mean the evidence
  agent ran out of context, not that anything is broken. Read the step log before believing the
  outcome. A contributing term was measured and fixed (`tests/verify.test.ts` wrote 57 KB of the
  hook's own stderr, three quarters of the package's test output, and an agent running the suite
  pays for all of it), and it was not sufficient on its own. The step ends up unreachable for a
  change this size: review and its fix rounds land, `document` onward never run, and nothing is
  pushed.
- THE DOCUMENT STEP DIES THE SAME WAY, and the trigger is not the test suite's output. A
  policy-skill change (markdown only, no executable code) took it down with the identical
  `Autocompact is thrashing` after the agent had already reported its conclusion ("no
  documentation gap"), because `packages/enigma-cli/assets/skills/frontend-policy/SKILL.md` alone
  is ~84 KB and any agent that reads the changed files whole pays for it. Treat the thrash as a
  property of the files in the diff rather than of one step: `--skip test,document` is the way
  past it, and the skip belongs in the reported outcome because neither test evidence nor a docs
  check was gathered.
- THE RUN IS NOW RIGHT-SIZED TO ITS DIFF (`pipeline/profile.ts`, applied in `startRunLocked` via `rightSizeSkips`), which is the automatic form of the `--skip test,document` conclusion above. Reported symptom: "a un agente le pedi agregar una cosa a un slash command y solo para eso ha ejecutado el gate que tarda horas". THE AXIS IS FILE CLASS, NEVER SIZE. Size is the dangerous one - a three-line change to an auth check deserves every step - while "this diff contains no executable file" is a FACT about the diff, not a judgement about the work, and it makes two steps structurally unable to say anything: `test` has nothing new to exercise, and `document` is being asked whether a documentation change needs documenting. Those two are skipped and nothing else is: `review` still runs on a prose-only change because prose can be wrong, and push/pr/ci are how the work ships. UNKNOWN COUNTS AS CODE - a file with no extension, a Dockerfile, a language not in the list - so the profiler over-runs rather than under-runs, and an unreadable diff runs the whole pipeline. An explicit `--skip` still wins: `rightSizeSkips` only ever ADDS to what the caller asked for. Covered by `tests/gate/change-profile.test.ts`, which checks the conservative direction of every classification as well as the useful one.
- A FAILED RUN STRANDS ITS FIX COMMITS RATHER THAN LOSING THEM. Each `--action fix` round commits
  into the run's isolated clone at `<gate home>/repos/<repo id>.git`, on the run's own branch
  (`commitAgentFixes` ends the round with `git update-ref refs/heads/<run branch>`), and only the
  `push` step brings them back - so a run that dies at `test` or `document` leaves the working
  repo untouched with no reflog trace, and `axi status` reports a `head` git cannot resolve.
  Recover them instead of redoing the work by hand: `enigma gate init` already wired that clone
  into the working repo as the `gate` remote, so `git fetch gate <run branch>:refs/gate/roundN`
  from the working repo is the whole retrieval - read the diff, then fast-forward. Only when that
  remote was removed or the working directory moved do you have to locate the clone yourself
  (`for r in <gate home>/repos/*.git; do git --git-dir="$r" cat-file -t <sha> && echo "$r"; done`)
  and fetch `<run branch>` from the path it prints. Four rounds of review fixes were recovered
  this way across three failed runs of one change.
- A LEASE TAKEN FROM THE REMOTE'S TIP AT PUSH TIME PROTECTS NOTHING, because it accepts
  whatever the remote holds the instant it is read - including a commit that landed on the
  default branch WHILE the run was in flight. Measured case: a bot's `chore: refresh dashboard
  preview` commit, pushed to `main` mid-run, was silently replaced by the run's
  `--force-with-lease`. `push.ts`'s `inspectRemoteTip` now fetches the push target's current
  tip into a run-scoped ref (`refs/enigma/push-bases/<run id>`, removed after the push) before
  deciding anything, and the default branch is never force-pushed: when that tip is ahead of
  the run's HEAD, the step rebases the run's commits onto it and pushes the result as a plain
  fast-forward; a replay that does not apply cleanly stops the step instead of choosing a side.
  A working branch the run itself rewrote still force-pushes, but leased on the tip just
  fetched, not on a stale `ls-remote` read. Covered by `tests/gate/push-safety.test.ts`.
- THAT LEASE STILL ERASED A TEAMMATE ON A SHARED BRANCH. "Working branch" was any branch that
  is not the default, so `develop` took the force path, and a commit a teammate pushed there
  mid-run vanished. Before forcing, `foreignCommitsLost` now lists the tip's commits with no
  patch-equivalent in HEAD (so a rebase of the user's own commit is not a loss) whose author
  email differs from the user's `user.email`; any such commit stops
  the step, naming each one. Same rule as the agent-side push guard (`push-guard.ts`,
  rules-are-persuasion.md), sharing its `foreignCommitsDropped` (now `rev-list` + `cherry` +
  log + author filter, via `droppedCommits`, so an empty or merge commit of a teammate's counts
  as lost too) and `lostCommitLines`.
- CI-FIX ROUND PUSHES WERE NEVER COVERED BY EITHER FIX ABOVE. `ciFix.ts`'s `pushUpdatedHeadSHA`
  force-pushed its own branch straight off the `ls-remote` tip, no lease and no foreign-commit
  check - the exact gap the two bullets above closed for `push.ts`. It now calls `push.ts`'s
  exported `safeForce` (same `inspectRemoteTip` lease plus `foreignCommitsLost`/`foreignLossError`)
  and pushes with the SHA and force flag it returns, so a CI-fix round refuses on the same terms
  as the initial push instead of forcing blind.

## Agent steps have an idle watchdog

A step agent (claude, codex, pi) that produces no output on stdout or stderr for 45 minutes is stopped as hung (`watchIdle` in `agent/proc.ts`, wired through `spawnConfigured`'s `idleTimeoutMs`), and the step fails with "no output for 45 min, stopped as hung" instead of a bare signal. Before this, no agent step had any time bound: a `claude -p` test step was observed silent for ten hours, holding its run, its worktree and the status bar the whole time. 45 minutes is well past the ten-minute cap the agents put on a single shell command, so real work always emits something first. `ENIGMA_GATE_AGENT_IDLE_MS` overrides it.

## Merge commits carry the emoji and never the AI (an enigma extension)

**The emoji was missing on every merge commit.** A repository that squashes with the PR title (GitHub's `COMMIT_OR_PR_TITLE`, the default) makes the PR title the merge commit's subject, and the pr step stripped the emoji from the title on purpose (plain-text PR text). So every commit on the branch had it and the one that landed on main did not, whether merged by `axi merge` or the GitHub button. The title is still DRAFTED plain - `tightenTitle` reads a leading emoji as a missing type - and `withTypeEmoji` (`conventional.ts`, git-policy's map) puts the type's emoji back on the finished title when `commitEmoji` is on. git-policy now names the PR title as part of the one emoji exception; PR bodies stay plain.

**A merge credited Claude as co-author with attribution off.** Measured on a real PR: a subagent typed `Co-Authored-By: Claude <noreply@anthropic.com>` into its own `git commit -m`, and GitHub's squash (`COMMIT_MESSAGES`) collected that trailer from the branch commits into the merge. The hook that stops it at the source is `attribution-guard.ts` (see verified-completion.md). The gate's own merge also closes it: with attribution off, `axi merge` passes `MergeOptions.stripAttribution`, and GitHub's `mergePR` writes the message itself - `<PR title> (#N)` plus every commit message with the AI lines removed, the body over stdin (`--body-file -`). GitLab and Bitbucket ignore the option rather than guess at flags that were not verified.

## Nothing the gate publishes carries the operator's home path

A gate PR listed each local test-evidence file by absolute path (`C:\Users\<name>\AppData\Local\Temp\enigma-gate-evidence\<run>\shot.png`), which put the operator's OS, account name and temp layout on a public page while giving the reader nothing they could open. Two layers now: `renderLocalArtifactReference` (`prsummary.ts`) names the file only, and `redactOperatorHome` (guardrails.ts, the same matcher as the `sec-operator-env-leak` rule, all three spellings of the home) runs last over the PR title and body, the gate's commit summaries (`gateCommitMessage`) and the squash message `axi merge` writes (GitHub: whenever the redaction or the attribution strip changes anything, whatever the attribution setting). Agent-written messages are covered by the attribution guard hook (verified-completion.md), which refuses a `git commit` / `gh pr` message that contains the home path - reading the message only (cut at the next `;`, `&&`, `|` or line break outside quotes and PowerShell here-strings), never the `cd <home>/repo &&` in front of it or the path of a message file. The hook is installed whatever the attribution setting.

Private terms go through the same two layers. A gate fixer once titled its own fix after the private term it had just removed, and the PR body repeated the value and the motive. Every call site above now calls `redactPublished` (guardrails.ts), which runs `redactOperatorHome` and then `redactPrivateTerms` (private-terms.ts: each term becomes the neutral word "example", URLs kept; never a "[redacted]" marker, which points a reader at what it hides). The attribution guard hook refuses a commit or PR message carrying a private term without echoing it, and the `sec-private-term` finding tells the fixing agent to keep its commit and PR text neutral.
- A BUSY DAEMON READ AS OUTDATED (2026-12-14). `ensureDaemon` asked for health twice (`isDaemonRunning`, then `daemonHonorsAccounts`) and any failure of the second read as "predates per-run accounts"; a current 1.90.4 daemon at 77% CPU with 14 runs answered the first, timed out on the second, and every new run and respond was refused with OutdatedDaemonError, telling agents to restart a shared daemon, which cancels its runs. One health call now decides both (`daemonHealth`); covered in tests/gate/daemon-account-upgrade.test.ts.
- ONE DAEMON RECOVERS (2026-12-14). Startup recovery (`recoverStaleRuns` + `removeOrphanedWorktrees`) ran BEFORE the socket was bound, so a second daemon - started while the first was still recovering, when the CLI saw no socket - failed the first one's active runs, deleted their worktrees (a live run then failed with "not a git repository"), overwrote daemon.pid, and only then died on EADDRINUSE. The daemon now takes `daemon.pid.lock` (exclusive create, pid + start time) before recovery and exits untouched when a live daemon holds it; a stale lock is taken over, an unverifiable holder is left alone. The CLI's start wait keeps waiting when its child left because another daemon holds the lock. Tests: tests/gate/daemon-lock.test.ts.

## The database reads that repeat need an index

`axi run` asks the daemon for the active run every 250 ms (`drivePollInterval`), and `runInfoFor`
answers by reading the run's steps and, twice per step, its rounds. Any new query on that path
gets an index in `indexSQL` (`db/schema.ts`) and a line in the plan test (`tests/gate/db.test.ts`):
without them the cost grows with the whole history, not with the run. Diagnosis in
`docs/bugs/gate-daemon-rereads-its-history.md`.
