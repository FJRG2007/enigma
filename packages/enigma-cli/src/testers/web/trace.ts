/**
 * The trace of one tester's path through a website, in the Explore-Compile-Replay
 * format (schema "ecr.trace/0", https://github.com/pierridotite/explore-compile-replay),
 * with the vocabulary of the web: what a tester may do, what a test may check.
 *
 * No dependency, no model: plain checks, so that a trace written by hand or by an
 * agent is refused with a clear message before it is compiled.
 */
import { createHash } from "node:crypto";

export const TRACE_SCHEMA = "ecr.trace/0";
export const ADAPTER_ID = "web-playwright";

/** The browser engines Playwright drives. A persona's `browser` and a trace's `persona.context.browser` name one. */
const BROWSERS = ["chromium", "webkit", "firefox"] as const;
export type Browser = (typeof BROWSERS)[number];

export function isBrowser(value: unknown): value is Browser {
  return BROWSERS.includes(value as Browser);
}

/** A literal, or the name of a value supplied at replay time (never the value of a secret). */
export type Text = string | { param: string };

/**
 * How a step finds an iframe: by its title (the name a screen reader gives it), by its name,
 * or as a last resort by its position among the iframes of its page (`nth`, from 0).
 * `nth` next to a title or a name picks one of the iframes that have it.
 */
export type FrameRef = { title: string; nth?: number } | { name: string; nth?: number } | { nth: number };

/**
 * How a step finds an element, in the order the recorder prefers them:
 * a test id, a role and its accessible name, a label, a placeholder, a visible text.
 * `nth` picks one when several match (counted from 0, in page order).
 * `frame` lists the iframes the element is in, from the outermost, when it is not in the page itself.
 */
export type Target = (
  | { testId: string }
  | { role: string; name?: Text }
  | { label: Text }
  | { placeholder: Text }
  | { text: Text }
) & { nth?: number; frame?: FrameRef[] };

/**
 * What a tester may do. Tabs are counted from 1 in the order they opened, among the ones still
 * open: `switchTab` goes to a tab the site opened (or back to one), and the steps after it act
 * in that tab. After `closeTab`, the path goes on in tab 1. A `switchTab` with `closed: true` follows
 * a step after which the site closed the tab the path was in, such as a popup that closes itself.
 * `upload` gives a file field the files named, from the fixtures folder (see fixtureFile).
 * `drag` drags its target and drops it on the middle of `to`.
 *
 * `scroll` with no target scrolls the page. With a target, it scrolls as a wheel or a swipe over
 * that element does: the nearest box around it (itself first) that can still scroll that way (a
 * pane, a toolbar that scrolls sideways), else the page.
 *
 * `dialog` is the answer to the next browser dialog the page opens (alert, confirm, prompt, or the
 * question before leaving a page): "accept" is OK (or Leave), "dismiss" is Cancel (or Stay), and
 * `text` is what is typed in a prompt before OK. It comes before the action that opens the dialog:
 * that action does not end while the dialog waits, so the answer must be ready first. Several
 * answers in a row answer the next dialogs in that order.
 */
export type Action =
  | { kind: "goto"; path: string }
  | { kind: "click"; target: Target }
  | { kind: "hover"; target: Target }
  | { kind: "fill"; target: Target; text: Text }
  | { kind: "select"; target: Target; option: Text }
  | { kind: "check"; target: Target }
  | { kind: "uncheck"; target: Target }
  | { kind: "upload"; target: Target; files: string[] }
  | { kind: "drag"; target: Target; to: Target }
  | { kind: "press"; key: string } // "Enter", "Shift+Tab", "ControlOrMeta+a": see isKey
  | { kind: "scroll"; direction: "up" | "down" | "left" | "right"; target?: Target }
  | { kind: "back" }
  | { kind: "switchTab"; tab: number; closed?: true }
  | { kind: "closeTab" }
  | { kind: "dialog"; answer: "accept" | "dismiss"; text?: Text };

/**
 * What a test may check. `dialog`: the last dialog the page opened said `message`, compared as
 * normalizeText does. `focused`: the element has the keyboard focus. The last five are
 * accessibility checks a person would notice, measured in the page (a11y.ts): a target of 24 x 24
 * px at least, a control with a name of its own, a text with enough contrast, a page that still
 * works at 200% zoom, and nothing that keeps moving once the person asks for less motion (on an
 * element, or on the whole page with no target).
 */
