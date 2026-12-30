/**
 * What is on a phone's screen, the same shape for Android (a uiautomator dump) and iOS (the
 * accessibility tree AXe prints), and how an element is named so a replay finds it again.
 *
 * The app under test writes these trees: they are parsed as data, with a size cap and no entity
 * declarations, and nothing in them is ever run.
 */

export interface UiNode {
    /** Its text, else its description, on one line. */
    label: string;
    /** Every text a replay can match it by. */
    names: string[];
    id: string;
    /** x1, y1, x2, y2, in screen units: pixels on Android, points on iOS. */
    bounds: [number, number, number, number];
    /** Its place in the list, null at the top. */
    parent: number | null;
    /** The app that draws it (Android only). */
    app: string;
    kind: "button" | "field" | "text";
    /** What a field holds, or a switch says. */
    value: string;
    password: boolean;
    enabled: boolean;
    scrollable: boolean;
    /** Kinds the touch-target rule leaves out (iOS switches, cells, sliders). */
    anySize: boolean;
}

export type Percent = `${number}%,${number}%`;

/** How a replay finds an element: by name, else by id, else by its place on the screen. */
export type AppTarget = { text: string; index?: number; } | { id: string; index?: number; } | { point: Percent; };

const MAX_TREE_BYTES = 5_000_000;
const SYSTEM_UI = "com.android.systemui";
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

const oneLine = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

function decode(value: string): string {
    return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex: string, dec: string, name: string) => {
        if (name) return ENTITIES[name] ?? whole;
        const code = parseInt(hex ?? dec, hex ? 16 : 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

/** The elements of a uiautomator dump, in document order; null when it is not one. */
export function parseAndroidTree(raw: string): UiNode[] | null {
    const start = raw.indexOf("<");
    if (start < 0 || raw.length > MAX_TREE_BYTES || /<!(?:DOCTYPE|ENTITY)/i.test(raw)) return null;
    const nodes: UiNode[] = [];
    const open: (number | null)[] = [];
    let closed = false;
    for (const tag of raw.slice(start).matchAll(/<(\/?)(\w+)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g)) {
        const [, end, name, attributes, selfClosing] = tag;
        if (name === "hierarchy") { closed = !!end || !!selfClosing; continue; }
        if (name !== "node") continue;
        if (end) { open.pop(); continue; }
        const at = new Map([...attributes!.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1]!, decode(m[2]!)]));
        const parent = open.at(-1) ?? null;
        const bounds = (at.get("bounds") ?? "").match(/-?\d+/g)?.map(Number);
        let here = parent;
        if (bounds?.length === 4) {
            const names = ["text", "content-desc", "hint"].map((key) => oneLine(at.get(key))).filter(Boolean);
            const field = (at.get("class") ?? "").endsWith("EditText");
            const active = ["clickable", "long-clickable", "checkable"].some((key) => at.get(key) === "true");
            here = nodes.push({
                label: names[0] ?? "",
                names,
                id: at.get("resource-id") ?? "",
                bounds: bounds as UiNode["bounds"],
                parent,
                app: at.get("package") ?? "",
                kind: field ? "field" : active ? "button" : "text",
                value: at.get("checkable") === "true" ? (at.get("checked") === "true" ? "on" : "off") : field ? oneLine(at.get("text")) : "",
                password: at.get("password") === "true",
                enabled: at.get("enabled") !== "false",
                scrollable: at.get("scrollable") === "true",
                anySize: false
            }) - 1;
        }
        if (!selfClosing) open.push(here);
    }
    return closed && !open.length ? nodes : null;
}

const IOS_BUTTONS = new Set(["Button", "Link", "Tab", "Switch", "Slider", "Cell", "MenuItem", "Stepper", "SegmentedControl"]);
const IOS_SCROLLING = new Set(["ScrollView", "Table", "CollectionView", "List", "WebView"]);

