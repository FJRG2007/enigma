/**
 * The trace of a tester's path through a phone app, in the open Explore-Compile-Replay format
 * ("ecr.trace/0"), and its compilation to a Maestro flow. Pure: the same trace gives the same
 * bytes, and a trace written by hand is refused with what to fix before anything touches a phone.
 */

import type { AppTarget, Percent } from "./tree";

export type AppText = string | { param: string; };
export const DIRECTIONS = ["up", "down", "left", "right"] as const;
export const KEYS = ["Back", "Enter", "Home"] as const;
export type Direction = typeof DIRECTIONS[number];
export type Key = typeof KEYS[number];

export type AppAction =
    | { kind: "launchApp"; clearState?: boolean; }
    | { kind: "tapOn" | "longPressOn"; target: AppTarget; }
    | { kind: "eraseText" | "hideKeyboard"; }
    | { kind: "inputText"; text: AppText; }
    | { kind: "pressKey"; key: Key; }
    | { kind: "swipe"; direction: Direction; from: Percent; to: Percent; }
    | { kind: "openLink"; url: string; };

export interface AppCheck { kind: "visible" | "notVisible"; target: Exclude<AppTarget, { point: Percent; }>; }
export interface AppOracle { id: string; check: AppCheck; observed?: "failed"; }
export interface AppStep { id: string; intent?: string; action: AppAction; checkpoints: AppOracle[]; evidence?: { screen: string; }; }

export interface AppTrace {
    schema: "ecr.trace/0";
    id: string;
    adapter: { id: "mobile-maestro"; };
    platform: "android" | "ios";
    appId: string;
    persona: { id: string; profile: string; goal: string; locale?: string; };
    params: { name: string; secret: boolean; command?: boolean; }[];
    steps: AppStep[];
    provenance: { exploredAt: string; agent: string; };
}

export const APP_ID = /^[A-Za-z][A-Za-z0-9._-]{0,200}$/;
export const PARAM = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PERCENT = /^(?:100|\d{1,2})%,(?:100|\d{1,2})%$/;
const TRACE_ID = /^[a-z0-9][a-z0-9-]{0,120}$/;

function fail(where: string, what: string): never { throw new Error(`${where}: ${what}`); }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function checkTarget(where: string, value: unknown, point: boolean): void {
    if (!isObject(value)) fail(where, "a target is { text }, { id } or { point }");
    const keys = Object.keys(value).filter((k) => k !== "index");
    const key = keys[0]!;
    if (keys.length !== 1 || !["text", "id", "point"].includes(key) || !isText(value[key])) fail(where, "a target has one of text, id or point");
    if (key === "point" && (!point || !PERCENT.test(value.point as string))) fail(where, "a point is \"x%,y%\", and only an action takes one");
    if (value.index !== undefined && (!Number.isInteger(value.index) || (value.index as number) < 0)) fail(where, "index is a whole number from 0");
}

/** A trace read from a file, checked field by field. Throws with the step and what is wrong. */
export function parseAppTrace(value: unknown): AppTrace {
    if (!isObject(value) || value.schema !== "ecr.trace/0" || !isObject(value.adapter) || value.adapter.id !== "mobile-maestro") fail("trace", "not an app trace written by enigma testers app");
    if (typeof value.id !== "string" || !TRACE_ID.test(value.id)) fail("trace", "id is lowercase letters, digits and dashes");
    if (value.platform !== "android" && value.platform !== "ios") fail("trace", "platform is android or ios");
    if (typeof value.appId !== "string" || !APP_ID.test(value.appId)) fail("trace", "appId is a package name or a bundle id");
    if (!isObject(value.persona) || !isText(value.persona.id)) fail("trace", "persona needs an id");
    if (!Array.isArray(value.params) || value.params.some((p) => !isObject(p) || typeof p.name !== "string" || !PARAM.test(p.name))) fail("trace", "params is a list of { name, secret }");
    const params = new Set((value.params as { name: string; }[]).map((p) => p.name));
    if (!Array.isArray(value.steps) || !value.steps.length) fail("trace", "steps is a list, and not empty");
    for (const [i, step] of (value.steps as unknown[]).entries()) {
        const where = `step ${i + 1}`;
        if (!isObject(step) || !isText(step.id) || !isObject(step.action) || !Array.isArray(step.checkpoints)) fail(where, "a step has an id, an action and checkpoints");
        const a = step.action;
        switch (a.kind) {
            case "launchApp": case "eraseText": case "hideKeyboard": break;
            case "tapOn": case "longPressOn": checkTarget(where, a.target, true); break;
            case "inputText":
                if (typeof a.text !== "string" && !(isObject(a.text) && params.has(a.text.param as string))) fail(where, "text is a string or { param } declared in params");
                break;
            case "pressKey": if (!KEYS.includes(a.key as Key)) fail(where, `key is one of ${KEYS.join(", ")}`); break;
            case "swipe":
                if (!DIRECTIONS.includes(a.direction as Direction) || !PERCENT.test(String(a.from)) || !PERCENT.test(String(a.to))) fail(where, "a swipe has a direction, from and to");
                break;
            case "openLink": if (!isLink(a.url)) fail(where, "url is a link such as myapp://path"); break;
            default: fail(where, `unknown action "${String(a.kind)}"`);
        }
        for (const oracle of step.checkpoints as unknown[]) {
            if (!isObject(oracle) || !isText(oracle.id) || !isObject(oracle.check) || !["visible", "notVisible"].includes(String(oracle.check.kind))) fail(where, "a check is visible or notVisible");
            checkTarget(where, oracle.check.target, false);
            if (oracle.observed !== undefined && oracle.observed !== "failed") fail(where, "observed is \"failed\" or absent");
        }
    }
    return value as unknown as AppTrace;
}

