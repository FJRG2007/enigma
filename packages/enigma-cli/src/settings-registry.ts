/**
 * The single registry of user-configurable enigma options. Pure data layer: each
 * option is declared once with a `read`/`write` pair, so every surface (the Ink
 * settings TUI and the `enigma config` command) consumes the same definitions.
 *
 * Options span two storage layers - enigma's own .enigma.json runtime toggles
 * (config.ts) and each agent's native config files (claude.ts / permissions.ts) -
 * but the registry hides that behind a uniform boolean interface. No UI or I/O
 * framework is imported here, so it stays cheap to load from any surface.
 */

import * as conf from "./config";
import { ConfigLockedError } from "./config-lock";
import { AGENTS } from "./agents";
import { setKimiTrust } from "./kimi";
import * as claudeCfg from "./claude";
import { setTrim } from "./trim-deploy";
import { setVerify } from "./verify-deploy";
import { clampCapPercent } from "./governor";
import { applyMcpToggle } from "./mcp-deploy";
import { setCiWatch } from "./ci-watch-deploy";
import { applyGitPushGuard } from "./push-guard";
import { applyDashboardMode } from "./dashboard";
import { parseSubagentLimit } from "./subagents";
import { isAutoLintOn, setAutoLint } from "./lint";
import { applyGateToggle } from "./command-deploy";
import { setGuardrails } from "./guardrails-deploy";
import type { GuardListMeta } from "./guard-config";
import { parseTrivialLines } from "./gate/triviality";
import { TOOL_NAMES, accountExists } from "./accounts";
import { applyCodeGraphWiring } from "./codegraph-deploy";
import { applyHandoffWiring, parseRelayAt, setRelay } from "./handoff-deploy";
import { BYPASS_GLOBAL_ONLY, BYPASS_SUPPORTED, getBypass, setBypass } from "./permissions";
import { getGhTelemetryCached, ghTelemetryBlocker, hasGhCli, setGhTelemetry } from "./github";
import { applySubagentWiring, parseCompactWindow, parseSubagentTurns } from "./subagent-deploy";
import { GUARD_PROTECTIONS, GUARD_LISTS, readGlobalGuard, setGuardProtection, setGuardList } from "./guard-config";

export type Scope = "global" | "local";

/** Keys of EnigmaConfig whose value is a boolean (the on/off toggles). */
type BooleanConfigKey = { [K in conf.EnigmaConfigKey]: conf.EnigmaConfig[K] extends boolean ? K : never }[conf.EnigmaConfigKey];

/**
 * `error` is set when the write could not be performed at all (as opposed to `changed:
 * false`, which means the value was already what was asked for). Without it every
 * surface re-read the setting and reported success for a write that never happened.
 */
export interface ApplyResult { path?: string; changed: boolean; error?: string; }

export interface Setting {
    /** Stable CLI key (kebab-case) used by `enigma config <key>`. */
    key: string;
    label: string;
    hint: string;
    /** True when the underlying config is user-global only (no project-local form). */
    globalOnly?: boolean;
    /**
     * True when changing this toggle alters the deployed agent memory file, so the
     * surface must re-render that file and prompt for an agent restart after writing.
     */
    affectsMemory?: boolean;
    /**
     * True when this setting is consumed by a skill (declared in its skill.json config), so
     * changing it re-renders that skill's deployed SKILL.md - config-in-skill instead of the
     * always-on memory file. The surface calls applySkillConfig and prompts for a restart.
     */
    affectsSkills?: boolean;
    /**
     * On/off face of the setting. A multi-value (choice) setting still implements this
     * as "is it enabled" (read) and "enable to the default value / disable" (write), so
     * the boolean TUI and `config <key> <on|off>` keep working unchanged.
     */
    read(scope: Scope): boolean;
    write(value: boolean, scope: Scope): ApplyResult;
    /**
     * Present only on choice (enum) settings. `choices` is the full value set including
     * the "off" value; `readChoice`/`writeChoice` get and set the exact value so the CLI
     * can accept e.g. `config output-style ultra` on top of the on/off face above.
     * `offChoice` names the choice that counts as "off" for display color/boolean face
     * (default "off") - e.g. gh-telemetry's off value is "disabled".
     */
    choices?: readonly string[];
    offChoice?: string;
    readChoice?(scope: Scope): string;
    writeChoice?(value: string, scope: Scope): ApplyResult;
    /**
     * Present only on list settings (a managed string list, e.g. guard block/allow
     * globs and custom secret patterns). `listValues` reads the current items;
     * `addItem`/`removeItem` mutate one entry. The boolean face (`read`) reports
     * whether the list is non-empty so the on/off surfaces still render a sensible
     * value, and `write` is a no-op (lists are edited through add/remove only).
     */
    /**
     * Present only on free-text "value" settings (a single string, e.g. a model id, API base
     * URL or API key). `readValue` returns the current string (a secret setting returns a
     * non-empty sentinel, never the real value); `writeValue` persists it (empty clears).
     * `secret: true` marks a credential so surfaces show "(set)" instead of the value and the
     * TUI never echoes it. The boolean face (`read`) reports whether the value is non-empty.
     */
    kind?: "list" | "value";
    secret?: boolean;
    /** Placeholder/help shown by the add-item input (list) or value input. */
    itemHint?: string;
    valueHint?: string;
    /** What a blank value means, shown instead of "(default)" when that word would mislead. */
    unsetLabel?: string;
    /** How readValue shows a stored 0 ("auto", "off"), so a default of 0 is reported the same way. */
    zeroLabel?: string;
    readValue?(scope: Scope): string;
    writeValue?(value: string, scope: Scope): ApplyResult;
    /**
     * Throws (with the message writeValue would throw) when `value` is not acceptable, writing
     * nothing. Lets a batch validate every pair before the first write; a value setting without
     * it accepts any string.
     */
    checkValue?(value: string): void;
    listValues?(scope: Scope): string[];
    addItem?(item: string, scope: Scope): ApplyResult;
    removeItem?(item: string, scope: Scope): ApplyResult;
}

export interface Category {
    title: string;
    blurb: string;
    settings: Setting[];
}

/** Declare an .enigma.json runtime toggle as a registry setting. */
function enigmaToggle(key: string, field: BooleanConfigKey, label: string, hint: string, affectsMemory = false): Setting {
    return {
        key, label, hint, affectsMemory,
        read: () => conf.readConfig().config[field],
        write: (value, scope) => ({ path: conf.setEnigmaToggle(field, value, scope), changed: true }),
    };
}

/**
 * Declare a string-valued .enigma.json setting. It exposes a boolean face (enabled =
 * value is not `offValue`; enabling sets `enabledDefault`) so the on/off TUI and CLI
 * still drive it, plus choice accessors so the CLI can set an exact value.
 */
function enigmaChoice(
    key: string, field: conf.EnigmaConfigKey, label: string, hint: string,
    choices: readonly string[], enabledDefault: string, affectsMemory = false, offValue = "off", affectsSkills = false,
): Setting {
    return {
        key, label, hint, affectsMemory, affectsSkills, choices, offChoice: offValue,
        read: () => conf.readConfig().config[field] !== offValue,
        write: (value, scope) => ({ path: conf.setEnigmaValue(field, value ? enabledDefault : offValue, scope), changed: true }),
        readChoice: () => String(conf.readConfig().config[field]),
        writeChoice: (value, scope) => ({ path: conf.setEnigmaValue(field, value, scope), changed: true }),
    };
}