/** The elements of `axe describe-ui`, in document order; null when it is not JSON. */
export function parseIosTree(raw: string): UiNode[] | null {
    if (raw.length > MAX_TREE_BYTES) return null;
    let tree: unknown;
    try { tree = JSON.parse(raw); } catch { return null; }
    const nodes: UiNode[] = [];
    // No recursion: the app decides how deep its tree is.
    const todo: { item: unknown; parent: number | null; }[] = [{ item: tree, parent: null }];
    while (todo.length) {
        const { item, parent } = todo.pop()!;
        if (Array.isArray(item)) { todo.push(...item.map((child) => ({ item: child as unknown, parent })).reverse()); continue; }
        if (!item || typeof item !== "object") continue;
        const n = item as Record<string, unknown>;
        const type = oneLine(n.type) || oneLine(n.role_description);
        if (type.includes("Keyboard") || type === "Key") continue;
        const frame = n.frame as Record<string, unknown> | undefined;
        const [x, y, w, h] = ["x", "y", "width", "height"].map((key) => Number(frame?.[key]));
        let here = parent;
        if (frame && [x, y, w, h].every(Number.isFinite) && w! > 0 && h! > 0 && !["Application", "Window", "ScrollBar"].includes(type)) {
            const label = oneLine(n.AXLabel) || oneLine(n.title);
            const value = oneLine(n.AXValue);
            const names = [label, value].filter(Boolean);
            here = nodes.push({
                label: names[0] ?? "",
                names,
                id: oneLine(n.AXUniqueId),
                bounds: [Math.round(x!), Math.round(y!), Math.round(x! + w!), Math.round(y! + h!)],
                parent,
                app: "",
                kind: type.includes("Field") || type === "TextArea" ? "field" : IOS_BUTTONS.has(type) ? "button" : "text",
                value: value === label ? "" : value,
                password: type.includes("Secure"),
                enabled: n.enabled !== false,
                scrollable: IOS_SCROLLING.has(type),
                anySize: ["Switch", "Cell", "Slider"].includes(type)
            }) - 1;
        }
        todo.push({ item: n.children, parent: here });
    }
    return nodes;
}

export const center = (node: UiNode): [number, number] => [Math.floor((node.bounds[0] + node.bounds[2]) / 2), Math.floor((node.bounds[1] + node.bounds[3]) / 2)];

const area = (node: UiNode): number => (node.bounds[2] - node.bounds[0]) * (node.bounds[3] - node.bounds[1]);

function isInside(nodes: UiNode[], i: number, ancestor: number): boolean {
    for (let at: number | null = i; at !== null; at = nodes[at]!.parent) if (at === ancestor) return true;
    return false;
}

/** Its own label, or the first one inside it: a button is often named by the text it holds. */
export function nameOf(nodes: UiNode[], i: number): string {
    if (nodes[i]!.label) return nodes[i]!.label;
    // Document order: what is inside an element comes right after it.
    for (let k = i + 1; k < nodes.length && isInside(nodes, k, i); k++) if (nodes[k]!.label) return nodes[k]!.label;
    return "";
}

/** True when the element is drawn, on the screen, and not part of the system bars. */
export function onScreen(node: UiNode, width: number, height: number): boolean {
    const [x, y] = center(node);
    return area(node) > 0 && x >= 0 && y >= 0 && x <= width && y <= height && node.app !== SYSTEM_UI;
}

/** The numbered list a tester acts on: every control and field, and every text not already a control's name. */
export function listed(nodes: UiNode[], width: number, height: number): number[] {
    const named = new Set<number>();
    nodes.forEach((node, i) => {
        if (node.kind !== "button" || node.label) return;
        for (let k = i + 1; k < nodes.length && isInside(nodes, k, i); k++) {
            if (nodes[k]!.label) { if (nodes[k]!.kind === "text") named.add(k); break; }
        }
    });
    return nodes.flatMap((node, i) => onScreen(node, width, height) && !named.has(i) && (node.kind !== "text" || node.label) ? [i] : []);
}

/**
 * The elements a replay finds for a target, in the order `index` counts them: the deepest ones that
 * match (a button and the text in it share a name), from the top of the screen, then from the left.
 */
export function findAll(nodes: UiNode[], target: Exclude<AppTarget, { point: Percent; }>): number[] {
    const match = "text" in target
        ? (node: UiNode): boolean => node.names.includes(target.text)
        : (node: UiNode): boolean => node.id === target.id || node.id.split("/").at(-1) === target.id;
    const found = nodes.flatMap((node, i) => area(node) > 0 && node.app !== SYSTEM_UI && match(node) ? [i] : []);
    const above = new Set<number>();
    for (const i of found) for (let at = nodes[i]!.parent; at !== null && !above.has(at); at = nodes[at]!.parent) above.add(at);
    return found.filter((i) => !above.has(i)).sort((a, b) => nodes[a]!.bounds[1] - nodes[b]!.bounds[1] || nodes[a]!.bounds[0] - nodes[b]!.bounds[0]);
}

/** Where to tap for a target on this screen, or null when it is not there. */
export function locate(nodes: UiNode[], target: AppTarget, width: number, height: number): [number, number] | null {
    if ("point" in target) return pointOf(target.point, width, height);
    const i = findAll(nodes, target)[target.index ?? 0];
    return i === undefined || !onScreen(nodes[i]!, width, height) ? null : center(nodes[i]!);
}

export function pointOf(percent: string, width: number, height: number): [number, number] {
    const [x, y] = percent.split(",").map((part) => parseFloat(part) / 100);
    return [Math.min(width - 1, Math.round(x! * width)), Math.min(height - 1, Math.round(y! * height))];
}

