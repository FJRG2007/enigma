/** `enigma testers app`: a persona on an Android phone or an iOS simulator, one command at a time. */

import { ensureOut } from "../out";
import * as tester from "./session";
import { TESTERS_HELP } from "../help";
import BUILT_IN from "./personas.json";
import type { Session } from "./session";
import { writeAppReport } from "./report";
import { spawn } from "node:child_process";
import { die, OUT, parse, textArg } from "../web/cli";
import { COLOR_FILTERS, decodePng, encodePng } from "./png";
import { replayTrace, visible, type ReplayResult } from "./replay";
import { bootSimulator, installApp, Ios, simulators } from "./ios";
import { compareMaps, mapReport, Mapper, type AppMap } from "./map";
import { run, sleep, SWIPES, type AppPersona, type Phone } from "./device";
import { basename, join, relative, resolve as resolvePath } from "node:path";
import { applyEvents, applyState, readFixture, type Fixture } from "./fixture";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { Android, androidPhones, emulatorTool, installApk, virtualPhones, type Listed } from "./android";
import { APP_ID, compileToMaestro, DIRECTIONS, isLink, parseAppTrace, type AppStep, type AppText, type AppTrace, type Direction } from "./trace";

type Flags = Record<string, string | true>;

const store = new tester.Store(OUT);
const PERSONAS_FILE = join(OUT, "personas.json");
const FIXTURES_FILE = join(store.out, "fixtures.json");
const shown = (file: string): string => relative(process.cwd(), file) || ".";
const flag = (flags: Flags, name: string): string | undefined => typeof flags[name] === "string" ? flags[name] : undefined;

/** What is wrong with a persona, or null. */
export function appPersonaError(value: unknown): string | null {
    const p = value as Partial<AppPersona> | null;
    if (!p || typeof p !== "object") return "a persona is an object";
    const name = typeof p.id === "string" ? p.id : "?";
    const bad = (what: string): string => `persona ${name}: ${what}`;
    if (typeof p.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(p.id)) return bad("id is lowercase letters, digits and dashes");
    if (p.platform !== "android" && p.platform !== "ios") return bad("platform is android or ios");
    if (typeof p.profile !== "string" || typeof p.goal !== "string") return bad("profile and goal are texts");
    if (p.locale !== undefined && !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(p.locale)) return bad("locale is a language tag such as fr-FR");
    if (p.geo !== undefined && !(Array.isArray(p.geo) && p.geo.length === 2 && p.geo.every((n) => typeof n === "number" && Math.abs(n) <= 180))) return bad("geo is [latitude, longitude]");
    const d = p.device;
    if (!d || typeof d !== "object") return bad("device is an object");
    if (d.theme !== undefined && d.theme !== "light" && d.theme !== "dark") return bad("theme is light or dark");
    if (d.font_scale !== undefined && !(d.font_scale >= 0.5 && d.font_scale <= 3)) return bad("font_scale is between 0.5 and 3");
    if (d.text_size !== undefined && !/^[a-z-]{3,60}$/.test(d.text_size)) return bad("text_size is a content size such as extra-large");
    if (d.color_filter !== undefined && !COLOR_FILTERS.includes(d.color_filter)) return bad(`color_filter is one of ${COLOR_FILTERS.join(", ")}`);
    if (d.network !== undefined && d.network !== "slow" && d.network !== "flaky") return bad("network is slow or flaky");
    return null;
}

/** The built-in app personas and the project's own, which replace a built-in one of the same id. */
export function appPersonas(): AppPersona[] {
    let own: AppPersona[] = [];
    if (existsSync(PERSONAS_FILE)) {
        let list: unknown;
        try { list = JSON.parse(readFileSync(PERSONAS_FILE, "utf8")); } catch (e) { die(`${shown(PERSONAS_FILE)} is not valid JSON: ${(e as Error).message}`); }
        if (!Array.isArray(list)) die(`${shown(PERSONAS_FILE)} is a list of personas`);
        own = (list as AppPersona[]).filter((p) => p?.platform === "android" || p?.platform === "ios");
    }
    const all = [...(BUILT_IN as unknown as AppPersona[]).filter((p) => !own.some((o) => o.id === p.id)), ...own];
    for (const p of all) { const problem = appPersonaError(p); if (problem) die(problem); }
    return all;
}