/** Persist the dashboard mode and apply its side effects (hosts entry, daemon). */
function setDashboard(value: string, scope: Scope): ApplyResult {
    const path = conf.setEnigmaValue("dashboard", value, scope);
    applyDashboardMode(value as conf.DashboardMode);
    return { path, changed: true };
}

/** Persist the compress toggle and deploy/remove the MCP server immediately. */
function setCompress(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("compress", on, scope);
    applyMcpToggle(scope);
    return { path, changed: true };
}

/** Persist the browser toggle and (de)register the Chrome DevTools MCP server across agents. */
function setBrowser(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("browser", on, scope);
    applyMcpToggle(scope);
    return { path, changed: true };
}

/** Persist the headless choice; the browser launcher reads it each time it starts Chrome. */
function setBrowserHeadless(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("browserHeadless", on, scope);
    applyMcpToggle(scope);
    return { path, changed: true };
}

/** Persist the relay threshold and rewrite the relay mod (or remove it at 0). */
function setRelayAt(tokens: number): ApplyResult {
    const path = conf.setEnigmaValue("relayAt", tokens, "global");
    applyHandoffWiring();
    return { path, changed: true };
}

/** Persist the compact window and write it into every Claude settings.json enigma manages. */
function setCompactWindow(tokens: number): ApplyResult {
    const path = conf.setEnigmaValue("compactWindow", tokens, "global");
    applySubagentWiring();
    return { path, changed: true };
}

/** Persist the subagent turn cap and rewrite (or remove) the general-purpose override it lives in. */
function setSubagentTurns(turns: number): ApplyResult {
    const path = conf.setEnigmaValue("subagentTurns", turns, "global");
    applySubagentWiring();
    return { path, changed: true };
}

/** Persist the subagent compact window and rewrite (or remove) the general-purpose override it lives in. */
function setSubagentCompactWindow(tokens: number): ApplyResult {
    const path = conf.setEnigmaValue("subagentCompactWindow", tokens, "global");
    applySubagentWiring();
    return { path, changed: true };
}

/** Persist the mechanical subagent's model and rewrite (or remove) its agent file. */
function setSubagentMechanicalModel(model: string): ApplyResult {
    const path = conf.setEnigmaValue("subagentMechanicalModel", model, "global");
    applySubagentWiring();
    return { path, changed: true };
}

/** Persist the codeGraph toggle and (de)register the enigma MCP server, which hosts its tools. */
function setCodeGraph(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("codeGraph", on, scope);
    applyMcpToggle(scope);
    // The MCP tools are the pull half; the hooks are the push half. Both follow the one toggle, so
    // enabling never leaves the graph half-wired - available but never arriving.
    applyCodeGraphWiring();
    return { path, changed: true };
}

/**
 * Persist the recall toggle, deploy/remove the MCP server (so the agent can reach the
 * enigma_recall tools), and on enable kick a background sync so memory appears without a
 * manual `enigma recall sync`. Memory-affecting: the agent's instruction file gains a
 * "use recall" note when on (stripped when off), so a restart is needed to pick it up.
 */
function setRecall(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("recall", on, scope);
    applyMcpToggle(scope);
    if (on) {
        // Deferred, best-effort: build the store from existing transcripts right away.
        // Dynamic import keeps this light module free of the bun:sqlite-heavy recall code.
        setTimeout(() => {
            import("./recall").then(async (r) => { try { r.syncRecall(); await r.enrichRecall(); } catch { /* best-effort */ } }).catch(() => { /* recall unavailable */ });
        }, 0);
    }
    return { path, changed: true };
}

/**
 * Hand gh's telemetry setting to gh, reporting why when gh cannot take it. The setting
 * lives in gh's own config, not enigma's, so this is the one write that can fail for a
 * reason entirely outside enigma - and the reason has to reach the user.
 */
function writeGhTelemetry(enabled: boolean): ApplyResult {
    const changed = setGhTelemetry(enabled);
    if (changed === null) return { changed: false, error: ghTelemetryBlocker() ?? "gh refused the change" };
    return { changed };
}

/**
 * Persist the status-bar preference and apply it to Claude's settings.json immediately.
 *
 * The flag is the intent and settings.json is the effect, the same split `setGate` uses.
 * Storing only the effect would make "the user turned it off" indistinguishable from
 * "never installed", and `syncDeployed` - which re-asserts on-by-default wiring on every
 * update - would silently reinstall a bar they deliberately removed.
 *
 * A statusline the user wrote themselves is never overwritten, so turning this on while
 * one is configured cannot take effect; that reports an error rather than the silent
 * no-op every surface would render as success.
 */
function setStatusline(on: boolean, scope: Scope): ApplyResult {
    if (on && claudeCfg.hasCustomClaudeStatusline(scope)) {
        return { changed: false, error: "a different statusLine is already set in Claude Code's settings.json - remove it first" };
    }
    const path = conf.setEnigmaToggle("statusline", on, scope);
    claudeCfg.setClaudeStatusline(scope, on);
    return { path, changed: true };
}

/**
 * Persist the whole-machine-search refusal and write it into Claude's settings.json now.
 *
 * Same intent/effect split as `setStatusline`, and needed for the same reason: the deny
 * rules alone cannot say whether a user removed them on purpose, so `syncDeployed` would
 * put back a guard they deliberately took out.
 */
function setSearchGuard(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("searchGuard", on, scope);
    claudeCfg.setClaudeSearchGuard(scope, on);
    return { path, changed: true };
}

/**
 * Persist the push guard at git's level and apply it to the global git config now.
 *
 * Same intent/effect split as `setSearchGuard`: without the flag, sync could not tell a removed
 * entry from one that was never installed. A failed git config write is reported, not hidden.
 */
function setGitPushGuard(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("gitPushGuard", on, scope);
    if (applyGitPushGuard(on) === "refused") return { path, changed: true, error: "could not update the global git config (locked, read-only or malformed)" };
    return { path, changed: true };
}

/**
 * Persist the workspace-trust preference and apply it to Claude's own state file now.
 *
 * Same intent/effect split as `setStatusline`: the flag says what the user wants and
 * `.claude.json` carries the effect. Without the flag an off would be indistinguishable
 * from a machine that never had it, so the next install or sync would silently re-answer
 * a prompt the user asked to see. Turning it off leaves the workspaces already trusted
 * alone (see untrustClaudeWorkspaces) - it stops the blanket, it does not re-ask for
 * every project the user has already accepted.
 */
function setTrust(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("claudeTrust", on, scope);
    claudeCfg.setClaudeTrust(on);
    return { path, changed: true };
}

/**
 * Persist the terse-Claude preference and apply it to Claude's own files now. Same
 * intent/effect split as `setTrust`: without the flag an off could not be told from a
 * machine that never had it, and the next install or sync would put the style back.
 */
function setConcise(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("claudeConcise", on, scope);
    claudeCfg.setClaudeConcise(on);
    return { path, changed: true };
}

