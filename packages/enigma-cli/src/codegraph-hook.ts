/**
 * The code graph riding along in a session: the hook runtime behind `enigma __codegraph-hook`.
 *
 * Registering the MCP tools makes the graph AVAILABLE; these hooks make it ARRIVE. Three events,
 * each answering a question the agent would otherwise spend tool calls rediscovering:
 *
 *   session-start  the repo's shape, once, so a new session does not start blind
 *   post-edit      what depends on the file just written - the blast radius, before it breaks
 *   stop           refresh the graph in the background when the turn changed code
 *
 * NOTHING HERE ANSWERS A PROMPT. The host holds the user's message until such a hook returns, and
 * an answer means parsing the whole stored graph first: 2.7 s to 60 s on a large repository, on
 * every message. Settings written by an older version still send `prompt`, so that event has to
 * return at once rather than fail.
 *
 * A hook must never break the session it rides in: every path here fails soft and exits 0.
 */

import { homedir } from "node:os";
import { deprioritize } from "./governor";
import { spawn } from "node:child_process";
import { basename, join, relative, resolve } from "node:path";
import { readRepoKeyedFile, writeRepoKeyedFile } from "./repo-keyed-file";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

/** Blast-radius dependents listed after an edit. Past this it stops being a warning and is a list. */
const BLAST_CAP = 12;

interface HookInput {
    cwd?: string;
    session_id?: string;
    tool_input?: { file_path?: string; };
}

interface SessionState { dirty: boolean; }

/**
 * The payload is read by the CALLER, synchronously, before any `await` - see cli.ts. An await lets
 * Node's stdin machinery drain the pipe, and a hook that then reads fd 0 gets an empty string and
 * silently does nothing. So this only parses.
 */
function parsePayload(raw: string): HookInput {
    try { return JSON.parse(raw) as HookInput; } catch { return {}; }
}

/** The project a hook is speaking about. The host states it; cwd is the fallback. */
function projectDir(input: HookInput): string {
    return resolve(process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
}

/**
 * The one output shape a host reads back as context. Anything else printed to stdout is either
 * ignored or shown as noise, so every emission goes through here.
 */
function emit(event: string, additionalContext: string): void {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } }));
}

// --- per-session state ---------------------------------------------------------------

function stateDir(): string {
    return join(process.env.ENIGMA_CODEGRAPH_DIR || join(homedir(), ".enigma", "codegraph"), "sessions");
}

function stateFile(dir: string, sessionId: string): string {
    const key = `${dir}|${sessionId}`.replace(/[^A-Za-z0-9]/g, "").slice(-40) || "default";
    return join(stateDir(), `${key}.json`);
}

function readState(dir: string, sessionId: string): SessionState {
    try {
        const parsed = JSON.parse(readFileSync(stateFile(dir, sessionId), "utf8")) as Partial<SessionState>;
        return { dirty: parsed.dirty === true };
    } catch { return { dirty: false }; }
}

function writeState(dir: string, sessionId: string, state: SessionState): void {
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(stateFile(dir, sessionId), JSON.stringify(state));
    } catch { /* best-effort: losing session state costs one skipped refresh, never correctness */ }
}

/** Schema version of the code-graph status snapshot; 2 introduced the per-repository map. */
const STATUSLINE_SNAPSHOT_VERSION = 2;

/** One repository's code-graph counters, as the status bar reads them. */
interface StatuslineSnapshot {
    root: string;
    symbols: number;
    stale: number;
    /** Unix milliseconds of this write, so the cap evicts the least recently seen repository. */
    at: number;
}

/**
 * The indexed root of a project, which is what the snapshot is keyed by.
 *
 * NOT the session's working directory: a hook fires wherever the agent was started, so keying on
 * that files `repo/` and `repo/packages/app/` as two repositories. The reader picks the deepest
 * root containing its cwd, so the subdirectory entry would win even while holding older counters,
 * and each stray directory spends one of the hundred slots.
 */
function projectRoot(cg: typeof import("./codegraph"), project: string, fallback: string): string {
    try { return cg.listProjects().find((p) => p.id === project)?.root ?? fallback; } catch { return fallback; }
}

/**
 * Leave the two numbers the status line shows behind in a file.
 *
 * The status line is a Node script and the engine is compiled into the Bun binary, so it can never
 * call this code - exactly the split the gate snapshot exists for. A hook that has already run the
 * engine is the cheapest place to record them.
 *
 * Keyed per repository, like the gate snapshot and the run ledger, and sharing their read/cap/write
 * (`repo-keyed-file.ts`). This one matters more than either: it is written from a SESSION HOOK, so
 * ordinary prompts rewrite it, and a single slot meant every prompt in one project blanked the
 * segment in every session open on another.
 */