export type Check =
  | { kind: "visible"; target: Target }
  | { kind: "notVisible"; target: Target }
  | { kind: "url"; path: string }
  | { kind: "title"; text: Text }
  | { kind: "dialog"; message: Text }
  | { kind: "focused"; target: Target }
  | { kind: "targetSize"; target: Target }
  | { kind: "accessibleName"; target: Target }
  | { kind: "textContrast"; target: Target }
  | { kind: "zoom" }
  | { kind: "reducedMotion"; target?: Target };

/** The kinds of check that are measured in the page rather than asked of Playwright. */
export const MEASURED = ["targetSize", "accessibleName", "textContrast", "zoom", "reducedMotion"] as const;
export type MeasuredCheck = Extract<Check, { kind: (typeof MEASURED)[number] }>;

export function isMeasured(check: Check): check is MeasuredCheck {
  return (MEASURED as readonly string[]).includes(check.kind);
}

/**
 * A text as Playwright compares it in a locator or an assertion: zero-width spaces and soft
 * hyphens removed, spaces and line breaks as single spaces, none at either end.
 */
export function normalizeText(value: string): string {
  return value.replace(/[\u200b\u00ad]/g, "").trim().replace(/\s+/g, " ");
}

export interface Oracle {
  id: string;
  check: Check;
  observed?: "held" | "failed";
}

export interface Step {
  id: string;
  intent?: string;
  action: Action;
  checkpoints: Oracle[];
  evidence?: Record<string, unknown>;
}

export interface Param {
  name: string;
  secret?: boolean;
  description?: string;
  /**
   * The variable holds a command, not the value: the value is what the command prints when the
   * step runs, such as a one-time code read from a test mailbox. Only the text of a fill.
   */
  command?: boolean;
}

export interface Trace {
  schema: typeof TRACE_SCHEMA;
  id: string;
  adapter: { id: string; version?: string };
  persona: { id: string; profile: string; goal: string; locale?: string; context?: Record<string, unknown> };
  params: Param[];
  invariants: Oracle[];
  steps: Step[];
  evidence?: Record<string, unknown>;
  provenance: { exploredAt: string; agent?: string; model?: string };
}

/** JSON with sorted object keys, so that equal values give equal bytes (same rule as ECR's core). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = sortKeys(source[key]);
    return sorted;
  }
  return value;
}

/** SHA-256 of the canonical JSON of a trace: the compiled test carries it, `compile --check` compares it. */
export function hashTrace(trace: unknown): string {
  return createHash("sha256").update(canonicalJson(trace)).digest("hex");
}

export function isParamRef(value: unknown): value is { param: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "param" && typeof (value as { param: unknown }).param === "string";
}

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The named keys a tester may press. */
export const KEYS = ["Enter", "Escape", "Tab", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "Home", "End", "PageUp", "PageDown"];
/** Modifiers, as Playwright names them. ControlOrMeta is Meta (Cmd) on macOS and Control elsewhere. */
export const MODIFIERS = ["Shift", "Control", "Alt", "Meta", "ControlOrMeta"];

/** Splits a key the way Playwright's keyboard.press does: "Shift+Tab" is Shift and Tab, "Control++" is Control and +. */
export function keyParts(key: string): string[] {
  const parts: string[] = [];
  let part = "";
  for (const char of key) {
    if (char === "+" && part) {
      parts.push(part);
      part = "";
    } else part += char;
  }
  parts.push(part);
  return parts;
}

/**
 * A key a tester may press: a named key or one character of a US keyboard, after modifiers if
 * needed, each once: "Enter", "Shift+Tab", "ControlOrMeta+a", "Alt+ArrowDown", "/". Playwright's
 * keyboard.press knows no other character ("é" is an unknown key): text goes in with fill.
 */
export function isKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = keyParts(value);
  const key = parts.pop() as string;
  if (new Set(parts).size !== parts.length || !parts.every((m) => MODIFIERS.includes(m))) return false;
  return KEYS.includes(key) || /^[!-~]$/.test(key);
}

export const KEY_HELP = `a key is ${KEYS.join(", ")} or one character of a US keyboard, after modifiers if needed (${MODIFIERS.join(", ")}), such as Shift+Tab or ControlOrMeta+a`;
// The ARIA roles Playwright's getByRole accepts that a tester clicks, fills or checks.
const ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "switch", "tab",
  "menuitem", "menuitemcheckbox", "menuitemradio", "slider", "spinbutton", "heading", "img", "dialog", "alert",
  "navigation", "region", "row", "cell", "treeitem", "status", "banner", "main", "contentinfo", "form", "list", "listitem",
]);

