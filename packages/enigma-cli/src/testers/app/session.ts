/**
 * One persona on one phone, between two commands: what it did so far, what is on the screen, and
 * how to put the phone back. Each command is a process of its own, so all of it lives in a file.
 *
 * A secret never reaches that file, the screen list, a screenshot or a trace: its value is replaced
 * by its name wherever the app shows it.
 */

import { Ios } from "./ios";
import { join } from "node:path";
import { ensureOut } from "../out";
import { Android } from "./android";
import type { AppPersona, Phone } from "./device";
import { createHash, randomBytes } from "node:crypto";
import { colorFilter, cover, decodePng, encodePng, shrink } from "./png";
import { accessibility, center, listed, nameOf, targetFor, type AppTarget, type UiNode } from "./tree";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { compileToMaestro, parseAppTrace, type AppAction, type AppOracle, type AppStep, type AppTrace } from "./trace";

/** Screens in a row that showed nothing new: the tester is told halfway, then stopped. */
const LOOP_LIMIT = 12;

export interface Param { name: string; secret: boolean; command?: boolean; }

export interface Session {
    persona: AppPersona;
    serial: string;
    appId: string;
    /** Tool arguments that put the phone back. */
    undo: string[][];
    steps: AppStep[];
    params: Param[];
    /** A one-time code is known by its hash only, to hide it from the next screens. */
    codes: { name: string; hash: string; }[];
    salt: string;
    nodes: UiNode[] | null;
    listed: number[];
    width: number;
    height: number;
    shots: number;
    seen: string[];
    stale: number;
    /** When the last screen was read, to tell new crash reports from old ones. */
    lookedAt: number;
}

export function phoneOf(session: Pick<Session, "persona" | "serial" | "appId">): Phone {
    return session.persona.platform === "ios" ? new Ios(session.serial, session.appId, session.persona.locale) : new Android(session.serial, session.appId);
}

export class Store {
    readonly out: string;

    constructor(out: string) { this.out = join(out, "app"); }

    private file(persona: string): string { return join(this.out, "run", `${persona}.json`); }

    running(): string[] {
        const dir = join(this.out, "run");
        return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
    }

    read(persona: string): Session | null {
        const file = this.file(persona);
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Session : null;
    }

    write(session: Session): void {
        ensureOut(this.out);
        mkdirSync(join(this.out, "run"), { recursive: true });
        writeFileSync(this.file(session.persona.id), JSON.stringify(session), { mode: 0o600 });
    }

    forget(persona: string): void { rmSync(this.file(persona), { force: true }); }

    runDir(persona: string): string {
        const dir = join(this.out, "runs", persona);
        mkdirSync(dir, { recursive: true });
        return dir;
    }

    log(persona: string, entry: Record<string, unknown>): void {
        appendFileSync(join(this.runDir(persona), "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    }

    /** Checks the trace, then writes it with its Maestro flow. */
    save(trace: AppTrace): { trace: string; flow: string; } {
        parseAppTrace(trace);
        const files = { trace: join(this.out, "traces", `${trace.id}.trace.json`), flow: join(this.out, "flows", `${trace.id}.flow.yaml`) };
        for (const dir of ["traces", "flows"]) mkdirSync(join(this.out, dir), { recursive: true });
        writeFileSync(files.trace, `${JSON.stringify(trace, null, 2)}\n`);
        writeFileSync(files.flow, compileToMaestro(trace));
        return files;
    }

    traces(): string[] {
        const dir = join(this.out, "traces");
        return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".trace.json")).sort().map((f) => join(dir, f)) : [];
    }
}

export function newSession(persona: AppPersona, serial: string, appId: string, shots: number): Session {
    return {
        persona, serial, appId, shots,
        undo: [], steps: [], params: [], codes: [], salt: randomBytes(8).toString("hex"),
        nodes: null, listed: [], width: 0, height: 0, seen: [], stale: 0, lookedAt: Date.now()
    };
}

export const codeHash = (session: Session, code: string): string => createHash("sha256").update(session.salt + code).digest("hex");

/** Replaces every secret the text holds by its name, in any letter case. */
export function redact(session: Session, text: string): string {
    let shown = text;
    for (const { name, secret, command } of session.params) {
        const value = secret && !command ? process.env[name] : undefined;
        if (value && value.length > 2) shown = shown.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), `[secret ${name}]`);
    }
    if (session.codes.length) {
        shown = shown.replace(/[^\s]+/g, (word) => {
            const found = session.codes.find((code) => code.hash === codeHash(session, word));
            return found ? `[secret ${found.name}]` : word;
        });
    }
    return shown;
}

export const showsSecret = (text: string): boolean => text.includes("[secret ");

export interface Seen { file: string; lines: string[]; }