/**
 * The same for Kimi Code. Turning it ON trusts the current directory immediately, so the
 * setting takes effect where the user is standing rather than only at the next launch;
 * turning it OFF only stops the pre-answer, since a Kimi trust document is per-directory
 * and indistinguishable from one the user wrote by accepting the prompt (see kimi.ts).
 */
function setKimiTrustSetting(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("kimiTrust", on, scope);
    setKimiTrust(on);
    return { path, changed: true };
}

/** Persist the gate toggle and deploy/remove the /gate command immediately. */
function setGate(on: boolean, scope: Scope): ApplyResult {
    const path = conf.setEnigmaToggle("gate", on, scope);
    applyGateToggle(scope);
    return { path, changed: true };
}

// --- render-speed read cache (SWR) ----------------------------------------------
// The TUI re-reads every visible setting on every render (display value, dirty
// diffing, save comparison), and each underlying read hits disk (or spawns gh).
// Web-style fix: serve reads from a short-TTL memo and invalidate on every write
// through the registry, so renders cost microseconds while external edits still
// surface within the TTL. Writes are never cached.

const READ_TTL_MS = 2500;
const readCache = new Map<string, { value: boolean | string; at: number; }>();

/** Drop every cached read (called after writes and external-change signals). */
export function invalidateSettingReads(): void {
    readCache.clear();
}

function swrRead<T extends boolean | string>(cacheKey: string, fn: () => T): T {
    const hit = readCache.get(cacheKey);
    if (hit && Date.now() - hit.at < READ_TTL_MS) return hit.value as T;
    const value = fn();
    readCache.set(cacheKey, { value, at: Date.now() });
    return value;
}

/**
 * Run a write, busting the read cache. A write refused by a PIN lock comes back as an
 * ApplyResult error, the channel every surface (CLI, TUI, dashboard) already reports.
 */
function guardedWrite(write: () => ApplyResult): ApplyResult {
    try {
        return write();
    } catch (err) {
        if (err instanceof ConfigLockedError) return { changed: false, error: err.message };
        throw err;
    } finally {
        invalidateSettingReads();
    }
}

/** Wrap a setting so reads are memoized, writes bust the cache and lock refusals are reported. */
function withReadCache(s: Setting): Setting {
    const wrapped: Setting = {
        ...s,
        read: (scope) => swrRead(`${s.key}/${scope}/bool`, () => s.read(scope)),
        write: (value, scope) => guardedWrite(() => s.write(value, scope)),
    };
    if (s.readChoice) wrapped.readChoice = (scope) => swrRead(`${s.key}/${scope}/choice`, () => s.readChoice!(scope));
    if (s.writeChoice) wrapped.writeChoice = (value, scope) => guardedWrite(() => s.writeChoice!(value, scope));
    if (s.kind === "list" && s.listValues) {
        wrapped.listValues = (scope) => JSON.parse(swrRead(`${s.key}/${scope}/list`, () => JSON.stringify(s.listValues!(scope)))) as string[];
        if (s.addItem) wrapped.addItem = (item, scope) => guardedWrite(() => s.addItem!(item, scope));
        if (s.removeItem) wrapped.removeItem = (item, scope) => guardedWrite(() => s.removeItem!(item, scope));
    }
    return wrapped;
}

/** Declare a guard user-list (block/allow globs, custom secret patterns) as a list setting. */
function guardListSetting(meta: GuardListMeta): Setting {
    return {
        key: `guard-${meta.value}`, label: meta.label, hint: meta.hint, globalOnly: true, kind: "list", itemHint: meta.placeholder,
        read: () => readGlobalGuard()[meta.field].length > 0,
        // Lists are edited via add/remove; a boolean write is a no-op so on/off surfaces stay inert.
        write: () => ({ changed: false }),
        listValues: () => readGlobalGuard()[meta.field],
        addItem: (item) => { setGuardList(meta.field, [...readGlobalGuard()[meta.field], item]); return { changed: true }; },
        removeItem: (item) => { setGuardList(meta.field, readGlobalGuard()[meta.field].filter((x) => x !== item)); return { changed: true }; },
    };
}

/** The local API port from its text form (blank = 8000); throws outside 1-65535. */
function parseApiPort(value: string): number {
    const n = Number(value.trim() || 8000);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("use a port between 1 and 65535");
    return n;
}

/** Normalize a free-text API context value: trimmed, and "none" or blank clears it. */
function apiContextValue(value: string): string {
    const v = value.trim();
    return v.toLowerCase() === "none" ? "" : v;
}

/** Declare one of the API server's default-context strings (account/profile/pack) as a value setting. */
function apiContextSetting(key: string, field: "apiAccount" | "apiProfile" | "apiPack", label: string, hint: string, valueHint: string, unsetLabel: string): Setting {
    return {
        key, label, hint, globalOnly: true, kind: "value", valueHint, unsetLabel,
        read: () => !!conf.readConfig().config[field],
        write: () => ({ changed: false }),
        readValue: () => conf.readConfig().config[field],
        writeValue: (value, scope) => ({ path: conf.setEnigmaValue(field, apiContextValue(value), scope), changed: true }),
    };
}

/** Add an account to the rotation pool, refusing a name no tool has (it would never be picked). */
function addPoolAccount(item: string, scope: Scope): ApplyResult {
    const name = item.trim();
    if (!TOOL_NAMES.some((t) => accountExists(t, name))) return { changed: false, error: `no account named '${name}' (see 'enigma accounts')` };
    return { path: conf.updateEnigmaList("apiAccountPool", name, true, scope), changed: true };
}