const quietly = <T>(read: () => T[]): T[] => { try { return read(); } catch { return []; } };

function devices(): void {
    const list = (title: string, items: Listed[], none: string): void => {
        console.log(`${title}:${items.length ? "" : ` ${none}`}`);
        for (const d of items) console.log(`  ${d.id}  ${d.name}${d.ready ? "  ready" : ""}`);
    };
    let phones: Listed[] = [];
    let none = "none. Plug a phone in with USB debugging on, or boot a virtual one below";
    try { phones = androidPhones(); } catch { none = "adb is missing: install the Android SDK platform tools (https://developer.android.com/tools/releases/platform-tools)"; }
    list("Android", phones, none);
    const virtual = virtualPhones();
    if (virtual.length) console.log(`Virtual Android phones, started with "enigma testers app boot <name>":\n${virtual.map((v) => `  ${v}`).join("\n")}`);
    if (process.platform !== "darwin") return void console.log("iOS: needs a Mac with Xcode");
    list("iOS simulators, started with \"enigma testers app boot <id>\"", quietly(simulators), "none. Install Xcode and an iOS runtime");
    try { run("axe", ["--version"]); } catch { console.log("AXe is missing, which taps on the simulator: brew install cameroncooke/axe/axe"); }
}

function boot(name: string | undefined): void {
    if (!name) die("enigma testers app boot <name or id>: \"enigma testers app devices\" lists them");
    if (/^[0-9A-F-]{36}$/i.test(name)) { bootSimulator(name); return void console.log(`${name} is ready`); }
    if (!virtualPhones().includes(name)) die(`No virtual phone "${name}": "enigma testers app devices" lists them`);
    const before = new Set(androidPhones().map((d) => d.id));
    // No window: the screenshots are how the tester sees it.
    spawn(emulatorTool(), ["-avd", name, "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot-save"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    for (const end = Date.now() + 300_000; Date.now() < end; sleep(2000)) {
        const up = androidPhones().find((d) => !before.has(d.id) && d.ready);
        if (up && run("adb", ["-s", up.id, "shell", "getprop", "sys.boot_completed"]).out.toString("utf8").trim() === "1") return void console.log(`${up.id} is ready`);
    }
    die(`${name} did not start in 5 minutes: start it once by hand to see why (emulator -avd ${name})`);
}

function shutdown(id: string | undefined): void {
    if (!id) die("enigma testers app shutdown <id of a virtual phone>");
    if (/^emulator-\d+$/.test(id)) run("adb", ["-s", id, "emu", "kill"]);
    else if (/^[0-9A-F-]{36}$/i.test(id)) run("xcrun", ["simctl", "shutdown", id]);
    else die("Only a virtual phone is shut down: emulator-<port> or a simulator id");
    console.log(`${id} is shut down`);
}

/** The phone to use: --device, else the only one that is ready. */
function pick(platform: "android" | "ios", flags: Flags): string {
    const ready = (platform === "ios" ? simulators() : androidPhones()).filter((d) => d.ready);
    const wanted = flag(flags, "device");
    const chosen = wanted ? ready.find((d) => d.id === wanted) ?? die(`${wanted} is not ready: "enigma testers app devices" lists them`) : ready.length === 1 ? ready[0]! : undefined;
    if (chosen) {
        const busy = store.running().find((id) => store.read(id)?.serial === chosen.id);
        return busy ? die(`${busy} is using ${chosen.id}: one persona per phone at a time, "enigma testers app stop --as ${busy}" frees it`) : chosen.id;
    }
    return die(ready.length ? `Several phones are ready (${ready.map((d) => d.id).join(", ")}): add --device <id>` : "No phone is ready: \"enigma testers app devices\" says what there is and how to start one");
}

/** Installs the build when one is given, and says which app it is. */
function installed(what: string, platform: "android" | "ios", serial: string, flags: Flags): string {
    if (existsSync(what)) {
        const file = resolvePath(what);
        if (platform === "ios" ? !statSync(file).isDirectory() || !file.endsWith(".app") : !file.endsWith(".apk")) die(platform === "ios" ? "Give the .app folder of a simulator build, or a bundle id" : "Give an .apk file, or a package name");
        console.log(`Installing ${basename(file)} ...`);
        return platform === "ios" ? installApp(serial, file) : installApk(serial, file, flag(flags, "id"));
    }
    return APP_ID.test(what) && what.includes(".") ? what : die(`${what} is neither a file nor an app id`);
}

/** A person's own phone may hold real data in the app: clearing it takes a clear yes. */
function mayClear(phone: Phone, flags: Flags): void {
    if (phone.physical && !flags.force) die(`This is a real phone, and a fresh start deletes what ${phone.appId} holds on it: add --force to accept it, or use a virtual phone`);
}

const fixtureOf = (appId: string): Fixture | undefined => { try { return readFixture(FIXTURES_FILE, appId); } catch (e) { return die((e as Error).message); } };

/** Opens the app in the state the persona and the fixture ask for, and says what the phone refused. */
function open(phone: Phone, clear: boolean, fixture: Fixture | undefined): string[] {
    const notes: string[] = [];
    if (fixture) {
        // Clearing the app forgets its permissions: the state is set between the two launches.
        phone.launch(clear);
        const refused = applyState(fixture, phone);
        if (refused.length) notes.push(`the phone refused ${refused.join(", ")} of ${shown(FIXTURES_FILE)}`);
    }
    const note = phone.launch(clear && !fixture);
    if (note) notes.push(note);
    sleep(4000);
    if (fixture) {
        const refused = applyEvents(fixture, phone);
        if (refused.length) notes.push(`the phone refused ${refused.join(", ")} of ${shown(FIXTURES_FILE)}`);
    }
    return notes;
}

function start(words: string[], flags: Flags): void {
    const as = flag(flags, "as");
    if (!words[0] || !as) die("enigma testers app start <app.apk | App.app | app id> --as <persona> (enigma testers app personas lists them)");
    const persona = structuredClone(appPersonas().find((p) => p.id === as) ?? die(`No app persona "${as}": enigma testers app personas lists them, and ${shown(PERSONAS_FILE)} adds yours`));
    persona.goal = flag(flags, "goal") ?? persona.goal;
    persona.locale = flag(flags, "locale") ?? persona.locale;
    const problem = appPersonaError(persona);
    if (problem) die(problem);
    const before = store.read(as);
    if (before) finish(before);
    const serial = pick(persona.platform, flags);
    const appId = installed(words[0], persona.platform, serial, flags);
    const session = tester.newSession(persona, serial, appId, before?.shots ?? 0);
    const phone = tester.phoneOf(session);
    const clear = !flags["keep-data"];
    if (clear) mayClear(phone, flags);
    const { applied, refused, undo } = phone.apply(persona);
    session.undo = undo;
    store.write(session); // from here on, "stop" can put the phone back
    phone.problems(Date.now()); // what the phone logged before is not this run's
    const notes = open(phone, clear, fixtureOf(appId));
    tester.addStep(session, { kind: "launchApp", clearState: clear }, "open the app");
    console.log(`${as} opened ${appId} on ${serial}${applied.length ? `: ${applied.join(", ")}` : ""}`);
    if (refused.length) console.log(`not set on this phone: ${refused.join(", ")}`);
    if (persona.device.color_filter) console.log(`the screenshots show colors as a person with ${persona.device.color_filter} sees them: report what only color tells apart, not the colors themselves`);
    for (const note of notes) console.log(`note: ${note}`);
    show(session, phone, "start", {});
}

/** Reads the screen, logs the command, and prints what the tester sees. */
function show(session: Session, phone: Phone, command: string, args: Record<string, unknown>): void {
    const { file, lines } = tester.look(store, session, phone);
    const step = session.steps.at(-1);
    if (step && command !== "look") step.evidence = { screen: `runs/${session.persona.id}/${basename(file)}` };
    store.write(session);
    store.log(session.persona.id, { command, ...args, screen: basename(file), step: step?.id, flags: lines.filter((l) => /^(?:accessibility|WARNING|PROBLEM|LOOP)/.test(l)) });
    console.log([`screenshot: ${shown(file)} (read it to see the screen)`, `app: ${session.appId}  steps in this path: ${session.steps.length}`, ...lines].join("\n"));
}

function finish(session: Session): void {
    const phone = tester.phoneOf(session);
    const failed = [...session.undo].reverse().filter((args) => { try { return !phone.command(args); } catch { return true; } }).length;
    store.forget(session.persona.id);
    console.log(`stopped ${session.persona.id}${failed ? `: ${failed} phone setting(s) could not be put back, check the phone's display and network settings` : ", the phone's settings are back as they were"}`);
}

function sessionOf(flags: Flags): Session {
    const as = flag(flags, "as") ?? process.env.ENIGMA_TESTERS_AS;
    const all = store.running();
    if (!as && all.length !== 1) die(all.length ? `Several testers run (${all.join(", ")}): add --as <persona>` : "No app tester runs: start one with \"enigma testers app start <app> --as <persona>\"");
    return store.read(as ?? all[0]!) ?? die(`No app tester runs for ${as}: start it with "enigma testers app start <app> --as ${as}"`);
}

/** Types in the focused field, and keeps a secret by its name only. */
async function typeIn(session: Session, phone: Phone, words: string[], flags: Flags): Promise<AppText> {
    const { text, params, values } = await textArg(words, flags) as { text: AppText; params: { name: string; secret: boolean; command?: boolean; }[]; values: Record<string, string>; };
    for (const { name, secret, command } of params) {
        if (!session.params.some((p) => p.name === name)) session.params.push({ name, secret, ...(command ? { command } : {}) });
        if (command) session.codes.push({ name, hash: tester.codeHash(session, values[name]!) });
    }
    if (typeof text !== "string") { phone.type(values[text.param]!); return text; }
    if (tester.showsSecret(tester.redact(session, text))) die("That text holds a secret: type it with --secret NAME or --account");
    const typed = phone.type(text);
    if (typed !== text) console.log(`note: adb types plain ASCII only, so the phone got "${typed}"`);
    return typed;
}

async function act(cmd: string, words: string[], flags: Flags): Promise<void> {
    const session = sessionOf(flags);
    const phone = tester.phoneOf(session);
    const why = flag(flags, "why");
    if (tester.looping(session) && !["look", "save"].includes(cmd)) die("STOP: the last 12 screens showed nothing new. Save the path if it is worth keeping, write the report and say where you were stuck, then \"enigma testers app stop\"");
    let name: string | undefined;
    switch (cmd) {
        case "look": break;
        case "tap": case "hold": {
            const at = tester.resolve(session, words[0]);
            name = at.name;
            if (cmd === "tap") phone.tap(at.x, at.y);
            else phone.longPress(at.x, at.y);
            tester.addStep(session, { kind: cmd === "tap" ? "tapOn" : "longPressOn", target: at.target }, why);
            break;
        }
        case "fill": {
            const at = tester.resolve(session, words[0]);
            name = at.name;
            phone.tap(at.x, at.y);
            sleep(800);
            const old = at.node?.value ?? "";
            if (old) phone.erase();
            const text = await typeIn(session, phone, words.slice(1), flags);
            tester.addStep(session, { kind: "tapOn", target: at.target }, why);
            if (old) tester.addStep(session, { kind: "eraseText" });
            tester.addStep(session, { kind: "inputText", text });
            break;
        }
        case "type": tester.addStep(session, { kind: "inputText", text: await typeIn(session, phone, words, flags) }, why); break;
        case "swipe": {
            const direction = words[0] as Direction;
            if (!DIRECTIONS.includes(direction)) die(`enigma testers app swipe ${DIRECTIONS.join("|")} [element or place to start from]: "down" shows what is below`);
            const [from, to] = structuredClone(SWIPES[direction]);
            if (words[1]) {
                // Along the line of that element: a carousel, a row of a list.
                const at = tester.resolve(session, words[1]);
                if (direction === "left" || direction === "right") from![1] = to![1] = Math.round((100 * at.y) / session.height);
                else from![0] = to![0] = Math.round((100 * at.x) / session.width);
            }
            const pixels = ([x, y]: [number, number]): [number, number] => [Math.round((x * session.width) / 100), Math.round((y * session.height) / 100)];
            phone.swipe(pixels(from!), pixels(to!));
            tester.addStep(session, { kind: "swipe", direction, from: `${from![0]}%,${from![1]}%`, to: `${to![0]}%,${to![1]}%` }, why);
            break;
        }
        case "back": case "enter": case "home": {
            const key = cmd === "back" ? "Back" : cmd === "enter" ? "Enter" : "Home";
            phone.key(key);
            tester.addStep(session, { kind: "pressKey", key }, why);
            break;
        }
        case "hide-keyboard": phone.hideKeyboard(); tester.addStep(session, { kind: "hideKeyboard" }, why); break;
        case "relaunch": phone.launch(false); tester.addStep(session, { kind: "launchApp" }, why); sleep(2000); break;
        case "open": {
            const url = words[0];
            if (!isLink(url)) die("enigma testers app open <link>, such as myapp://settings or https://example.com/invite");
            if (tester.showsSecret(tester.redact(session, url))) die("That link holds a secret, which the trace would keep");
            phone.link(url);
            tester.addStep(session, { kind: "openLink", url }, why);
            break;
        }
        case "network": {
            const kind = words[0] ?? "";
            if (!["slow", "flaky", "normal"].includes(kind)) die("enigma testers app network slow|flaky|normal");
            if (!phone.network(kind)) die("Only an Android emulator can change its network");
            if (kind !== "normal") session.undo.push(["emu", "network", "speed", "full"], ["emu", "network", "delay", "none"]);
            break;
        }
    }
    if (cmd !== "look") sleep(1200);
    show(session, phone, cmd, { ...(name ? { on: name } : {}), ...(why ? { why: tester.redact(session, why) } : {}) });
}

function check(cmd: "expect" | "bug", words: string[], flags: Flags): void {
    const session = sessionOf(flags);
    const [kind, ...rest] = words;
    const value = rest.join(" ");
    if ((kind !== "visible" && kind !== "hidden") || !value) die(`enigma testers app ${cmd} visible|hidden <number or "text">`);
    let target: { text: string; index?: number; } | { id: string; index?: number; };
    if (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= session.listed.length) {
        const found = tester.resolve(session, value).target;
        if ("point" in found) die("That element has no name and no id a check could find again: check a text of the screen instead");
        target = found;
    } else target = { text: value.replace(/\s+/g, " ").trim() };
    if (tester.showsSecret(tester.redact(session, JSON.stringify(target)))) die("That text holds a secret, which the trace would keep: check another one");
    // Read again: the screen may have settled since the last command.
    const phone = tester.phoneOf(session);
    const screen = phone.look();
    if (!screen.nodes) die("The elements of this screen cannot be read, so nothing can be checked on it");
    const holds = visible({ ...screen, nodes: screen.nodes.map((n) => ({ ...n, names: n.names.map((t) => tester.redact(session, t)) })) }, target) === (kind === "visible");
    if (cmd === "expect" && !holds) die(`failed: ${JSON.stringify(target)} is ${kind === "visible" ? "not on" : "on"} the screen now. If it should be otherwise, record it with "bug"`);
    if (cmd === "bug" && holds) die("failed: this check holds now, so it is not a bug. A bug is written as what should be true and is not");
    const oracle = tester.addCheck(session, { check: { kind: kind === "visible" ? "visible" : "notVisible", target }, ...(cmd === "bug" ? { observed: "failed" as const } : {}) });
    store.write(session);
    store.log(session.persona.id, { command: cmd, check: oracle.check, step: session.steps.at(-1)?.id });
    console.log(`${cmd === "bug" ? "bug recorded" : "check recorded"} on the last step: ${JSON.stringify(oracle.check)}`);
}

function save(words: string[], flags: Flags): void {
    const session = sessionOf(flags);
    const name = words[0] ?? "";
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) die("enigma testers app save <short-name>, in lowercase with dashes, such as add-a-task");
    if (session.steps.length < 2) die("Nothing to save yet: the path has no step");
    const { trace, flow } = store.save(tester.toTrace(session, name));
    store.log(session.persona.id, { command: "save", path: name });
    const phone = tester.phoneOf(session);
    const clear = !flags["keep-data"] && (session.steps[0]!.action as { clearState?: boolean; }).clearState === true;
    const notes = open(phone, clear, fixtureOf(session.appId));
    Object.assign(session, { steps: [], stale: 0, seen: [] });
    tester.addStep(session, { kind: "launchApp", clearState: clear }, "open the app");
    console.log(`trace: ${shown(trace)}\nflow: ${shown(flow)} (Maestro)\nThe app is open again${clear ? " as on a fresh install" : ""}, for the next path:`);
    for (const note of notes) console.log(`note: ${note}`);
    show(session, phone, "start", {});
}

function readTrace(file: string): AppTrace {
    try { return parseAppTrace(JSON.parse(readFileSync(file, "utf8"))); } catch (e) { return die(`${shown(file)}: ${(e as Error).message}`); }
}

/** The traces a command is about: files, ids, or all of them. */
function tracesOf(words: string[]): string[] {
    const files = words.length ? words.map((w) => existsSync(w) ? w : join(store.out, "traces", `${w}.trace.json`)) : store.traces();
    const missing = files.find((f) => !existsSync(f));
    if (missing) die(`No trace ${shown(missing)}`);
    return files.length ? files : die(`No trace in ${shown(join(store.out, "traces"))}: a tester writes one with "enigma testers app save"`);
}

function compile(words: string[], flags: Flags): void {
    let stale = 0;
    for (const file of tracesOf(words)) {
        const trace = readTrace(file);
        const flow = join(store.out, "flows", `${trace.id}.flow.yaml`);
        const content = compileToMaestro(trace);
        if (!flags.check) { store.save(trace); console.log(`${basename(file)} -> ${shown(flow)}`); continue; }
        if (existsSync(flow) && readFileSync(flow, "utf8").replaceAll("\r\n", "\n") === content) continue;
        stale++;
        console.log(`stale: ${shown(flow)}`);
    }
    if (stale) die(`${stale} flow(s) do not match their trace: run "enigma testers app compile"`);
    if (flags.check) console.log("Every flow matches its trace");
}

const count = (flags: Flags, name: string, fallback: number, most: number): number => {
    const raw = flag(flags, name);
    const value = raw === undefined ? fallback : Number(raw);
    return Number.isInteger(value) && value >= 1 && value <= most ? value : die(`--${name} is a whole number from 1 to ${most}`);
};

/** The value of a typed parameter at replay: from the environment, or printed now by its command. */
async function valuesFor(trace: AppTrace): Promise<(text: AppText) => string> {
    const missing = trace.params.filter((p) => !process.env[p.name]).map((p) => p.name);
    if (missing.length) die(`Set ${missing.join(", ")} in the environment to replay ${trace.id}`);
    return (text) => {
        if (typeof text === "string") return text;
        const param = trace.params.find((p) => p.name === text.param) as { command?: boolean; } | undefined;
        const value = process.env[text.param]!;
        if (!param?.command) return value;
        for (let tries = 0; tries < 30; tries++) {
            // The user's own command from the user's own environment, as documented: it is meant for a shell.
            const done = run(process.platform === "win32" ? "cmd.exe" : "sh", process.platform === "win32" ? ["/d", "/s", "/c", value] : ["-c", value], { timeout: 10_000 });
            const printed = done.ok ? done.out.toString("utf8").trim() : "";
            if (printed) return printed;
            sleep(500);
        }
        throw new Error(`the command in ${text.param} printed nothing for 15 s`);
    };
}

async function replay(words: string[], flags: Flags): Promise<void> {
    const times = count(flags, "times", 1, 100);
    const files = tracesOf(words);
    const results: { id: string; passed: number; notes: string[]; }[] = [];
    const dir = join(store.out, "replay");
    ensureOut(store.out);
    mkdirSync(dir, { recursive: true });
    const build = flag(flags, "app");
    const wanted = flag(flags, "platform");
    let ready = "";
    for (const file of files) {
        const trace = readTrace(file);
        if (wanted && trace.platform !== wanted) continue;
        const valueOf = await valuesFor(trace);
        const serial = pick(trace.platform, flags);
        if (build && ready !== serial) { installed(build, trace.platform, serial, flags); ready = serial; }
        const phone: Phone = trace.platform === "ios" ? new Ios(serial, trace.appId, trace.persona.locale) : new Android(serial, trace.appId);
        if (trace.steps.some((s) => s.action.kind === "launchApp" && s.action.clearState)) mayClear(phone, flags);
        const persona = appPersonas().find((p) => p.id === trace.persona.id && p.platform === trace.platform);
        // The size of the text and the language decide what fits on the screen: the path is played as it was recorded.
        const undo = persona ? phone.apply({ ...persona, locale: trace.persona.locale }).undo : [];
        const fixture = fixtureOf(trace.appId);
        let passed = 0;
        let last: ReplayResult | undefined;
        try {
            for (let n = 0; n < times; n++) {
                try {
                    last = replayTrace(trace, phone, valueOf, fixture && { launch: (clear) => open(phone, clear, fixture).join("; ") || null });
                } catch (e) { last = { ok: false, notes: [(e as Error).message], screen: null }; }
                if (last.ok) passed++;
                else break;
            }
        } finally { for (const args of undo.reverse()) phone.command(args); }
        // A crash message may repeat what was typed.
        const secrets = trace.params.filter((p) => p.secret && (process.env[p.name]?.length ?? 0) > 2);
        const notes = (last?.notes ?? []).map((note) => secrets.reduce((text, { name }) => text.replaceAll(process.env[name]!, `[secret ${name}]`), note));
        console.log(`${passed === times ? "passed" : "FAILED"}  ${trace.id}${times > 1 ? `  ${passed} of ${times}` : ""}`);
        for (const note of notes) console.log(`        ${note}`);
        if (last && !last.ok && last.screen) {
            const shot = join(dir, `${trace.id}.png`);
            // A typed secret may be on this screen: a picture is kept only when the path has none.
            if (!trace.params.some((p) => p.secret)) { writeFileSync(shot, encodePng(decodePng(last.screen.png))); console.log(`        screenshot: ${shown(shot)}`); }
            const nodes = last.screen.nodes ?? [];
            if (!trace.params.some((p) => p.secret)) for (const [i, node] of nodes.entries()) if (node.label || node.kind !== "text") console.log(`        on the screen: ${tester.describe(nodes, i)}`);
        }
        results.push({ id: trace.id, passed, notes });
    }
    if (!results.length) die("No trace for that platform");
    writeFileSync(join(dir, "replay.json"), `${JSON.stringify({ at: new Date().toISOString(), times, results }, null, 2)}\n`);
    summarize(results.map((r) => ({ ok: r.passed === times, name: r.id, notes: r.notes })));
    const failed = results.filter((r) => r.passed < times).length;
    if (failed) die(`${failed} of ${results.length} path(s) no longer work`);
    console.log(`${results.length} path(s) still work`);
}

/** The job summary of GitHub Actions, when there is one. */
export function summarize(results: { ok: boolean; name: string; notes: string[]; }[]): void {
    const file = process.env.GITHUB_STEP_SUMMARY;
    if (!file) return;
    // Texts of the app under test: shown as code, so that they are neither markup nor a mention.
    const code = (text: string): string => `\`${text.replace(/\s+/g, " ").replaceAll("`", "'").replaceAll("|", "\\|")}\``;
    const rows = results.map((r) => `| ${r.ok ? "passed" : "**failed**"} | ${code(r.name)} | ${r.notes.map(code).join("<br>")} |`);
    writeFileSync(file, `### enigma testers\n\n| Result | Path | Notes |\n| --- | --- | --- |\n${rows.join("\n")}\n`, { flag: "a" });
}

function map(words: string[], flags: Flags): void {
    const platform = flag(flags, "platform") ?? (words[0]?.endsWith(".app") ? "ios" : "android");
    if (!words[0] || platform !== "android" && platform !== "ios") die("enigma testers app map <app.apk | App.app | app id> [--platform android|ios] [--taps 150] [--minutes 15] [--depth 8]");
    const serial = pick(platform, flags);
    const appId = installed(words[0], platform, serial, flags);
    const phone: Phone = platform === "ios" ? new Ios(serial, appId) : new Android(serial, appId);
    mayClear(phone, flags);
    phone.problems(Date.now()); // what the phone logged before is not this run's
    ensureOut(store.out);
    let paths = 0;
    const onStart = (steps: AppStep[]): void => {
        // Only a start that reached a screen of its own is worth replaying.
        if (!steps.some((s) => s.checkpoints.length)) return;
        const persona = { id: "map", profile: "The map robot", goal: "Open every screen" };
        store.save({ schema: "ecr.trace/0", id: `map-${appId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 80)}-${String(++paths).padStart(2, "0")}`, adapter: { id: "mobile-maestro" }, platform, appId, persona, params: [], steps, provenance: { exploredAt: new Date().toISOString(), agent: "enigma testers map" } });
    };
    const found = new Mapper(phone, { taps: count(flags, "taps", 150, 5000), minutes: count(flags, "minutes", 15, 240), depth: count(flags, "depth", 8, 30), onStart, pause: sleep }).run();
    const dir = join(store.out, "maps");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${appId}.json`);
    const kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as AppMap : null;
    const changes = kept && kept.platform === platform ? compareMaps(kept, found) : null;
    writeFileSync(join(dir, `${appId}.md`), mapReport(found, changes));
    // A map cut short would look like screens that went away: the complete one stays the reference.
    const keep = !kept || found.finished || !!flags.force;
    if (keep) writeFileSync(file, `${JSON.stringify(found, null, 1)}\n`);
    console.log(`${found.screens.length} screens, ${found.problems.length} problems, ${found.blocked.length} forms not passed${changes ? `, ${changes.added.length} new, ${changes.changed.length} changed, ${changes.missing.length} not reached since the kept map` : ""}`);
    console.log(`report: ${shown(join(dir, `${appId}.md`))}\n${paths} path(s) saved, replayed with "enigma testers app replay"`);
    if (!keep) console.log("the budget ran out, so the earlier complete map stays the reference (--force replaces it, --taps and --minutes give more)");
}

export async function runApp(argv: string[]): Promise<void> {
    const [cmd, ...rest] = argv;
    const { words, flags } = parse(rest);
    try {
        switch (cmd) {
            case "devices": return devices();
            case "boot": return boot(words[0]);
            case "shutdown": return shutdown(words[0]);
            case "personas":
                for (const p of appPersonas()) console.log(`${p.id.padEnd(8)} ${p.platform.padEnd(8)} ${(p.device.model ?? "").padEnd(28)} ${p.locale ?? ""}  ${p.profile}\n${" ".repeat(9)}goal: ${p.goal}`);
                return;
            case "start": return start(words, flags);
            case "look": case "tap": case "hold": case "fill": case "type": case "swipe": case "back": case "enter": case "home": case "hide-keyboard": case "relaunch": case "open": case "network":
                return await act(cmd, words, flags);
            case "expect": case "bug": return check(cmd, words, flags);
            case "save": return save(words, flags);
            case "stop":
                for (const session of flags.all ? store.running().map((id) => store.read(id)!) : [sessionOf(flags)]) finish(session);
                return;
            case "compile": return compile(words, flags);
            case "replay": return await replay(words, flags);
            case "map": return map(words, flags);
            case "report": return void console.log(shown(writeAppReport(store.out)));
            default:
                console.error(cmd ? `Unknown command: app ${cmd} ("enigma testers --help" lists them)` : TESTERS_HELP);
                process.exit(2);
        }
    } catch (e) { die(`failed: ${(e as Error).message}`); }
}