function writeStatuslineSnapshot(root: string, symbols: number, stale: number): void {
    try {
        const dir = process.env.ENIGMA_CODEGRAPH_DIR || join(homedir(), ".enigma", "codegraph");
        const target = join(dir, "statusline.json");
        const repos = readRepoKeyedFile<StatuslineSnapshot>(target, STATUSLINE_SNAPSHOT_VERSION);
        repos[root] = { root, symbols, stale, at: Date.now() };
        writeRepoKeyedFile(target, STATUSLINE_SNAPSHOT_VERSION, repos, s => s.at);
    } catch { /* best-effort: a missing snapshot just hides the segment */ }
}

// --- handlers ------------------------------------------------------------------------

/**
 * The orientation block, written once per session and carried by the prompt cache from then on.
 *
 * It names the tools as well as the map. A tool the agent is never told about is a tool it does
 * not call, and this is the one channel that fires every session regardless of which skill loads.
 */
async function sessionStart(dir: string): Promise<void> {
    const q = await import("./codegraph-query");
    const fmt = await import("./codegraph-format");
    const cg = await import("./codegraph");
    let project: string;
    try { project = cg.ensureProjectForCwd(dir); } catch { return; }

    const directive = [
        "[enigma] This repo is indexed as a code graph. To find, understand or change code, ask the graph before grepping - it answers from a prebuilt index with exact file:line. Pick the ONE tool that fits and act on its answer; most tasks need a single call.",
        "  - enigma_codegraph_ask: where a task's code lives, ranked, with the source inlined. The default for \"how does X work\" / \"where is Y\".",
        "  - enigma_codegraph_trace: exact edges. Who calls a symbol, or what it calls with direction out. Run it BEFORE changing anything shared.",
        "  - enigma_codegraph_skeleton: a file's whole API surface, no bodies.",
        "  - enigma_codegraph_grep: every occurrence, grouped by enclosing symbol - when you need them ALL, not the top matches.",
        "Looking for a FILE by name, not a symbol: the Glob tool, or `rg --files -g <pattern>` / `fd <pattern>` from the repo root. Scope every search to the repo or to the one directory you mean - a search rooted at /, ~, or a drive root walks the whole machine, takes minutes, and is refused.",
    ].join("\n");

    // The one-page report (functional areas, their key symbols and docs, the project's notes)
    // rather than the directory map: it is what a session would otherwise spend its first calls
    // discovering, and it costs about the same ~1k tokens. The map stays as the fallback.
    const rep = await import("./codegraph-report");
    const report = rep.codeGraphReport({ project, refresh: false });
    const map = report ? null : q.codeGraphMap({ project, refresh: false, maxDirs: 8 });
    const body = report ? rep.formatReport(report) : map ? fmt.formatMap(map) : "";
    const fresh = q.codeGraphCheck(project);
    const stale = fresh && fresh.stale > 0 ? `\n${fresh.stale} file(s) changed since the last index; the next query refreshes them.` : "";
    writeStatuslineSnapshot(projectRoot(cg, project, dir), report?.totals.symbols ?? map?.totals.symbols ?? 0, fresh?.stale ?? 0);
    emit("SessionStart", body ? `${directive}\n\n${body.trimEnd()}${stale}` : directive);
}

/**
 * The project covering `dir`, or null after starting a background index for it.
 *
 * The post-edit and stop hooks must never index inline. A cold index is seconds of work - 16 s
 * for this monorepo before the scan was scoped to what git owns, 3 s after - and it does
 * not degrade gracefully: the host kills the hook at its timeout and discards the output, so
 * the cost is paid on EVERY edit and buys nothing. Session start is the one hook that may index
 * inline (once per session, on a 20 s budget); the rest hand the work to a detached process and
 * stay silent until it lands.
 */
function coveringProject(cg: typeof import("./codegraph"), dir: string): string | null {
    const project = cg.findProjectForCwd(dir);
    if (project) return project;
    backgroundIndex(cg, dir);
    return null;
}

/**
 * How long after a spawn another one for the same directory is treated as a duplicate.
 *
 * Without it the miss path is a storm: in a repo whose SessionStart index was killed at its budget
 * nothing ever covers `dir`, so every edit starts another full scan and parse of
 * the same tree, and each one finishes in a read-modify-write of projects.json that can drop what
 * the others wrote. Skipping a refresh costs nothing in return - a query re-indexes on drift
 * before it answers.
 */
const INDEX_COOLDOWN_MS = 60_000;

function indexMarkerFile(dir: string): string {
    const key = dir.replace(/[^A-Za-z0-9]/g, "").slice(-40) || "default";
    return join(stateDir(), `indexing-${key}`);
}