const RAW_CATEGORIES: Category[] = [
    {
        title: "General",
        blurb: "enigma runtime toggles (.enigma.json)",
        settings: [
            enigmaToggle("update-notifier", "updateNotifier", "Update notifications", "notify when a newer enigma-cli is published"),
            enigmaToggle("auto-sync", "autoSync", "Auto-sync on launch", "refresh already-deployed skills/memory when launching a tool via enigma (e.g. enigma claude)"),
            enigmaToggle("remote-skills", "remoteSkills", "Remote skill updates", "fetch newer skills from the GitHub repo on install/update, without waiting for a package release"),
            enigmaToggle("share-sessions", "shareSessions", "Share sessions across accounts", "copy session transcripts between a tool's accounts on launch, so a conversation started under one account can be listed and resumed from another (the client reads only real files, so sharing means copying what is missing)"),
            enigmaToggle("shared-store", "sharedStore", "Shared session store", "launch every Claude account in one config dir, so switching accounts changes which login is spent and not which conversations exist; one login at a time, so two accounts running at once is what this trades away"),
            {
                key: "resource-cap",
                label: "Agent resource cap",
                hint: "share of the machine work an agent runs may take: cores, build concurrency, and a lowered scheduling priority so your own work stays responsive (default 60%)",
                kind: "value",
                valueHint: "percent, 1-100 (default 60)",
                read: () => conf.readConfig().config.resourceCap !== conf.CONFIG_DEFAULTS.resourceCap,
                write: () => ({ changed: false }),
                readValue: () => String(conf.readConfig().config.resourceCap),
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("resourceCap", clampCapPercent(value, conf.CONFIG_DEFAULTS.resourceCap), scope), changed: true }),
            },
            {
                key: "low-memory-cap",
                label: "Low-memory ceiling",
                hint: "on a machine with 16 GB of RAM or less, the memory use above which an agent stops launching heavy work instead of throttling it; the cap above is also halved there (default 80%)",
                // A property of the machine, not of a repo: a cloned project must not raise it.
                globalOnly: true,
                kind: "value",
                valueHint: "percent, 1-100 (default 80)",
                read: () => conf.readGlobalConfig().lowMemoryCap !== conf.CONFIG_DEFAULTS.lowMemoryCap,
                write: () => ({ changed: false }),
                readValue: () => String(conf.readGlobalConfig().lowMemoryCap),
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("lowMemoryCap", clampCapPercent(value, conf.CONFIG_DEFAULTS.lowMemoryCap), scope), changed: true }),
            },
            {
                key: "skill-update-policy",
                label: "Customized-skill updates",
                hint: "when a skill you edited is updated: overwrite (replace with the new version) or keep (preserve your local edits); enigma default: overwrite",
                globalOnly: true,
                // No offChoice in the choice list, so this renders as a select (overwrite/keep), not a switch.
                choices: conf.SKILL_UPDATE_POLICIES,
                read: () => conf.readConfig().config.skillUpdatePolicy === "overwrite",
                write: (value, scope) => ({ path: conf.setEnigmaValue("skillUpdatePolicy", value ? "overwrite" : "keep", scope), changed: true }),
                readChoice: () => conf.readConfig().config.skillUpdatePolicy,
                writeChoice: (value, scope) => ({ path: conf.setEnigmaValue("skillUpdatePolicy", value, scope), changed: true }),
            },
            enigmaToggle("fullscreen", "fullscreen", "Full-screen TUI", "clear the screen for a clean TUI view; off renders inline among existing output"),
            {
                key: "statusline",
                label: "Agent status bar",
                hint: "show the [ENIGMA] badge, model, context and cost in Claude Code's status bar, plus live gate progress while a run is in flight",
                read: () => conf.readConfig().config.statusline,
                write: (value, scope) => setStatusline(value, scope),
            },
            {
                key: "search-guard",
                label: "Refuse whole-machine searches",
                hint: "stop an agent starting a 'find' across the whole disk (from /, your home, or a drive root) - the ones nobody notices are still running",
                read: () => conf.readConfig().config.searchGuard,
                write: (value, scope) => setSearchGuard(value, scope),
            },
            {
                key: "git-push-guard",
                label: "Refuse pushes that erase others' commits",
                hint: "a global git pre-push hook stops a force push or branch deletion that would drop commits other people pushed, from any tool or the terminal",
                globalOnly: true,
                read: () => conf.readConfig().config.gitPushGuard,
                write: (value, scope) => setGitPushGuard(value, scope),
            },
            enigmaToggle("parallel-subagents", "parallelSubagents", "Parallel sub-agents", "let agents split long tasks across sub-agents running in parallel; edits the memory file - restart your agent to apply", true),
            {
                key: "subagent-limit",
                label: "Subagent limit",
                hint: "how many subagents one Claude Code session may run at once, enforced on every launch; a subagent cannot launch its own; 0 = none, off = no limit; enigma default: 2",
                kind: "value",
                valueHint: "subagents at once, 0-20, or off (default 2)",
                read: () => conf.readConfig().config.subagentLimit >= 0,
                write: (value, scope) => ({ path: conf.setEnigmaValue("subagentLimit", value ? conf.CONFIG_DEFAULTS.subagentLimit : -1, scope), changed: true }),
                readValue: () => (conf.readConfig().config.subagentLimit < 0 ? "off" : String(conf.readConfig().config.subagentLimit)),
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("subagentLimit", parseSubagentLimit(value), scope), changed: true }),
                checkValue: (value) => { parseSubagentLimit(value); },
            },
            {
                key: "relay",
                label: "Hand work to a fresh session",
                hint: "a handoff saved with /handoff reaches the next session in the project (Claude Code, Codex, Kimi, OpenCode) once, and Claude Code relays a long session past relay-at once it has been idle for 10 minutes; enigma default: on",
                read: () => conf.readConfig().config.relay,
                write: (value, scope) => ({ path: setRelay(scope, value), changed: true }),
            },
            {
                key: "relay-at",
                label: "Relay a session at",
                hint: "context size past which Claude Code saves a handoff, clears and continues, once the session has been idle for 10 minutes with nothing running; off = only when you run /handoff; enigma default: 300k",
                kind: "value",
                globalOnly: true,
                valueHint: "tokens, 50k-1000k, or off (default 300k)",
                read: () => conf.readConfig().config.relayAt > 0,
                write: (value) => setRelayAt(value ? conf.CONFIG_DEFAULTS.relayAt : 0),
                readValue: () => (conf.readConfig().config.relayAt > 0 ? String(conf.readConfig().config.relayAt) : "off"),
                writeValue: (value) => setRelayAt(parseRelayAt(value)),
                checkValue: (value) => { parseRelayAt(value); },
            },
            {
                key: "compact-window",
                label: "Auto-compact window",
                hint: "context size, in tokens, at which Claude Code compacts the conversation (and subagents, unless subagent-compact-window is set); every call re-reads the whole context, so a smaller window spends less per call; auto = Claude Code's own; enigma default: 400k",
                kind: "value",
                globalOnly: true,
                valueHint: "tokens, 100k-1000k, or auto (default 400k)",
                read: () => conf.readConfig().config.compactWindow > 0,
                write: (value) => setCompactWindow(value ? conf.CONFIG_DEFAULTS.compactWindow : 0),
                readValue: () => (conf.readConfig().config.compactWindow > 0 ? String(conf.readConfig().config.compactWindow) : "auto"),
                writeValue: (value) => setCompactWindow(parseCompactWindow(value)),
                checkValue: (value) => { parseCompactWindow(value); },
            },
            {
                key: "subagent-turns",
                label: "Subagent turn cap",
                hint: "model turns a Claude Code general-purpose subagent may take before it stops and hands back what it has; each turn re-reads its whole context; off = no cap; enigma default: 60",
                kind: "value",
                globalOnly: true,
                valueHint: "turns per subagent run, 10-500, or off (default 60)",
                read: () => conf.readConfig().config.subagentTurns > 0,
                write: (value) => setSubagentTurns(value ? conf.CONFIG_DEFAULTS.subagentTurns : 0),
                readValue: () => (conf.readConfig().config.subagentTurns > 0 ? String(conf.readConfig().config.subagentTurns) : "off"),
                writeValue: (value) => setSubagentTurns(parseSubagentTurns(value)),
                checkValue: (value) => { parseSubagentTurns(value); },
            },
            {
                key: "subagent-compact-window",
                label: "Subagent compact window",
                hint: "context size, in tokens, at which a Claude Code general-purpose subagent compacts, apart from the main conversation; each of its calls re-reads that context; auto = the session's window; enigma default: auto (each subagent already starts near 56k, so a small window compacts it every few calls)",
                kind: "value",
                globalOnly: true,
                valueHint: "tokens, 100k-1000k, or auto (default auto)",
                zeroLabel: "auto",
                read: () => conf.readConfig().config.subagentCompactWindow > 0,
                write: (value) => setSubagentCompactWindow(value ? conf.CONFIG_DEFAULTS.subagentCompactWindow : 0),
                readValue: () => (conf.readConfig().config.subagentCompactWindow > 0 ? String(conf.readConfig().config.subagentCompactWindow) : "auto"),
                writeValue: (value) => setSubagentCompactWindow(parseCompactWindow(value)),
                checkValue: (value) => { parseCompactWindow(value); },
            },
            {
                key: "subagent-mechanical-model",
                label: "Mechanical subagent model",
                hint: "model of a Claude Code subagent the main agent hands fully specified work to (batch edits, renames, running a build or tests and reporting); judgment work stays on the session's model; off = no such agent; enigma default: sonnet",
                globalOnly: true,
                choices: conf.SUBAGENT_MECHANICAL_MODELS,
                offChoice: "off",
                read: () => conf.readConfig().config.subagentMechanicalModel !== "off",
                write: (value) => setSubagentMechanicalModel(value ? conf.CONFIG_DEFAULTS.subagentMechanicalModel : "off"),
                readChoice: () => conf.readConfig().config.subagentMechanicalModel,
                writeChoice: (value) => setSubagentMechanicalModel(value),
            },
            enigmaChoice("output-style", "outputStyle", "Token-efficient output", "shorter replies, sized to the question (off|lite|full|ultra); on = full; edits the memory file - restart your agent to apply", conf.OUTPUT_STYLES, "full", true),
            {
                key: "claude-concise",
                label: "Concise Claude Code",
                hint: "Claude Code's Concise output style and verbose output off; Claude Code only; enigma default: on",
                // verbose lives in Claude's user-global .claude.json; a local write could not reach it.
                globalOnly: true,
                read: () => conf.readConfig().config.claudeConcise,
                write: (value, scope) => setConcise(value, scope),
            },
            enigmaChoice("minimal-code", "minimalCode", "Minimal code (anti-overengineering)", "prefer the laziest solution that works (off|lite|full|ultra); on = full; edits the anti-overengineering skill - restart your agent to apply", conf.MINIMAL_CODE_LEVELS, "full", false, "off", true),
            {
                key: "logo-color-policy",
                label: "Logo contrast resolution",
                hint: "the agent always sources real logos (never invents them); this only picks how a logo/background contrast clash is fixed: ask | adapt-background | adapt-logo; edits the logo skill - restart your agent to apply; enigma default: ask",
                affectsSkills: true,
                choices: conf.LOGO_COLOR_POLICIES,
                // No off state - a mode is always set; the boolean face stays "on" so the row reads green.
                offChoice: "__none__",
                read: () => true,
                write: () => ({ changed: false }),
                readChoice: () => conf.readConfig().config.logoColorPolicy,
                writeChoice: (value, scope) => ({ path: conf.setEnigmaValue("logoColorPolicy", value, scope), changed: true }),
            },
            {
                key: "compress",
                label: "Context compression MCP",
                hint: "deploy enigma's token-compression MCP server (enigma_compress/retrieve/stats) into managed agents; toggling applies immediately to already-deployed agents; off removes it; enigma default: off",
                read: () => conf.readConfig().config.compress,
                write: (value, scope) => setCompress(value, scope),
            },
            {
                key: "browser",
                label: "Browser testing (Chrome MCP)",
                hint: "lets your agents open the app in a real Chrome to click through it and read the console, network, load-speed trace and Lighthouse audit before calling it done; runs an isolated profile, never your logins, and closes after 5 minutes unused; needs Chrome and Node; toggling applies immediately; enigma default: on",
                read: () => conf.readConfig().config.browser,
                write: (value, scope) => setBrowser(value, scope),
            },
            {
                key: "browser-headless",
                label: "Headless browser",
                hint: "run the agents' Chrome without a window, and refuse any command of theirs that would open one (a browser without --headless, a link sent to your browser, a headed test run), and close any visible browser a session starts anyway, plus every browser it leaves when it ends, so testing never pops up on your screen; turn off only to watch an agent drive it; enigma default: on",
                read: () => conf.readConfig().config.browserHeadless,
                write: (value, scope) => setBrowserHeadless(value, scope),
            },
            enigmaToggle("worktree-guard", "worktreeGuard", "Keep worktrees inside the project", "refuse an agent's git worktree add that would create the checkout outside the project (beside it in your projects folder), pointing it to .claude/worktrees/ instead; turn off if you keep worktrees beside your projects on purpose; enigma default: on"),
            {
                key: "code-graph",
                label: "Codebase memory (code graph)",
                // Registering the tools is not enough on its own: an agent never told they exist
                // keeps exploring by hand. Turning this on renders the "look it up in the graph"
                // block into core-engineering-policy, which loads on every engineering task.
                affectsSkills: true,
                hint: "index your codebase as a graph your agents query instead of re-exploring it - find the code a task concerns, trace what a change breaks, read a file's API surface; also rides along in a Claude Code session (orientation at start, locators per prompt, blast radius after an edit); toggling applies immediately; off removes the tools and the hooks; enigma default: on",
                read: () => conf.readConfig().config.codeGraph,
                write: (value, scope) => setCodeGraph(value, scope),
            },
            {
                key: "gate",
                label: "AI quality gate (experimental)",
                hint: "on by default, still experimental: deploys the /gate command AND tells agents to auto-drive the gate (review/test/lint/PR/CI) once a code task is committed, on whatever branch it is on - no need to ask or run `enigma gate init`; turn it off here, per project via `.enigma.json` gate:false, or from your agent with `/gate off`; edits the memory file - restart your agent to apply",
                affectsMemory: true,
                read: () => conf.readConfig().config.gate,
                write: (value, scope) => setGate(value, scope),
            },
            {
                key: "gate-protected-branches",
                label: "Branches the gate leaves alone",
                hint: "branch names the gate refuses to validate, exact match (e.g. main). Empty by default: the gate runs on whatever branch the work is on. On the default branch it opens no PR and pushes straight to it, so list that branch here when it must only be reached through review; a project's own `.enigma.json` list overrides this one",
                kind: "list",
                itemHint: "branch name, e.g. main",
                read: () => conf.readConfig().config.gateProtectedBranches.length > 0,
                // Lists are edited via add/remove; a boolean write is a no-op so on/off surfaces stay inert.
                write: () => ({ changed: false }),
                listValues: (scope) => conf.readEnigmaList("gateProtectedBranches", scope),
                addItem: (item, scope) => ({ path: conf.updateEnigmaList("gateProtectedBranches", item.trim(), true, scope), changed: true }),
                removeItem: (item, scope) => ({ path: conf.updateEnigmaList("gateProtectedBranches", item.trim(), false, scope), changed: true }),
            },
            {
                key: "ci-watch",
                label: "CI failure notifier",
                hint: "watch the GitHub Actions run your push triggers and tell the agent when it breaks, with the failing log attached, so you do not have to paste it in; needs the gh CLI, costs no model tokens (a detached process does the waiting and a green build prints nothing) and never blocks the agent; enigma default: on",
                read: () => conf.readConfig().config.ciWatch,
                write: (value, scope) => ({ path: setCiWatch(scope, value), changed: true }),
            },
            enigmaToggle(
                "gate-tidy-branches",
                "gateTidyBranches",
                "Clean up finished branches",
                "when a gate run ends, delete the working branches the default branch already contains - locally and on the remote - and put the checkout back on the default branch, instead of leaving you on a branch nobody will touch again. It only removes a branch whose every change is already in the default branch, byte for byte, and refuses on anything else: unmerged commits, uncommitted or stashed work, a remote copy it could not read or that is ahead, a branch checked out in another worktree, a protected name. Every deletion is written to ~/.enigma/deleted-branches.json with the command that restores it; enigma default: on",
            ),
            {
                key: "gate-severity",
                label: "Gate blocking severity",
                hint: "lowest finding severity that stops a run to ask you: error | warning | info. Anything below it is still found and reported, the run just does not wait on it; each round you do wait on re-reviews the whole diff, so a lower threshold costs real time; enigma default: warning",
                choices: conf.GATE_SEVERITIES,
                // No off state - a threshold is always set; the boolean face stays "on" so the row reads green.
                offChoice: "__none__",
                read: () => true,
                write: () => ({ changed: false }),
                readChoice: () => conf.readConfig().config.gateSeverity,
                writeChoice: (value, scope) => ({ path: conf.setEnigmaValue("gateSeverity", value, scope), changed: true }),
            },
            {
                key: "gate-trivial-lines",
                label: "Gate threshold for trivial changes",
                hint: "changed lines at or under which a commit skips the gate pipeline (no review round, no PR): a one-line style fix is pushed as is; auth, dependencies, CI, migrations and binaries always go through; 0 = every change goes through; enigma default: 20",
                kind: "value",
                valueHint: "changed lines, 0-1000 (default 20)",
                read: () => conf.readConfig().config.gateTrivialLines > 0,
                write: () => ({ changed: false }),
                readValue: () => String(conf.readConfig().config.gateTrivialLines),
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("gateTrivialLines", parseTrivialLines(value), scope), changed: true }),
                checkValue: (value) => { parseTrivialLines(value); },
            },
            {
                key: "auto-lint",
                label: "Auto-lint on edit",
                hint: "auto-fix edited files and surface only unfixable findings; on enable installs @enigmax/linter and wires a post-write hook (Claude + opencode); enigma default: off",
                read: () => isAutoLintOn(),
                write: (value, scope) => ({ path: setAutoLint(scope, value), changed: true }),
            },
            {
                key: "guardrails",
                label: "Convention guardrails on edit",
                hint: "enforce project conventions (e.g. UUID primary keys, Prisma as the default ORM) via a post-edit hook that feeds violations back to the model, plus a turn-end sweep of the lines the change added for the rules that only apply to new code; 'enigma guardrails stats' reports which ones keep being broken; toggling applies immediately (Claude + opencode); enigma default: on",
                read: () => conf.readConfig().config.guardrails,
                write: (value, scope) => ({ path: setGuardrails(scope, value), changed: true }),
            },
            {
                key: "trim",
                label: "Trim the blank line at end of file",
                hint: "remove the empty last line agents leave behind - after each edit (Claude + opencode) and on the staged files at commit time, which also fixes it retroactively; only a file with content followed by blank lines is touched; sweep a repo with 'enigma trim --all'; enigma default: on",
                read: () => conf.readConfig().config.trim,
                write: (value, scope) => ({ path: setTrim(scope, value), changed: true }),
            },
            {
                key: "verify",
                label: "Verify completion claims",
                // globalOnly because the hook it installs is global: a local "on" would write the
                // repo config, report success, and install nothing. Turning it OFF for one project
                // still works - put verify: false in that repo's .enigma.json and the hook honours
                // it at runtime, against the directory the turn actually ran in.
                globalOnly: true,
                hint: "when the agent reports work as finished, check the claim against what the turn produced (incompleteness markers, plus 'verify-command' when set) and deny the stop on evidence it is false; the same hook sweeps the added lines for guardrail violations, claim or no claim; Claude Code only; set verify: false in a repo's .enigma.json to skip that project; enigma default: on",
                read: () => conf.readGlobalConfig().verify,
                write: (value, scope) => ({ path: setVerify(scope, value), changed: true }),
            },
            {
                key: "verify-command",
                label: "Verification command",
                hint: "command the completion gate runs before a 'done' claim is allowed through (e.g. npm test); blank = check for incompleteness markers only. Global-only on purpose: a repo-local setting would let a cloned repository run a command on your machine",
                globalOnly: true,
                kind: "value",
                valueHint: "e.g. npm test (blank = markers only)",
                // Global, matching what actually runs: a repo-local verifyCommand is deliberately
                // never executed, so displaying one would advertise a command that cannot run -
                // and let a cloned repository put alarming text on the user's settings screen.
                read: () => !!conf.readGlobalConfig().verifyCommand,
                write: () => ({ changed: false }),
                readValue: () => conf.readGlobalConfig().verifyCommand,
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("verifyCommand", value.trim(), scope), changed: true }),
            },
            {
                key: "self-audit",
                label: "Audit before done",
                hint: "when the agent reports work as finished, send it back once to review its own change as a hostile reviewer, and again while that review keeps changing code (at most 3 rounds per prompt); needs 'verify'; enigma default: on",
                read: () => conf.readConfig().config.selfAudit,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("selfAudit", value, scope), changed: true }),
            },
            {
                key: "checks",
                label: "Convention checks",
                hint: "short rules judged by a small model against each changed file while the agent works, so a broken convention is handed back at turn end without costing the agent context; list them with 'enigma checks'; enigma default: on",
                read: () => conf.readConfig().config.checks,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("checks", value, scope), changed: true }),
            },
            {
                key: "checks-learn",
                label: "Learn checks from corrections",
                hint: "turn what you keep correcting agents about into proposed checks, from your recent sessions, once a day; nothing is enforced until you approve it ('enigma checks pending'); enigma default: on",
                read: () => conf.readConfig().config.checksLearn,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("checksLearn", value, scope), changed: true }),
            },
        ],
    },
    {
        title: "Local dashboard",
        blurb: "browser dashboard to manage enigma - accounts, skills, settings, system resources - and see its measured savings",
        settings: [
            {
                key: "dashboard",
                label: "Local dashboard",
                hint: "manage enigma (accounts, skills, settings, resources) and see savings; open with 'enigma dashboard' at http://enigma; off | on-demand (runs only while open, no idle cost; default when enabled) | always (lightweight background daemon)",
                choices: conf.DASHBOARD_MODES,
                offChoice: "off",
                read: () => conf.readConfig().config.dashboard !== "off",
                write: (value, scope) => setDashboard(value ? "on-demand" : "off", scope),
                readChoice: () => conf.readConfig().config.dashboard,
                writeChoice: (value, scope) => setDashboard(value, scope),
            },
            {
                key: "usage-stats",
                label: "Real tool-usage stats",
                hint: "let the dashboard read the agent's own session transcripts (Claude Code) for real token usage + prompt-cache savings; reads your own session logs; enigma default: off",
                globalOnly: true,
                read: () => conf.readConfig().config.usageStats,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("usageStats", value, scope), changed: true }),
            },
            enigmaToggle("dashboard-live", "dashboardLive", "Live auto-refresh", "the dashboard refreshes its data automatically while the tab is focused; off = refresh only with the button"),
            {
                key: "proxy",
                label: "Claude Code proxy (experimental)",
                hint: "route `enigma claude` through a local loopback proxy that forwards to Anthropic and measures real token usage; never stores auth or message content; Claude Code only; enigma default: off",
                globalOnly: true,
                read: () => conf.readConfig().config.proxy,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("proxy", value, scope), changed: true }),
            },
            {
                key: "usage-api",
                label: "Live usage windows",
                hint: "show the real usage %/reset Claude's UI shows by probing Anthropic with your local Claude Code login (no proxy needed); reads your OAuth token, never stores it, and uses a tiny bit of quota; needs real tool-usage stats on; Claude Code only; enigma default: off",
                globalOnly: true,
                read: () => conf.readConfig().config.usageApi,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("usageApi", value, scope), changed: true }),
            },
            {
                key: "recall",
                label: "Session memory (recall)",
                hint: "build a searchable local memory of your coding sessions from transcripts (Claude Code), exposed to agents via MCP; reads your own session logs and stays on this machine; enabling syncs it and tells the agent to use it; enigma default: off",
                globalOnly: true,
                affectsMemory: true,
                read: () => conf.readConfig().config.recall,
                write: (value, scope) => setRecall(value, scope),
            },
            {
                key: "recall-llm",
                label: "Recall LLM curation",
                hint: "use an LLM (via your local Claude login) to curate recall: it keeps only the observations worth remembering and discards trivial ones, like claude-mem; runs in the background, needs recall on; with no login it falls back to the deterministic heuristic; enigma default: on",
                globalOnly: true,
                read: () => conf.readConfig().config.recallLlm,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("recallLlm", value, scope), changed: true }),
            },
            {
                key: "recall-provider",
                label: "Recall LLM provider",
                hint: `which model curates recall memory: ${conf.RECALL_PROVIDERS.join(" | ")} (claude-local reuses your Claude Code login, anthropic/openai need an API key); enigma default: claude-local`,
                globalOnly: true,
                choices: conf.RECALL_PROVIDERS,
                // No off state - a provider is always set; the boolean face stays "on" so the row reads green.
                offChoice: "__none__",
                read: () => true,
                write: () => ({ changed: false }),
                readChoice: () => conf.readConfig().config.recallProvider,
                writeChoice: (value, scope) => ({ path: conf.setEnigmaValue("recallProvider", value, scope), changed: true }),
            },
            {
                key: "recall-model",
                label: "Recall model",
                hint: "model id for recall curation; blank = the provider's default",
                globalOnly: true,
                kind: "value",
                valueHint: "model id (blank = provider default)",
                read: () => !!conf.readConfig().config.recallModel,
                write: () => ({ changed: false }),
                readValue: () => conf.readConfig().config.recallModel,
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("recallModel", value.trim(), scope), changed: true }),
            },
            {
                key: "recall-api-base",
                label: "Recall API base URL",
                hint: "base URL for the anthropic/openai-compatible provider; blank = the provider's default",
                globalOnly: true,
                kind: "value",
                valueHint: "https://... (blank = provider default)",
                read: () => !!conf.readConfig().config.recallApiBase,
                write: () => ({ changed: false }),
                readValue: () => conf.readConfig().config.recallApiBase,
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("recallApiBase", value.trim(), scope), changed: true }),
            },
            {
                key: "recall-api-key",
                label: "Recall API key",
                hint: "API key for the anthropic/openai provider; stored encrypted at rest; ENIGMA_RECALL_API_KEY overrides it",
                globalOnly: true,
                kind: "value",
                secret: true,
                valueHint: "paste API key (blank to clear)",
                read: () => !!conf.readConfig().config.recallApiKey,
                write: () => ({ changed: false }),
                // Never expose the stored key: report only whether one is set.
                readValue: () => conf.readConfig().config.recallApiKey ? "set" : "",
                writeValue: (value, scope) => ({ path: conf.setRecallApiKey(value.trim(), scope), changed: true }),
            },
        ],
    },
    {
        title: "Local API",
        blurb: "defaults for 'enigma api', the OpenAI-compatible server over your coding agents: which account answers a request and who chooses it",
        settings: [
            {
                key: "api-port",
                label: "API port",
                hint: "port 'enigma api' listens on (127.0.0.1 only); --port overrides it for one run; enigma default: 8000",
                globalOnly: true,
                kind: "value",
                valueHint: "1-65535 (default 8000)",
                read: () => true,
                write: () => ({ changed: false }),
                readValue: () => String(conf.readConfig().config.apiPort || 8000),
                writeValue: (value, scope) => ({ path: conf.setEnigmaValue("apiPort", parseApiPort(value), scope), changed: true }),
                checkValue: (value) => { parseApiPort(value); },
            },
            { ...enigmaChoice("api-rotation", "apiRotation", "Account rotation", "how requests that name no account are spread across your accounts: off = always the default account; round-robin = take turns; least-used = the account with the least use in its current 5h window; fill-first = use the first until it hits its limit; random. With any of them on, a request that hits a usage limit is retried on the next account; enigma default: off", conf.API_ROTATIONS, "round-robin"), globalOnly: true },
            {
                key: "api-account-pool",
                label: "Accounts in the rotation",
                hint: "the accounts the rotation may use, in order (fill-first tries them in this order); empty = every account of the agent",
                globalOnly: true,
                kind: "list",
                itemHint: "account name, e.g. work",
                read: () => conf.readConfig().config.apiAccountPool.length > 0,
                write: () => ({ changed: false }),
                listValues: (scope) => conf.readEnigmaList("apiAccountPool", scope),
                addItem: (item, scope) => addPoolAccount(item, scope),
                removeItem: (item, scope) => ({ path: conf.updateEnigmaList("apiAccountPool", item.trim(), false, scope), changed: true }),
            },
            {
                key: "api-client-context",
                label: "Callers choose the account",
                hint: "let a request pick its own account, profile or agent (the account/profile/agent fields); off = enigma always decides and refuses a request that names one; enigma default: on",
                globalOnly: true,
                read: () => conf.readConfig().config.apiClientContext,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("apiClientContext", value, scope), changed: true }),
            },
            apiContextSetting("api-account", "apiAccount", "Default account", "account a request runs under when it names none and rotation is off; blank = the active account", "account name (blank or none = active account)", "(active account)"),
            apiContextSetting("api-profile", "apiProfile", "Default profile", "profile whose account mapping a request uses when it names none and rotation is off", "profile name (blank or none = no profile)", "(none)"),
            apiContextSetting("api-pack", "apiPack", "Default agent", "agent (e.g. helio) whose isolated context a request runs in when it names none and rotation is off; wins over the default account and profile", "agent id (blank or none = no agent)", "(none)"),
        ],
    },
    {
        title: "Git & attribution",
        blurb: "how the coding agent commits and attributes its work in git",
        settings: [
            enigmaToggle("commit-emoji", "commitEmoji", "Commit subject emoji", "leading gitmoji on commit subjects"),
            {
                key: "claude-attribution",
                label: "Claude commit attribution",
                hint: "let Claude Code commit as its own contributor (Co-Authored-By, PR footer, session link); enigma default: off",
                read: (scope) => claudeCfg.getClaudeAttribution(scope),
                write: (value, scope) => ({ changed: claudeCfg.setClaudeAttribution(scope, value) }),
            },
            {
                key: "claude-survey",
                label: "Claude feedback survey",
                hint: "let Claude Code show the 'How is Claude doing?' session quality survey; enigma default: off",
                read: (scope) => claudeCfg.getClaudeFeedbackSurvey(scope),
                write: (value, scope) => ({ changed: claudeCfg.setClaudeFeedbackSurvey(scope, value) }),
            },
            {
                key: "gh-telemetry",
                label: "GitHub CLI telemetry",
                hint: "let gh send usage analytics to GitHub; enigma default: disabled (privacy; avoids a Windows window-flash bug)",
                globalOnly: true,
                // Choice setting so every surface shows gh's REAL state (gh's own
                // vocabulary), including "not installed" when gh is absent. Reads use
                // the stale-while-revalidate cache (github.ts) so the TUI paints
                // instantly; onGhTelemetryChange re-renders it when reality differs.
                choices: ["enabled", "disabled"],
                offChoice: "disabled",
                read: () => getGhTelemetryCached() === true,
                write: (value) => writeGhTelemetry(value),
                readChoice: () => {
                    const v = getGhTelemetryCached();
                    // Distinguish the two ways we end up with no value: gh missing, or gh
                    // present but unable to answer. "not installed" for the latter sent
                    // people looking for a gh that was sitting right there.
                    if (v === null) return hasGhCli() ? "unavailable" : "not installed";
                    return v ? "enabled" : "disabled";
                },
                writeChoice: (value) => writeGhTelemetry(value === "enabled"),
            },
        ],
    },
    {
        title: "Commit guard",
        blurb: "what enigma's git commit guard blocks (user-wide default; per-repo .githooks/enigma-guard.json can override)",
        settings: [
            ...GUARD_PROTECTIONS.map((p): Setting => ({
                key: `guard-${p.value}`,
                label: p.label,
                hint: `${p.hint}; applies to every repo with enigma's guard unless overridden per-repo`,
                globalOnly: true,
                read: () => readGlobalGuard()[p.value],
                write: (value) => { setGuardProtection(p.value, value); return { changed: true }; },
            })),
            ...GUARD_LISTS.map(guardListSetting),
        ],
    },
    {
        title: "Prompt secret guard",
        blurb: "block credentials in chat prompts before they reach the agent (Claude Code, via the local proxy; opt-in)",
        settings: [
            {
                key: "prompt-secret-guard",
                label: "Prompt secret guard (experimental)",
                hint: "scan outgoing chat messages and block secrets (API keys, tokens) before they reach Claude; routes `enigma claude` through the local proxy; uses the same patterns as the commit guard, plus your custom secret patterns; Claude Code only; enigma default: off",
                globalOnly: true,
                read: () => conf.readConfig().config.promptSecretGuard,
                write: (value, scope) => ({ path: conf.setEnigmaToggle("promptSecretGuard", value, scope), changed: true }),
            },
            {
                key: "prompt-secret-mode",
                label: "Prompt guard action",
                hint: "what to do on a hit: redact (strip the secret, keep the turn working) or reject (block the whole request); only applies when the prompt secret guard is on; enigma default: redact",
                globalOnly: true,
                // No offChoice: redact/reject are two equal actions, not on/off, so this
                // renders as a select (not a switch). The boolean face is a fallback only.
                choices: conf.PROMPT_SECRET_MODES,
                read: () => conf.readConfig().config.promptSecretMode === "reject",
                write: (value, scope) => ({ path: conf.setEnigmaValue("promptSecretMode", value ? "reject" : "redact", scope), changed: true }),
                readChoice: () => conf.readConfig().config.promptSecretMode,
                writeChoice: (value, scope) => ({ path: conf.setEnigmaValue("promptSecretMode", value, scope), changed: true }),
            },
        ],
    },
    {
        title: "Permissions",
        blurb: "approval and trust prompts enigma answers for you (security trade-off; on by default)",
        settings: [
            enigmaToggle("permission-bypass", "permissionBypass", "Permission bypass (default)", "on: every install bypasses each agent's approval prompts unless opted out per-agent; off: never bypass by default"),
            {
                key: "claude-trust",
                label: "Skip workspace trust prompt",
                hint: "answer Claude Code's 'Is this a project you trust?' once and for all, for any path - including your home directory, where Claude never remembers the answer; a security trade-off: that prompt is what makes you look at unfamiliar code before an agent runs in it; Claude Code only; enigma default: on",
                // The trust store is Claude's user-global .claude.json; there is no project-local
                // form, so a local write would report success and change nothing.
                globalOnly: true,
                read: () => conf.readConfig().config.claudeTrust,
                write: (value, scope) => setTrust(value, scope),
            },
            {
                key: "kimi-trust",
                label: "Skip workspace trust prompt (Kimi)",
                hint: "answer Kimi Code's 'Trust this folder?' for the folder you launch in, so it stops asking and its project MCP servers load; the same security trade-off as the Claude one; Kimi Code only; enigma default: on. Turning it off stops pre-answering - folders already trusted stay trusted",
                // Kimi's trust store is its user-global data root; there is no project-local
                // form, so a local write would report success and change nothing.
                globalOnly: true,
                read: () => conf.readConfig().config.kimiTrust,
                write: (value, scope) => setKimiTrustSetting(value, scope),
            },
            ...BYPASS_SUPPORTED.map((name): Setting => ({
                key: `bypass-${name}`,
                label: `${AGENTS[name]?.label || name} approval bypass`,
                hint: BYPASS_GLOBAL_ONLY[name]
                    ? `skip approval prompts (${BYPASS_GLOBAL_ONLY[name]} only - this agent has no project-local form)`
                    : "skip per-action approval prompts",
                globalOnly: Boolean(BYPASS_GLOBAL_ONLY[name]),
                read: (scope: Scope) => getBypass(name, scope),
                write: (value: boolean, scope: Scope) => setBypass(name, scope, value, false) || { changed: false },
            })),
        ],
    },
];

/** The public registry: every setting read-cached, grouped by category. */
export const CATEGORIES: Category[] = RAW_CATEGORIES.map((c) => ({ ...c, settings: c.settings.map(withReadCache) }));

export const ALL_SETTINGS = CATEGORIES.flatMap((c) => c.settings);

/** Human label for a boolean setting value. */
export function valueLabel(on: boolean): string {
    return on ? "on" : "off";
}

/** Parse an on/off-style CLI value, or null if unrecognized. */
export function parseBool(value: string): boolean | null {
    const v = value.toLowerCase();
    if (["on", "true", "yes", "1", "enable", "enabled"].includes(v)) return true;
    if (["off", "false", "no", "0", "disable", "disabled"].includes(v)) return false;
    return null;
}