export function percentOf(x: number, y: number, width: number, height: number): Percent {
    const share = (value: number, of: number): number => Math.min(100, Math.max(0, Math.round((100 * value) / of)));
    return `${share(x, width)}%,${share(y, height)}%`;
}

/**
 * How a replay finds element `i` again. A name survives a change of layout better than an id, and an
 * id better than a place, so each is tried in that order and kept only when it leads back to a tap
 * inside the element. `secret` refuses a name that shows a typed secret: the trace is committed.
 */
export function targetFor(nodes: UiNode[], i: number, width: number, height: number, secret: (text: string) => boolean): AppTarget {
    const node = nodes[i]!;
    const [x1, y1, x2, y2] = node.bounds;
    const usable = (name: string): boolean => name.length > 0 && name.length <= 80 && !secret(name);
    const tries: ({ text: string; } | { id: string; })[] = [];
    // What a field holds changes when someone types: its hint or its id names it better.
    const names = node.kind === "field" ? node.names.filter((n) => n !== node.value) : [nameOf(nodes, i)];
    for (const text of names) if (usable(text)) tries.push({ text });
    if (usable(node.id)) tries.push({ id: node.id });
    if (node.kind === "field" && usable(node.value) && !node.password) tries.push({ text: node.value });
    for (const target of tries) {
        const found = findAll(nodes, target);
        const at = found.findIndex((k) => {
            const [x, y] = center(nodes[k]!);
            return isInside(nodes, k, i) && x >= x1 && x <= x2 && y >= y1 && y <= y2;
        });
        if (at >= 0) return found.length > 1 ? { ...target, index: at } : target;
    }
    return { point: percentOf(...center(node), width, height) };
}

/** What identifies a screen: ids and names of its controls and how many fields it has, never what a field holds. */
export function signature(nodes: UiNode[], width: number, height: number): Set<string> {
    const found = new Set<string>();
    let fields = 0;
    for (const i of listed(nodes, width, height)) {
        const node = nodes[i]!;
        if (node.kind === "text") continue;
        if (node.kind === "field") found.add(`field:${fields++}`);
        if (node.id) found.add(`id:${node.id}`);
        const name = node.kind === "button" ? nameOf(nodes, i) : "";
        if (name && name.length <= 40 && /[^\d\s:.,%]/.test(name)) found.add(`label:${name}`);
    }
    return found;
}

/** How alike two screens are, 0 to 1. On ids alone when both have a few: ids do not change with the language. */
export function similarity(a: Set<string>, b: Set<string>): number {
    const ids = (set: Set<string>): Set<string> => new Set([...set].filter((t) => t.startsWith("id:")));
    const [idsA, idsB] = [ids(a), ids(b)];
    if (idsA.size >= 3 && idsB.size >= 3) [a, b] = [idsA, idsB];
    if (!a.size || !b.size) return a.size === b.size ? 1 : 0;
    const shared = [...a].filter((t) => b.has(t)).length;
    return shared / (a.size + b.size - shared);
}

/** A short name for a screen: its top-most text that is not a control. */
export function titleOf(nodes: UiNode[], width: number, height: number): string {
    return nodes.filter((n) => n.kind === "text" && onScreen(n, width, height) && n.label.length >= 2 && n.label.length <= 40)
        .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])[0]?.label ?? "";
}

/**
 * Two things a screen reader user or a shaky thumb runs into: controls with no name, and touch
 * targets under the platform minimum (48 dp on Android, 44 pt on iOS). Elements cut by the edge of
 * the screen or of a scrolling list are skipped, and so are controls that cover most of the screen.
 */
export function accessibility(nodes: UiNode[], width: number, height: number, platform: "android" | "ios", density: number): { unnamed: number[]; small: { i: number; w: number; h: number; }[]; } {
    const unnamed: number[] = [];
    const small: { i: number; w: number; h: number; }[] = [];
    const minimum = platform === "android" ? 48 : 44;
    const scale = platform === "android" ? 160 / density : 1;
    nodes.forEach((node, i) => {
        if (node.kind === "text" || !node.enabled || !onScreen(node, width, height)) return;
        const [x1, y1, x2, y2] = node.bounds;
        if (!nameOf(nodes, i) && area(node) <= 0.4 * width * height) unnamed.push(i);
        const [w, h] = [Math.round((x2 - x1) * scale), Math.round((y2 - y1) * scale)];
        if (node.anySize || Math.min(w, h) >= minimum) return;
        const frames: UiNode["bounds"][] = [[0, 0, width, height]];
        for (let at = node.parent; at !== null; at = nodes[at]!.parent) if (nodes[at]!.scrollable) frames.push(nodes[at]!.bounds);
        const cut = frames.some(([fx1, fy1, fx2, fy2]) => h <= w ? y1 <= fy1 || y2 >= fy2 : x1 <= fx1 || x2 >= fx2);
        if (!cut) small.push({ i, w, h });
    });
    return { unnamed, small };
}