/** Reads the screen: writes the screenshot, keeps the elements, and says it in lines. */
export function look(store: Store, session: Session, phone: Phone): Seen {
    const since = session.lookedAt;
    session.lookedAt = Date.now();
    const screen = phone.look();
    const nodes = screen.nodes?.map((node) => ({ ...node, label: redact(session, node.label), names: node.names.map((n) => redact(session, n)), value: redact(session, node.value) })) ?? null;
    const image = decodePng(screen.png);
    const scale = image.width / screen.width;
    const typedSecret = session.params.some((p) => p.secret);
    if (session.persona.device.color_filter) colorFilter(image, session.persona.device.color_filter);
    for (const node of nodes ?? []) {
        // A parent often repeats the text of its children: covering the deepest ones is enough.
        if ([...node.names, node.value].some(showsSecret) || typedSecret && node.password) cover(image, node.bounds.map((v) => v * scale) as UiNode["bounds"]);
    }
    session.shots++;
    const file = join(store.runDir(session.persona.id), `${String(session.shots).padStart(2, "0")}.png`);
    // A phone's screenshot is 3 times what a reader needs: a point is enough on iOS, half the pixels on Android.
    writeFileSync(file, encodePng(shrink(image, phone.platform === "ios" ? Math.round(scale) : image.width > 700 ? 2 : 1)));
    Object.assign(session, { nodes, width: screen.width, height: screen.height, listed: nodes ? listed(nodes, screen.width, screen.height) : [] });

    const lines: string[] = [];
    if (!nodes) lines.push("The elements could not be read (an animation that never stops, or a screen the system protects): act by place, such as \"tap 50%,90%\"");
    for (const [n, i] of session.listed.entries()) lines.push(`[${n + 1}] ${describe(nodes!, i)}`);
    if (nodes) {
        const { unnamed, small } = accessibility(nodes, screen.width, screen.height, phone.platform, phone.density());
        const number = (i: number): string => `[${session.listed.indexOf(i) + 1}]`;
        if (unnamed.length) lines.push(`accessibility: ${unnamed.length} control(s) with no name: ${unnamed.map(number).join(" ")}`);
        const unit = phone.platform === "ios" ? "pt" : "dp";
        if (small.length) lines.push(`accessibility: ${small.length} touch target(s) under ${phone.platform === "ios" ? 44 : 48} ${unit}: ${small.map((s) => `${number(s.i)} ${s.w}x${s.h}`).join(", ")}`);
    }
    if (!phone.inFront(nodes)) lines.push("WARNING: the app is not on the screen: it closed, crashed, or opened another app (\"back\" or \"relaunch\")");
    for (const problem of phone.problems(since)) lines.push(`PROBLEM: ${redact(session, problem)}`);
    if (nodes) {
        const state = createHash("sha256").update(JSON.stringify(session.listed.map((i) => [nodes[i]!.names, nodes[i]!.value, nodes[i]!.bounds]))).digest("hex").slice(0, 12);
        session.stale = session.seen.includes(state) ? session.stale + 1 : 0;
        if (!session.stale) session.seen.push(state);
        if (session.stale === LOOP_LIMIT / 2) lines.push(`LOOP: the last ${session.stale} screens showed nothing new. Try something else, or save the path and write the report`);
    }
    return { file, lines };
}

/** True once the tester goes round in circles: no more actions until it saves or stops. */
export const looping = (session: Session): boolean => session.stale >= LOOP_LIMIT;

export function describe(nodes: UiNode[], i: number): string {
    const node = nodes[i]!;
    const name = nameOf(nodes, i);
    return [
        `${node.kind} "${name.slice(0, 100)}"`,
        node.value && node.value !== name ? `value "${node.value.slice(0, 60)}"` : "",
        node.password ? "(password)" : "",
        node.enabled ? "" : "(disabled)",
        node.scrollable ? "(scrolls)" : ""
    ].filter(Boolean).join(" ");
}

/** The element or the place a word names: its number in the last list, or "x%,y%". */
export function resolve(session: Session, word: string | undefined): { x: number; y: number; target: AppTarget; name: string; node?: UiNode; } {
    const point = /^(\d{1,3})%,(\d{1,3})%$/.exec(word ?? "");
    if (point && Number(point[1]) <= 100 && Number(point[2]) <= 100) {
        const at = (percent: string, size: number): number => Math.min(size - 1, Math.round(Number(percent) * size / 100));
        return { x: at(point[1]!, session.width), y: at(point[2]!, session.height), target: { point: word as `${number}%,${number}%` }, name: `the place ${word}` };
    }
    const i = /^\d+$/.test(word ?? "") ? session.listed[Number(word) - 1] : undefined;
    if (i === undefined || !session.nodes) throw new Error(`give the number of an element of the last screen (1 to ${session.listed.length}), or a place such as 50%,90%`);
    const [x, y] = center(session.nodes[i]!);
    return { x, y, target: targetFor(session.nodes, i, session.width, session.height, showsSecret), name: `[${word}] ${describe(session.nodes, i)}`, node: session.nodes[i]! };
}

export function addStep(session: Session, action: AppAction, intent?: string): AppStep {
    const step: AppStep = { id: `s${session.steps.length + 1}`, ...(intent ? { intent: redact(session, intent) } : {}), action, checkpoints: [] };
    session.steps.push(step);
    return step;
}

export function addCheck(session: Session, oracle: Omit<AppOracle, "id">): AppOracle {
    const step = session.steps.at(-1);
    if (!step) throw new Error("no step to check yet");
    const added = { id: `c${session.steps.reduce((sum, s) => sum + s.checkpoints.length, 0) + 1}`, ...oracle };
    step.checkpoints.push(added);
    return added;
}

export function toTrace(session: Session, name: string): AppTrace {
    const used = JSON.stringify(session.steps);
    return {
        schema: "ecr.trace/0",
        id: `${session.persona.id}-${name}`,
        adapter: { id: "mobile-maestro" },
        platform: session.persona.platform,
        appId: session.appId,
        persona: { id: session.persona.id, profile: session.persona.profile, goal: session.persona.goal, ...(session.persona.locale ? { locale: session.persona.locale } : {}) },
        params: session.params.filter((p) => used.includes(`{"param":"${p.name}"}`)),
        steps: session.steps,
        provenance: { exploredAt: new Date().toISOString(), agent: "enigma testers" }
    };
}
