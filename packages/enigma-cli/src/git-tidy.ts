/**
 * Tidying up after a finished branch.
 *
 * An agent or a gate run creates a working branch, the work lands in the default
 * branch, and the checkout is left sitting on a branch nobody will touch again -
 * with the branch still on the remote. This puts the checkout back on the default
 * branch and removes the dead branch locally and on the remote.
 *
 * THE ENTIRE DESIGN IS THE REFUSALS. Deleting a branch that still holds work is
 * unrecoverable in practice, so nothing here runs on a guess: a branch is only
 * touched when the default branch DEMONSTRABLY contains everything it has, proved by
 * content rather than by ancestry (a squash or rebase merge rewrites the commits, so
 * `--merged` alone answers "no" to branches that are perfectly merged, and no check
 * that trusts commit identity can be the only one). Every other case - unmerged
 * commits, uncommitted or stashed work, a remote tip we could not read, a branch
 * checked out somewhere else, a protected name - is REPORTED and left alone.
 *
 * And even the branches it does delete are recoverable: the tip SHA is written to an
 * undo ledger and printed with the command that restores it, before anything is
 * removed. `git reflog` keeps the same commit reachable for its expiry window, so a
 * deletion made here is always reversible with information the caller was handed.
 */

import * as git from "./gate/git";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { enigmaHome, spawnSelfDetached } from "./util";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

/** Branch names never deleted, whatever the containment check says. */
const PROTECTED = new Set(["main", "master", "develop", "development", "trunk", "release", "stable", "HEAD"]);

/**
 * How long the undo ledger keeps a deletion: git's own reflog window, past which `gc` may
 * collect the commits anyway. A count was the bound before, and one large cleanup (183
 * branches in one repository) filled all 200 slots and evicted every other repository's
 * restore points. The count stays only as a hard ceiling on the file.
 */
const LEDGER_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const LEDGER_LIMIT = 20_000;

export type SkipReason =
    | "protected-name"
    | "default-branch"
    | "not-contained"
    | "checked-out-elsewhere"
    | "remote-ahead"
    | "remote-unverifiable"
    | "dirty-worktree"
    | "has-stash";

/** One branch and what tidying decided about it. */
export interface BranchVerdict {
    branch: string;
    /** Tip commit, recorded so a deletion can be undone. */
    sha: string;
    /** True when every safety check passed and the branch may be removed. */
    tidyable: boolean;
    /** Why it was left alone. Absent when `tidyable`. */
    reason?: SkipReason;
    /** Human sentence for the report, always set. */
    detail: string;
    /** True when the branch also exists on the remote and that copy is contained too. */
    remote: boolean;
    /** The remote copy's tip that was proved, so its delete is leased to exactly that commit. */
    remoteSha?: string;
    /** Proved landed by a merged PR rather than by content; the delete re-proves it the same way. */
    viaPR?: boolean;
}

export interface TidyPlan {
    /** Default branch the checkout is returned to. */
    defaultBranch: string;
    /**
     * The ref work is proved merged into: the remote's copy of the default branch when it
     * resolves, else the local one. Absent on a blocked plan.
     */
    baseRef?: string;
    /** Branch the checkout is on right now ("" when detached). */
    currentBranch: string;
    /** Every local branch with its verdict, tidyable ones first. */
    verdicts: BranchVerdict[];
    /**
     * Set when the whole repository is off limits - no default branch, so nothing can be
     * proved merged against anything. Nothing is touched while this is set. A dirty working
     * tree is NOT one of these: it refuses the checked-out branch and only that one.
     */
    blocked?: string;
}

export interface TidyResult {
    plan: TidyPlan;
    /** Branches deleted locally. */
    deleted: string[];
    /** Branches deleted on the remote. */
    deletedRemote: string[];
    /** True when the checkout was moved back to the default branch. */
    switched: boolean;
    /** Failures that did not stop the rest (a remote that refused the delete). */
    problems: string[];
    /** Idle worktrees removed (or, on a dry run, that would be) so their branches could go. */
    worktrees: string[];
    /** Branches that existed only on the remote and were deleted there (or would be), with their tips. */
    remoteOnly: Array<{ branch: string; sha: string; }>;
    /** Stale remote-tracking refs pruned (branches already deleted on their remote). */
    pruned: number;
    /** Things kept for a reason that is not a failure, for the report. */
    notes: string[];
    /** Merged branches removed from the gate's own mirror (or, on a dry run, that would be), with their tips. */
    mirror: Array<{ branch: string; sha: string; bare: string; }>;
    /** Tracking refs of remotes that no longer exist, removed (or that would be), with their tips. */
    orphanRefs: Array<{ ref: string; sha: string; }>;
}

/**
 * Path of the undo ledger, resolved lazily per call so a test can move the home.
 *
 * Through `enigmaHome()` rather than the os helper: bun on Linux resolves that one from
 * the OS account and ignores a reassigned `$HOME`, so the ledger went to the runner's
 * real home while the test had blocked a path under its temp one - the write succeeded,
 * the branch was deleted, and the single test asserting that an unwritable ledger STOPS a
 * deletion passed on Windows and failed on CI. Every other `~/.enigma` path resolves the
 * same way for the same reason (util.ts).
 */
function ledgerPath(): string {
    return join(enigmaHome(), ".enigma", "deleted-branches.json");
}

interface LedgerEntry {
    at: string;
    repo: string;
    branch: string;
    sha: string;
    remote: boolean;
}

/** Read the undo ledger; a missing or corrupt file reads as empty, never throws. */
export function readLedger(): LedgerEntry[] {
    try {
        const raw = JSON.parse(readFileSync(ledgerPath(), "utf8"));
        return Array.isArray(raw) ? (raw as LedgerEntry[]) : [];
    } catch { return []; }
}

/**
 * Record a deletion BEFORE it happens. A write failure is fatal to the deletion, not
 * merely logged: the ledger is what makes the removal reversible, so a branch is
 * never deleted while it cannot be written down.
 */
