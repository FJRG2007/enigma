/** An Android phone or emulator, driven with adb alone. */

import { join } from "node:path";
import type { UiNode } from "./tree";
import { parseAndroidTree } from "./tree";
import { APP_ID, type Key } from "./trace";
import { existsSync, readdirSync } from "node:fs";
import { run, sleep, type AppPersona, type Phone, type Screen, type Settings } from "./device";

const KEYCODES: Record<Key, string> = { Back: "KEYCODE_BACK", Enter: "KEYCODE_ENTER", Home: "KEYCODE_HOME" };
const TREE_FILE = "/data/local/tmp/enigma-tree.xml";
const REFUSED = /^(?:Error|Exception|Failure|KO\b|java\.lang\.|Unknown )/m;

/** `adb shell` joins its arguments into one line for the phone's shell: a value is quoted for it. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** adb types ASCII only: accents are dropped, as the letter alone, and other characters left out. */
export function typeable(text: string): string {
    return text.normalize("NFKD").replace(/\s+/g, " ").replace(/[^\x20-\x7e]/g, "");
}

/** `input text` reads %s as a space, so a "%s" of the text itself is typed in two parts. */
export function typingParts(text: string): string[] {
    return text.split(/(?<=%)(?=s)/).map((part) => shellQuote(part.replaceAll(" ", "%s")));
}

/** Crashes and freezes of this app in a log; other apps' are not its bugs. */
export function problemsIn(log: string, appId: string): string[] {
    const mine = (name: string): boolean => name.split(":")[0] === appId;
    const found: string[] = [];
    for (const m of log.matchAll(/Process: ([\w.:]+), PID: \d+\s*\n([^\n]*)/g)) if (mine(m[1]!)) found.push(`the app crashed: ${m[2]!.trim().slice(0, 200)}`);
    for (const m of log.matchAll(/>>> ([\w.:]+) <<</g)) if (mine(m[1]!)) found.push("the app crashed in native code");
    for (const m of log.matchAll(/ANR in ([\w.:]+)/g)) if (mine(m[1]!)) found.push("the app stopped responding (ANR)");
    return [...new Set(found)];
}

export class Android implements Phone {
    readonly serial: string;
    readonly appId: string;
    readonly platform = "android";
    readonly physical: boolean;

    constructor(serial: string, appId: string) {
        if (appId && !APP_ID.test(appId)) throw new Error("Invalid package name");
        this.serial = serial;
        this.appId = appId;
        this.physical = !["ro.kernel.qemu", "ro.boot.qemu"].some((name) => this.shell("getprop", name).trim() === "1");
    }

    private adb(args: string[]): { ok: boolean; out: Buffer; err: string; } { return run("adb", ["-s", this.serial, ...args]); }

    private shell(...args: string[]): string { return this.adb(["shell", ...args]).out.toString("utf8").replaceAll("\r", ""); }

    command(args: string[]): boolean {
        const { ok, out, err } = this.adb(args);
        return ok && !REFUSED.test(`${out.toString("utf8")}\n${err}`);
    }

    look(): Screen {
        const nodes = this.tree();
        const png = this.adb(["exec-out", "screencap", "-p"]).out;
        const at = png.indexOf("IHDR", 0, "latin1");
        if (at < 0) throw new Error("the phone gave no screenshot: is it still connected and unlocked?");
        return { png, nodes, width: png.readUInt32BE(at + 4), height: png.readUInt32BE(at + 8) };
    }

    private tree(): UiNode[] | null {
        // uiautomator waits for a still screen and gives up on one that keeps moving.
        for (let tries = 0; tries < 3; tries++) {
            this.shell("rm", "-f", TREE_FILE);
            this.shell("uiautomator", "dump", TREE_FILE);
            const nodes = parseAndroidTree(this.adb(["exec-out", "cat", TREE_FILE]).out.toString("utf8"));
            if (nodes) return nodes;
            sleep(700);
        }
        return null;
    }

    density(): number { return Number(this.shell("wm", "density").match(/\d+/g)?.at(-1)) || 420; }

