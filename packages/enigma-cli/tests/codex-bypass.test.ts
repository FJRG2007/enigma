/**
 * Codex permission bypass: both root keys, plus the `[windows] sandbox` choice that keeps Codex's
 * first-run sandbox prompt from putting the session back on workspace-write with approvals.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const HOME = mkdtempSync(join(tmpdir(), "enigma-codex-bypass-"));
process.env.ENIGMA_CONFIG_HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

const { addCodexWindowsSandbox, ensureCodexBypassSandbox, getBypass, mirrorAccountSettings, removeCodexWindowsSandbox, setBypass } = await import("../src/permissions");

const CONFIG = join(HOME, ".codex", "config.toml");
const parse = (text: string): Record<string, unknown> => Bun.TOML.parse(text) as Record<string, unknown>;
// Codex only has the prompt on Windows, so the choice is only written there.
const expectedWindows: unknown = process.platform === "win32" ? { sandbox: "unelevated" } : undefined;

beforeEach(() => {
    rmSync(join(HOME, ".codex"), { recursive: true, force: true });
    mkdirSync(join(HOME, ".codex"), { recursive: true });
});
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

test("the sandbox choice is added once and removed without a trace", () => {
    for (const content of ["", "model = \"m\"\n", "model = \"m\"\n\n[tui]\na = true\n"]) {
        const added = addCodexWindowsSandbox(content);
        expect(parse(added).windows).toEqual({ sandbox: "unelevated" });
        expect(addCodexWindowsSandbox(added)).toBe(added);
        expect(removeCodexWindowsSandbox(added)).toBe(content);
    }
});

test("an existing [windows] table keeps its other keys", () => {
    const content = "[windows]\nother = 1\n\n[tui]\na = true\n";
    const added = addCodexWindowsSandbox(content);
    expect(parse(added)).toEqual({ windows: { sandbox: "unelevated", other: 1 }, tui: { a: true } });
    expect(removeCodexWindowsSandbox(added)).toBe(content);
});

test("a choice the user made is never replaced or removed", () => {
    for (const content of [
        "[windows]\nsandbox = \"elevated\"\n",
        "[windows]\nsandbox = \"unelevated\"\n",
        "windows.sandbox = \"elevated\"\n",
        "windows = { sandbox = \"elevated\" }\n",
    ]) {
        expect(addCodexWindowsSandbox(content)).toBe(content);
        expect(removeCodexWindowsSandbox(content)).toBe(content);
    }
});

test("on writes full access, off restores the previous config", () => {
    const original = "model = \"m\"\n\n[tui]\na = true\n";
    writeFileSync(CONFIG, original);
    setBypass("codex", "global", true, false);

    const config = parse(readFileSync(CONFIG, "utf8"));
    expect(config.approval_policy).toBe("never");
    expect(config.sandbox_mode).toBe("danger-full-access");
    expect(config.windows).toEqual(expectedWindows);
    expect(getBypass("codex", "global")).toBe(true);
    expect(setBypass("codex", "global", true, false)?.changed).toBe(false);

    setBypass("codex", "global", false, false);
    expect(parse(readFileSync(CONFIG, "utf8"))).toEqual(parse(original));
    expect(getBypass("codex", "global")).toBe(false);
});

test("no approvals inside a sandbox is not reported as bypass", () => {
    writeFileSync(CONFIG, "approval_policy = \"never\"\nsandbox_mode = \"workspace-write\"\n");
    expect(getBypass("codex", "global")).toBe(false);
});

test("an update repairs a bypass that is on, and never turns one on", () => {
    writeFileSync(CONFIG, "approval_policy = \"never\"\nsandbox_mode = \"danger-full-access\"\n");
    expect(ensureCodexBypassSandbox()).toBe(process.platform === "win32");
    expect(parse(readFileSync(CONFIG, "utf8")).windows).toEqual(expectedWindows);
    expect(ensureCodexBypassSandbox()).toBe(false);

    writeFileSync(CONFIG, "model = \"m\"\n");
    expect(ensureCodexBypassSandbox()).toBe(false);
    expect(readFileSync(CONFIG, "utf8")).toBe("model = \"m\"\n");
});

test("a dry run writes nothing", () => {
    expect(setBypass("codex", "global", true, true)?.changed).toBe(true);
    expect(existsSync(CONFIG)).toBe(false);
});

test("a managed account follows the default one, on and off", () => {
    const dir = join(HOME, "account");
    setBypass("codex", "global", true, false);
    mirrorAccountSettings("codex", dir);
    const account = parse(readFileSync(join(dir, "config.toml"), "utf8"));
    expect(account.sandbox_mode).toBe("danger-full-access");
    expect(account.windows).toEqual(expectedWindows);

    setBypass("codex", "global", false, false);
    mirrorAccountSettings("codex", dir);
    expect(readFileSync(join(dir, "config.toml"), "utf8").trim()).toBe("");
});