/** A link the phone may open: a web address or an app's own scheme, never a local file or an intent. */
export function isLink(value: unknown): value is string {
    return typeof value === "string" && value.length <= 2000 && /^[a-z][a-z0-9+.-]*:\/\/[^\s"'`\\$]+$/i.test(value) && !/^(?:file|content|intent|javascript|data):/i.test(value);
}

/** Maestro reads a text as a regular expression, and ${...} as code: both are escaped. */
const literal = (value: string): string => value.replaceAll("${", "\\${");
const pattern = (value: string): string => literal(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
const q = (value: string): string => JSON.stringify(value);

/** An element in words, for a report. */
export const nameOfTarget = (target: AppTarget): string => `${"text" in target ? `"${target.text}"` : "id" in target ? `the element ${target.id}` : `the place ${target.point}`}${"index" in target && target.index ? ` (number ${target.index + 1})` : ""}`;

function selector(target: AppTarget, extra: string[] = []): string {
    const how = "text" in target ? `text: ${q(pattern(target.text))}` : "id" in target ? `id: ${q(pattern(target.id))}` : `point: ${q(target.point)}`;
    return `{ ${[how, ...("index" in target && target.index !== undefined ? [`index: ${target.index}`] : []), ...extra].join(", ")} }`;
}

function actionLine(action: AppAction): string {
    switch (action.kind) {
        case "launchApp": return action.clearState ? "- launchApp: { clearState: true }" : "- launchApp: { stopApp: false }";
        case "tapOn": case "longPressOn": return `- ${action.kind}: ${selector(action.target)}`;
        case "eraseText": return "- eraseText: 100";
        case "hideKeyboard": return "- hideKeyboard";
        case "inputText": return `- inputText: ${typeof action.text === "string" ? q(literal(action.text)) : `\${${action.text.param}}`}`;
        case "pressKey": return `- pressKey: ${action.key}`;
        case "swipe": return `- swipe: { start: ${q(action.from)}, end: ${q(action.to)} }`;
        case "openLink": return `- openLink: ${q(literal(action.url))}`;
    }
}

const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

/** The trace as a Maestro flow (https://maestro.dev). A known bug is an optional check: it warns and the path goes on. */
export function compileToMaestro(trace: AppTrace): string {
    const lines = [
        "# Compiled by enigma testers from an Explore-Compile-Replay trace. Change the trace, not this file.",
        `# ${trace.persona.id}: ${oneLine(trace.persona.goal ?? "")}`,
        `# Run: maestro test ${trace.params.map((p) => `-e ${p.name}="..." `).join("")}${trace.id}.flow.yaml`,
        `appId: ${trace.appId}`,
        "---"
    ];
    for (const step of trace.steps) {
        lines.push(`# ${oneLine(`${step.id}${step.intent ? `: ${step.intent}` : ""}`)}`, actionLine(step.action));
        for (const { check, observed, id } of step.checkpoints) {
            if (observed) lines.push(`# Known bug ${id}: this check was false when the path was recorded.`);
            lines.push(`- ${check.kind === "visible" ? "assertVisible" : "assertNotVisible"}: ${selector(check.target, observed ? ["optional: true"] : [])}`);
        }
    }
    return `${lines.join("\n")}\n`;
}
