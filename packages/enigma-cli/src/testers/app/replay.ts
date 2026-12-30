/**
 * Plays a recorded path again on a phone, with no model: each target is looked for on the screen,
 * each check is measured, and a known bug that is gone is said.
 */

import { sleep, type Phone, type Screen } from "./device";
import { APP_ID, type AppText, type AppTrace } from "./trace";
import { findAll, locate, onScreen, pointOf, type AppTarget } from "./tree";

const WAIT = 10_000;
const PAUSE = 600;

export interface ReplayResult {
    ok: boolean;
    /** Where and why it stopped, or what it noticed on the way. */
    notes: string[];
    screen: Screen | null;
}

/** `launch` opens the app: with its fixture, when it has one. */
export interface ReplayOptions { wait?: number; pause?: number; launch?: (clear: boolean) => string | null; }

/** True when a target is on the screen as a person sees it. */
export function visible(screen: Screen, target: Exclude<AppTarget, { point: `${number}%,${number}%`; }>): boolean {
    const nodes = screen.nodes ?? [];
    const found = findAll(nodes, target).filter((i) => onScreen(nodes[i]!, screen.width, screen.height));
    return found.length > (target.index ?? 0);
}

/** Reads the screen until `done` holds, for `ms` at most. Always reads it once. */
function until(phone: Phone, ms: number, done: (screen: Screen) => boolean): { held: boolean; screen: Screen; } {
    const end = Date.now() + ms;
    for (;;) {
        const screen = phone.look();
        if (done(screen)) return { held: true, screen };
        if (Date.now() >= end) return { held: false, screen };
        sleep(500);
    }
}

export function replayTrace(trace: AppTrace, phone: Phone, valueOf: (text: AppText) => string, { wait = WAIT, pause = PAUSE, launch = (clear) => phone.launch(clear) }: ReplayOptions = {}): ReplayResult {
    if (!APP_ID.test(trace.appId)) throw new Error("Invalid app id");
    const notes: string[] = [];
    let screen: Screen | null = null;
    let known = 0;
    const began = Date.now();
    phone.problems(began); // what the phone logged before is not this path's
    const stop = (why: string): ReplayResult => ({ ok: false, notes: [...notes, why], screen });
    for (const step of trace.steps) {
        const { action } = step;
        const where = `step ${step.id}${step.intent ? ` (${step.intent})` : ""}`;
        switch (action.kind) {
            case "launchApp": {
                const note = launch(action.clearState === true);
                if (note) notes.push(note);
                const opened = until(phone, 30_000, (s) => !!s.nodes?.length && phone.inFront(s.nodes));
                screen = opened.screen;
                if (!opened.held) return stop(`${where}: the app did not open`);
                break;
            }
            case "tapOn": case "longPressOn": {
                const find = (s: Screen): [number, number] | null => "point" in action.target ? pointOf(action.target.point, s.width, s.height) : locate(s.nodes ?? [], action.target, s.width, s.height);
                const found = until(phone, wait, (s) => find(s) !== null);
                screen = found.screen;
                const at = find(screen);
                if (!at) return stop(`${where}: ${JSON.stringify(action.target)} is not on the screen`);
                if (action.kind === "tapOn") phone.tap(...at);
                else phone.longPress(...at);
                break;
            }
            case "inputText": phone.type(valueOf(action.text)); break;
            case "eraseText": phone.erase(); break;
            case "hideKeyboard": phone.hideKeyboard(); break;
            case "pressKey": phone.key(action.key); break;
            case "openLink": phone.link(action.url); break;
            case "swipe": {
                screen ??= phone.look();
                phone.swipe(pointOf(action.from, screen.width, screen.height), pointOf(action.to, screen.width, screen.height));
                break;
            }
        }
        sleep(pause);
        for (const { check, observed, id } of step.checkpoints) {
            const wanted = check.kind === "visible";
            // A known bug is expected to be there still: waiting long for it to go would slow every replay.
            const seen = until(phone, observed ? Math.min(wait, 3000) : wait, (s) => s.nodes !== null && visible(s, check.target) === wanted);
            screen = seen.screen;
            const what = `${JSON.stringify(check.target)} ${wanted ? "is not on the screen" : "is still on the screen"}`;
            if (observed) {
                if (!seen.held) known++;
                notes.push(seen.held ? `bug fixed at ${where}, check ${id}: remove its "observed" from the trace` : `known bug at ${where}, check ${id}: ${what}`);
            } else if (!seen.held) return stop(`${where}, check ${id}: ${what}`);
        }
        const problems = phone.problems(began);
        if (problems.length) {
            screen = phone.look();
            return stop(`${where}: ${problems.join("; ")}`);
        }
    }
    return { ok: true, notes, screen };
}
