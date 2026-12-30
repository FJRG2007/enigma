/** What a tester needs from a phone, whichever it is, and the persona settings a phone can take. */

import type { UiNode } from "./tree";
import type { Direction, Key } from "./trace";
import { spawnSync } from "node:child_process";

export interface AppPersona {
    id: string;
    platform: "android" | "ios";
    profile: string;
    goal: string;
    locale?: string;
    /** Latitude, longitude. */
    geo?: [number, number];
    device: {
        /** The virtual device to create or prefer, by its platform's name. */
        model?: string;
        theme?: "light" | "dark";
        /** Android: the font scale. */
        font_scale?: number;
        /** iOS: the content size category. */
        text_size?: string;
        increase_contrast?: boolean;
        reduce_motion?: boolean;
        color_filter?: string;
        network?: "slow" | "flaky";
    };
}

export interface Screen {
    png: Buffer;
    /** null when the tree could not be read: an animation that never ends, or a system screen. */
    nodes: UiNode[] | null;
    /** The size of the screen in the units of `nodes`. */
    width: number;
    height: number;
}

/** `undo` holds the tool arguments that put the phone back, kept in the tester's state between commands. */
export interface Settings { applied: string[]; refused: string[]; undo: string[][]; }

export interface Phone {
    readonly platform: "android" | "ios";
    readonly serial: string;
    readonly appId: string;
    look(): Screen;
    /** Android pixels per 160 dp; 160 on iOS, whose units are points already. */
    density(): number;
    tap(x: number, y: number): void;
    longPress(x: number, y: number): void;
    swipe(from: [number, number], to: [number, number]): void;
    /** Types in the focused field. Returns the text as the phone took it. */
    type(text: string): string;
    erase(): void;
    key(key: Key): void;
    keyboardShown(): boolean;
    hideKeyboard(): void;
    /** Opens the app; `clear` starts it as on a fresh install. Returns what could not be done, if anything. */
    launch(clear: boolean): string | null;
    link(url: string): void;
    inFront(nodes: UiNode[] | null): boolean;
    /** Crashes and freezes of the app since that time (ms). */
    problems(since: number): string[];
    /** Runs one tool command of `undo` or of a fixture. False when the phone refused it. */
    command(args: string[]): boolean;
    apply(persona: AppPersona): Settings;
    /** "slow", "flaky" or "normal". False when this phone cannot simulate it. */
    network(kind: string): boolean;
    /** True for a person's own phone, whose app data is not ours to clear. */
    readonly physical: boolean;
}

export const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Run a tool with an argument array and no shell. A missing tool or a timeout is a clear error. */
export function run(tool: string, args: string[], options: { input?: string; timeout?: number; } = {}): { ok: boolean; out: Buffer; err: string; } {
    const done = spawnSync(tool, args, { input: options.input, timeout: options.timeout ?? 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (done.error) {
        const code = (done.error as NodeJS.ErrnoException).code;
        throw new Error(code === "ENOENT" ? `${tool} is not installed or not on the PATH: run "enigma testers app devices"` : `${tool} ${args[0] ?? ""}: ${code === "ETIMEDOUT" ? "the phone did not answer in time" : done.error.message}`);
    }
    return { ok: done.status === 0, out: done.stdout, err: done.stderr.toString("utf8").trim() };
}

/** The two ends of a swipe by 60% of the screen, in shares of it. "down" shows what is below: the finger goes up. */
export const SWIPES: Record<Direction, [[number, number], [number, number]]> = {
    down: [[50, 78], [50, 25]],
    up: [[50, 25], [50, 78]],
    right: [[85, 50], [15, 50]],
    left: [[15, 50], [85, 50]]
};
