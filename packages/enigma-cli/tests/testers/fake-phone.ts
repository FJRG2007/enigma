/** A phone in memory running a small app: enough of one for the replay and the map robot. */

import type { UiNode } from "@/testers/app/tree";
import type { Phone, Screen, Settings } from "@/testers/app/device";

export const node = (label: string, kind: UiNode["kind"], y: number, more: Partial<UiNode> = {}): UiNode => ({
    label, names: label ? [label] : [], id: "", bounds: [0, y, 300, y + 60], parent: null, app: "com.example.fake", kind, value: "", password: false, enabled: true, scrollable: false, anySize: false, ...more
});

/** Each screen: its texts, its fields, and where its buttons lead ("!" crashes, "<out>" leaves the app). */
export interface FakeApp { [screen: string]: { texts?: string[]; fields?: string[]; buttons: Record<string, string>; }; }

export class FakePhone implements Phone {
    readonly platform = "android";
    readonly serial = "fake";
    readonly appId = "com.example.fake";
    readonly physical = false;
    tapped: string[] = [];
    typed: string[] = [];
    launches: boolean[] = [];
    commands: string[][] = [];
    crashes: string[] = [];
    private readonly app: FakeApp;
    private trail: string[] = [];

    constructor(app: FakeApp) { this.app = app; }

    private nodes(): UiNode[] {
        const at = this.trail.at(-1);
        if (!at || at === "<out>") return [node("Elsewhere", "text", 0, { app: "com.example.other" })];
        const { texts = [], fields = [], buttons } = this.app[at]!;
        return [node(at, "text", 0), ...texts.map((t, i) => node(t, "text", 100 + i * 70)), ...fields.map((t, i) => node(t, "field", 400 + i * 70)), ...Object.keys(buttons).map((t, i) => node(t, "button", 700 + i * 70))];
    }

    look(): Screen { return { png: Buffer.alloc(0), nodes: this.nodes(), width: 1000, height: 2000 }; }

    tap(x: number, y: number): void {
        const hit = this.nodes().find((n) => n.bounds[0] <= x && x <= n.bounds[2] && n.bounds[1] <= y && y <= n.bounds[3]);
        if (!hit) return;
        this.tapped.push(hit.label);
        const to = hit.kind === "button" ? this.app[this.trail.at(-1)!]!.buttons[hit.label]! : "";
        if (to === "!") { this.crashes.push("the app crashed: boom"); this.trail = []; } else if (to) this.trail.push(to);
    }

    key(): void { this.trail.pop(); }

    launch(clear: boolean): string | null { this.launches.push(clear); this.trail = [Object.keys(this.app)[0]!]; return null; }

    type(text: string): string { this.typed.push(text); return text; }

    problems(): string[] { return this.crashes.splice(0); }

    inFront(nodes: UiNode[] | null): boolean { return !!nodes?.some((n) => n.app === this.appId); }

    command(args: string[]): boolean { this.commands.push(args); return true; }

    density(): number { return 420; }
    longPress(): void {}
    swipe(): void {}
    erase(): void {}
    keyboardShown(): boolean { return false; }
    hideKeyboard(): void {}
    link(): void {}
    apply(): Settings { return { applied: [], refused: [], undo: [] }; }
    network(): boolean { return true; }
}
