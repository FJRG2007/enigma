/**
 * Codex's turn-end and post-edit hooks: the completion gate (`Stop`) and the merged post-edit steps
 * (`PostToolUse` on `apply_patch`), the two enigma gates that used to be Claude Code only.
 *
 * Codex keeps them in `hooks.json` beside config.toml, in the shape of Claude's settings.json. Seen
 * on Codex 0.180: a `Stop` hook answering `{"decision":"block","reason"}` continues the turn with
 * the reason, and `PostToolUse` receives the whole patch as `tool_input.command`. Codex runs a hook
 * only once the user has trusted it in `/hooks`, so new wiring always comes with CODEX_TRUST_NOTICE.
 *
 * Node builtins + deploy modules only (no engine import), like the modules it sits beside.
 */

import { join } from "node:path";
import { enigmaHome } from "./util";
import { readGlobalConfig } from "./config";
import { applyClaudeHook } from "./claude-hooks";
import { existsSync, readFileSync } from "node:fs";
import { isPostEditHookOn } from "./post-edit-deploy";

/** Codex's one file-editing tool. */
const EDIT_MATCHER = "^apply_patch$";

/** Global hooks.json of the default account. */
export function codexHooksPath(): string {
    return join(enigmaHome(), ".codex", "hooks.json");
}

/** Make a hooks.json match the `verify` and post-edit toggles. Returns true when it changed. */
export function applyCodexTurnHooks(hooksPath: string): boolean {
    const stop = { hooks: [{ type: "command", command: "enigma __verify-hook codex", timeout: 330 }] };
    const edit = { matcher: EDIT_MATCHER, hooks: [{ type: "command", command: "enigma __post-edit-hook", timeout: 45 }] };
    const stopChanged = applyClaudeHook(hooksPath, "Stop", "__verify-hook", stop, readGlobalConfig().verify) === "changed";
    const editChanged = applyClaudeHook(hooksPath, "PostToolUse", "__post-edit-hook", edit, isPostEditHookOn()) === "changed";
    return stopChanged || editChanged;
}

/**
 * Re-apply the toggles where enigma already has a hook in the default account's hooks.json. Called
 * when a toggle changes: a Codex enigma was never installed into must not gain hooks from it.
 */
export function refreshCodexTurnHooks(): boolean {
    const path = codexHooksPath();
    try { if (!existsSync(path) || !readFileSync(path, "utf8").includes("enigma __")) return false; } catch { return false; }
    return applyCodexTurnHooks(path);
}
