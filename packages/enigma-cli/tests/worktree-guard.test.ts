/**
 * The worktree guard refuses a `git worktree add` that lands outside the project. The real case:
 * agents created dozens of `../<project>-<feature>` worktrees beside the project, filling the
 * folder that holds the user's projects. Paths are built on disk so repoRootOf finds a real `.git`.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, afterAll } from "bun:test";
import { runBrowserGuardHook } from "@/browser-guard";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { worktreeReason, worktreeRefusal, worktreeTargets } from "@/worktree-guard";

const base = mkdtempSync(join(tmpdir(), "enigma-worktree-guard-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// The folder holding the user's projects, one repository in it, and a scratch root apart from both,
// so the temp-directory allowance does not hide a refusal (everything here lives under tmpdir()).
const projects = join(base, "projects");
const repo = join(projects, "app");
const scratch = join(base, "scratch");
mkdirSync(join(repo, ".git"), { recursive: true });
mkdirSync(join(repo, "packages", "web"), { recursive: true });
mkdirSync(scratch, { recursive: true });

const refused = (command: string, cwd = repo): boolean => worktreeRefusal(command, cwd, scratch) !== "";

test("a sibling worktree is refused, and the refusal names the in-project location", () => {
    expect(refused("git worktree add ../app-feature")).toBe(true);
    expect(refused("git worktree add -b feat/x ../app-x origin/main")).toBe(true);
    expect(refused("git worktree add --detach ../wt-voice-widget")).toBe(true);
    expect(worktreeRefusal("git worktree add ../app-feature", repo, scratch)).toContain(".claude/worktrees/<name>");
});

test("a worktree inside the project or the scratch root is allowed", () => {
    expect(refused("git worktree add .claude/worktrees/feature -b feature")).toBe(false);
    expect(refused(`git worktree add "${join(scratch, "wt-a")}"`)).toBe(false);
    // From a subdirectory, ../.. still lands inside the repository.
    expect(refused("git worktree add ../../.claude/worktrees/b", join(repo, "packages", "web"))).toBe(false);
});

test("the directory is resolved against cd and -C, not only the session cwd", () => {
    expect(refused(`cd "${repo}" && git worktree add ../app-y`, projects)).toBe(true);
    expect(refused(`cd "${repo}" && git worktree add .claude/worktrees/y`, projects)).toBe(false);
    expect(refused(`git -C "${repo}" worktree add ../app-z`, scratch)).toBe(true);
    expect(refused(`git -C "${repo}" worktree add .claude/worktrees/z`, scratch)).toBe(false);
});

test("an agent inside a Claude Code worktree may add another one beside it in the same repository", () => {
    const nested = join(repo, ".claude", "worktrees", "a");
    mkdirSync(nested, { recursive: true });
    // A linked worktree has a .git FILE; a directory is enough for repoRootOf.
    mkdirSync(join(nested, ".git"), { recursive: true });
    expect(refused("git worktree add ../b", nested)).toBe(false);
    expect(refused("git worktree add ../../../../app-c", nested)).toBe(true);
});

test("what cannot be resolved, and what does not add a worktree, passes", () => {
    expect(worktreeTargets("git worktree add \"$WT\" -b x", repo)).toEqual([null]);
    expect(refused("git worktree add \"$WT\"")).toBe(false);
    expect(refused("git worktree list")).toBe(false);
    expect(refused("git worktree remove ../app-feature")).toBe(false);
    expect(worktreeReason("echo 'see git worktree docs'", repo)).toBe("");
});

test("every worktree in a chained command is judged", () => {
    expect(refused("git worktree add .claude/worktrees/ok && git worktree add ../app-bad")).toBe(true);
});

test("the shared browser-guard hook entry refuses it end to end", () => {
    const payload = (command: string): string => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: repo });
    // The default scratch root is tmpdir(), which holds this whole fixture, so only a path outside
    // it can be refused through the hook: a drive or filesystem root never is a project.
    const outside = process.platform === "win32" ? "C:/enigma-worktree-guard-probe" : "/enigma-worktree-guard-probe";
    expect(runBrowserGuardHook(payload(`git worktree add ${outside}`), () => false, () => true)).toBe(2);
    expect(runBrowserGuardHook(payload("git worktree add .claude/worktrees/ok"), () => false, () => true)).toBe(0);
    // worktree-guard off lets the user's own layout through.
    expect(runBrowserGuardHook(payload(`git worktree add ${outside}`), () => false, () => false)).toBe(0);
});

test("a worktree command written into a file through a heredoc is data, not a command", () => {
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat > notes.md <<'EOF'\ngit worktree add C:/elsewhere/x\nEOF" }, cwd: repo });
    expect(runBrowserGuardHook(payload, () => false, () => true)).toBe(0);
});

test("a command that only mentions a worktree add in an argument is not refused", () => {
    expect(refused("git commit -m \"docs: avoid git worktree add ../x\"")).toBe(false);
    expect(refused("echo \"run git worktree add ../app-x\"")).toBe(false);
    expect(refused("grep -rn \"git worktree add ../\" docs")).toBe(false);
    expect(refused("gh pr create --body 'agents ran git worktree add ../foo; now refused'")).toBe(false);
});

test("a command handed to another shell, or behind a wrapper, is still judged", () => {
    expect(refused("bash -c \"git worktree add ../app-n\"")).toBe(true);
    expect(refused("pwsh -Command \"git worktree add ../app-n\"")).toBe(true);
    expect(refused("env GIT_TRACE=1 git worktree add ../app-n")).toBe(true);
    expect(refused("(cd packages && git worktree add ../../app-n)")).toBe(true);
});

test("Set-Location -Path resolves the path, not the parameter name", () => {
    expect(refused(`Set-Location -Path "${repo}"; git worktree add .claude/worktrees/p`, projects)).toBe(false);
    expect(refused(`Set-Location -Path "${repo}"; git worktree add ../app-p`, projects)).toBe(true);
    expect(refused(`Set-Location -LiteralPath "${repo}"; git worktree add ../app-p`, projects)).toBe(true);
    // A cd to an unresolvable place makes every later relative target unknown, so it passes.
    expect(refused("cd \"$WORK\" && git worktree add ../app-q")).toBe(false);
});