    tap(x: number, y: number): void { this.shell("input", "tap", String(x), String(y)); }

    longPress(x: number, y: number): void { this.shell("input", "swipe", String(x), String(y), String(x), String(y), "1000"); }

    swipe(from: [number, number], to: [number, number]): void { this.shell("input", "swipe", ...[...from, ...to].map(String), "400"); }

    erase(): void {
        this.shell("input", "keyevent", "KEYCODE_MOVE_END");
        this.shell("input", "keyevent", ...Array<string>(100).fill("67"));
    }

    type(text: string): string {
        const typed = typeable(text);
        if (typed) for (const part of typingParts(typed)) this.shell("input", "text", part);
        return typed;
    }

    key(key: Key): void { this.shell("input", "keyevent", KEYCODES[key]); }

    keyboardShown(): boolean { return this.shell("dumpsys", "input_method").includes("mInputShown=true"); }

    hideKeyboard(): void { if (this.keyboardShown()) this.key("Back"); }

    launch(clear: boolean): string | null {
        let note: string | null = null;
        if (clear) {
            this.shell("am", "force-stop", this.appId);
            if (!this.shell("pm", "clear", this.appId).includes("Success")) note = "the phone refused to clear the data of the app: it starts with what it holds";
            // Every permission is granted, as Maestro's launchApp does: a path replays the same in both.
            const wanted = /requested permissions:([\s\S]*?)(?:install permissions:|runtime permissions:|\n\s*\n)/.exec(this.shell("dumpsys", "package", this.appId))?.[1] ?? "";
            const permissions = [...new Set(wanted.match(/android\.permission\.[A-Z_]+/g) ?? [])];
            if (permissions.length) this.shell(permissions.map((name) => `pm grant ${this.appId} ${name}`).join("; "));
        }
        const activity = this.shell("cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", this.appId).trim().split("\n").at(-1) ?? "";
        if (/^[\w.]+\/[\w.]+$/.test(activity)) this.shell("am", "start", "-W", "-n", activity);
        else if (!this.command(["shell", "monkey", "-p", this.appId, "-c", "android.intent.category.LAUNCHER", "1"])) throw new Error(`${this.appId} has no screen to open: is it installed on this phone?`);
        return note;
    }

    link(url: string): void {
        if (!this.command(["shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", shellQuote(url)])) throw new Error("no app on this phone opens that link");
    }

    inFront(nodes: UiNode[] | null): boolean { return !nodes || nodes.some((n) => n.app === this.appId); }

    problems(): string[] {
        const log = this.shell("logcat", "-d", "-v", "raw", "-b", "crash,main,system", "'*:E'");
        this.shell("logcat", "-b", "crash,main,system", "-c");
        return problemsIn(log, this.appId);
    }