function fail(where: string, message: string): never {
  throw new Error(`${where}: ${message}`);
}

function text(value: unknown, where: string): Text {
  if (typeof value === "string" && value.length > 0) return value;
  if (isParamRef(value) && PARAM_NAME.test(value.param)) return value;
  return fail(where, 'expected a non-empty text or { "param": "NAME" }');
}

function only(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(where, `unknown field "${key}"`);
}

function object(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(where, "expected an object");
  return value as Record<string, unknown>;
}

function nth(value: unknown, where: string): void {
  if (value !== undefined && !(Number.isInteger(value) && (value as number) >= 0)) fail(where, "nth must be an integer from 0");
}

function path(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) fail(where, 'a path starts with "/" (the site\'s address is given at replay time)');
  return value;
}

function frames(value: unknown, where: string): void {
  if (!Array.isArray(value) || value.length === 0) fail(where, 'frame is a list of iframes from the outermost, such as [{ "title": "Gift card" }]');
  value.forEach((entry, i) => {
    const at = `${where}[${i}]`;
    const f = object(entry, at);
    nth(f.nth, at);
    if ("title" in f || "name" in f) {
      const key = "title" in f ? "title" : "name";
      only(f, [key, "nth"], at);
      if (typeof f[key] !== "string" || !f[key]) fail(at, `${key} must be a non-empty string`);
    } else if (f.nth !== undefined) {
      only(f, ["nth"], at);
    } else {
      fail(at, 'an iframe is found by its "title", its "name", or its position "nth"');
    }
  });
}

export function parseTarget(value: unknown, where: string): Target {
  const t = object(value, where);
  nth(t.nth, where);
  if (t.frame !== undefined) frames(t.frame, `${where}.frame`);
  if ("testId" in t) {
    only(t, ["testId", "nth", "frame"], where);
    if (typeof t.testId !== "string" || !t.testId) fail(where, "testId must be a non-empty string");
  } else if ("role" in t) {
    only(t, ["role", "name", "nth", "frame"], where);
    if (typeof t.role !== "string" || !ROLES.has(t.role)) fail(where, `unknown role "${String(t.role)}"`);
    if (t.name !== undefined) text(t.name, `${where}.name`);
  } else if ("label" in t) {
    only(t, ["label", "nth", "frame"], where);
    text(t.label, `${where}.label`);
  } else if ("placeholder" in t) {
    only(t, ["placeholder", "nth", "frame"], where);
    text(t.placeholder, `${where}.placeholder`);
  } else if ("text" in t) {
    only(t, ["text", "nth", "frame"], where);
    text(t.text, `${where}.text`);
  } else {
    fail(where, "a target has testId, role, label, placeholder or text");
  }
  return t as Target;
}

