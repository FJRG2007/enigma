/**
 * A robot with no model that opens every control of an app once, depth first, and says what it
 * found: the screens, the forms it could not pass, what left the app, and what crashed. Compared
 * with the map kept from an earlier version, it says which screens are new, changed or gone.
 *
 * It fills forms with made-up values, never touches a control whose name says it deletes, pays,
 * sends or signs out, and does not scroll.
 */

import type { Phone, Screen } from "./device";
import type { AppAction, AppStep } from "./trace";
import { center, listed, nameOf, onScreen, similarity, signature, targetFor, titleOf, type UiNode } from "./tree";

const SAME = 0.6;
const DANGER = /(?<![a-z])(?:delete|remove|erase|wipe|reset|uninstall|clear|pay|buy|purchase|checkout|order|subscribe|unsubscribe|donate|send|call|log ?out|sign ?out|close account|report|block|supprimer|effacer|retirer|payer|acheter|commander|envoyer|d[ée]connexion|se d[ée]connecter|signaler|bloquer|eliminar|borrar|quitar|pagar|comprar|pedir|enviar|cerrar sesi[oó]n|salir|bloquear|l[öo]schen|entfernen|bezahlen|kaufen|bestellen|senden|abmelden|excluir|apagar|sair|elimina|cancella|paga|acquista|ordina|invia|esci)(?![a-z])/i;
const DANGER_ALONE = new Set(["x", "\u00d7", "\u2715", "\u2716"]);
const ERROR = /error|invalid|wrong|required|failed|incorrect|erreur|obligatoire|[ée]chec|obligatorio|inv[aá]lid|ung[üu]ltig|erforderlich|fehler/i;

const words = (id: string): string => id.split("/").at(-1)!.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");

export function dangerous(name: string, id: string): boolean {
    return DANGER_ALONE.has(name.trim().toLowerCase()) || DANGER.test(name) || DANGER.test(words(id));
}

/** A made-up value for what a field says it wants; null leaves it empty (a search). */
export function valueFor(node: UiNode): string | null {
    const said = `${node.names.join(" ")} ${words(node.id)}`;
    if (node.password || /(?<![a-z])pass|contrase|mot de passe|passwort|(?<![a-z])pin\b/i.test(said)) return "Map-test-123";
    if (/mail|correo/i.test(said)) return "map@example.com";
    if (/search|find|filter|recherch|buscar|suche/i.test(said)) return null;
    if (/phone|(?<![a-z])t[ée]l|mobile|m[oó]vil/i.test(said)) return "5550100";
    if (/zip|postal|postcode|(?<![a-z])code|(?<![a-z])age\b|number|num[ée]ro|n[uú]mero|amount|montant|importe|quantit|cantidad|year|ann[ée]e/i.test(said)) return "42";
    if (/name|nom/i.test(said)) return "Map Tester";
    return "Test";
}

interface View { screen: Screen; nodes: UiNode[]; signature: Set<string>; controls: Control[]; fields: number[]; texts: Set<string>; }
interface Control { i: number; key: string; name: string; id: string; }
interface Step { key: string; name: string; }

interface Found {
    index: number;
    name: string;
    signature: Set<string>;
    parent: Found | null;
    path: Step[];
    tried: Set<string>;
    done: boolean;
    fields: number;
    leads: Set<number>;
    answered: boolean;
}

export interface AppMap {
    appId: string;
    platform: "android" | "ios";
    screens: { name: string; path: string; signature: string[]; }[];
    blocked: string[];
    leftApp: string[];
    problems: string[];
    taps: number;
    starts: number;
    finished: boolean;
}

export interface MapOptions { taps: number; minutes: number; depth: number; clock?: () => number; onStart?: (steps: AppStep[]) => void; pause: (ms: number) => void; }

export class Mapper {
    private readonly found: Found[] = [];
    private readonly left: string[] = [];
    private readonly trouble = new Set<string>();
    private readonly phone: Phone;
    private readonly options: MapOptions;
    private readonly clock: () => number;
    private readonly deadline: number;
    private taps = 0;
    private starts = 0;
    private seenAt: number;
    private steps: AppStep[] = [];
    private filled = new Set<number>();
    private view!: View;
    private here: Found | null = null;

    constructor(phone: Phone, options: MapOptions) {
        this.phone = phone;
        this.options = options;
        this.clock = options.clock ?? Date.now;
        this.seenAt = this.clock();
        this.deadline = this.seenAt + options.minutes * 60_000;
    }

    private spent(): boolean { return this.taps >= this.options.taps || this.clock() >= this.deadline; }

    private note(action: AppAction, intent?: string): void {
        this.steps.push({ id: `s${this.steps.length + 1}`, ...(intent ? { intent } : {}), action, checkpoints: [] });
    }