    apply({ device, locale, geo }: AppPersona): Settings {
        const result: Settings = { applied: [], refused: [], undo: [] };
        const set = (what: string, ok: boolean, ...undo: string[][]): void => {
            (ok ? result.applied : result.refused).push(what);
            if (ok) result.undo.push(...undo);
        };
        const setting = (space: string, name: string, value: string): boolean => {
            const was = this.shell("settings", "get", space, name).trim();
            if (!this.command(["shell", "settings", "put", space, name, value])) return false;
            result.undo.push(!was || was === "null" ? ["shell", "settings", "delete", space, name] : ["shell", "settings", "put", space, name, shellQuote(was)]);
            return true;
        };
        if (device.font_scale) set(`font scale ${device.font_scale}`, setting("system", "font_scale", String(device.font_scale)));
        if (device.theme) {
            const was = /:\s*(yes|no|auto)/.exec(this.shell("cmd", "uimode", "night"))?.[1] ?? "no";
            set(`${device.theme} theme`, this.command(["shell", "cmd", "uimode", "night", device.theme === "dark" ? "yes" : "no"]), ["shell", "cmd", "uimode", "night", was]);
        }
        if (device.increase_contrast) set("high contrast text", setting("secure", "high_text_contrast_enabled", "1"));
        if (device.reduce_motion) set("no animations", ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"].map((name) => setting("global", name, "0")).every(Boolean));
        if (locale) {
            const args = ["shell", "cmd", "locale", "set-app-locales", this.appId, "--user", "0", "--locales"];
            const ok = this.command([...args, locale]) && this.shell("cmd", "locale", "get-app-locales", this.appId, "--user", "0").includes(locale);
            set(`language ${locale}${ok ? "" : " (needs Android 13)"}`, ok, [...args, "''"]);
        }
        // The emulator console takes the longitude first.
        if (geo) set("location", !this.physical && this.command(["emu", "geo", "fix", String(geo[1]), String(geo[0])]));
        if (device.network) set(`${device.network} network`, this.network(device.network), ["emu", "network", "speed", "full"], ["emu", "network", "delay", "none"]);
        return result;
    }

    network(kind: string): boolean {
        const [speed, delay] = kind === "slow" ? ["edge", "edge"] : kind === "flaky" ? ["edge", "500:3000"] : ["full", "none"];
        return !this.physical && this.command(["emu", "network", "speed", speed!]) && this.command(["emu", "network", "delay", delay!]);
    }
}

export interface Listed { id: string; name: string; ready: boolean; }

export function androidPhones(): Listed[] {
    return run("adb", ["devices", "-l"]).out.toString("utf8").split(/\r?\n/).slice(1).flatMap((line) => {
        const [id, state] = line.trim().split(/\s+/);
        if (!id || !state || id.startsWith("*")) return [];
        const model = /model:(\S+)/.exec(line)?.[1]?.replaceAll("_", " ") ?? "phone";
        return [{ id, name: state === "device" ? model : `${model} (${state === "unauthorized" ? "accept this computer on its screen" : state})`, ready: state === "device" }];
    });
}

function sdkFolder(): string {
    const { ANDROID_HOME, ANDROID_SDK_ROOT, LOCALAPPDATA, HOME } = process.env;
    const places = [ANDROID_HOME, ANDROID_SDK_ROOT, LOCALAPPDATA && join(LOCALAPPDATA, "Android", "Sdk"), HOME && join(HOME, "Library", "Android", "sdk"), HOME && join(HOME, "Android", "Sdk")];
    return places.find((dir) => dir && existsSync(dir)) || "";
}

const exe = (name: string): string => process.platform === "win32" ? `${name}.exe` : name;

/** The emulator tool, which the SDK rarely puts on the PATH. */
export function emulatorTool(): string {
    const inSdk = join(sdkFolder(), "emulator", exe("emulator"));
    return existsSync(inSdk) ? inSdk : "emulator";
}

export function virtualPhones(): string[] {
    try { return run(emulatorTool(), ["-list-avds"]).out.toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+$/.test(l)); } catch { return []; }
}

/** The package an APK holds, or null when no build tools are there to read it. */
export function packageOf(apk: string): string | null {
    const tools = join(sdkFolder(), "build-tools");
    if (!existsSync(tools)) return null;
    const version = readdirSync(tools).filter((v) => existsSync(join(tools, v, exe("aapt2")))).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
    if (!version) return null;
    const name = run(join(tools, version, exe("aapt2")), ["dump", "packagename", apk]).out.toString("utf8").trim();
    return APP_ID.test(name) ? name : null;
}

/** Installs an APK and says which package it is. */
export function installApk(serial: string, apk: string, id?: string): string {
    const packages = (): string[] => run("adb", ["-s", serial, "shell", "pm", "list", "packages", "-3"]).out.toString("utf8").match(/(?<=package:)[\w.]+/g) ?? [];
    const before = new Set(packages());
    const done = run("adb", ["-s", serial, "install", "-r", "-g", apk], { timeout: 300_000 });
    if (!done.ok) throw new Error(`the phone refused the app: ${(done.err || done.out.toString("utf8")).trim().slice(-400)}`);
    const found = id ?? packageOf(apk) ?? packages().find((name) => !before.has(name));
    if (!found) throw new Error("installed, but its package name could not be read: add --id <package>");
    return found;
}