/** The CSS selector of an iframe of a frame reference: iframe[title='...'], iframe[name='...'] or iframe. */
export function frameSelector(frame: FrameRef): string {
  const [key, value] = "title" in frame ? ["title", frame.title] : "name" in frame ? ["name", frame.name] : [];
  if (key === undefined || value === undefined) return "iframe";
  // A CSS string in single quotes: escape the quote, the backslash and control characters
  const escaped = value.replace(/['\\]/g, "\\$&").replace(/[\u0000-\u001f\u007f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);
  return `iframe[${key}='${escaped}']`;
}

/**
 * A file a step uploads, named by its path in the fixtures folder: the folder next to the
 * tests folder (`fixtures/photo.png` for `tests/x.spec.ts`). The path cannot leave it, so a
 * trace never makes a test read a file elsewhere on the machine that replays it.
 */
export function fixtureFile(value: unknown, where: string): string {
  const example = 'such as "photo.png" or "receipts/may.pdf"';
  if (typeof value !== "string" || !value) fail(where, `a file is named by its path in the fixtures folder, ${example}`);
  const shown = JSON.stringify(value);
  if (/^[\\/~]|^[A-Za-z]:|\\/.test(value)) fail(where, `${shown} is not a path in the fixtures folder: give a path relative to it, with "/", ${example}`);
  if (/[\u0000-\u001f\u007f]/.test(value) || value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    fail(where, `${shown} leaves the fixtures folder or has an empty part: give a path inside it, ${example}`);
  }
  return value;
}

export function parseAction(value: unknown, where: string): Action {
  const a = object(value, where);
  switch (a.kind) {
    case "goto":
      only(a, ["kind", "path"], where);
      path(a.path, where);
      break;
    case "click":
    case "hover":
    case "check":
    case "uncheck":
      only(a, ["kind", "target"], where);
      parseTarget(a.target, `${where}.target`);
      break;
    case "fill":
      only(a, ["kind", "target", "text"], where);
      parseTarget(a.target, `${where}.target`);
      if (a.text !== "") text(a.text, `${where}.text`); // "" empties the field
      break;
    case "select":
      only(a, ["kind", "target", "option"], where);
      parseTarget(a.target, `${where}.target`);
      text(a.option, `${where}.option`);
      break;
    case "upload":
      only(a, ["kind", "target", "files"], where);
      parseTarget(a.target, `${where}.target`);
      if (!Array.isArray(a.files) || a.files.length === 0) fail(where, 'files is a list of files of the fixtures folder, such as ["photo.png"]');
      a.files.forEach((file, i) => fixtureFile(file, `${where}.files[${i}]`));
      break;
    case "drag":
      only(a, ["kind", "target", "to"], where);
      parseTarget(a.target, `${where}.target`);
      if (a.to === undefined) fail(where, 'a drag needs "to", the target it is dropped on');
      parseTarget(a.to, `${where}.to`);
      break;
    case "press":
      only(a, ["kind", "key"], where);
      if (!isKey(a.key)) fail(where, `unknown key "${String(a.key)}": ${KEY_HELP}`);
      break;
    case "scroll":
      only(a, ["kind", "direction", "target"], where);
      if (!["up", "down", "left", "right"].includes(a.direction as string)) fail(where, 'direction is "up", "down", "left" or "right"');
      if (a.target !== undefined) parseTarget(a.target, `${where}.target`);
      break;
    case "back":
    case "closeTab":
      only(a, ["kind"], where);
      break;
    case "switchTab":
      only(a, ["kind", "tab", "closed"], where);
      if (!Number.isInteger(a.tab) || (a.tab as number) < 1) fail(where, "tab is a number from 1 (tabs are counted in the order they opened)");
      if (a.closed !== undefined && a.closed !== true) fail(where, "closed is true (the site closed the tab the path was in) or left out");
      break;
    case "dialog":
      only(a, ["kind", "answer", "text"], where);
      if (a.answer !== "accept" && a.answer !== "dismiss") fail(where, 'answer is "accept" (OK, or Leave) or "dismiss" (Cancel, or Stay)');
      if (a.text !== undefined && a.answer !== "accept") fail(where, 'only "accept" types a text (in a prompt, before OK)');
      if (a.text !== undefined && a.text !== "") text(a.text, `${where}.text`); // "" leaves the prompt empty
      break;
    default:
      fail(where, `unknown action "${String(a.kind)}"`);
  }
  return a as Action;
}

export function parseCheck(value: unknown, where: string): Check {
  const c = object(value, where);
  switch (c.kind) {
    case "visible":
    case "notVisible":
    case "focused":
    case "targetSize":
    case "accessibleName":
    case "textContrast":
      only(c, ["kind", "target"], where);
      parseTarget(c.target, `${where}.target`);
      break;
    case "url":
      only(c, ["kind", "path"], where);
      path(c.path, where);
      break;
    case "title":
      only(c, ["kind", "text"], where);
      text(c.text, `${where}.text`);
      break;
    case "dialog":
      only(c, ["kind", "message"], where);
      text(c.message, `${where}.message`);
      break;
    case "zoom":
      only(c, ["kind"], where);
      break;
    case "reducedMotion":
      // With no target, the whole page
      only(c, ["kind", "target"], where);
      if (c.target !== undefined) parseTarget(c.target, `${where}.target`);
      break;
    default:
      fail(where, `unknown check "${String(c.kind)}"`);
  }
  return c as Check;
}

function parseOracle(value: unknown, where: string, invariant: boolean): Oracle {
  const o = object(value, where);
  only(o, ["id", "check", "observed"], where);
  if (typeof o.id !== "string" || !o.id) fail(where, "an oracle needs an id");
  parseCheck(o.check, `${where}.check`);
  if (o.observed !== undefined && o.observed !== "held" && o.observed !== "failed") fail(where, 'observed is "held" or "failed"');
  if (invariant && o.observed === "failed") fail(where, "an invariant cannot be recorded as a bug: put it on the step where it failed");
  return o as unknown as Oracle;
}

function paramNames(value: unknown): string[] {
  if (isParamRef(value)) return [value.param];
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(paramNames);
  return [];
}

/** Checks a trace and fills the defaults. Throws with the place and the reason. */
export function parseTrace(value: unknown): Trace {
  const t = object(value, "trace");
  if (t.schema !== TRACE_SCHEMA) fail("trace", `schema must be "${TRACE_SCHEMA}"`);
  if (typeof t.id !== "string" || !/^[A-Za-z0-9._-]+$/.test(t.id)) fail("trace", "id: letters, digits, dot, dash, underscore");
  const adapter = object(t.adapter, "trace.adapter");
  if (adapter.id !== ADAPTER_ID) fail("trace.adapter", `id must be "${ADAPTER_ID}"`);
  const persona = object(t.persona, "trace.persona");
  for (const key of ["id", "profile", "goal"]) if (typeof persona[key] !== "string") fail("trace.persona", `${key} must be a string`);
  // The compiled test asks Playwright for this engine: refuse one it does not have
  const browser = (persona.context as Record<string, unknown> | undefined)?.browser;
  if (browser !== undefined && !isBrowser(browser)) fail("trace.persona.context", 'browser is "chromium", "webkit" or "firefox"');
  const params = (t.params ?? []) as unknown[];
  if (!Array.isArray(params)) fail("trace", "params must be a list");
  const names = new Set<string>();
  const commands = new Set<string>();
  params.forEach((p, i) => {
    const entry = object(p, `trace.params[${i}]`);
    if (typeof entry.name !== "string" || !PARAM_NAME.test(entry.name)) fail(`trace.params[${i}]`, "name: letters, digits, underscore");
    if (entry.command !== undefined && typeof entry.command !== "boolean") fail(`trace.params[${i}]`, "command is true or false");
    names.add(entry.name);
    if (entry.command === true) commands.add(entry.name);
  });
  const invariants = ((t.invariants ?? []) as unknown[]).map((o, i) => parseOracle(o, `trace.invariants[${i}]`, true));
  if (!Array.isArray(t.steps) || t.steps.length === 0) fail("trace", "a trace has at least one step");
  const ids = new Set<string>();
  const oracleIds = new Set(invariants.map((o) => o.id));
  const steps = (t.steps as unknown[]).map((s, i) => {
    const where = `trace.steps[${i}]`;
    const step = object(s, where);
    only(step, ["id", "intent", "action", "checkpoints", "evidence"], where);
    if (typeof step.id !== "string" || !step.id) fail(where, "a step needs an id");
    if (ids.has(step.id)) fail(where, `step id "${step.id}" is used twice`);
    ids.add(step.id);
    parseAction(step.action, `${where}.action`);
    const checkpoints = ((step.checkpoints ?? []) as unknown[]).map((o, j) => parseOracle(o, `${where}.checkpoints[${j}]`, false));
    for (const o of checkpoints) {
      if (oracleIds.has(o.id)) fail(where, `oracle id "${o.id}" is used twice`);
      oracleIds.add(o.id);
    }
    return { ...step, checkpoints } as Step;
  });
  // A dialog the first page opens while it loads is answered before it: the first other step opens the page
  const first = Math.max(0, steps.findIndex((s) => s.action.kind !== "dialog"));
  if ((steps[first] as Step).action.kind !== "goto") fail(`trace.steps[${first}]`, "the first step opens a page (goto), after the answers to the dialogs it opens");
  for (const name of paramNames([steps.map((s) => [s.action, s.checkpoints]), invariants])) {
    if (!names.has(name)) fail("trace", `parameter ${name} is used but not declared in params`);
  }
  // A command's output is typed in a field; anywhere else, a test would use the command itself
  const notFilled = steps.map((s) => [s.action.kind === "fill" ? { ...s.action, text: "" } : s.action, s.checkpoints]);
  for (const name of paramNames([notFilled, invariants])) {
    if (commands.has(name)) fail("trace", `parameter ${name} is a command: it can only be the text of a fill`);
  }
  const provenance = object(t.provenance, "trace.provenance");
  if (typeof provenance.exploredAt !== "string" || Number.isNaN(Date.parse(provenance.exploredAt))) fail("trace.provenance", "exploredAt must be a date");
  return { ...(t as unknown as Trace), params: params as Param[], invariants, steps };
}