    private look(): View {
        const since = this.seenAt;
        this.seenAt = this.clock();
        const screen = this.phone.look();
        const nodes = screen.nodes ?? [];
        const counts = new Map<string, number>();
        const controls: Control[] = [];
        const fields: number[] = [];
        for (const i of listed(nodes, screen.width, screen.height)) {
            const node = nodes[i]!;
            if (node.kind === "field") fields.push(i);
            if (node.kind !== "button" || !node.enabled) continue;
            const name = nameOf(nodes, i);
            const base = name || node.id ? `${name}|${node.id}` : center(node).join();
            const which = counts.get(base) ?? 0;
            counts.set(base, which + 1);
            controls.push({ i, key: `${base}|${which}`, name, id: node.id });
        }
        this.view = { screen, nodes, controls, fields, signature: signature(nodes, screen.width, screen.height), texts: new Set(nodes.flatMap((n) => n.names)) };
        for (const problem of this.phone.problems(since)) this.trouble.add(`${problem}, after ${this.pathOf(this.here)}`);
        return this.view;
    }

    private inApp(): boolean { return this.view.nodes.length > 0 && this.phone.inFront(this.view.nodes); }

    private match(): Found | null {
        let best: Found | null = null;
        let score = 0;
        for (const screen of this.found) {
            const alike = similarity(this.view.signature, screen.signature);
            if (alike > score) [best, score] = [screen, alike];
        }
        return score >= SAME ? best : null;
    }

    /** Which screen the robot is on, added when it is new and not too deep. */
    private arrive(parent: Found | null = null, step?: Step): Found | null {
        if (!this.inApp()) return this.here = null;
        const known = this.match();
        if (known || parent && parent.path.length >= this.options.depth) return this.here = known;
        const { nodes, screen, controls, fields } = this.view;
        const title = titleOf(nodes, screen.width, screen.height) || controls.find((c) => c.name)?.name || `Screen ${this.found.length + 1}`;
        const name = this.found.some((s) => s.name === title) ? `${title} (${this.found.length + 1})` : title;
        const added: Found = {
            index: this.found.length, name, parent,
            signature: this.view.signature,
            path: parent && step ? [...parent.path, step] : [],
            tried: new Set(), done: false, fields: fields.length, leads: new Set(), answered: false
        };
        this.found.push(added);
        // The path that led here is worth replaying: it checks that the screen still opens.
        const last = this.steps.at(-1);
        if (last && nodes.some((n) => n.names.includes(title) && onScreen(n, screen.width, screen.height))) last.checkpoints.push({ id: `c${added.index + 1}`, check: { kind: "visible", target: { text: title } } });
        return this.here = added;
    }

    private tap(i: number, name: string): void {
        const { nodes, screen } = this.view;
        this.taps++;
        this.note({ kind: "tapOn", target: targetFor(nodes, i, screen.width, screen.height, () => false) }, name && `open ${name.slice(0, 60)}`);
        this.phone.tap(...center(nodes[i]!));
        this.options.pause(1500);
    }

    private back(): void {
        this.note({ kind: "pressKey", key: "Back" });
        this.phone.key("Back");
        this.options.pause(1500);
        this.look();
    }

    private start(): void {
        if (this.steps.length) this.options.onStart?.(this.steps);
        this.starts++;
        this.steps = [];
        this.filled = new Set();
        this.note({ kind: "launchApp", clearState: true });
        this.phone.launch(true);
        for (let tries = 0; tries < 10; tries++) {
            this.options.pause(2000);
            this.look();
            if (this.inApp() && (this.view.controls.length || this.view.fields.length)) break;
        }
        this.arrive();
    }

    private fill(screen: Found): void {
        this.filled.add(screen.index);
        let typed = false;
        for (let n = 0; n < screen.fields; n++) {
            const i = this.view.fields[n];
            if (i === undefined) break;
            const value = valueFor(this.view.nodes[i]!);
            if (value === null) continue;
            this.tap(i, "");
            this.note({ kind: "inputText", text: value });
            this.phone.type(value);
            this.note({ kind: "hideKeyboard" });
            this.phone.hideKeyboard();
            typed = true;
            // The keyboard and an error message move what is below: the next field is read again.
            this.look();
        }
        if (typed) this.arrive(screen.parent, screen.path.at(-1));
    }

    private open(control: Control): void {
        this.tap(control.i, control.name);
        this.look();
    }

    /** Back while it leads towards the target, else a clean start and the way to it. */
    private goTo(target: Found): boolean {
        for (let at = this.here, up = 0; at; at = at.parent, up++) {
            if (at !== target) continue;
            for (let n = 0; n < up && this.here !== target; n++) {
                this.back();
                if (!this.inApp() || !this.match()) break;
                this.arrive();
            }
            break;
        }
        if (this.here === target) return true;
        this.start();
        for (const step of target.path) {
            if (!this.here || this.spent()) return false;
            if (!this.filled.has(this.here.index) && this.view.fields.length) this.fill(this.here);
            const control = this.view.controls.find((c) => c.key === step.key) ?? this.view.controls.find((c) => step.name && c.name === step.name);
            if (!control) return false;
            this.open(control);
            this.arrive();
        }
        return this.here === target;
    }

    /** The nearest screen with something left to open: one on the way back first. */
    private next(): Found | null {
        for (let at = this.here?.parent ?? null; at; at = at.parent) if (!at.done) return at;
        return this.found.filter((s) => !s.done).sort((a, b) => a.path.length - b.path.length)[0] ?? null;
    }

