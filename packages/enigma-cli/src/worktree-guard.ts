/**
 * Refuses a `git worktree add` whose directory lands outside the project the agent works in.
 *
 * WHY: agents put worktrees next to the project (`git worktree add ../app-feature`), so the
 * folder that holds the user's projects fills with half-copies of one of them. Measured on one
 * machine: 61 sibling worktrees in two project folders, and over 900 file writes landing in such
 * siblings in two weeks of transcripts. Claude Code's own worktrees live in
 * `<repo>/.claude/worktrees/<name>` (EnterWorktree), which keeps them inside the project, so that
 * is where the refusal points.
 *
 * COST: none of its own. It runs inside `enigma __browser-guard` (browser-guard.ts), whose Claude
 * handlers gain one `if` filter per shell tool for `*worktree*`, and which Kimi, Codex and
 * OpenCode already run before every shell command - so every agent gets it with no new entry.
 *
 * Allowed: anything inside the project root (the main repository when the agent is already in a
 * `.claude/worktrees/` worktree) and anything under the OS temp directory (session scratchpads).
 * A path it cannot resolve (a `$VAR`, a subshell) is let through: this guard stops one measured
 * mistake and must never break an unrelated command.
 */

import { homedir, tmpdir } from "node:os";
import { repoRootOf } from "./private-values";
import { isAbsolute, relative, resolve } from "node:path";

/** The `if` filter patterns that make Claude Code spawn the shared guard for a worktree command. */
export const WORKTREE_PATTERNS = ["*worktree*"];

/** Options of `git worktree add` that take a value, so the value is not mistaken for the path. */
const VALUE_OPTIONS = new Set(["-b", "-B", "--reason"]);

/** A `git ... worktree add` invocation; group 1 is the text after `git`, up to `worktree`. */
const WORKTREE_ADD_RE = /\bgit((?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--[\w-]+(?:=\S+)?))*)\s+worktree\s+add\b/g;

/** Splits shell words, honoring single and double quotes; stops at the first command separator. */
function words(text: string): string[] {
    const out: string[] = [];
    let current = "", quote = "", started = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i]!;
        if (quote) {
            if (c === quote) quote = "";
            else current += c;
            continue;
        }
        if (c === "'" || c === "\"") { quote = c; started = true; continue; }
        if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "\r" || c === ")") break;
        if (/\s/.test(c)) {
            if (started) out.push(current);
            current = ""; started = false;
            continue;
        }
        current += c; started = true;
    }
    if (started) out.push(current);
    return out;
}

/** A shell path as a native absolute path, or null when it cannot be resolved statically. */
function toPath(raw: string, base: string): string | null {
    if (raw === "" || /[$`*?]/.test(raw) || raw.startsWith("(")) return null;
    let path = raw;
    if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) path = homedir() + path.slice(1);
    // Git Bash and MSYS spell a drive as /c/...; Node on Windows needs C:/...
    const drive = /^\/([a-zA-Z])(\/|$)/.exec(path);
    if (drive && process.platform === "win32") path = `${drive[1]!.toUpperCase()}:/${path.slice(3)}`;
    return isAbsolute(path) ? resolve(path) : resolve(base, path);
}

/** The directory the command is in when it reaches `index`: the last `cd`/`Set-Location` before it. */
function dirAt(command: string, index: number, cwd: string): string {
    let dir = cwd;
    const re = /(?:^|[;&|(\n]\s*)(?:cd|Set-Location|pushd)\s+((?:"[^"]*"|'[^']*'|[^\s;&|)]+))/g;
    for (let m = re.exec(command); m && m.index < index; m = re.exec(command)) {
        const next = toPath(m[1]!.replace(/^["']|["']$/g, ""), dir);
        if (next === null) return cwd;
        dir = next;
    }
    return dir;
}

/** A `git worktree add` in a command: the directory git runs in, and the resolved target (null when unknown). */
export interface WorktreeAdd { dir: string; target: string | null; }

/** Every `git worktree add` in a command, resolved against the `cd` and `-C` in front of it. */
export function worktreeAdds(command: string, cwd: string): WorktreeAdd[] {
    const out: WorktreeAdd[] = [];
    WORKTREE_ADD_RE.lastIndex = 0;
    for (let m = WORKTREE_ADD_RE.exec(command); m; m = WORKTREE_ADD_RE.exec(command)) {
        let base = dirAt(command, m.index, cwd);
        const dashC = /-C\s+("[^"]*"|'[^']*'|\S+)/.exec(m[1] ?? "");
        if (dashC) {
            const next = toPath(dashC[1]!.replace(/^["']|["']$/g, ""), base);
            if (next === null) { out.push({ dir: base, target: null }); continue; }
            base = next;
        }
        const args = words(command.slice(m.index + m[0].length));
        let target: string | undefined;
        for (let i = 0; i < args.length; i++) {
            const arg = args[i]!;
            if (arg === "--") { target = args[i + 1]; break; }
            if (VALUE_OPTIONS.has(arg)) { i++; continue; }
            if (arg.startsWith("-")) continue;
            target = arg;
            break;
        }
        out.push({ dir: base, target: target === undefined ? null : toPath(target, base) });
    }
    return out;
}

/** The resolved target of every `git worktree add` in a command; null entries are unknown. */
export function worktreeTargets(command: string, cwd: string): Array<string | null> {
    return worktreeAdds(command, cwd).map((add) => add.target);
}

/** Whether `child` is `parent` or inside it (case-insensitive on Windows). */
function within(child: string, parent: string): boolean {
    const rel = relative(process.platform === "win32" ? parent.toLowerCase() : parent, process.platform === "win32" ? child.toLowerCase() : child);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The roots a worktree may be created under for an agent working in `cwd`; `scratch` is the temp root. */
export function allowedRoots(cwd: string, scratch: string = tmpdir()): string[] {
    const roots = [resolve(scratch)];
    const root = repoRootOf(cwd) ?? resolve(cwd);
    roots.push(root);
    // An agent already inside a Claude Code worktree belongs to the repository that holds it.
    const nested = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]/.exec(root);
    if (nested) roots.push(resolve(nested[1]!));
    return roots;
}

/** The refusal for a command, or "" when every worktree it adds stays inside the project. */
export function worktreeRefusal(command: string, cwd: string, scratch: string = tmpdir()): string {
    for (const { dir, target } of worktreeAdds(command, cwd)) {
        // The project is the one git runs in: a `cd` or `-C` in front of it moves it.
        const roots = allowedRoots(dir, scratch);
        if (target === null || roots.some((root) => within(target, root))) continue;
        const project = roots[roots.length - 1]!;
        return `enigma: this worktree would be created at ${target}, outside the project (${project}), where it clutters the folder that holds the user's projects. Create it inside the project instead: git worktree add ".claude/worktrees/<name>" (where Claude Code's own worktrees go; add \`.claude/worktrees/\` to .gitignore if git status shows it), or under your session scratchpad for a throwaway checkout. If the user explicitly asked for that location, ask them to run the command themselves.`;
    }
    return "";
}

/** The refusal with a trailing newline for the hook's stderr, or "" when the command may run. */
export function worktreeReason(command: string, cwd: string): string {
    if (!/\bworktree\s+add\b/.test(command)) return "";
    const reason = worktreeRefusal(command, cwd);
    return reason === "" ? "" : `${reason}\n`;
}
