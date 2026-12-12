/**
 * PIN locks on .enigma.json settings: a locked value wins on every read, and every write path
 * (config.ts writers, the registry, `enigma config`, the batch, the dashboard) refuses to change
 * it without the PIN.
 * Run alone: bun test tests/config-lock.test.ts
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const home = mkdtempSync(join(tmpdir(), "enigma-config-lock-"));
const project = join(home, "project");
mkdirSync(project);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENIGMA_CONFIG_HOME = home;
process.env.ENIGMA_OFFLINE = "1";
process.chdir(project);

const PIN = "fixture-pin-1234";

/** Answers the masked PIN prompt gives, in order: the terminal user typing. */
const typed: string[] = [];
mock.module("@clack/prompts", () => ({
    password: async () => typed.shift() ?? "",
    isCancel: () => false,
}));

let lock: typeof import("../src/config-lock");
let config: typeof import("../src/config");
let settings: typeof import("../src/settings");
let registry: typeof import("../src/settings-registry");
let host: typeof import("../src/settings-host");
let dashboard: typeof import("../src/dashboard-settings");

beforeAll(async () => {
    lock = await import("../src/config-lock");
    config = await import("../src/config");
    settings = await import("../src/settings");
    registry = await import("../src/settings-registry");
    host = await import("../src/settings-host");
    dashboard = await import("../src/dashboard-settings");
});

/** Start each test from no lock, no config, and a process that has not entered the PIN. */
beforeEach(() => {
    rmSync(lock.lockFilePath(), { force: true });
    rmSync(config.configFilePath("global"), { force: true });
    rmSync(config.configFilePath("local"), { force: true });
    lock.unlockWithPin("not-the-pin");
    registry.invalidateSettingReads();
    typed.length = 0;
});

/** Lock `values` with the fixture PIN, then drop the unlock as a fresh agent process would have it. */
function lockAs(values: Record<string, unknown>): void {
    lock.createPin(PIN);
    lock.lockFields(values);
    lock.unlockWithPin("not-the-pin");
}

function quietly<T>(fn: () => Promise<T>): Promise<T> {
    const log = console.log;
    const err = console.error;
    const lines: string[] = [];
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
    return fn().finally(() => { console.log = log; console.error = err; });
}

test("without a lock every write goes through", () => {
    config.setEnigmaValue("subagentLimit", 5, "global");
    expect(config.readConfig().config.subagentLimit).toBe(5);
});

test("the PIN is checked: a wrong one fails, the right one unlocks", () => {
    lockAs({ subagentLimit: 2 });
    expect(lock.unlockWithPin("0000")).toBe(false);
    expect(lock.unlockWithPin("9".repeat(lock.MAX_PIN_LENGTH + 1))).toBe(false);
    expect(lock.isUnlocked()).toBe(false);
    expect(lock.unlockWithPin(PIN)).toBe(true);
    expect(readFileSync(lock.lockFilePath(), "utf8")).not.toContain(PIN);
});

test("a locked value wins over the global, repo-local and project config files", () => {
    lockAs({ subagentLimit: 2 });
    writeFileSync(config.configFilePath("global"), JSON.stringify({ subagentLimit: 9 }));
    writeFileSync(config.configFilePath("local"), JSON.stringify({ subagentLimit: 12 }));
    expect(config.readConfig().config.subagentLimit).toBe(2);
    expect(config.readGlobalConfig().subagentLimit).toBe(2);
    expect(config.readConfigAt(project).subagentLimit).toBe(2);
});

test("a write to a locked field is refused without the PIN; other fields stay writable", () => {
    lockAs({ subagentLimit: 2 });
    expect(() => config.setEnigmaValue("subagentLimit", 8, "global")).toThrow(lock.ConfigLockedError);
    expect(() => config.setEnigmaValue("subagentLimit", 8, "local")).toThrow(lock.ConfigLockedError);
    config.setEnigmaValue("subagentTurns", 90, "global");
    expect(config.readConfig().config.subagentTurns).toBe(90);
    expect(config.readConfig().config.subagentLimit).toBe(2);
});

test("unlocked, a global write moves the pinned value; a project write is still refused", () => {
    lockAs({ subagentLimit: 2 });
    expect(lock.unlockWithPin(PIN)).toBe(true);
    config.setEnigmaValue("subagentLimit", 3, "global");
    expect(lock.lockedValues().subagentLimit).toBe(3);
    expect(config.readConfig().config.subagentLimit).toBe(3);
    expect(() => config.setEnigmaValue("subagentLimit", 6, "local")).toThrow(/global scope/);
});

test("dropping a locked field from a project file is allowed; it was ignored anyway", () => {
    writeFileSync(config.configFilePath("local"), JSON.stringify({ subagentLimit: 12 }));
    lockAs({ subagentLimit: 2 });
    config.unsetEnigmaValueAt(project, "subagentLimit");
    expect(config.readProjectConfig(project).subagentLimit).toBeUndefined();
});

test("`enigma config <key> <value>` without a terminal is refused and changes nothing", async () => {
    lockAs({ subagentLimit: 2 });
    const code = await quietly(() => settings.runConfigCli(["subagent-limit", "9"], null, false));
    expect(code).toBe(1);
    expect(config.readConfig().config.subagentLimit).toBe(2);
    expect(lock.lockedValues().subagentLimit).toBe(2);
});