    private pathOf(screen: Found | null): string {
        const names: string[] = [];
        for (let at = screen; at; at = at.parent) names.unshift(at.name);
        return names.join(" > ") || "the launch";
    }

    run(): AppMap {
        this.start();
        if (!this.here) this.trouble.add("the app did not open on a screen of its own");
        while (this.found.length && !this.spent()) {
            const screen: Found | null = this.here;
            if (screen && !this.filled.has(screen.index) && this.view.fields.length) {
                this.fill(screen);
                if (this.here !== screen) continue;
            }
            const control = screen && this.view.controls.find((c) => !screen.tried.has(c.key) && !dangerous(c.name, c.id));
            if (!screen || !control) {
                if (screen) screen.done = true;
                const target = this.next();
                if (!target) break;
                if (!this.goTo(target)) target.done = true;
                continue;
            }
            screen.tried.add(control.key);
            const before = this.view.texts;
            const problems = this.trouble.size;
            this.open(control);
            const appeared = [...this.view.texts].filter((t) => !before.has(t));
            if (appeared.length && !appeared.some((t) => ERROR.test(t))) screen.answered = true;
            if (!this.inApp()) {
                // An app that crashed did not open another one.
                if (this.trouble.size === problems) this.left.push(`${control.name || words(control.id) || "a control with no name"} on ${screen.name}`);
                this.back();
            }
            const reached = this.arrive(screen, { key: control.key, name: control.name });
            if (reached && reached !== screen) screen.leads.add(reached.index);
        }
        if (this.steps.length) this.options.onStart?.(this.steps);
        return {
            appId: this.phone.appId,
            platform: this.phone.platform,
            screens: this.found.map((s) => ({ name: s.name, path: this.pathOf(s.parent), signature: [...s.signature].sort() })),
            blocked: this.found.filter((s) => s.fields && !s.leads.size && !s.answered).map((s) => s.name),
            leftApp: [...new Set(this.left)],
            problems: [...this.trouble],
            taps: this.taps,
            starts: this.starts,
            finished: !this.spent()
        };
    }
}

export interface MapChanges { added: string[]; changed: { name: string; added: string[]; gone: string[]; }[]; missing: string[]; same: number; }

/** The most alike screens are paired first, so that a new screen never takes the place of an old one. */
export function compareMaps(kept: AppMap, now: AppMap): MapChanges {
    const pairs = now.screens.flatMap((a, n) => kept.screens.map((b, k) => {
        const [mine, theirs] = [new Set(a.signature), new Set(b.signature)];
        const titled = a.name === b.name && (a.signature.some((s) => theirs.has(s)) || !mine.size && !theirs.size);
        return { n, k, alike: Math.max(similarity(mine, theirs), titled ? SAME : 0) };
    })).filter((p) => p.alike >= SAME).sort((a, b) => b.alike - a.alike || a.n - b.n || a.k - b.k);
    const match = new Map<number, number>();
    const taken = new Set<number>();
    for (const { n, k } of pairs) if (!match.has(n) && !taken.has(k)) { match.set(n, k); taken.add(k); }
    const changes: MapChanges = { added: [], changed: [], missing: kept.screens.filter((_, k) => !taken.has(k)).map((s) => s.name), same: 0 };
    for (const [n, screen] of now.screens.entries()) {
        const k = match.get(n);
        if (k === undefined) { changes.added.push(screen.name); continue; }
        const was = kept.screens[k]!.signature;
        const added = screen.signature.filter((s) => !was.includes(s)), gone = was.filter((s) => !screen.signature.includes(s));
        if (added.length || gone.length) changes.changed.push({ name: screen.name, added, gone });
        else changes.same++;
    }
    return changes;
}

const list = (title: string, items: string[]): string[] => items.length ? ["", `## ${title}`, "", ...items.map((item) => `- ${item.replace(/\s+/g, " ")}`)] : [];

/** The map as Markdown, with what changed since the kept one. */
export function mapReport(map: AppMap, changes: MapChanges | null): string {
    return `${[
        `# Map of ${map.appId}`, "",
        `${map.screens.length} screens, ${map.taps} taps, ${map.starts} starts of the app${map.finished ? "." : ". The budget ran out: some controls were not opened."}`,
        ...changes ? list("New screens", changes.added) : [],
        ...changes ? list("Changed screens", changes.changed.map((c) => `${c.name}: ${[c.added.length ? `added ${c.added.join(", ")}` : "", c.gone.length ? `gone ${c.gone.join(", ")}` : ""].filter(Boolean).join("; ")}`)) : [],
        ...changes ? list("Not reached this time", changes.missing) : [],
        ...list("Problems", map.problems),
        ...list("Forms the robot could not pass", map.blocked),
        ...list("Controls that leave the app", map.leftApp),
        ...list("Screens", map.screens.map((s) => `${s.name}, from ${s.path}`)), "",
        "Not opened: controls that delete, pay, send or sign out, and what is below the fold."
    ].join("\n")}\n`;
}
