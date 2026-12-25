/**
 * The one post-edit hook: auto-lint, EOF trim, guardrails and the code graph's blast radius, in one
 * process - and, since the launcher runs it, in one process that is not the binary.
 *
 * They were four separate PostToolUse entries in settings.json, and on a host where starting a
 * process is expensive that is what the user feels as input lag. Measured on Windows 11 with
 * Defender real-time on: the ~99 MB Bun binary costs ~100 ms warm but 0.8-3.3 s cold, and hours of
 * memory churn evict the image from the standby cache - so in a long session "cold" is the common
 * case, not the outlier. Four entries paid that four times per edit for work whose own runtime is
 * milliseconds; a turn with five edits paid it twenty times. One entry pays it once.
 *
 * THE OTHER HALF OF THE SAVING IS WHICH RUNTIME PAYS IT. `enigma` is an npm launcher that spawns
 * the binary, so every hook cost a Node start AND a Bun start - measured here at 290-6109 ms for
 * `enigma --version`, against 109-1658 ms for the binary alone and 112-874 ms for `node -e 0`.
 * Every step this hook runs is already Node-compatible (the graph included - it is bundled to
 * `dist/post-edit.js` by tsup), so the launcher imports the bundle and answers the hook itself
 * instead of spawning the binary. What the model gets back is identical; the process count is one.
 *
 * Ordering is the second reason, and it was a latent race rather than a preference. As separate
 * entries the host is free to run them concurrently, so guardrails could scan the file either
 * before or after the trimmer rewrote it and nothing declared a winner. In one process the order is
 * stated: the step that writes runs first, then the steps that read.
 *
 * Each step is gated on its OWN toggle here rather than by being absent from settings.json, because
 * one entry cannot encode three toggles. That is also stricter than the wiring it replaces:
 * readConfig() layers the repo-local .enigma.json over the global one, so a project that turns trim
 * off now turns it off for the hook too - which three globally-wired entries never did.
 *
 * Exit codes: 2 when guardrails BLOCKs, because its stderr is the channel Claude Code feeds back to
 * the model, and 0 otherwise. A blocked edit skips the blast radius deliberately - the model is
 * about to redo the write, so the graph note would be describing an edit that is being taken back.
 */

import { resolve } from "node:path";

/**
 * Run the enabled post-edit steps against one PostToolUse payload, from Claude Code or Codex.
 *
 * Every step fails soft. This hook rides along inside someone's turn and none of its four jobs is
 * a dependency of that turn succeeding, so a step that throws is dropped rather than surfaced. The
 * two things never swallowed are a guardrails BLOCK and a lint finding, which are the whole point
 * of the channel.
 */
