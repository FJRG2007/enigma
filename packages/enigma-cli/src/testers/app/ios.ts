/** An iOS simulator, driven with simctl (Xcode) and AXe (https://github.com/cameroncooke/AXe). */

import { join } from "node:path";
import { homedir } from "node:os";
import { parseIosTree } from "./tree";
import type { Listed } from "./android";
import { APP_ID, type Key } from "./trace";
import { run, type AppPersona, type Phone, type Screen, type Settings } from "./device";
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";

const UDID = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;
/** HID usage codes. */
const [CMD, A, V, ENTER, BACKSPACE] = ["227", "4", "25", "40", "42"];

/** Pixels per point: from the app's own frame, else from the size of the screenshot. */
export function pointScale(pixels: number, rootWidth?: number): number {
    if (rootWidth && rootWidth >= 300 && [1, 2, 3].includes(pixels / rootWidth)) return pixels / rootWidth;
    return pixels >= 1400 ? 2 : Math.max(1, Math.round(pixels / 400));
}

export class Ios implements Phone {
    readonly serial: string;
    readonly appId: string;
    readonly platform = "ios";
    readonly physical = false;
    private locale?: string;

    constructor(serial: string, appId: string, locale?: string) {
        if (!UDID.test(serial)) throw new Error("Invalid simulator id");
        if (appId && !APP_ID.test(appId)) throw new Error("Invalid bundle id");
        this.serial = serial;
        this.appId = appId;
        this.locale = locale;
    }

    private simctl(...args: string[]): { ok: boolean; out: Buffer; err: string; } { return run("xcrun", ["simctl", ...args], { timeout: 120_000 }); }

    private axe(...args: string[]): Buffer {
        const done = run("axe", [...args, "--udid", this.serial]);
        if (!done.ok) throw new Error(`the simulator refused "${args[0]}": ${(done.err || done.out.toString("utf8")).slice(-300)}`);
        return done.out;
    }

    command(args: string[]): boolean { return this.simctl(...args).ok; }

    look(): Screen {
        let raw = "";
        try { raw = this.axe("describe-ui").toString("utf8"); } catch { /* No tree: the screenshot still shows the screen. */ }
        const png = this.simctl("io", this.serial, "screenshot", "--type=png", "-").out;
        const at = png.indexOf("IHDR", 0, "latin1");
        if (at < 0) throw new Error("the simulator gave no screenshot: is it still running?");
        const pixels = png.readUInt32BE(at + 4);
        const scale = pointScale(pixels, Number(/"frame"\s*:\s*\{[^}]*"width"\s*:\s*([\d.]+)/.exec(raw)?.[1]));
        return { png, nodes: parseIosTree(raw), width: Math.round(pixels / scale), height: Math.round(png.readUInt32BE(at + 8) / scale) };
    }

    density(): number { return 160; }

    tap(x: number, y: number): void { this.axe("tap", "-x", String(x), "-y", String(y)); }

    longPress(x: number, y: number): void { this.axe("touch", "-x", String(x), "-y", String(y), "--down", "--up", "--delay", "1"); }

    swipe(from: [number, number], to: [number, number]): void {
        this.axe("swipe", "--start-x", String(from[0]), "--start-y", String(from[1]), "--end-x", String(to[0]), "--end-y", String(to[1]), "--duration", "0.5");
    }

    erase(): void {
        this.axe("key-combo", "--modifiers", CMD!, "--key", A!);
        this.axe("key", BACKSPACE!);
    }

    /** Pasted, so that accents survive and autocorrect changes nothing. */
    type(text: string): string {
        if (!text) return text;
        if (!run("xcrun", ["simctl", "pbcopy", this.serial], { input: text }).ok) throw new Error("the simulator refused the text");
        this.axe("key-combo", "--modifiers", CMD!, "--key", V!);
        return text;
    }

    key(key: Key): void {
        if (key === "Enter") this.axe("key", ENTER!);
        else if (key === "Home") this.axe("button", "home");
        else {
            const { width, height } = this.look();
            this.axe("gesture", "swipe-from-left-edge", "--screen-width", String(width), "--screen-height", String(height));
        }
    }

    keyboardShown(): boolean {
        try { return /"(?:type|role_description)"\s*:\s*"Key(?:board)?"/i.test(this.axe("describe-ui").toString("utf8")); } catch { return false; }
    }

    hideKeyboard(): void { if (this.keyboardShown()) this.axe("key", ENTER!); }

    launch(clear: boolean): string | null {
        let note: string | null = null;
        if (clear) {
            this.simctl("terminate", this.serial, this.appId);
            if (!this.clearData()) note = "the data of this app cannot be cleared (an Apple app?): it starts with what it holds";
            this.simctl("privacy", this.serial, "grant", "all", this.appId);
        }
        const language = this.locale ? ["-AppleLanguages", `(${this.locale})`, "-AppleLocale", this.locale.replace("-", "_")] : [];
        const done = this.simctl("launch", this.serial, this.appId, ...language);
        if (!done.ok) throw new Error(`${this.appId} did not open: is it installed on this simulator? ${done.err.slice(-300)}`);
        return note;
    }