test("a toggle or choice write through the registry reports the refusal instead of success", () => {
    lockAs({ subagentMechanicalModel: "sonnet", gate: true });
    const model = registry.ALL_SETTINGS.find((s) => s.key === "subagent-mechanical-model")!;
    const gate = registry.ALL_SETTINGS.find((s) => s.key === "gate")!;
    expect(model.writeChoice!("haiku", "global").error).toMatch(/locked with a PIN/);
    expect(gate.write(false, "global").error).toMatch(/locked with a PIN/);
    expect(config.readConfig().config.subagentMechanicalModel).toBe("sonnet");
    expect(config.readConfig().config.gate).toBe(true);
});

test("the batch writer (`enigma config set`) is refused and rolled back", async () => {
    lockAs({ subagentLimit: 2 });
    await expect(quietly(() => host.applyBatch([{ key: "subagent-turns", value: "80" }, { key: "subagent-limit", value: "9" }], null, true))).rejects.toThrow(/rolled back/);
    expect(config.readConfig().config.subagentLimit).toBe(2);
    expect(config.readConfig().config.subagentTurns).toBe(config.CONFIG_DEFAULTS.subagentTurns);
});

test("the dashboard marks a locked setting and refuses to write it", async () => {
    lockAs({ gate: true });
    const row = dashboard.serializeSettings().flatMap((c) => c.settings).find((s) => s.key === "gate")!;
    expect(row.locked).toBe(true);
    const outcome = await dashboard.applySetting("gate", false);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/locked with a PIN/);
});

test("lock and unlock refuse to run without a terminal", async () => {
    expect(await quietly(() => settings.runConfigCli(["lock", "subagent-limit"], null, false))).toBe(1);
    expect(lock.hasPin()).toBe(false);
    lockAs({ subagentLimit: 2 });
    expect(await quietly(() => settings.runConfigCli(["unlock", "all"], null, false))).toBe(1);
    expect(lock.hasPin()).toBe(true);
});

test("in a terminal the first lock sets the PIN and pins the current value", async () => {
    config.setEnigmaValue("subagentLimit", 3, "global");
    typed.push(PIN, PIN);
    expect(await quietly(() => settings.runConfigCli(["lock", "subagent-limit", "compact-window"], null, true))).toBe(0);
    expect(lock.lockedValues()).toEqual({ subagentLimit: 3, compactWindow: config.CONFIG_DEFAULTS.compactWindow });
});

test("in a terminal a change to a locked setting asks for the PIN", async () => {
    lockAs({ subagentLimit: 2 });
    typed.push("wrong-pin");
    expect(await quietly(() => settings.runConfigCli(["subagent-limit", "4"], null, true))).toBe(1);
    expect(config.readConfig().config.subagentLimit).toBe(2);
    typed.push(PIN);
    expect(await quietly(() => settings.runConfigCli(["subagent-limit", "4"], null, true))).toBe(0);
    expect(config.readConfig().config.subagentLimit).toBe(4);
    expect(lock.lockedValues().subagentLimit).toBe(4);
}, 10000);

test("in a terminal unlock releases a setting at its pinned value, and unlock all removes the PIN", async () => {
    lockAs({ subagentLimit: 2, gate: true });
    writeFileSync(config.configFilePath("global"), JSON.stringify({ subagentLimit: 12 }));
    typed.push(PIN);
    expect(await quietly(() => settings.runConfigCli(["unlock", "subagent-limit"], null, true))).toBe(0);
    expect(lock.lockedValues()).toEqual({ gate: true });
    expect(config.readConfig().config.subagentLimit).toBe(2);
    config.setEnigmaValue("subagentLimit", 7, "global");
    expect(config.readConfig().config.subagentLimit).toBe(7);
    lock.unlockWithPin("not-the-pin");
    typed.push(PIN);
    writeFileSync(config.configFilePath("global"), JSON.stringify({ subagentLimit: 7, gate: false }));
    expect(await quietly(() => settings.runConfigCli(["unlock", "all"], null, true))).toBe(0);
    expect(lock.hasPin()).toBe(false);
    expect(config.readConfig().config.gate).toBe(true);
});

test("lock pins the global value, never a repo-local one", async () => {
    config.setEnigmaValue("subagentLimit", 3, "global");
    writeFileSync(config.configFilePath("local"), JSON.stringify({ subagentLimit: 12, dashboardBind: "lan" }));
    typed.push(PIN, PIN);
    expect(await quietly(() => settings.runConfigCli(["lock", "subagent-limit", "dashboard-bind"], null, true))).toBe(0);
    expect(lock.lockedValues()).toEqual({ subagentLimit: 3, dashboardBind: config.CONFIG_DEFAULTS.dashboardBind });
});

test("lock refuses an internal field that `enigma config` does not list", async () => {
    typed.push(PIN, PIN);
    expect(await quietly(() => settings.runConfigCli(["lock", "tool-paths"], null, true))).toBe(1);
    expect(lock.hasPin()).toBe(false);
});

test("a project override of a locked setting is marked locked and refused with the reason", async () => {
    const projects = await import("../src/dashboard-projects");
    expect(projects.addProject(project, "fixture-project").ok).toBe(true);
    lockAs({ parallelSubagents: true });
    const detail = projects.projectDetail(project);
    expect("config" in detail && detail.config.find((c) => c.key === "parallel-subagents")?.locked).toBe(true);
    const out = await projects.applyProjectAction(project, { op: "config-set", key: "parallel-subagents", value: false });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("locked with a PIN");
    expect(config.readProjectConfig(project).parallelSubagents).toBeUndefined();
}, 30000);