/** May this process start an index for `dir`? False while a recent one is assumed to still run. */
function claimIndex(dir: string): boolean {
    const file = indexMarkerFile(dir);
    try {
        // A marker dated in the future (a clock change) must expire, not block the graph forever.
        const age = Date.now() - statSync(file).mtimeMs;
        if (age >= 0 && age < INDEX_COOLDOWN_MS) return false;
    } catch { /* no marker: nothing in flight */ }
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(file, String(Date.now()));
    } catch { /* an unwritable marker costs the dedup, never the index */ }
    return true;
}

/** Index `dir` without waiting for it. Best-effort: the next query refreshes anyway. */
function backgroundIndex(cg: typeof import("./codegraph"), dir: string): void {
    // Inside enigma's own managed directory indexProject refuses by design, so the spawn is a
    // process guaranteed to fail - once per edit for the whole session.
    if (cg.isManagedPath(dir) || !claimIndex(dir)) return;
    try {
        const child = spawn(process.execPath, [process.argv[1], "codegraph", "index", dir], { detached: true, stdio: "ignore", windowsHide: true });
        // Parsing a whole repository is the heaviest thing enigma starts on its own, it is
        // started from a hook rather than asked for, and it outlives the turn - so it runs
        // below the user's own work. Priority only: pinning affinity costs a PowerShell spawn
        // on Windows, which is not a price a hook may pay (see governor.ts).
        deprioritize(child);
        child.unref();
    } catch { /* nothing to do about it here, and a hook must never fail the turn */ }
}

/**
 * What depends on the file just written.
 *
 * Timed to be useful: after the edit lands, while the agent is still on that file and can widen
 * the change, rather than after tests fail. Nothing is emitted when nothing depends on it - the
 * common case for a leaf file, and silence is the correct answer there.
 */
async function postEdit(input: HookInput, dir: string): Promise<void> {
    const file = input.tool_input?.file_path;
    if (!file) return;
    const q = await import("./codegraph-query");
    const cg = await import("./codegraph");
    const project = coveringProject(cg, dir);
    if (!project) return;

    writeState(dir, input.session_id ?? "default", { dirty: true });

    const rel = relative(dir, resolve(file)).split("\\").join("/");
    if (!rel || rel.startsWith("..")) return;
    // `refresh: false` on purpose: the edit is milliseconds old and re-indexing the whole tree on
    // every write would make editing progressively slower. The Stop hook syncs once per turn.
    const trace = q.codeGraphTrace(rel, { project, refresh: false, depth: 1 });
    if (!trace || !trace.hits.length) return;
    const shown = trace.hits.slice(0, BLAST_CAP);
    const more = trace.hits.length - shown.length;
    const lines = shown.map((h) => `  - ${h.name} (${h.kind}) ${h.path}:${h.line}`);
    emit("PostToolUse", `[enigma] Blast radius of ${basename(rel)} - ${trace.hits.length} dependent(s):\n${lines.join("\n")}${more > 0 ? `\n  ... +${more} more` : ""}`);
}

/**
 * Bring the graph back in step with the code, once, at the end of a turn that changed something.
 *
 * Detached so the turn never waits on it, and only when this session actually edited a file:
 * re-indexing after a turn that only read code would be pure cost.
 */
async function stop(input: HookInput, dir: string): Promise<void> {
    const sessionId = input.session_id ?? "default";
    if (!readState(dir, sessionId).dirty) return;
    writeState(dir, sessionId, { dirty: false });
    const cg = await import("./codegraph");
    try {
        const q = await import("./codegraph-query");
        const project = cg.findProjectForCwd(dir);
        if (!project) throw new Error("not indexed yet");
        const fresh = q.codeGraphCheck(project);
        const map = q.codeGraphMap({ project, refresh: false });
        writeStatuslineSnapshot(projectRoot(cg, project, dir), map?.totals.symbols ?? 0, fresh?.stale ?? 0);
    } catch { /* the snapshot is cosmetic; the re-index below is the real work */ }
    backgroundIndex(cg, dir);
}

/**
 * Hook entry. Every event fails soft: a hook that throws would break the session it rides in, and
 * the graph is an accelerator - never a dependency of the turn succeeding.
 */
export async function runCodeGraphHook(event: string, payload: string): Promise<number> {
    try {
        const { readConfig } = await import("./config");
        if (!readConfig().config.codeGraph) return 0;
        const input = parsePayload(payload);
        const dir = projectDir(input);
        if (!existsSync(dir)) return 0;
        if (event === "session-start") await sessionStart(dir);
        else if (event === "post-edit") await postEdit(input, dir);
        else if (event === "stop") await stop(input, dir);
    } catch { /* never break the session */ }
    return 0;
}