    private clearData(): boolean {
        if (this.appId.startsWith("com.apple.")) return false;
        const found = this.simctl("get_app_container", this.serial, this.appId, "data");
        const folder = found.out.toString("utf8").trim();
        // What follows deletes: only ever inside an app's data folder of this very simulator.
        if (!found.ok || folder.includes("..") || !folder.includes(`/CoreSimulator/Devices/${this.serial}/data/Containers/Data/`)) return false;
        for (const name of ["Documents", "Library", "tmp"]) {
            const dir = join(folder, name);
            if (existsSync(dir)) for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
        }
        return true;
    }

    link(url: string): void { if (!this.command(["openurl", this.serial, url])) throw new Error("no app on this simulator opens that link"); }

    inFront(): boolean { return this.simctl("spawn", this.serial, "launchctl", "list").out.toString("utf8").includes(`UIKitApplication:${this.appId}[`); }

    problems(since: number): string[] {
        const dir = join(homedir(), "Library", "Logs", "DiagnosticReports");
        if (!existsSync(dir)) return [];
        return readdirSync(dir).filter((f) => f.endsWith(".ips")).map((f) => join(dir, f)).filter((f) => statSync(f).mtimeMs >= since && bundleOf(f) === this.appId).map((f) => `the app crashed (${f})`);
    }

    apply({ device, locale, geo }: AppPersona): Settings {
        this.locale = locale;
        const result: Settings = { applied: locale ? [`language ${locale}`] : [], refused: [], undo: [] };
        const set = (what: string, args: string[], undo: string[] | null): void => {
            const ok = this.command(args);
            (ok ? result.applied : result.refused).push(what);
            if (ok && undo) result.undo.push(undo);
        };
        const ui = (what: string, name: string, value: string): void => {
            const was = this.simctl("ui", this.serial, name).out.toString("utf8").trim();
            set(what, ["ui", this.serial, name, value], /^[\w-]+$/.test(was) ? ["ui", this.serial, name, was] : null);
        };
        if (device.theme) ui(`${device.theme} theme`, "appearance", device.theme);
        if (device.text_size) ui(`text size ${device.text_size}`, "content_size", device.text_size);
        if (device.increase_contrast) ui("increased contrast", "increase_contrast", "enabled");
        const motion = (value: string): string[] => ["spawn", this.serial, "defaults", "write", "com.apple.Accessibility", "ReduceMotionEnabled", "-bool", value];
        if (device.reduce_motion) set("reduced motion", motion("true"), motion("false"));
        if (geo) set("location", ["location", this.serial, "set", geo.join(",")], ["location", this.serial, "clear"]);
        if (device.network) result.refused.push(`${device.network} network (a simulator uses the Mac's)`);
        return result;
    }

    network(kind: string): boolean { return kind === "normal"; }
}

/** The app a crash report is about, from its first line. */
function bundleOf(file: string): string {
    const head = Buffer.alloc(20_000);
    try {
        const handle = openSync(file, "r");
        try { readSync(handle, head, 0, head.length, 0); } finally { closeSync(handle); }
        return String((JSON.parse(head.toString("utf8").split("\n")[0]!) as { bundleID?: string; }).bundleID ?? "");
    } catch { return ""; }
}

export function simulators(): Listed[] {
    const list = JSON.parse(run("xcrun", ["simctl", "list", "-j", "devices", "available"]).out.toString("utf8")) as { devices: Record<string, { udid: string; name: string; state: string; }[]>; };
    return Object.entries(list.devices).filter(([runtime]) => runtime.includes(".iOS-")).flatMap(([runtime, devices]) => devices.map((d) => ({
        id: d.udid,
        name: `${d.name}, iOS ${runtime.split(".iOS-")[1]!.replaceAll("-", ".")}`,
        ready: d.state === "Booted"
    })));
}

/** Boots a simulator with the keyboard helpers off, so that a pasted text arrives as typed. */
export function bootSimulator(udid: string): void {
    if (!UDID.test(udid)) throw new Error("Invalid simulator id");
    const simctl = (...args: string[]): boolean => run("xcrun", ["simctl", ...args], { timeout: 600_000 }).ok;
    simctl("boot", udid);
    if (!simctl("bootstatus", udid, "-b")) throw new Error("the simulator did not start");
    const write = (domain: string, key: string, value: string): boolean => simctl("spawn", udid, "defaults", "write", domain, key, "-bool", value);
    for (const key of ["KeyboardAutocapitalization", "KeyboardAutocorrection", "KeyboardPrediction", "KeyboardCheckSpelling"]) write("com.apple.Preferences", key, "NO");
    for (const key of ["DidShowContinuousPathIntroduction", "KeyboardDidShowProductivityTutorial", "DidShowGestureKeyboardIntroduction"]) write("com.apple.keyboard.preferences", key, "YES");
}

/** Installs a simulator build (.app folder) and says which bundle it is. */
export function installApp(udid: string, app: string): string {
    const id = run("plutil", ["-extract", "CFBundleIdentifier", "raw", join(app, "Info.plist")]).out.toString("utf8").trim();
    if (!APP_ID.test(id)) throw new Error(`${app} has no readable bundle id: give the .app folder of a simulator build`);
    const done = run("xcrun", ["simctl", "install", udid, app], { timeout: 300_000 });
    if (!done.ok) throw new Error(`the simulator refused the app: ${done.err.slice(-400)}`);
    return id;
}
