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
 * mistake and must never break an unrelated command. Only a segment's program position is judged,
 * so a commit message, an `echo` or a `grep` that mentions `git worktree add` is never refused.
 */

import { homedir, tmpdir } from "node:os";
import { repoRootOf } from "./private-values";
import { isAbsolute, relative, resolve } from "node:path";
import { commandSegments, programName, words } from "./shell-words";

/** The `if` filter patterns that make Claude Code spawn the shared guard for a worktree command. */
export const WORKTREE_PATTERNS = ["*worktree*"];

/** Options of `git worktree add` that take a value, so the value is not mistaken for the path. */
const VALUE_OPTIONS = new Set(["-b", "-B", "--reason"]);

/** Programs that only start the next word. */
const WRAPPERS = new Set(["env", "exec", "nohup", "sudo", "time", "command"]);

/** Programs that change the directory the rest of the command runs in. */
const CHANGE_DIR = new Set(["cd", "chdir", "pushd", "set-location", "sl"]);

/** Shells that run a command handed to them as text after `-c`, `-Command` or `/c`. */
const NESTING_SHELLS = new Set(["bash", "sh", "zsh", "powershell", "pwsh", "cmd"]);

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

/** The directory a `cd`/`Set-Location`/`pushd` moves to: `-Path`/`-LiteralPath` value or first operand. */
function changeDirTarget(args: string[]): string | undefined {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (/^-(?:path|literalpath|lp|pspath)$/i.test(arg)) return args[i + 1];
        if (arg.startsWith("-") && arg !== "-") continue;
        return arg;
    }
    return undefined;
}

/** The text a nesting shell runs after `-c`, `-Command` or `/c`, or null when it runs none. */
function nestedCommand(program: string, args: string[]): string | null {
    const flag = program === "cmd" ? /^\/[ck]$/i : program === "powershell" || program === "pwsh" ? /^-(?:c|command)$/i : /^-[a-z]*c$/;
    const at = args.findIndex((a) => flag.test(a));
    return at === -1 ? null : args.slice(at + 1).join(" ");
}

/** The directory operand of `git worktree add <args>`: the first word that is not an option or its value. */
function addTarget(args: string[]): string | undefined {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--") return args[i + 1];
        if (VALUE_OPTIONS.has(arg)) { i++; continue; }
        if (arg.startsWith("-")) continue;
        return arg;
    }
    return undefined;
}

/** A `git worktree add` in a command: the directory git runs in, and the resolved target (null when unknown). */
export interface WorktreeAdd { dir: string; target: string | null; }

/** Every `git worktree add` a command runs, resolved against the `cd` and `-C` in front of it. */
export function worktreeAdds(command: string, cwd: string): WorktreeAdd[] {
    const out: WorktreeAdd[] = [];
    // null once a `cd` moved somewhere that cannot be resolved: every later relative path is unknown.
    let dir: string | null = cwd;
    for (const segment of commandSegments(command)) {
        const all = words(segment.replace(/^[({]\s*/, "").replace(/\s*\)+$/, ""));
        let i = 0;
        while (i < all.length && (all[i] === "&" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(all[i]!) || WRAPPERS.has(programName(all[i]!)))) i++;
        if (i >= all.length) continue;
        const program = programName(all[i]!);
        const args = all.slice(i + 1);
        if (CHANGE_DIR.has(program)) {
            const raw = changeDirTarget(args);
            if (raw !== undefined && dir !== null) dir = toPath(raw, dir);
            continue;
        }
        if (NESTING_SHELLS.has(program)) {
            const nested = nestedCommand(program, args);
            if (nested === null) continue;
            const adds = worktreeAdds(nested, dir ?? cwd);
            out.push(...(dir === null ? adds.map((add) => ({ ...add, target: null })) : adds));
            continue;
        }
        if (program !== "git") continue;
        let base: string | null = dir;
        let j = 0;
        for (; j < args.length; j++) {
            const arg = args[j]!;
            if (arg === "-C") { const next = args[++j]; base = base === null || next === undefined ? null : toPath(next, base); continue; }
            if (arg === "-c") { j++; continue; }
            if (!arg.startsWith("-")) break;
        }
        if (args[j] !== "worktree" || args[j + 1] !== "add") continue;
        if (base === null) { out.push({ dir: dir ?? cwd, target: null }); continue; }
        const target = addTarget(args.slice(j + 2));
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
    if (!/\bworktree\b/.test(command)) return "";
    const reason = worktreeRefusal(command, cwd);
    return reason === "" ? "" : `${reason}\n`;
}