export async function runPostEditHook(payload: string): Promise<number> {
    const patch = patchPayloads(payload);
    if (!patch) return runPostEditSteps(payload);
    // Codex reads a hook's stdout as ONE JSON object, while the steps write notes and one object
    // per file. Collected here and handed over as a single `additionalContext`.
    const notes: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { notes.push(hookNote(String(chunk))); return true; }) as typeof process.stdout.write;
    let code = 0;
    try { for (const one of patch) if (await runPostEditSteps(one) === 2) code = 2; }
    finally { process.stdout.write = write; }
    const additionalContext = notes.filter(Boolean).join("\n");
    // On a block the model reads stderr, and Codex ignores stdout.
    if (code !== 2 && additionalContext) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } })}\n`);
    return code;
}

/**
 * One payload per file for a Codex `apply_patch` call, whose input is the patch text and may write
 * several files, or null for any other tool. The steps only need the path: what the edit changed
 * comes from git. A deleted file has nothing left to check.
 */
export function patchPayloads(payload: string): string[] | null {
    let input: { tool_name?: unknown; cwd?: unknown; tool_input?: { command?: unknown; }; };
    try { input = JSON.parse(payload); } catch { return null; }
    if (input?.tool_name !== "apply_patch" || typeof input.tool_input?.command !== "string") return null;
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
    const files: string[] = [];
    for (const line of input.tool_input.command.split(/\r?\n/)) {
        const m = /^\*\*\* (Add File|Update File|Move to): (.+?)\s*$/.exec(line);
        if (!m) continue;
        // A move writes its target; the path named by the `Update File` line before it is gone.
        if (m[1] === "Move to") files.pop();
        files.push(resolve(cwd, m[2]!));
    }
    return [...new Set(files)].map((file_path) => JSON.stringify({ ...input, tool_input: { file_path } }));
}

/** The text of one step's stdout: its `additionalContext` when it wrote the hook JSON, else as is. */
function hookNote(chunk: string): string {
    try { return String(JSON.parse(chunk).hookSpecificOutput.additionalContext); } catch { return chunk.trim(); }
}

/** The enabled steps over one edited file. */
async function runPostEditSteps(payload: string): Promise<number> {
    let config;
    try {
        const { readConfig } = await import("./config");
        config = readConfig().config;
    } catch {
        // No readable config means no toggle can be honoured, and running all four on a guess is
        // the wrong way to be wrong: it spends the process this module exists to save.
        return 0;
    }
    // Auto-lint FIRST, because it rewrites the file: the formatter can leave or take a trailing
    // newline, and the trimmer is what settles the end of the file afterwards.
    let blocked = 0;
    if (config.autoLint) {
        try { blocked = await runLintStep(payload); }
        catch { /* a formatter failure must not deny an edit that broke no rule */ }
    }
    // The trimmer writes the file; guardrails and the graph read it. Order, not luck.
    if (config.trim) {
        try {
            const { runTrimHook } = await import("./trim");
            await runTrimHook(payload);
        } catch { /* a silent tidy never breaks the turn */ }
    }
    if (config.guardrails) {
        try {
            const { runGuardrailsHook } = await import("./guardrails");
            if (runGuardrailsHook(payload) === 2) return 2;
        } catch { /* a rule-engine failure must not deny an edit that broke no rule */ }
    }
    // A lint finding blocks like a guardrails BLOCK does, and for the same reason - the model is
    // about to redo the write - so the blast radius below would describe an edit being taken back.
    if (blocked === 2) return 2;
    // Convention checks: start the background judge now, so its verdict is on disk before the
    // turn ends. Only a glob test when no check applies; never waits on anything.
    if (config.checks !== false) {
        try {
            const { scheduleForEdit } = await import("./checks-judge");
            scheduleForEdit(payload);
        } catch { /* checks are an extra; an edit never fails over them */ }
    }
    if (config.codeGraph) {
        try {
            const { runCodeGraphHook } = await import("./codegraph-hook");
            await runCodeGraphHook("post-edit", payload);
        } catch { /* the graph is an accelerator, never a dependency */ }
    }
    return 0;
}

/** Files the linter has rules for. Anything else is not worth loading it to find out. */
const LINTABLE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|rs|prisma|ipynb|astro|vue|svelte)$/i;

/** Findings printed before the rest are counted. Twenty is already more than anyone reads. */
const MAX_FINDINGS = 20;

/**
 * Fix the edited file with @enigmax/linter and report what it could not fix.
 *
 * THE STEP THAT ONLY RUNS UNDER NODE, and the asymmetry is deliberate rather than an oversight.
 * The linter is installed on demand into `~/.enigma/linter`, outside this package, so loading it
 * means resolving a path the build never saw - and a Bun-compiled binary cannot: both
 * `import(pathToFileURL(...))` and `createRequire(...)` fail there with "cannot find package",
 * because a standalone executable does not walk node_modules for a module it loads at runtime.
 * Node does, which is why this hook's real host is the launcher (`bin/enigma.mjs` imports
 * `dist/post-edit.js` and never spawns the binary for an edit). Reached through the binary the
 * step no-ops, and nothing else changes.
 *
 * Returns 2 when the edit introduced a finding, which is the channel Claude Code feeds back to the
 * model. Findings the file already had are left out: they are not what the model just wrote.
 */
async function runLintStep(payload: string): Promise<number> {
    let input: EditInput | undefined;
    try { input = JSON.parse(payload)?.tool_input; } catch { return 0; }
    const file = input?.file_path;
    if (!file || !LINTABLE.test(file)) return 0;

    const { join } = await import("node:path");
    const { homedir } = await import("node:os");
    const { createRequire } = await import("node:module");
    const { readFileSync, writeFileSync } = await import("node:fs");

    const dir = process.env.ENIGMA_LINT_DIR || join(homedir(), ".enigma", "linter");
    let linter: { fixText(file: string, text: string): string; lintText(file: string, text: string): LintViolation[]; };
    // Not installed yet, or a host that cannot resolve it: a no-op that self-heals the moment the
    // background install lands, rather than an error about a feature the user did not ask for now.
    try { linter = createRequire(join(dir, "noop.js"))("@enigmax/linter"); } catch { return 0; }

    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { return 0; }
    // A Write, or an Edit whose new text is ambiguous, cannot be undone from the payload; the
    // committed copy is the next best baseline. Only a file git has never seen is judged whole.
    const before = textBeforeEdit(text, input!) ?? await committedText(file);
    // The fixer rewrites the WHOLE file. On a file that already broke a fixable rule it would also
    // rewrite lines the edit never touched (reordering every import of a legacy module), putting
    // code nobody wrote into someone else's diff - so it runs only where it is a no-op on the old text.
    if (before === null || linter.fixText(file, before) === before) {
        const fixed = linter.fixText(file, text);
        if (fixed !== text) {
            try { writeFileSync(file, fixed); text = fixed; } catch { /* read-only, so report on what is there */ }
        }
    }

    // Only what THIS edit introduced. A finding the file already had is not the model's to fix now,
    // and reporting it turned every edit to a legacy file into a block listing lines nobody touched.
    // Clean file, no output, no tokens. Silence is what makes this affordable to run on every edit.
    const found = linter.lintText(file, text);
    if (!found.length) return 0;
    const baseline = before === null ? null : linter.lintText(file, before);
    const violations = followsFileStyle(introducedViolations(found, text, baseline, before), baseline);
    if (!violations.length) return 0;

    const shown = violations.slice(0, MAX_FINDINGS).map((v) => `${v.line}:${v.column} ${v.severity === "error" ? "error" : "warn"} ${v.rule} - ${v.message}`);
    if (violations.length > MAX_FINDINGS) shown.push(`...and ${violations.length - MAX_FINDINGS} more`);
    process.stderr.write(`enigmax-lint ${file}\n${shown.join("\n")}\n`);
    return 2;
}

/** The `tool_input` fields of Edit, MultiEdit and Write that the lint step reads. */
interface EditInput {
    file_path?: string;
    old_string?: string;
    new_string?: string;
    replace_all?: boolean;
    edits?: { old_string?: string; new_string?: string; replace_all?: boolean; }[];
}

/**
 * The file as it was before an Edit/MultiEdit, rebuilt by undoing its replacements in reverse, or
 * null when it cannot be rebuilt (a Write, an empty replacement, text no longer found or found more
 * than once so the edited occurrence is ambiguous). Null means
 * every finding is reported: a baseline that might be wrong could hide one the edit introduced.
 */
export function textBeforeEdit(after: string, input: EditInput): string | null {
    const edits = input.edits ?? (input.old_string === undefined ? [] : [input]);
    if (!edits.length) return null;
    let text = after;
    for (const edit of [...edits].reverse()) {
        const { old_string: prev, new_string: next } = edit;
        if (prev === undefined || !next || !text.includes(next)) return null;
        if (!edit.replace_all && text.indexOf(next) !== text.lastIndexOf(next)) return null;
        text = edit.replace_all ? text.split(next).join(prev) : text.replace(next, () => prev);
    }
    return text;
}

/**
 * The findings in `after` that `before` did not already have. Matched by rule and the trimmed
 * source line rather than by line number, so an edit that shifts the rest of the file does not
 * make every finding below it look new; counted, so a second copy of an old finding still reports.
 */
export function introducedViolations(found: LintViolation[], after: string, baseline: LintViolation[] | null, before: string | null): LintViolation[] {
    if (!baseline || before === null) return found;
    const key = (v: LintViolation, lines: string[]): string => `${v.rule}\0${(lines[v.line - 1] ?? "").trim()}`;
    const beforeLines = before.split("\n");
    const afterLines = after.split("\n");
    const known = new Map<string, number>();
    for (const v of baseline) known.set(key(v, beforeLines), (known.get(key(v, beforeLines)) ?? 0) + 1);
    return found.filter((v) => {
        const left = known.get(key(v, afterLines)) ?? 0;
        if (!left) return true;
        known.set(key(v, afterLines), left - 1);
        return false;
    });
}

/**
 * Drop style findings for a rule the file already breaks. A file written with single quotes or
 * unsorted imports has an established style, and an edit that matches it is correct there - asking
 * for double quotes on one new line would leave the file inconsistent. Audit findings always stay.
 */
export function followsFileStyle(found: LintViolation[], baseline: LintViolation[] | null): LintViolation[] {
    if (!baseline) return found;
    const established = new Set(baseline.filter((v) => v.category === "style").map((v) => v.rule));
    return found.filter((v) => v.category !== "style" || !established.has(v.rule));
}

/** The file as committed at HEAD, or null when it is untracked, outside a repository or git fails. */
async function committedText(file: string): Promise<string | null> {
    const { basename, dirname } = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    try {
        return execFileSync("git", ["show", `HEAD:./${basename(file)}`], { cwd: dirname(file), encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch { return null; }
}

/** What the linter reports back. Declared here because the package is resolved at runtime. */
interface LintViolation {
    line: number;
    column: number;
    severity: string;
    category?: string;
    rule: string;
    message: string;
}
