/**
 * Codex's completion gate and post-edit steps: the wiring in hooks.json, the answer Codex accepts
 * on `Stop`, one payload per file of an `apply_patch`, and who wrote each user message of a rollout.
 * The payload and record shapes were captured from Codex 0.180. Temp HOME, set BEFORE import.
 */
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test, expect, afterAll } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const HOME = mkdtempSync(join(tmpdir(), "enigma-codex-hooks-"));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;

const { patchPayloads } = await import("../src/post-edit-hook");
const { applyCodexTurnHooks, codexHooksPath, refreshCodexTurnHooks } = await import("../src/codex-hooks");
const { lastHumanPrompts, userTyped } = await import("../src/claude-transcripts");

const ENTRY = join(import.meta.dir, "..", "src", "bin", "enigma.ts");
const TIMEOUT = 30_000;

// A child may still hold the folder for a moment on Windows; a leftover temp dir fails nothing.
afterAll(() => { try { rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left for the OS to clean */ } });

function config(values: Record<string, unknown>): void {
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify(values));
}

function run(args: string[], input: unknown, cwd = HOME): { status: number; stdout: string; stderr: string; } {
    const r = spawnSync(process.execPath, [ENTRY, ...args], { cwd, encoding: "utf8", input: JSON.stringify(input), windowsHide: true, env: { ...process.env, HOME, USERPROFILE: HOME, ENIGMA_CONFIG_HOME: HOME, ENIGMA_SELF_AUDIT: "0" } });
    return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

test("both hooks follow their toggles and leave the user's own hooks alone", () => {
    const path = codexHooksPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "my-notifier" }] }] } }));
    // No enigma hook yet: a toggle must not wire a Codex enigma was never installed into.
    expect(refreshCodexTurnHooks()).toBe(false);
    config({});
    expect(applyCodexTurnHooks(path)).toBe(true);
    expect(applyCodexTurnHooks(path)).toBe(false);
    const hooks = JSON.parse(readFileSync(path, "utf8")).hooks;
    expect(hooks.Stop.map((g: { hooks: Array<{ command: string; }>; }) => g.hooks[0]!.command)).toEqual(["my-notifier", "enigma __verify-hook codex"]);
    expect(hooks.PostToolUse[0].matcher).toBe("^apply_patch$");
    config({ verify: false, trim: false, guardrails: false, codeGraph: false, autoLint: false });
    expect(refreshCodexTurnHooks()).toBe(true);
    const off = JSON.parse(readFileSync(path, "utf8")).hooks;
    expect(off.Stop).toHaveLength(1);
    expect(off.PostToolUse).toBeUndefined();
});

test("a patch becomes one payload per written file, and any other tool is left as it is", () => {
    const command = "*** Begin Patch\n*** Add File: src/new file.ts\n+x\n*** Update File: old.ts\n*** Move to: moved.ts\n@@\n-a\n+b\n*** Delete File: gone.ts\n*** End Patch";
    const files = patchPayloads(JSON.stringify({ tool_name: "apply_patch", cwd: HOME, tool_input: { command } }))!.map((p) => JSON.parse(p).tool_input.file_path);
    expect(files).toEqual([resolve(HOME, "src/new file.ts"), resolve(HOME, "moved.ts")]);
    expect(patchPayloads(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "a.ts" } }))).toBeNull();
    expect(patchPayloads("not json")).toBeNull();
});

test("a patch that breaks a rule is refused with the finding of every file", () => {
    config({ trim: true, guardrails: true, codeGraph: false, checks: false });
    // db-uuid-pk: an auto-increment primary key is a block-severity violation.
    writeFileSync(join(HOME, "a.sql"), "CREATE TABLE users (id SERIAL PRIMARY KEY);\n");
    writeFileSync(join(HOME, "b.ts"), "export const b = 1;\n\n\n");
    const command = "*** Begin Patch\n*** Add File: a.sql\n+x\n*** Add File: b.ts\n+x\n*** End Patch";
    const r = run(["__post-edit-hook"], { hook_event_name: "PostToolUse", tool_name: "apply_patch", cwd: HOME, tool_input: { command } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("a.sql");
    // The second file still got its steps: the trimmer removed its trailing blank lines.
    expect(readFileSync(join(HOME, "b.ts"), "utf8")).toBe("export const b = 1;\n");
}, TIMEOUT);

test("a denied stop answers in the shape each host reads", () => {
    config({});
    const payload = { hook_event_name: "Stop", session_id: "s1", cwd: HOME, stop_hook_active: false, last_assistant_message: "I finished tasks 1-4. Shall I continue with tasks 5-8?" };
    const codex = JSON.parse(run(["__verify-hook", "codex"], payload).stdout);
    expect(codex.decision).toBe("block");
    expect(codex.reason).toContain("enigma verify");
    const claude = JSON.parse(run(["__verify-hook"], { ...payload, session_id: "s2" }).stdout);
    expect(claude.hookSpecificOutput.hookEventName).toBe("Stop");
}, TIMEOUT);

test("only what the person typed in a Codex rollout counts as theirs", () => {
    const record = (text: string, type?: string): string => JSON.stringify({ timestamp: "2026-12-25T10:00:00Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }], ...(type ? { internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type } }] } } : {}) } });
    const path = join(HOME, "rollout.jsonl");
    writeFileSync(path, [
        record("# AGENTS.md instructions\nrules@example.com", "agents_md"),
        record("añade a ana@example.com como coautora", "user"),
        record("<hook_prompt hook_run_id=\"stop:1\">invented@example.com</hook_prompt>", "harness"),
        // A rollout from before the labels.
        record("<environment_context>env@example.com</environment_context>"),
        record("y sube los cambios"),
    ].join("\n"));
    expect(lastHumanPrompts(path, 10)).toEqual(["y sube los cambios", "añade a ana@example.com como coautora"]);
    expect(userTyped(path, "ana@example.com")).toBe(true);
    expect(userTyped(path, "invented@example.com")).toBe(false);
    expect(userTyped(path, "rules@example.com")).toBe(false);
});