function recordDeletion(repo: string, entry: Omit<LedgerEntry, "at" | "repo">): void {
    const now = Date.now();
    const kept = readLedger().filter((e) => !(now - Date.parse(e.at) > LEDGER_KEEP_MS));
    const next = [{ at: new Date(now).toISOString(), repo, ...entry }, ...kept].slice(0, LEDGER_LIMIT);
    mkdirSync(join(enigmaHome(), ".enigma"), { recursive: true });
    writeFileSync(ledgerPath(), `${JSON.stringify(next, null, 2)}\n`);
}

/** Local branch names, in `git for-each-ref` order. */
async function localBranches(dir: string): Promise<string[]> {
    const out = await git.run(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * How long a worktree must sit untouched before it counts as abandoned. Agents create a
 * worktree per task (Claude Code's `.claude/worktrees`, a session scratchpad, the gate) and
 * rarely remove it, and a worktree that still exists pins its branch as "checked out
 * elsewhere" - measured in one repository, 34 of 41 branches were held that way. Six hours
 * is far past any single agent turn, so a worktree a live session is using is never one.
 */
const WORKTREE_IDLE_MS = 6 * 60 * 60 * 1000;

interface WorktreeEntry { path: string; head: string; branch: string; locked: boolean; }

/** Every worktree but the main one, parsed from `git worktree list --porcelain`. */
async function linkedWorktrees(dir: string): Promise<WorktreeEntry[]> {
    const out = await git.run(dir, ["worktree", "list", "--porcelain"]).catch(() => "");
    const entries: WorktreeEntry[] = [];
    for (const block of out.split(/\r?\n\r?\n/)) {
        const lines = block.split(/\r?\n/).map((l) => l.trim());
        const path = lines.find((l) => l.startsWith("worktree "))?.slice(9) ?? "";
        if (!path) continue;
        entries.push({
            path,
            head: lines.find((l) => l.startsWith("HEAD "))?.slice(5) ?? "",
            branch: (lines.find((l) => l.startsWith("branch "))?.slice(7) ?? "").replace(/^refs\/heads\//, ""),
            locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
        });
    }
    return entries.slice(1); // the first entry is the main working tree
}

/** Newest modification time across a worktree's directory and its git metadata, in ms. */
async function lastTouched(path: string): Promise<number> {
    const gitDir = await git.run(path, ["rev-parse", "--absolute-git-dir"]).catch(() => "");
    let newest = 0;
    for (const file of [path, join(gitDir, "HEAD"), join(gitDir, "index"), join(gitDir, "logs", "HEAD")]) {
        try { newest = Math.max(newest, statSync(file).mtimeMs); } catch { /* absent: not evidence either way */ }
    }
    return newest;
}

/**
 * Linked worktrees that are safe to remove: not locked, not the gate's own (it tears those
 * down itself), present on disk, clean (untracked files count as work), untouched for
 * WORKTREE_IDLE_MS, and holding nothing `base` lacks - contained in it, or landed by a merged PR
 * (`landedByPR`). Containment alone kept every squash-merged one forever: measured in one
 * repository, 263 worktrees pinned 263 of its 333 branches, 203 of them with a merged PR.
 * Removing one loses no line of work by construction, and `git worktree remove` without --force
 * re-checks the clean half itself.
 */
export async function idleWorktrees(dir: string, base: string, defaultBranch: string, remote = "", prs: PRHeads | null = null, now = Date.now()): Promise<WorktreeEntry[]> {
    const slashes = (p: string): string => p.split("\\").join("/").toLowerCase();
    const gateRoot = slashes(join(enigmaHome(), ".enigma", "gate"));
    const idle: WorktreeEntry[] = [];
    for (const wt of await linkedWorktrees(dir)) {
        if (wt.locked || !existsSync(wt.path)) continue;
        if (slashes(wt.path).startsWith(gateRoot)) continue;
        if (now - await lastTouched(wt.path) < WORKTREE_IDLE_MS) continue;
        const status = await git.run(wt.path, ["status", "--porcelain"]).catch(() => null);
        if (status === null || status !== "") continue;
        const tip = wt.branch || wt.head;
        if (!tip) continue;
        if (!await containedInAny(dir, base, defaultBranch, tip) && !(wt.branch && await landedByPR(dir, remote, wt.branch, wt.head, prs, defaultBranch))) continue;
        idle.push(wt);
    }
    return idle;
}

/** Branches checked out by another worktree, which git itself refuses to delete. */
async function branchesInOtherWorktrees(dir: string): Promise<Set<string>> {
    const out = await git.run(dir, ["worktree", "list", "--porcelain"]).catch(() => "");
    const busy = new Set<string>();
    for (const line of out.split("\n")) {
        const m = /^branch refs\/heads\/(.+)$/.exec(line.trim());
        if (m) busy.add(m[1]);
    }
    return busy;
}

/** Branches named by a stash entry, whose work is not on the branch itself. */
async function branchesWithStash(dir: string): Promise<Set<string>> {
    const out = await git.run(dir, ["stash", "list", "--format=%gs"]).catch(() => "");
    const held = new Set<string>();
    for (const line of out.split("\n")) {
        const m = /^(?:WIP on|On) ([^:]+):/.exec(line.trim());
        if (m) held.add(m[1].trim());
    }
    return held;
}

/**
 * True when `base` already holds everything `branch` introduces.
 *
 * TWO PROOFS, and the second one is the whole reason this is not a one-liner.
 *
 * ANCESTRY settles the easy case: the branch tip is reachable from base, so base has
 * its commits outright. A squash or a rebase merge breaks that - the commits are
 * rewritten and the tip is an ancestor of nothing - and `git branch --merged` answers
 * "not merged" to a branch that was merged perfectly. Squash merges are the common
 * case in a PR workflow, so stopping at ancestry would refuse to tidy almost
 * everything.
 *
 * CONTENT settles the rest, and it is deliberately not the three-dot diff (the first
 * cut used that and it was WRONG: `base...branch` measures from the MERGE BASE, which
 * a squash merge does not move, so a fully merged branch still showed its own files as
 * added). What actually answers the question: take the files the branch touched, and
 * compare exactly those between base and the branch tip. Empty means base's copy of
 * every file the branch changed is byte-identical to the branch's - the work is in
 * base, whatever the commit graph says.
 *
 * That framing also defeats the case a patch-id check would wave through: if base
 * merged the branch and then REVERTED it, the files differ again and this correctly
 * refuses. Base moving on and editing one of those files also refuses - a false
 * refusal, which costs a branch left behind and never a line of work.
 *
 * A git failure reads as "not contained": the safe answer to a question we could not
 * put is never "go ahead and delete".
 */
async function containedIn(dir: string, base: string, branch: string): Promise<boolean> {
    try {
        const ancestor = await git.runRaw(dir, ["merge-base", "--is-ancestor", branch, base]);
        if (ancestor.code === 0) return true;
    } catch { /* fall through to the content proof */ }

    try {
        const mergeBase = (await git.run(dir, ["merge-base", base, branch])).trim();
        if (!mergeBase) return false;
        const touched = (await git.run(dir, ["diff", "--name-only", mergeBase, branch]))
            .split("\n").map((l) => l.trim()).filter(Boolean);
        if (touched.length === 0) return true;
        const differing = await git.run(dir, ["diff", "--name-only", base, branch, "--", ...touched]);
        if (differing.trim() === "") return true;
    } catch { /* fall through to the merge proof */ }

    // MERGE NO-OP settles what content alone refuses: a squash-merged branch whose files the
    // base has edited SINCE. Merging the branch into base now, with no conflict, produces
    // exactly base's own tree - so base already has everything the branch would bring. A
    // conflict, or any tree change, means it would still add something and is refused. Needs
    // git 2.38+ (`merge-tree --write-tree`); an older git fails here and reads as "not contained".
    try {
        const merged = await git.runRaw(dir, ["merge-tree", "--write-tree", base, branch]);
        if (merged.code !== 0) return false;
        const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
        const baseTree = (await git.run(dir, ["rev-parse", `${base}^{tree}`])).trim();
        return tree !== "" && tree === baseTree;
    } catch { return false; }
}

/**
 * Contained in the remote's default branch OR the local one. Either keeps the work: the
 * remote copy is what everyone else has, and the local one is what the old check accepted.
 * Both are needed because either can be the one ahead - the local branch after a merge not
 * yet pushed, the remote after a PR merged elsewhere - and a failed fetch leaves no way to tell.
 */
async function containedInAny(dir: string, base: string, defaultBranch: string, branch: string): Promise<boolean> {
    if (await containedIn(dir, base, branch)) return true;
    return base !== defaultBranch && await containedIn(dir, defaultBranch, branch);
}

/**
 * The ref to prove containment against. A local default branch is routinely far behind its
 * remote - measured at 560+ commits in two of the author's repositories - and proving against
 * it found almost nothing merged, so the feature silently tidied nothing. The remote copy is
 * refreshed first; offline, or with no such remote, the local branch is used as before.
 */
async function containmentBase(dir: string, remote: string, defaultBranch: string): Promise<string> {
    if (!remote) return defaultBranch;
    try { await git.run(dir, ["fetch", "--quiet", remote, defaultBranch]); } catch { /* offline: use what is there */ }
    const tracked = `${remote}/${defaultBranch}`;
    try {
        await git.run(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/${tracked}`]);
        return tracked;
    } catch { return defaultBranch; }
}

/**
 * Decide what may be tidied in `dir`, touching nothing. `remote` is the remote whose
 * copies are considered (default `origin`); pass "" to ignore remotes entirely.
 */
export async function planTidy(dir: string, remote = "origin", prs: PRHeads | null = null): Promise<TidyPlan> {
    const empty = (blocked: string): TidyPlan => ({ defaultBranch: "", currentBranch: "", verdicts: [], blocked });

    let defaultBranch: string;
    try { defaultBranch = await git.defaultBranch(dir, remote || "origin"); }
    catch { return empty("no default branch could be resolved, so nothing can be proved merged"); }
    if (!defaultBranch) return empty("no default branch could be resolved, so nothing can be proved merged");

    const currentBranch = await git.currentBranch(dir).catch(() => "");
    /**
     * Uncommitted changes protect exactly ONE branch: the one checked out here, because
     * that is the only branch whose deletion needs the checkout moved off it. Deleting any
     * other ref does not read or write the working tree at all.
     *
     * This used to block the whole repository, and the blanket was not caution, it was the
     * feature never running. Measured on the author's machine: of 96 automatic cleanups the
     * gate logged, 95 were skipped for this one reason and one for another - a repository
     * an agent is working in is dirty almost all the time, so "clean tree" meant "never".
     * A per-branch refusal keeps every guarantee the blanket had; see the `dirty-worktree`
     * verdict below.
     */
    const dirty = await git.hasUncommittedChanges(dir).catch(() => true);
    const base = await containmentBase(dir, remote, defaultBranch);

    const busy = await branchesInOtherWorktrees(dir);
    const stashed = await branchesWithStash(dir);
    const verdicts: BranchVerdict[] = [];

    for (const branch of await localBranches(dir)) {
        const sha = await git.resolveRef(dir, branch).catch(() => "");
        const verdict = (tidyable: boolean, detail: string, reason?: SkipReason): BranchVerdict =>
            ({ branch, sha, tidyable, reason, detail, remote: false });

        if (branch === defaultBranch) { verdicts.push(verdict(false, "the default branch", "default-branch")); continue; }
        if (PROTECTED.has(branch)) { verdicts.push(verdict(false, "a protected branch name", "protected-name")); continue; }
        if (dirty && branch === currentBranch) {
            verdicts.push(verdict(false, "checked out here, and the working tree has uncommitted changes to move off it first", "dirty-worktree"));
            continue;
        }
        if (busy.has(branch) && branch !== currentBranch) {
            verdicts.push(verdict(false, "checked out in another worktree", "checked-out-elsewhere"));
            continue;
        }
        if (stashed.has(branch)) {
            verdicts.push(verdict(false, "a stash entry is based on it", "has-stash"));
            continue;
        }
        const viaPR = !await containedInAny(dir, base, defaultBranch, branch);
        if (viaPR && !await landedByPR(dir, remote, branch, sha, prs, defaultBranch)) {
            verdicts.push(verdict(false, `${base} does not contain all of its work`, "not-contained"));
            continue;
        }
        const landed = viaPR ? `landed in ${base} through its merged pull request` : `fully contained in ${base}`;

        // The local branch is merged. The REMOTE copy is a separate question: it can
        // hold commits this checkout has never seen, and deleting it would take them
        // with it. Unreadable (offline, no such remote) counts as unverified, and an
        // unverified remote is left in place rather than guessed at.
        let onRemote = false;
        if (remote) {
            let remoteSha: string | null = null;
            try {
                const ls = await git.lsRemote(dir, remote, `refs/heads/${branch}`);
                remoteSha = ls.trim() ? ls.trim().split(/\s+/)[0] : "";
            } catch { remoteSha = null; }

            if (remoteSha === null) {
                verdicts.push({ ...verdict(true, "merged locally; the remote copy could not be read, so it stays", "remote-unverifiable"), remote: false });
                continue;
            }
            if (remoteSha && !await containedInAny(dir, base, defaultBranch, remoteSha) && !await landedByPR(dir, remote, branch, remoteSha, prs, defaultBranch)) {
                verdicts.push(verdict(false, `the copy on ${remote} has work ${base} does not contain`, "remote-ahead"));
                continue;
            }
            onRemote = Boolean(remoteSha);
            if (remoteSha) {
                verdicts.push({ ...verdict(true, landed), remote: true, remoteSha, viaPR });
                continue;
            }
        }
        verdicts.push({ ...verdict(true, landed), remote: onRemote, viaPR });
    }

    verdicts.sort((a, b) => Number(b.tidyable) - Number(a.tidyable) || a.branch.localeCompare(b.branch));
    return { defaultBranch, baseRef: base, currentBranch, verdicts };
}

export interface TidyOptions {
    /** Remote to clean up too; "" leaves every remote alone. */
    remote?: string;
    /** Produce the plan and report it without touching anything. */
    dryRun?: boolean;
    /** Branch names to consider; empty means every tidyable branch. */
    only?: string[];
    /**
     * Never switch off or delete the branch checked out here. Set by the unattended background
     * run: a branch an agent just created has no commits yet, so it is trivially contained in
     * the default branch, and moving the checkout under a live session would land its next
     * commit on the default branch.
     */
    keepCurrent?: boolean;
    /** The repository's PR heads; defaults to `gh pr list`. Injected by tests. */
    listPRs?: (dir: string) => Promise<PRHeads | null>;
}

/**
 * Apply `planTidy`. Switches back to the default branch when the checkout is sitting
 * on one of the branches being removed, then deletes each - local first, remote after
 * - recording the tip in the undo ledger before each deletion.
 *
 * `git branch -d` does the local delete, so git's own merge check runs on top of ours.
 * When git REFUSES, that is not automatically new information: `-d` decides by ancestry,
 * so it says "not fully merged" about every squash-merged branch - the exact case the
 * content proof exists for, and the common one in a PR workflow. Insisting on `-d` would
 * make the feature refuse almost everything it was built to clean up.
 *
 * So a refusal falls back to `-D`, but only after RE-PROVING containment against the
 * repository as it is at that moment. That re-check is the point: it costs one git call
 * and it closes the window between planning and deleting, where a concurrent commit or
 * a fetch could have made the plan stale. If the second proof does not hold, the branch
 * is kept and the disagreement is reported.
 */
export async function tidy(dir: string, opts: TidyOptions = {}): Promise<TidyResult> {
    const remote = opts.remote ?? "origin";
    // A worktree whose directory is gone still pins its branch as "checked out elsewhere".
    // Pruning drops only the records of directories that no longer exist; a live worktree,
    // clean or not, is never touched.
    if (!opts.dryRun) await git.run(dir, ["worktree", "prune"]).catch(() => "");
    // Remote-tracking refs whose branch is gone on the remote: `remote prune` deletes only those
    // local refs, never a branch anywhere, so it costs no work. They are most of what a branch
    // list shows after a PR workflow - measured in one repository, the 40 `origin/*` refs stood
    // for 4 real branches, and the gate's mirror remotes carried 279 more.
    const pruned = opts.dryRun ? 0 : await pruneRemotes(dir);
    // Read once: the local plan, the gate mirror and the remote-only pass all prove a branch landed by its PR.
    let prs: Promise<PRHeads | null> | undefined;
    const listPRs = (d: string) => prs ??= (opts.listPRs ?? prHeads)(d);
    const prsNow = remote ? await listPRs(dir) : null;
    let plan = await planTidy(dir, remote, prsNow);
    const result: TidyResult = { plan, deleted: [], deletedRemote: [], switched: false, problems: [], notes: [], worktrees: [], remoteOnly: [], pruned, mirror: [], orphanRefs: [] };
    if (plan.blocked) return result;
    await tidyGateMirror(dir, plan, result, !!opts.dryRun, listPRs);
    await tidyOrphanRefs(dir, plan, result, !!opts.dryRun);

    // Abandoned worktrees first: each one pins its branch, so the plan is rebuilt once after
    // removing any, and the branches they held are judged like every other branch.
    const base = plan.baseRef ?? plan.defaultBranch;
    for (const wt of await idleWorktrees(dir, base, plan.defaultBranch, remote, prsNow)) {
        if (opts.dryRun) { result.worktrees.push(wt.path); continue; }
        try {
            await git.run(dir, ["worktree", "remove", wt.path]);
            result.worktrees.push(wt.path);
        } catch (err) {
            result.problems.push(`kept the worktree ${wt.path}: ${(err as Error).message}`);
        }
    }
    if (result.worktrees.length && !opts.dryRun) {
        plan = await planTidy(dir, remote, prsNow);
        result.plan = plan;
        if (plan.blocked) return result;
    }

    const wanted = new Set(opts.only ?? []);
    const targets = plan.verdicts.filter((v) => v.tidyable && (wanted.size === 0 || wanted.has(v.branch)) && !(opts.keepCurrent && v.branch === plan.currentBranch));
    const localWork = targets.length > 0 && !opts.dryRun;

    if (localWork && targets.some((v) => v.branch === plan.currentBranch)) {
        try {
            await git.run(dir, ["checkout", plan.defaultBranch]);
            result.switched = true;
        } catch (err) {
            // Without the switch the current branch cannot be deleted, and a failed
            // checkout means the tree is not in the state the plan was built from.
            result.problems.push(`could not switch to ${plan.defaultBranch}: ${(err as Error).message}`);
            return result;
        }
    }

    // Branches that exist only on the remote. A branch with a local copy is never one of them -
    // the local verdict above decides both copies - and a dry run only reports them.
    const remoteOnly = await remoteOnlyBranches(dir, remote, plan, listPRs);
    // An unreadable PR list is a normal state (no gh, not GitHub), not a failure: the branches
    // are simply kept, and the report says why without turning the exit code red.
    if (remoteOnly.note) result.notes.push(remoteOnly.note);
    for (const target of remoteOnly.verdicts) {
        if (wanted.size && !wanted.has(target.branch)) continue;
        if (opts.dryRun) { result.remoteOnly.push({ branch: target.branch, sha: target.sha }); continue; }
        try {
            recordDeletion(dir, { branch: target.branch, sha: target.sha, remote: true });
            // The lease deletes only the tip that was proved; a push since then keeps the branch.
            await git.run(dir, ["push", remote, "--delete", `--force-with-lease=${target.branch}:${target.sha}`, target.branch]);
            result.deletedRemote.push(target.branch);
            result.remoteOnly.push({ branch: target.branch, sha: target.sha });
        } catch (err) {
            result.problems.push(`kept ${target.branch} on ${remote}: ${(err as Error).message}`);
        }
    }

    for (const target of localWork ? targets : []) {
        try {
            recordDeletion(dir, { branch: target.branch, sha: target.sha, remote: target.remote });
        } catch (err) {
            result.problems.push(`kept ${target.branch}: its restore point could not be recorded (${(err as Error).message})`);
            continue;
        }
        try {
            await git.run(dir, ["branch", "-d", target.branch]);
            result.deleted.push(target.branch);
        } catch {
            // git's ancestry check refused. Re-prove the landing NOW, against the live
            // repository and by the same proof the plan used, and only force the delete if it holds.
            const base = plan.baseRef ?? plan.defaultBranch;
            const tip = await git.resolveRef(dir, target.branch).catch(() => "");
            // Gone already: another tidy (the gate's pass, a second session) got there first.
            // The outcome asked for holds, so it is not a problem to report.
            if (!tip && !await branchExists(dir, target.branch)) { result.notes.push(`${target.branch} was already deleted`); continue; }
            if (tip !== target.sha) {
                result.problems.push(`kept ${target.branch}: it moved since it was checked`);
                continue;
            }
            const holds = target.viaPR
                ? await landedByPR(dir, remote, target.branch, tip, prsNow, plan.defaultBranch)
                : await containedInAny(dir, base, plan.defaultBranch, target.branch);
            if (!holds) {
                result.problems.push(target.viaPR
                    ? `kept ${target.branch}: its merged pull request no longer proves all of its work landed in ${plan.defaultBranch}`
                    : `kept ${target.branch}: ${base} no longer contains all of its work`);
                continue;
            }
            try {
                await git.run(dir, ["branch", "-D", target.branch]);
                result.deleted.push(target.branch);
            } catch (err) {
                if (!await branchExists(dir, target.branch)) { result.notes.push(`${target.branch} was already deleted`); continue; }
                result.problems.push(`kept ${target.branch}: git refused to delete it (${(err as Error).message})`);
                continue;
            }
        }
        if (!target.remote || !remote) continue;
        try {
            // Leased to the proved tip: a push made since the proof keeps the remote branch.
            await git.run(dir, ["push", remote, "--delete", ...(target.remoteSha ? [`--force-with-lease=${target.branch}:${target.remoteSha}`] : []), target.branch]);
            result.deletedRemote.push(target.branch);
        } catch (err) {
            result.problems.push(`${target.branch} is gone locally but still on ${remote} (${(err as Error).message})`);
        }
    }
    return result;
}

/** Name of the remote `enigma gate init` adds; mirrors gate/init.ts REMOTE_NAME without importing the gate. */
const GATE_REMOTE = "gate";

/**
 * A gate mirror branch younger than this may belong to a run in progress (a run lasts minutes;
 * this is hours), so it is left for a later pass.
 */
const MIRROR_IDLE_MS = 6 * 60 * 60 * 1000;

/** The gate's bare mirror for `dir`, when its `gate` remote points at one enigma owns. */
async function gateMirrorPath(dir: string): Promise<string | null> {
    const url = (await git.run(dir, ["remote", "get-url", GATE_REMOTE]).catch(() => "")).trim();
    if (!url) return null;
    const root = join(enigmaHome(), ".enigma", "gate", "repos").replace(/\\/g, "/").toLowerCase();
    const path = url.replace(/^file:\/\//, "").replace(/\\/g, "/");
    return path.toLowerCase().startsWith(`${root}/`) && existsSync(path) ? path : null;
}

/**
 * When a branch ref in a bare repository last moved: its own reflog or loose ref file, else its
 * tip's commit time. Never the shared packed-refs file - git rewrites it whenever any ref is
 * packed or deleted, so every packed branch looked freshly touched and was never idle.
 */
async function refTouched(bare: string, branch: string): Promise<number> {
    for (const file of [join(bare, "logs", "refs", "heads", ...branch.split("/")), join(bare, "refs", "heads", ...branch.split("/"))]) {
        try { return statSync(file).mtimeMs; } catch { /* try the next */ }
    }
    const seconds = Number((await git.run(bare, ["log", "-1", "--format=%ct", `refs/heads/${branch}`]).catch(() => "")).trim());
    return seconds > 0 ? seconds * 1000 : Date.now();
}

/**
 * Whether `sha` on `branch` landed through a merged pull request: it is the head of a PR merged
 * from this repository, or an ancestor of one - the gate pushes its fix commits on top of the
 * branch before it merges, so the PR head descends from the local tip. That is the proof a
 * squash merge leaves; content containment cannot give it once the base edits the same files
 * again. Every commit of the branch is then inside a merged PR, so nothing is lost. Never true
 * with an open PR on the branch, nor for a long-lived branch (the base of a PR, or the head of
 * more than one merged PR), nor when the PR list could not be read, nor when the PR merged into
 * a branch other than the default one - an integration branch may never reach it.
 */
async function landedByPR(dir: string, remote: string, branch: string, sha: string, prs: PRHeads | null, defaultBranch: string): Promise<boolean> {
    if (!prs || !sha || prs.open.has(branch) || prs.bases.has(branch)) return false;
    const heads = prs.merged.get(branch) ?? [];
    if (heads.length !== 1 || heads[0]!.base !== defaultBranch) return false;
    const head = heads[0]!.sha;
    if (head === sha) return true;
    if (!remote || !await fetchTip(dir, remote, branch, head)) return false;
    if ((await git.runRaw(dir, ["merge-base", "--is-ancestor", sha, head]).catch(() => ({ code: 1 }))).code === 0) return true;
    return patchesLanded(dir, head, sha);
}

/**
 * Whether every commit `sha` holds beyond `head` has an equivalent patch in `head` - the proof
 * left when the gate REBASED the branch before merging, so the local commits were rewritten
 * and are no longer ancestors of the PR head. Measured in one repository, 58 of 83 landed
 * branches had only that proof. A merge commit is never vouched for this way (`git cherry`
 * skips merges, and a conflict resolution inside one is work), nor a commit whose patch changed
 * in the rebase: those keep the branch.
 */
async function patchesLanded(dir: string, head: string, sha: string): Promise<boolean> {
    const merges = (await git.run(dir, ["rev-list", "--merges", "--count", `${head}..${sha}`]).catch(() => "")).trim();
    if (merges !== "0") return false;
    const cherry = await git.runRaw(dir, ["cherry", head, sha]).catch(() => null);
    if (!cherry || cherry.code !== 0) return false;
    return !cherry.stdout.split("\n").some((line) => line.startsWith("+"));
}

/**
 * Make `remote`'s `branch` at `sha` available here, fetching it when the commit is missing.
 * Nothing fetches these refs on its own, so a check that required a current tracking ref
 * skipped every branch that moved after the last fetch - for good. The fetch writes no ref
 * (an empty refmap), so a dry run changes nothing and a branch that is kept leaves no
 * tracking ref behind.
 */
async function fetchTip(dir: string, remote: string, branch: string, sha: string): Promise<boolean> {
    const present = async () => (await git.runRaw(dir, ["cat-file", "-e", `${sha}^{commit}`]).catch(() => ({ code: 1 }))).code === 0;
    if (await present()) return true;
    await git.run(dir, ["fetch", "--quiet", "--no-tags", "--refmap=", remote, `refs/heads/${branch}`]).catch(() => "");
    return present();
}

/**
 * Remove merged branches from the gate's own bare mirror. Every gate run pushes its branch
 * there and nothing ever removed one, so they pile up and reappear in the repository as
 * `gate/feat/...` tracking refs - the branches the user kept seeing after every cleanup. A
 * mirror branch goes only when it is idle, has no open PR, and its work is proved landed:
 * a merged PR had it as head at this very tip, or the tip is contained in the base by the same
 * proof the local branches get. The PR proof is the one that matters here: the gate squash-merges
 * and the base keeps editing the same files (versions, changelogs), so a landed run branch is
 * almost never "contained" by content. A branch a run still has checked out is refused by git
 * itself (the mirror's worktree pins it). The delete runs IN the bare repository, never as a
 * push: a push to the gate remote is how runs start.
 */
async function tidyGateMirror(dir: string, plan: TidyPlan, result: TidyResult, dryRun: boolean, listPRs: (dir: string) => Promise<PRHeads | null>, now = Date.now()): Promise<void> {
    const bare = await gateMirrorPath(dir);
    if (!bare) return;
    const base = plan.baseRef ?? plan.defaultBranch;
    const heads = (await git.run(bare, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]).catch(() => ""))
        .split("\n").map((l) => l.trim().split(" ")).filter((p): p is [string, string] => p.length === 2);
    for (const [branch, sha] of heads) {
        if (PROTECTED.has(branch) || branch === plan.defaultBranch) continue;
        if (now - await refTouched(bare, branch) < MIRROR_IDLE_MS) continue;
        const prs = await listPRs(dir);
        if (prs?.open.has(branch)) continue;
        const mergedAtTip = (prs?.merged.get(branch) ?? []).some((pr) => pr.sha === sha && pr.base === plan.defaultBranch);
        if (!await fetchTip(dir, GATE_REMOTE, branch, sha)) continue;
        if (!mergedAtTip && !await containedInAny(dir, base, plan.defaultBranch, sha)) continue;
        if (dryRun) { result.mirror.push({ branch, sha, bare }); continue; }
        try {
            recordDeletion(dir, { branch: `${GATE_REMOTE}/${branch}`, sha, remote: true });
        } catch (err) {
            result.problems.push(`kept ${GATE_REMOTE}/${branch}: its restore point could not be recorded (${(err as Error).message})`);
            continue;
        }
        try {
            await git.run(bare, ["branch", "-D", branch]);
            await git.run(dir, ["update-ref", "-d", `refs/remotes/${GATE_REMOTE}/${branch}`]).catch(() => "");
            result.mirror.push({ branch, sha, bare });
        } catch (err) {
            result.problems.push(`kept ${GATE_REMOTE}/${branch}: ${(err as Error).message.split("\n")[0]}`);
        }
    }
}

/**
 * Remove tracking refs left by a remote that no longer exists (`git remote remove` keeps
 * nothing, but a remote renamed or deleted by hand leaves `refs/remotes/<name>/*` behind, and
 * `remote prune` cannot reach a remote that is gone). A ref is the only pointer to its commits
 * once its remote is gone, so it goes only when its tip is contained in the base.
 */
async function tidyOrphanRefs(dir: string, plan: TidyPlan, result: TidyResult, dryRun: boolean): Promise<void> {
    const remotes = new Set((await git.run(dir, ["remote"]).catch(() => "")).split("\n").map((r) => r.trim()).filter(Boolean));
    const base = plan.baseRef ?? plan.defaultBranch;
    const refs = (await git.run(dir, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"]).catch(() => ""))
        .split("\n").map((l) => l.trim().split(" ")).filter((p): p is [string, string] => p.length === 2);
    for (const [ref, sha] of refs) {
        if ([...remotes].some((r) => ref.startsWith(`refs/remotes/${r}/`)) || ref.endsWith("/HEAD")) continue;
        if (!await containedInAny(dir, base, plan.defaultBranch, ref)) {
            result.notes.push(`kept ${ref.replace(/^refs\/remotes\//, "")}: its remote is gone and it holds commits ${base} lacks`);
            continue;
        }
        if (dryRun) { result.orphanRefs.push({ ref, sha }); continue; }
        try {
            recordDeletion(dir, { branch: ref, sha, remote: false });
            await git.run(dir, ["update-ref", "-d", ref]);
            result.orphanRefs.push({ ref, sha });
        } catch (err) {
            result.problems.push(`kept ${ref}: ${(err as Error).message.split("\n")[0]}`);
        }
    }
}

/** Whether a local branch still exists; an unreadable answer counts as existing. */
async function branchExists(dir: string, branch: string): Promise<boolean> {
    const res = await git.runRaw(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => null);
    return res === null || res.code !== 1;
}

/** The command that puts a deleted branch back, for the report. */
export function restoreCommand(branch: string, sha: string): string {
    return `git branch ${branch} ${sha}`;
}

/**
 * The repository a working tree belongs to: a linked worktree's `.git` FILE points into
 * `<main>/.git/worktrees/<name>`, so every worktree maps to the same main repository. Keyed by
 * the worktree instead, one repository with 42 worktrees ran 42 tidies an hour over the same
 * refs. Read from the file, not `git rev-parse`, because this runs inside the turn-end hook.
 */
function sharedRepoKey(repoRoot: string): string {
    try {
        const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(repoRoot, ".git"), "utf8"))?.[1]?.trim();
        const at = pointer ? pointer.split("\\").join("/").lastIndexOf("/worktrees/") : -1;
        if (pointer && at > 0) return dirname(resolve(repoRoot, pointer.slice(0, at)));
    } catch { /* a directory `.git` (the main tree) or none: the root is the key */ }
    return repoRoot;
}

/** How often a repository is tidied in the background, at most. */
const BACKGROUND_TIDY_EVERY_MS = 60 * 60 * 1000;
/** How long the pid in a tidy marker is trusted to still be that tidy, not a reused pid. */
const TIDY_PID_TRUSTED_MS = 24 * 60 * 60 * 1000;

/** The throttle marker of `repoRoot`, shared by all of its linked worktrees. */
function tidyMarker(repoRoot: string): string {
    const key = createHash("sha1").update(sharedRepoKey(repoRoot).toLowerCase()).digest("hex").slice(0, 16);
    return join(enigmaHome(), ".enigma", "tidy", key);
}

/** Whether `pid` is a running process. */
function processAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Whether `repoRoot` is due a background tidy, claiming the slot when it is. The marker is
 * written BEFORE the spawn, so a child that cannot start costs one attempt an hour rather
 * than one per turn; a marker dated in the future (a clock change) counts as expired.
 */
export function claimBackgroundTidy(repoRoot: string, now = Date.now()): boolean {
    const marker = tidyMarker(repoRoot);
    try {
        const age = now - statSync(marker).mtimeMs;
        if (age >= 0 && age < BACKGROUND_TIDY_EVERY_MS) return false;
        // A tidy of a repository with hundreds of branches can outlast the hour on a loaded
        // machine; starting another beside it is how five of them came to run on one repository.
        const running = /^pid:(\d+)$/.exec(readFileSync(marker, "utf8").trim());
        if (running && age < TIDY_PID_TRUSTED_MS && processAlive(Number(running[1]))) return false;
    } catch { /* never tidied: due now */ }
    try {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, String(now));
    } catch { /* an unwritable marker costs the throttle, never the cleanup */ }
    return true;
}

/**
 * Hand the marker of `repoRoot` back to the hourly throttle once the tidy that `pid` names has
 * finished, so a later process reusing that pid never reads as a tidy still running.
 */
export function releaseBackgroundTidy(repoRoot: string, pid = process.pid, now = Date.now()): void {
    const marker = tidyMarker(repoRoot);
    try { if (readFileSync(marker, "utf8").trim() === `pid:${pid}`) writeFileSync(marker, String(now)); } catch { /* no marker: nothing to release */ }
}

/**
 * Tidy `repoRoot` in a detached child, at most once an hour per repository. Called from the
 * turn-end hook, which already runs every turn: a branch merged outside a gate run (the
 * GitHub button after the run timed out, an agent's own PR, a branch no gate ever saw) is
 * otherwise left behind until someone asks. Never on the critical path - the marker is one
 * stat, and the child does the fetch, the proofs and the deletes after the turn has ended.
 * Gated on `gateTidyBranches`, the same switch as the gate's own pass.
 */
export function scheduleBackgroundTidy(repoRoot: string, enabled: boolean): void {
    // ENIGMA_NO_BACKGROUND_TIDY turns it off for one process (a test suite driving the hook).
    if (!enabled || !repoRoot || process.env.ENIGMA_NO_BACKGROUND_TIDY || !claimBackgroundTidy(repoRoot)) return;
    const pid = spawnSelfDetached(["branches", "tidy", "--keep-current", "--cwd", repoRoot]);
    // The pid keeps the next claim from starting a second tidy while this one still runs.
    if (pid) try { writeFileSync(tidyMarker(repoRoot), `pid:${pid}`); } catch { /* the hourly throttle still holds */ }
}

/**
 * Branches that exist only on `remote`, are fully contained in `base`, and were merged through a
 * pull request - the dead branches a PR workflow leaves on the remote after a squash merge from
 * the web, which no local branch ever represented. A remote branch is someone's work until proved
 * otherwise, so each condition must be SHOWN, never assumed:
 * - the delete is leased to the tip the remote reported, so a push made after the proof keeps
 *   the branch;
 * - the PR list must be readable (`gh pr list`); when it is not - no gh, not GitHub, not logged
 *   in - every remote-only branch is kept;
 * - no PR on the branch is open, and a merged PR from this repository into the default branch had it as its head at
 *   this very sha - that commit's work is in the base by construction. Content containment is
 *   neither required nor enough: a squash merge followed by later edits to the same files (a
 *   version, a changelog, the gate's own fix commits) means the base never contains the branch
 *   byte for byte, while a long-lived shared branch (staging, a deploy branch) is contained
 *   every time it is fast-forwarded and is nobody's leftover;
 * - the branch is not long-lived: one that was the base of a PR, or the head of more than one
 *   merged PR (staging, production, next, release/x merged through release PRs), is kept. Only
 *   the most recent 1000 PRs are read, so a long-lived branch whose PRs all fall outside that
 *   window is not caught here; the merged-PR-at-tip requirement above still applies to it.
 */
export async function remoteOnlyBranches(dir: string, remote: string, plan: TidyPlan, listPRs: (dir: string) => Promise<PRHeads | null> = prHeads): Promise<{ verdicts: BranchVerdict[]; note?: string; }> {
    if (!remote || plan.blocked) return { verdicts: [] };
    const base = plan.baseRef ?? plan.defaultBranch;
    const local = new Set(await localBranches(dir));
    const heads = await git.run(dir, ["ls-remote", "--heads", remote]).catch(() => null);
    if (heads === null) return { verdicts: [], note: `${remote} could not be read, so its branches were left alone` };
    const prs = await listPRs(dir);
    if (prs === null) return { verdicts: [], note: `pull requests could not be listed (gh), so branches that exist only on ${remote} were left alone` };
    const verdicts: BranchVerdict[] = [];
    for (const line of heads.split("\n")) {
        const [sha = "", ref = ""] = line.trim().split(/\s+/);
        const branch = ref.replace("refs/heads/", "");
        if (!sha || !branch || local.has(branch) || branch === plan.defaultBranch || PROTECTED.has(branch) || prs.open.has(branch)) continue;
        const mergedAt = prs.merged.get(branch) ?? [];
        if (mergedAt.length !== 1 || mergedAt[0]!.sha !== sha || mergedAt[0]!.base !== plan.defaultBranch || prs.bases.has(branch)) continue;
        verdicts.push({ branch, sha, tidyable: true, detail: `only on ${remote}, merged into ${base} by a PR at this commit`, remote: true });
    }
    return { verdicts };
}

/** Runs `git remote prune` for every remote and returns how many tracking refs it removed. */
async function pruneRemotes(dir: string): Promise<number> {
    const remotes = (await git.run(dir, ["remote"]).catch(() => "")).split("\n").map((r) => r.trim()).filter(Boolean);
    let pruned = 0;
    for (const r of remotes) {
        const out = await git.run(dir, ["remote", "prune", r]).catch(() => "");
        pruned += out.split("\n").filter((l) => l.includes("[pruned]")).length;
    }
    return pruned;
}

export interface PRHeads {
    /** Head branch names of the open PRs. */
    open: Set<string>;
    /** Head branch name -> the head sha and base branch of each merged PR from this repository. */
    merged: Map<string, Array<{ sha: string; base: string; }>>;
    /** Base branch names of every PR, in any state. */
    bases: Set<string>;
}

/** The repository's PR heads, open and merged, or null when they cannot be listed. */
export async function prHeads(dir: string): Promise<PRHeads | null> {
    const { execFile } = await import("node:child_process");
    return new Promise((resolveHeads) => {
        execFile("gh", ["pr", "list", "--state", "all", "--limit", "1000", "--json", "headRefName,headRefOid,baseRefName,state,isCrossRepository"], { cwd: dir, windowsHide: true, timeout: 30_000 }, (err, stdout) => {
            if (err) return resolveHeads(null);
            try {
                const rows = JSON.parse(String(stdout)) as Array<{ headRefName?: unknown; headRefOid?: unknown; baseRefName?: unknown; state?: unknown; isCrossRepository?: unknown; }>;
                if (!Array.isArray(rows)) return resolveHeads(null);
                const heads: PRHeads = { open: new Set(), merged: new Map(), bases: new Set() };
                for (const row of rows) {
                    if (typeof row.baseRefName === "string" && row.baseRefName) heads.bases.add(row.baseRefName);
                    const branch = String(row.headRefName ?? "");
                    if (!branch) continue;
                    if (row.state === "OPEN") heads.open.add(branch);
                    if (row.state !== "MERGED" || row.isCrossRepository !== false || typeof row.headRefOid !== "string") continue;
                    if (!heads.merged.has(branch)) heads.merged.set(branch, []);
                    heads.merged.get(branch)!.push({ sha: row.headRefOid, base: String(row.baseRefName ?? "") });
                }
                resolveHeads(heads);
            } catch {
                resolveHeads(null);
            }
        });
    });
}
