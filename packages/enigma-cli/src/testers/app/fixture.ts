/**
 * The state an app needs before a tester opens it, from `enigma-testers/app/fixtures.json`:
 * refused permissions, files, a link, a text message, a push. Checked as a whole first, since a
 * half-applied state is not the one that was asked for.
 *
 *   { "com.example.app": {
 *       "deny": ["android.permission.CAMERA"], "appops": { "MANAGE_EXTERNAL_STORAGE": "allow" },
 *       "files": [{ "from": "photo.jpg", "to": "/sdcard/Download/photo.jpg" }],
 *       "link": "myapp://welcome", "sms": [{ "from": "+15550100", "text": "Your code is 123456" }],
 *       "push": [{ "aps": { "alert": "Hello" } }] } }
 *
 * `deny` takes Android permission names or simctl services (camera, photos, location...).
 */

import { tmpdir } from "node:os";
import type { Phone } from "./device";
import { shellQuote } from "./android";
import { APP_ID, isLink } from "./trace";
import { dirname, join, resolve, sep } from "node:path";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";

const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,150}$/;
const NUMBER = /^\+?\d{3,15}$/;
const PHONE_PATH = /^\/sdcard\/[A-Za-z0-9 _./-]{1,200}$/;
const MODES = ["allow", "deny", "ignore", "default"];

export interface Fixture {
    deny: string[];
    appops: Record<string, string>;
    files: { from: string; to: string; }[];
    link?: string;
    sms: { from: string; text: string; }[];
    push: Record<string, unknown>[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The fixture of one app, checked; undefined when there is none. Never quotes a value in an error. */
export function readFixture(file: string, appId: string): Fixture | undefined {
    if (!existsSync(file)) return undefined;
    const need = (good: unknown, what: string): void => { if (!good) throw new Error(`${file}: ${what}`); };
    let all: unknown;
    try { all = JSON.parse(readFileSync(file, "utf8")); } catch { need(false, "not valid JSON"); }
    need(isObject(all) && Object.entries(all).every(([id, value]) => APP_ID.test(id) && isObject(value)), "an object of app id -> state");
    const raw = (all as Record<string, Record<string, unknown>>)[appId];
    if (!raw) return undefined;
    const known = ["deny", "appops", "files", "link", "sms", "push"];
    need(Object.keys(raw).every((key) => known.includes(key)), `only ${known.join(", ")} are known`);
    const list = (key: string): unknown[] => {
        need(raw[key] === undefined || Array.isArray(raw[key]), `${key} is a list`);
        return (raw[key] as unknown[] | undefined) ?? [];
    };
    const deny = list("deny"), sms = list("sms"), push = list("push"), appops = raw.appops ?? {};
    need(deny.every((p) => typeof p === "string" && NAME.test(p)), "deny is a list of permission names");
    need(isObject(appops) && Object.entries(appops).every(([op, mode]) => NAME.test(op) && MODES.includes(String(mode))), `appops is { name: ${MODES.join(" | ")} }`);
    need(raw.link === undefined || isLink(raw.link), "link is a link such as myapp://path");
    need(sms.every((m) => isObject(m) && NUMBER.test(String(m.from)) && typeof m.text === "string" && /^[^\r\n]{1,500}$/.test(m.text)), "sms is a list of { from: a number, text: one line }");
    need(push.every((p) => isObject(p) && "aps" in p), "a push needs an aps entry");
    const folder = join(dirname(file), "fixtures");
    const files = list("files").map((f) => {
        need(isObject(f) && typeof f.from === "string" && PHONE_PATH.test(String(f.to)) && !String(f.to).includes(".."), "files is a list of { from, to: a path under /sdcard/ }");
        const { from, to } = f as { from: string; to: string; };
        const source = resolve(folder, from);
        // A link would let a committed fixture send any file of this computer to the phone.
        need(existsSync(source) && lstatSync(source).isFile() && realpathSync(source).startsWith(realpathSync(folder) + sep), `files: "from" is a file of ${folder}, not a link`);
        return { from: source, to };
    });
    return { deny, appops, files, sms, push, ...(raw.link ? { link: raw.link } : {}) } as Fixture;
}

/** What the phone refused, in words with no value. */
type Refused = string[];

function each(refused: Refused, phone: Phone, what: string, commands: string[][]): void {
    const missed = commands.filter((args) => !phone.command(args)).length;
    if (missed) refused.push(`${missed} of ${commands.length} ${what}`);
}

/** Before the app opens; `launch(true)` clears what an earlier run set, so this comes after it. */
export function applyState(fixture: Fixture, phone: Phone): Refused {
    const refused: Refused = [];
    if (phone.platform === "ios") each(refused, phone, "permission(s)", fixture.deny.map((name) => ["privacy", phone.serial, "revoke", name, phone.appId]));
    else {
        each(refused, phone, "permission(s)", fixture.deny.map((name) => ["shell", "pm", "revoke", phone.appId, name]));
        each(refused, phone, "app op(s)", Object.entries(fixture.appops).map(([op, mode]) => ["shell", "appops", "set", phone.appId, op, mode]));
        each(refused, phone, "file(s)", fixture.files.map(({ from, to }) => ["push", from, to]));
    }
    return refused;
}

/** Once the app is open: a link, messages, notifications. */
export function applyEvents(fixture: Fixture, phone: Phone): Refused {
    const refused: Refused = [];
    if (fixture.link) phone.link(fixture.link);
    if (phone.platform === "android") each(refused, phone, "message(s) (an emulator only)", fixture.sms.map(({ from, text }) => ["emu", "sms", "send", from, shellQuote(text).slice(1, -1)]));
    else if (fixture.push.length) {
        const dir = mkdtempSync(join(tmpdir(), "enigma-push-"));
        try {
            each(refused, phone, "notification(s)", fixture.push.map((payload, i) => {
                const file = join(dir, `${i}.json`);
                writeFileSync(file, JSON.stringify(payload));
                return ["push", phone.serial, phone.appId, file];
            }));
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    return refused;
}
