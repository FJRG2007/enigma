/**
 * The tester's browser: its tabs kept open between commands, and the recorder that
 * turns each command into a step of an ECR trace.
 *
 * Each `enigma testers` command is a separate process, so the browser lives here, behind a small
 * HTTP server on 127.0.0.1 that only answers requests carrying the key written to a
 * file of this user (the site under test can reach 127.0.0.1 too, but cannot read it).
 *
 * Every action goes through the locator that will be written in the test, after the
 * recorder checked that this locator finds exactly the element the tester chose. So
 * what was explored is what the compiled test replays.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { join, sep } from "node:path";
import { createRequire } from "node:module";
import { accessibleName, motion, targetSize, textContrast, zoomLayout, type Measure } from "./a11y";
import type { AxeRule } from "./axe";
import { drawDialog, elementNumber, focusInfo, frameOf, frameOffset, listElements, quietBlur, quietRefocus, ring, scrollArea, unring } from "./page"; // enigma: kept as upstream, so a refresh stays a small diff
import { RunLog, secretIn } from "./runlog";
import { ADAPTER_ID, KEY_HELP, TRACE_SCHEMA, fixtureFile, frameSelector, isKey, isMeasured, isParamRef, keyParts, normalizeText, type Action, type Browser, type Check, type FrameRef, type MeasuredCheck, type Oracle, type Param, type Step, type Target, type Text, type Trace } from "./trace"; // enigma: kept as upstream, so a refresh stays a small diff

/** What an accessibility check measured on the page, and the screenshot that rings it. */
export interface Measured extends Measure {
  screenshot: string;
}

/** The colors of a ring: green when the check holds, red when it does not, amber when it cannot be measured. */
const RING = { holds: "#16a34a", fails: "#dc2626", unmeasured: "#d97706" };

export interface Settings {
  url: string;
  persona: { id: string; profile: string; goal: string; locale?: string };
  device: string;
  /** The engine to run instead of the device's own. */
  browser?: Browser;
  theme?: "light" | "dark";
  reduceMotion?: boolean;
  increaseContrast?: boolean;
  outDir: string;
  port: number;
  keyFile: string;
  /** Environment variables whose values are hidden from the start: the fields of the test accounts (names only). */
  mask?: string[];
  /** The file of a saved sign-in to start from (enigma testers start --signed-in). */
  signIn?: string;
}

/**
 * A sign-in saved by `enigma testers save-signin`, in <out>/signin/<persona>.json: the browser's state (cookies,
 * local storage, IndexedDB), which holds credentials, and the steps of the path that signed in. A
 * path started from it begins its trace with those steps, so its test signs in the same way at
 * replay, with the values from the environment, and needs no saved state.
 */
export interface SavedSignIn {
  /** The site it is for. */
  origin: string;
  savedAt: string;
  steps: Step[];
  params: Param[];
  /** Playwright's storage state. */
  state: unknown;
}

interface ElementInfo {
  n: number;
  kind: string;
  role: string;
  name: string;
  label: string;
  placeholder: string;
  testId: string;
  text: string;
  value: string;
  type: string;
  range?: [string, string, string];
  options?: string[];
  small: boolean;
  placeholderOnly: boolean;
  /** A file field or its label: "one" file, or "several" for a field that takes several. */
  file: "" | "one" | "several";
  /** A checkbox or a radio its label is drawn over: a click goes to the label. */
  covered?: boolean;
  /** The iframes the element is in, from the outermost: their attributes and place among their siblings. */
  frames: { title: string; name: string; at: number }[];
}

/**
 * What `fill` takes in the fields that are not plain text. It is the same in every language: the
 * browser shows the value in the persona's own format (24/12/2026 in en-GB), but fill takes this one.
 * Checked on the type as written, because WebKit and Firefox make month and week fields plain text
 * fields that take anything, where Chromium refuses a value in another format: the path must replay on all.
 */
export const FORMATS: Record<string, { field: string; takes: string; pattern?: RegExp }> = {
  date: { field: "A date field", takes: "YYYY-MM-DD, such as 2026-12-24", pattern: /^\d{4}-\d{2}-\d{2}$/ },
  time: { field: "A time field", takes: "HH:MM on 24 hours, such as 14:30", pattern: /^\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/ },
  "datetime-local": { field: "A date and time field", takes: "YYYY-MM-DDTHH:MM, such as 2026-12-24T14:30", pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/ },
  month: { field: "A month field", takes: "YYYY-MM, such as 2026-12", pattern: /^\d{4}-(0[1-9]|1[0-2])$/ },
  week: { field: "A week field", takes: "YYYY-Www, such as 2026-W52", pattern: /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/ },
  color: { field: "A color field", takes: "#rrggbb, such as #1e90ff", pattern: /^#[0-9a-fA-F]{6}$/ },
  number: { field: "A number field", takes: "a number, such as 3" },
  range: { field: "A slider", takes: "a number from its lowest to its highest value, on its steps" },
};

/** What a field takes, with the bounds of a slider (from 0 to 100, in steps of 5). */
export function takes(info: { type: string; range?: [string, string, string] }): string {
  const format = FORMATS[info.type];
  if (!format) return "";
  return info.range ? `a number from ${info.range[0]} to ${info.range[1]}, in steps of ${info.range[2]}` : format.takes;
}

/** Why `fill` would not work with this text in this field, before trying it: "" when it would. */
export function fillProblem(info: { type: string; range?: [string, string, string] }, text: string): string {
  const format = FORMATS[info.type];
  if (!format || text === "" || !format.pattern || format.pattern.test(text.trim())) return "";
  return `${format.field} takes ${takes(info)} (the screen shows it in the persona's format, fill takes this one)`;
}

/**
 * Why a key is refused inside a date or time field: there, Chromium (and Firefox, for dates and times)
 * moves between the parts of the value (day, month, year) with Tab and the arrows, where WebKit leaves
 * the field or does nothing. "" for the other fields. Enter submits the form in every engine.
 */
export function keyInsideProblem(type: string, key: string): string {
  if (!["date", "time", "datetime-local", "month", "week"].includes(type) || key === "Enter") return "";
  const engines =
    type === "month" || type === "week"
      ? `in Chromium, Tab and the arrows move between the parts of the ${type}; WebKit and Firefox have no ${type} field, only a text field`
      : `in Chromium and Firefox, Tab and the arrows move between the parts of the ${type === "datetime-local" ? "date and time" : type}; in WebKit, Tab leaves the field`;
  return `Keys inside a ${type} field differ between browsers: ${engines}. Type the value with "enigma testers fill" (${FORMATS[type]?.takes}), then go on with a command on another element (fill, select, check, click), or press Enter to send the form.`;
}
/** A dialog the tester's tab opened (alert, confirm, prompt, or beforeunload when leaving a page), until it is answered. */
interface OpenDialog {
  dialog: any;
  type: string;
  /** What it says, as texts are compared (normalizeText). */
  message: string;
  /** What it says, line breaks kept, to draw it. */
  text: string;
  /** What the field of a prompt holds. */
  value: string;
  /** Where its answer goes among the steps: before the action this command recorded, if it opened after it; else last. */
  before?: number;
  /** The last picture of it. */
  screen?: string;
}

/** How a dialog is called in what the tester reads. */
const DIALOG_NAMES: Record<string, string> = { alert: "an alert", confirm: "a confirmation", prompt: "a prompt", beforeunload: "a question before leaving the page" };

/** Where Playwright is: ENIGMA_TESTERS_PLAYWRIGHT, else the folder `enigma testers setup` installs into, whose browsers it downloaded, else the project in the current folder. */
export function findPlaywright(home: string): string {
  const tries = [process.env.ENIGMA_TESTERS_PLAYWRIGHT, join(home, "package.json"), join(process.cwd(), "package.json")].filter(Boolean) as string[];
  for (const from of tries) {
    try {
      if (from.endsWith("package.json")) return createRequire(from).resolve("playwright");
      return createRequire(join(from, "x.js")).resolve(from);
    } catch {
      // next place
    }
  }
  throw new Error(`Playwright is not installed: run "enigma testers setup" once (installs into ${home})`);
}

/** Playwright from ENIGMA_TESTERS_PLAYWRIGHT, from the folder `enigma testers setup` installs into, or from the project. */
export function loadPlaywright(home: string): any {
  const file = findPlaywright(home);
  return createRequire(file)(file);
}

/** Starts an engine headless and opens a blank page. Returns why it does not start, or "" when it does. */
export async function engineError(pw: any, engine: string): Promise<string> {
  let browser: any;
  try {
    browser = await pw[engine].launch({ headless: true });
    const page = await browser.newPage();
    await page.close();
    return "";
  } catch (e) {
    return String((e as Error).message ?? e) || "unknown error";
  } finally {
    await browser?.close().catch(() => {});
  }
}

/** Where the user runs enigma testers, to write commands they can paste as they are. */
export interface Host {
  platform: string; // process.platform
  node: string; // process.execPath
  cli: string; // cli.js of the Playwright that enigma testers uses
  root: boolean; // already root: no sudo
}

const SYSTEM_DEPENDENCIES = "https://playwright.dev/docs/browsers#install-system-dependencies";

/** Playwright's error as plain lines: no colors, no box, no call log, no stack. */
function plainLines(error: string): string[] {
  const text = error.replace(/\x1b\[[0-9;]*m/g, "").split(/\nCall log:|\n\s+at /)[0] ?? "";
  return text
    .split("\n")
    .map((line) => line.replace(/[╔╗╚╝║═]/g, "").replace(/^\s*browserType\.launch:/, "").replace(/^\s*\[pid=\d+\]\[\w+\]/, "").trim())
    .filter((line) => line && !/^(<launching>|<launched>|Browser logs:|<3 Playwright Team)/.test(line));
}

/**
 * What to tell the user when an engine does not start: which engine, the personas that need it
 * (as "id: device"), and what to do next. `error` is the message Playwright gave.
 */
export function cannotStart(engine: string, users: string[], error: string, host: Host): string {
  const lines = plainLines(error);
  const out = [`${engine}: does not start (${users.join(", ") || "no persona uses it"})`];
  const quote = (path: string): string => `"${path}"`;
  const cli = `${quote(host.node)} ${quote(host.cli)}`;
  const libraries = /Host system is missing dependencies|error while loading shared libraries/.test(error);
  if (libraries && host.platform === "linux") {
    // Playwright names the libraries (libgtk-4.so.1), or the Ubuntu packages that hold them after "apt-get install"
    const sonames = lines.join("\n").match(/\blib[\w.+-]*?\.so(?:\.\d+)*\b/g) ?? [];
    const apt = /apt-get install ((?:.*\\\n)*.*)/.exec(lines.join("\n"))?.[1]?.split(/[\\\s]+/).filter(Boolean) ?? [];
    const missing = [...new Set(sonames.length ? sonames : apt)];
    out.push(
      `  This Linux lacks system libraries that ${engine} needs${missing.length ? `: ${missing.join(", ")}` : ""}.`,
      "  On Debian or Ubuntu (WSL included), install them with:",
      `    ${host.root ? "" : "sudo "}${cli} install-deps ${engine}`,
      `  On another system, see ${SYSTEM_DEPENDENCIES}`,
      "  Then check again with: enigma testers setup --check",
    );
  } else if (/Executable doesn't exist at /.test(error)) {
    out.push(`  Its browser is not downloaded (${lines[0]}). Download it with:`, `    ${cli} install ${engine}`, "  Then check again with: enigma testers setup --check");
  } else {
    out.push(...(lines.length ? lines : [error.slice(0, 300)]).slice(0, 8).map((line) => `  ${line}`));
    out.push(`  Run "enigma testers setup" again. If ${engine} still does not start, see ${SYSTEM_DEPENDENCIES}`);
  }
  return out.join("\n");
}

type Direction = "up" | "down" | "left" | "right";
const DIRECTIONS: string[] = ["up", "down", "left", "right"];
/** Where the keyboard focus is, in words, and what a person sees of it. */
export interface FocusSeen {
  text: string;
  seen: "shown" | "faint" | "not shown" | "hidden" | "lost" | "unknown";
}

/**
 * Where the focus is, and whether a person can see it. The screen around the focused element is
 * taken with the focus and without it (taken off for a moment, without the page's listeners
 * hearing of it), and the two are compared pixel by pixel. Whatever shows the focus (an outline,
 * a shadow, a border, a background, a change of the box around it) changes pixels, and a ring in
 * the color of what is behind it does not. Comparing computed styles instead would miss a focus
 * shown by a pseudo-element or by a parent (:focus-within), and count an outline nobody can see.
 * It is shown when the pixels that change by a contrast of 2:1 or more add up to half a 1 px line
 * around the element at least: the browsers' own rings pass (WebKit's is 2.8:1 on white, plainly
 * seen, under the 3:1 of WCAG 2.4.13), and a background a shade darker does not.
 */
export async function focusSeen(page: any): Promise<FocusSeen> {
  const info = await page.evaluate(focusInfo);
  if (info.lost) return { text: "LOST: no element of the page has it", seen: "lost" };
  if (info.hidden) return { text: `on ${info.what}, but a person cannot see it: ${info.hidden}`, seen: "hidden" };
  const view = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  const margin = 8; // an outline is often drawn a few pixels out from the element
  const x = Math.max(0, Math.floor(info.box.x - margin));
  const y = Math.max(0, Math.floor(info.box.y - margin));
  const clip = { x, y, width: Math.min(view.width, Math.ceil(info.box.x + info.box.w + margin)) - x, height: Math.min(view.height, Math.ceil(info.box.y + info.box.h + margin)) - y };
  // Animations are stopped for both shots: a focus ring that fades in or out is taken at its end
  const shot = async (): Promise<Buffer> => page.screenshot({ clip, scale: "css", animations: "disabled", caret: "hide", timeout: 10000 });
  const focused = await shot();
  await page.evaluate(quietBlur);
  let unfocused: Buffer;
  try {
    unfocused = await shot();
  } finally {
    await page.evaluate(quietRefocus);
  }
  const a = pngPixels(focused);
  const b = pngPixels(unfocused);
  let changed = 0;
  let strong = 0;
  let most = 1;
  for (let i = 0; i < a.rgba.length; i += 4) {
    if (a.rgba[i] === b.rgba[i] && a.rgba[i + 1] === b.rgba[i + 1] && a.rgba[i + 2] === b.rgba[i + 2]) continue;
    changed++;
    const ratio = contrast(a.rgba, b.rgba, i);
    if (ratio >= 2) strong++;
    most = Math.max(most, ratio);
  }
  const halfLine = Math.round(info.box.w + info.box.h);
  const at = `${(Math.floor(most * 10) / 10).toFixed(1)}:1`;
  if (changed === 0) return { text: `${info.what}, NOT SHOWN: nothing around it changes with the focus`, seen: "not shown" };
  if (strong < halfLine) {
    return { text: `${info.what}, barely shown: ${changed} px around it change with the focus, by ${at} at most (a focus that is easy to see changes half a line around it by 2:1 or more)`, seen: "faint" };
  }
  return { text: `${info.what}, shown: ${strong} px around it change with the focus, by up to ${at}`, seen: "shown" };
}

/** The contrast between the colors of pixel i in two images (WCAG's relative luminance). */
function contrast(a: Uint8Array, b: Uint8Array, i: number): number {
  const lum = (p: Uint8Array): number => {
    const c = [p[i], p[i + 1], p[i + 2]].map((v) => {
      const s = (v as number) / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number);
  };
  const [hi, lo] = [lum(a), lum(b)].sort((m, n) => n - m) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The pixels of a PNG as Playwright writes it (8 bits per channel, RGB or RGBA, not interlaced), as RGBA. */
export function pngPixels(png: Buffer): { width: number; height: number; rgba: Uint8Array } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [depth, type, , , interlace] = [png[24], png[25], png[26], png[27], png[28]];
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) throw new Error("Unexpected PNG: only 8-bit RGB or RGBA, not interlaced");
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("ascii", at + 4, at + 8) === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const bpp = type === 6 ? 4 : 3;
  const stride = width * bpp;
  const out = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (stride + 1)];
    const line = new Uint8Array(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? (line[i - bpp] as number) : 0;
      const up = previous[i] as number;
      const corner = i >= bpp ? (previous[i - bpp] as number) : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      line[i] = ((line[i] as number) + add) & 255;
    }
    for (let px = 0; px < width; px++) {
      out.set([line[px * bpp] as number, line[px * bpp + 1] as number, line[px * bpp + 2] as number, bpp === 4 ? (line[px * bpp + 3] as number) : 255], (row * width + px) * 4);
    }
    previous = line;
  }
  return { width, height, rgba: out };
}

export class Recorder {
  pw: any;
  settings: Settings;
  browser: any;
  context: any;
  /** The tab the tester is in. The other tabs are in context.pages(), in the order they opened. */
  page: any;
  /** Tabs the tester was told about, so that a new tab is announced once. */
  known = new Set<any>();
  /** The number of the tester's tab at the last screen, to say which one the site closed. */
  shownTab = 1;
  events = new Map<string, [string, number]>();
  steps: Step[] = [];
  params = new Map<string, Param>();
  shot = 0;
  saved: string[] = [];
  origin: string;
  startPath: string;
  /** The element the current command used, for the run log. */
  used?: ElementInfo;
  /** The dialog the tester's tab shows: the page waits for its answer, and nothing else can be done there. */
  dialog?: OpenDialog;
  /** The action a dialog stopped: it goes on once the dialog is answered, and is recorded after the answer. */
  pending?: { action: Action; intent?: string; done: Promise<unknown> };
  /** What the last dialog the tester answered in this path said: the dialog check compares it. */
  lastDialog?: string;
  /** The index of the action step the current command recorded, if any: a dialog it opens afterwards is answered before it. */
  acted?: number;
  /** The last screenshot of the page and its title, shown behind a dialog (a page that waits for an answer gives no title). */
  lastShot?: string;
  lastTitle = "";
  /** Resolves when the tester's tab opens a dialog: whatever waits on the page waits for this too. */
  dialogOpened!: Promise<"dialog">;
  wakeOnDialog!: () => void;
  /** The values kept out of the trace and hidden on the screenshots, by variable name (the run log's own). */
  secrets = new Map<string, string>();
  /** The fields of this path typed from a secret: hidden on every screenshot after. */
  typed: any[] = [];
  /** The saved sign-in each path starts from, with --signed-in. */
  signIn?: SavedSignIn;

  constructor(pw: any, settings: Settings) {
    this.pw = pw;
    this.settings = settings;
    const url = new URL(settings.url);
    this.origin = url.origin;
    this.startPath = url.pathname + url.search;
    this.armDialogSignal();
  }

  armDialogSignal(): void {
    this.dialogOpened = new Promise((resolve) => (this.wakeOnDialog = () => resolve("dialog")));
  }

  /** Resolves when a dialog is open in the tester's tab: now, or when one opens. */
  dialogOpens(): Promise<"dialog"> {
    return this.dialog ? Promise.resolve("dialog") : this.dialogOpened;
  }

  /** What a page call gives, or undefined if a dialog opens first: the call then waits for the answer, and its result is dropped. */
  async unlessDialog<T>(work: Promise<T>): Promise<T | undefined> {
    work.catch(() => {});
    const first = await Promise.race([work.then((value) => ({ value })), this.dialogOpens()]);
    return first === "dialog" ? undefined : first.value;
  }

  /**
   * A dialog stops its page until it is answered, and Playwright answers it by itself only when no
   * one listens. In the tester's tab it waits for the tester ("enigma testers dialog"). In another tab it is
   * answered as Playwright does with no answer planned (Leave the page; Cancel, or OK for an alert),
   * and noted.
   */
  onDialog(page: any, dialog: any): void {
    const type = String(dialog.type());
    const text = String(dialog.message());
    const message = normalizeText(text);
    if (page !== this.page || this.dialog) {
      void (type === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(() => {});
      this.note(`another tab showed ${DIALOG_NAMES[type] ?? "a dialog"}${message ? ` that said "${message}"` : ""}: it was closed as a test does with no answer for it`);
      return;
    }
    this.dialog = { dialog, type, message, text, value: String(dialog.defaultValue() ?? ""), before: this.acted };
    this.wakeOnDialog();
    this.armDialogSignal();
  }

  async open(): Promise<void> {
    const device = this.settings.device === "desktop" ? "Desktop Chrome" : this.settings.device;
    const descriptor = this.pw.devices[device];
    if (!descriptor) throw new Error(`Unknown device "${device}": use a Playwright device name, such as "iPhone 15" or "Desktop Chrome"`);
    const { defaultBrowserType, ...options } = descriptor;
    this.browser ??= await this.pw[this.settings.browser ?? defaultBrowserType].launch({ headless: true });
    this.context = await this.browser.newContext({
      ...options,
      locale: this.settings.persona.locale ?? "en-US",
      colorScheme: this.settings.theme ?? "light",
      reducedMotion: this.settings.reduceMotion ? "reduce" : "no-preference",
      contrast: this.settings.increaseContrast ? "more" : "no-preference",
      // ENIGMA_TESTERS_VIDEO=1 films the tester's screen (for a demo); it changes nothing in the trace
      ...(process.env.ENIGMA_TESTERS_VIDEO === "1" ? { recordVideo: { dir: join(this.settings.outDir, "runs", this.settings.persona.id, "video"), size: options.viewport } } : {}),
      ...(this.signIn ? { storageState: this.signIn.state } : {}),
    });
    this.page = await this.context.newPage();
    this.watch(this.page);
    this.context.on("page", (page: any) => page !== this.page && this.watch(page));
    this.known = new Set([this.page]);
    this.shownTab = 1;
    // Signed in from a saved state: the trace starts with the steps that signed in, for the test
    this.steps = structuredClone(this.signIn?.steps ?? []);
    this.params = new Map(this.signIn?.params.map((p) => [p.name, p]));
    this.dialog = undefined;
    this.pending = undefined;
    this.lastDialog = undefined;
    this.lastShot = undefined;
    this.lastTitle = "";
    this.typed = [];
    await this.run({ kind: "goto", path: this.startPath }, this.signIn ? "Open the site, signed in" : "Open the site");
  }

  /** The steps of this path after the one that opened the site (the steps of a saved sign-in are not its own). */
  ownSteps(): number {
    return this.steps.length - (this.signIn?.steps.length ?? 0) - 1;
  }

  /** Each step was checked when recorded; a secret typed later can still be in an earlier one. */
  checkSteps(): void {
    for (const step of this.steps) {
      const name = secretIn(this.secrets, { action: step.action, intent: step.intent, checkpoints: step.checkpoints });
      if (name) throw new Error(`Step ${step.id} holds the value of ${name}, typed as a secret after it: this path cannot be saved. Record it again`);
    }
  }

  /**
   * Saves this browser's sign-in for the next `enigma testers start --signed-in`: its state, and the steps of
   * this path, which signed in. The file holds credentials: only its owner can read it, and git
   * ignores its folder.
   */
  async saveSignIn(): Promise<string> {
    if (this.ownSteps() < 1) throw new Error("Sign in first: this path has no step after opening the site");
    this.checkSteps();
    const state = await this.context.storageState({ indexedDB: true });
    if (!state.cookies.length && !state.origins.length) throw new Error("This browser holds no cookie and no stored data for any site: sign in first");
    const dir = join(this.settings.outDir, "signin");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, ".gitignore"), "# Saved sign-ins hold credentials (cookies, tokens): never commit them\n*\n");
    const saved: SavedSignIn = { origin: this.origin, savedAt: new Date().toISOString(), steps: this.steps, params: [...this.params.values()], state };
    const file = join(dir, `${this.settings.persona.id}.json`);
    rmSync(file, { force: true }); // a new file gets the rights below; an older one would keep its own
    writeFileSync(file, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
    return file;
  }

  watch(page: any): void {
    page.on("pageerror", (e: Error) => this.note(`page error: ${e.message}`));
    page.on("console", (m: any) => m.type() === "error" && this.note(`console error: ${m.text()}`));
    page.on("response", (r: any) => r.status() >= 400 && this.note(`HTTP ${r.status()} ${r.url()}`));
    page.on("requestfailed", (r: any) => !/abort|cancel/i.test(r.failure()?.errorText ?? "") && this.note(`request failed: ${r.url()}`));
    page.on("dialog", (dialog: any) => this.onDialog(page, dialog));
  }

  /** Tab n (from 1, in the order the tabs opened), waiting a few seconds for the site to open it, as the test does. */
  async tab(n: number): Promise<any> {
    for (let waited = 0; this.context.pages().length < n && waited < 5000; waited += 100) await new Promise((r) => setTimeout(r, 100));
    const page = this.context.pages()[n - 1];
    if (!page) throw new Error(`There is no tab ${n}: ${this.context.pages().length} tab(s) are open. Run "enigma testers look" to see them`);
    return page;
  }

  /** Tells the tester, once, about each tab the site opened: they stay where they are until "enigma testers tab N". */
  announceTabs(): void {
    this.context.pages().forEach((page: any, i: number) => {
      if (this.known.has(page)) return;
      this.known.add(page);
      const url = new URL(page.url());
      this.note(`the site opened tab ${i + 1} (${url.origin === this.origin ? url.pathname + url.search : url.href}): "enigma testers tab ${i + 1}" goes to it`);
    });
  }

  /**
   * When the site closes the tab the tester is in (a popup that closes itself once sent), the
   * path goes on in tab 1, as after "enigma testers close". This is recorded as a step, so that the
   * compiled test goes back to tab 1 too.
   */
  async followClosedTab(): Promise<void> {
    if (!this.page.isClosed()) return;
    if (!this.context.pages().length) throw new Error('The site closed its last tab: save the path with "enigma testers save", or start again with "enigma testers start"');
    const closed = this.shownTab;
    await this.run({ kind: "switchTab", tab: 1, closed: true }, `The site closed tab ${closed}: back to tab 1`);
    this.note(`the site closed tab ${closed}, the one you were in: you are back in tab 1 (recorded as a step)`);
  }

  /** What went wrong since the last screen; the same message with other numbers is counted once. */
  note(text: string): void {
    const key = text.replace(/\d+/g, "#");
    const seen = this.events.get(key);
    if (seen) seen[1] += 1;
    else if (this.events.size < 40) this.events.set(key, [text.slice(0, 300), 0]);
  }

  /** Where a locator looks: the tab, or inside the iframes a target is in, from the outermost. */
  scope(frames: FrameRef[] = []): any {
    let scope = this.page;
    for (const f of frames) scope = f.nth === undefined ? scope.frameLocator(frameSelector(f)) : scope.locator(frameSelector(f)).nth(f.nth).contentFrame();
    return scope;
  }

  locatorFor(target: Target, values: Map<string, string> = new Map()): any {
    const t = (value: Text): string => (typeof value === "string" ? value : (values.get(value.param) ?? ""));
    const scope = this.scope(target.frame);
    let loc: any;
    if ("testId" in target) loc = scope.getByTestId(target.testId);
    else if ("role" in target) loc = target.name === undefined ? scope.getByRole(target.role) : scope.getByRole(target.role, { name: t(target.name), exact: true });
    else if ("label" in target) loc = scope.getByLabel(t(target.label), { exact: true });
    else if ("placeholder" in target) loc = scope.getByPlaceholder(t(target.placeholder), { exact: true });
    else loc = scope.getByText(t(target.text), { exact: true });
    return target.nth === undefined ? loc : loc.nth(target.nth);
  }

  /**
   * How a test finds the iframes element n is in, from the outermost: by title, by name, or by
   * position, each checked on the live page to find exactly that iframe, as for an element.
   */
  async framesFor(n: number, info: ElementInfo): Promise<FrameRef[]> {
    const refs: FrameRef[] = [];
    for (const [depth, f] of info.frames.entries()) {
      const iframe = await this.page.evaluateHandle(frameOf, [n, depth]);
      const ways: FrameRef[] = [];
      if (f.title) ways.push({ title: f.title });
      if (f.name) ways.push({ name: f.name });
      let ref: FrameRef | undefined;
      for (const way of [...ways, undefined]) {
        const loc = this.scope(refs).locator(way ? frameSelector(way) : "iframe");
        const index: number = await loc.evaluateAll((els: unknown[], el: unknown) => els.indexOf(el), iframe);
        if (index < 0) continue;
        if (way && (await loc.count()) === 1) {
          ref = way;
          break;
        }
        ref ??= { ...way, nth: index } as FrameRef;
      }
      if (!ref) throw new Error(`Element ${n} is in an iframe a test cannot find: report it`);
      refs.push(ref);
    }
    return refs;
  }

  /**
   * The most readable locator that finds exactly element n, checked on the live page. A field
   * whose only name is its placeholder is found by its placeholder, as a person sees it; for a
   * check (`forCheck`), by its role and name first, which still finds it once a label is added.
   */
  async targetFor(n: number, forCheck = false): Promise<{ target: Target; info: ElementInfo }> {
    const info = (await this.page.evaluate(listElementInfo, n)) as ElementInfo | null;
    const handle = await this.page.evaluateHandle(elementNumber, n);
    if (!info || !(await handle.evaluate((el: unknown) => el !== null))) {
      throw new Error(`There is no element ${n} on the screen any more: run "enigma testers look" and use a number from the new list`);
    }
    this.used = info;
    // An element of an iframe is found through its iframes first: the frame goes last in the target
    const frame = info.frames.length ? { frame: await this.framesFor(n, info) } : {};
    const candidates: Target[] = [];
    if (info.testId) candidates.push({ testId: info.testId });
    if (info.placeholderOnly && !forCheck) candidates.push({ placeholder: info.placeholder }); // its name is only the placeholder
    if (info.role && info.name) candidates.push({ role: info.role, name: info.name });
    if (info.label) candidates.push({ label: info.label });
    if (info.placeholder) candidates.push({ placeholder: info.placeholder });
    if (info.text && info.text.length <= 80) candidates.push({ text: info.text });
    if (info.role) candidates.push({ role: info.role });
    let fallback: Target | undefined;
    let shows: string | undefined;
    for (const candidate of candidates) {
      // A test that finds it by a secret's value would write the value
      const secret = secretIn(this.secrets, candidate);
      if (secret) {
        shows ??= secret;
        continue;
      }
      const loc = this.locatorFor({ ...candidate, ...frame });
      const index: number = await loc.evaluateAll((els: unknown[], el: unknown) => els.indexOf(el), handle);
      if (index < 0) continue;
      const count: number = await loc.count();
      if (count === 1) return { target: { ...candidate, ...frame }, info };
      fallback ??= { ...candidate, nth: index, ...frame };
    }
    if (fallback) return { target: fallback, info };
    if (shows) throw new Error(`Element ${n} shows the value of ${shows}: a test cannot find it by that without writing the value. Use another element`);
    throw new Error(`Element ${n} has no name, label, text or role a test could find it by: report it (an unnamed control is an accessibility bug too)`);
  }

  /**
   * What a person clicks for element n: n itself, or, for a checkbox or a radio its label is drawn
   * over, the part of the label on top of it, found by its text. Playwright refuses to click an
   * input under another element ("... intercepts pointer events"), and a person clicks the label.
   * check() and uncheck() through the label still read and change the input it labels.
   */
  async clickTarget(n: number): Promise<Target> {
    const { target, info } = await this.targetFor(n);
    if (!info.covered) return target;
    const cover = await this.page.evaluateHandle((n: number) => ((window as any).__enigmaTesterCover ?? [])[n - 1] ?? null, n);
    const texts: string[] = await cover.evaluate((el: HTMLElement | null) =>
      el ? [el.innerText, el.closest("label")?.innerText ?? ""].map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => t && t.length <= 80) : [],
    );
    const frame = target.frame ? { frame: target.frame } : {};
    for (const text of new Set(texts)) {
      const loc = this.locatorFor({ text, ...frame });
      const index: number = await loc.evaluateAll((els: Element[], cover: Element) => els.findIndex((e) => e === cover || e.contains(cover) || cover.contains(e)), cover);
      if (index < 0) continue;
      return (await loc.count()) === 1 ? { text, ...frame } : { text, nth: index, ...frame };
    }
    return target; // a label with no text a test can find: the input, as before
  }

  /** The iframes of the last screen that have listed elements, each as a test finds it. */
  async framesOnScreen(): Promise<FrameRef[][]> {
    const all = (await this.page.evaluate(() => (window as any).__enigmaTesterInfo ?? [])) as ElementInfo[];
    const seen = new Set<string>();
    const out: FrameRef[][] = [];
    for (const info of all) {
      const key = JSON.stringify(info.frames);
      if (!info.frames.length || seen.has(key)) continue;
      seen.add(key);
      out.push(await this.framesFor(info.n, info));
    }
    return out;
  }

  /**
   * A text a check names: in the tab, or, when the tab itself does not have it, in the first
   * iframe of the screen that does. A text found nowhere is looked for in the tab.
   *
   * A text that is on the page several times (a heading, and its link in the sidebar) is checked
   * on one of them, the same in the recorder and in the test (`nth`): for "visible", the first one
   * on the tester's last screen, else the first visible one. `note` says which.
   */
  async textTarget(text: string, visible: boolean): Promise<{ target: Target; note?: string }> {
    let target: Target = { text };
    for (const frame of [undefined, ...(await this.framesOnScreen())]) {
      if ((await this.scope(frame).getByText(text, { exact: true }).count()) === 0) continue;
      target = frame ? { text, frame } : { text };
      break;
    }
    const loc = this.locatorFor(target);
    const count: number = await loc.count();
    if (!visible || count < 2) return { target };
    // The elements of the last screen are in the tab's window, also those of its iframes
    let nth: number = await loc.evaluateAll((els: Element[]) => {
      const listed: Element[] = ((window.top ?? window) as any).__enigmaTester ?? [];
      return els.findIndex((e) => listed.some((l) => l === e || l.contains(e) || e.contains(l)));
    });
    let where = "the one on your screen";
    if (nth < 0) {
      nth = 0;
      where = "the first one, as none is visible";
      for (let i = 0; i < Math.min(count, 20); i++) {
        if (!(await loc.nth(i).isVisible())) continue;
        nth = i;
        where = "the first visible one";
        break;
      }
    }
    return { target: { ...target, nth }, note: `"${text}" is on the page ${count} times: the check is on match ${nth + 1}, ${where}. To check another one, give its number from the list` };
  }

  /** While filming, rings the element about to be used, so a viewer can follow. */
  async showTarget(action: Action): Promise<void> {
    if (process.env.ENIGMA_TESTERS_VIDEO !== "1" || !("target" in action) || !action.target) return;
    await this.locatorFor(action.target)
      .evaluate((el: HTMLElement) => {
        el.style.outline = "4px solid #22c55e";
        el.style.outlineOffset = "2px";
        setTimeout(() => (el.style.outline = ""), 900);
      })
      .catch(() => {});
    await this.page.waitForTimeout(700);
  }

  async perform(action: Action, values: Map<string, string>): Promise<void> {
    const timeout = { timeout: 10000 };
    await this.showTarget(action);
    switch (action.kind) {
      case "goto":
        await this.page.goto(this.origin + action.path, { waitUntil: "domcontentloaded", timeout: 30000 });
        return;
      case "click":
        await this.locatorFor(action.target).click(timeout);
        return;
      case "hover":
        await this.locatorFor(action.target).hover(timeout);
        return;
      case "fill":
        await this.locatorFor(action.target).fill(typeof action.text === "string" ? action.text : (values.get(action.text.param) ?? ""), timeout);
        return;
      case "select":
        await this.locatorFor(action.target).selectOption({ label: typeof action.option === "string" ? action.option : (values.get(action.option.param) ?? "") }, timeout);
        return;
      case "check":
        await this.locatorFor(action.target).check(timeout);
        return;
      case "uncheck":
        await this.locatorFor(action.target).uncheck(timeout);
        return;
      case "upload":
        // On a label, Playwright gives the files to the field it labels (often a hidden one)
        await this.locatorFor(action.target).setInputFiles(action.files.map((file) => join(this.fixturesDir(), file)), timeout);
        return;
      case "drag":
        // Mouse down, moves, mouse up: what HTML drag and drop and pointer-based lists both listen to
        await this.locatorFor(action.target).dragTo(this.locatorFor(action.to), timeout);
        return;
      case "press":
        await this.page.keyboard.press(action.key);
        return;
      case "scroll":
        if (action.target) await this.locatorFor(action.target).evaluate(scrollArea, action.direction, timeout);
        else if (action.direction === "up" || action.direction === "down") await this.page.evaluate((up: boolean) => window.scrollBy(0, (up ? -1 : 1) * Math.round(window.innerHeight * 0.6)), action.direction === "up");
        else await this.page.evaluate((left: boolean) => window.scrollBy((left ? -1 : 1) * Math.round(window.innerWidth * 0.6), 0), action.direction === "left");
        return;
      case "back":
        await this.page.goBack({ timeout: 15000 });
        return;
      case "switchTab":
        this.page = await this.tab(action.tab);
        await this.page.bringToFront();
        return;
      case "closeTab":
        if (this.context.pages().length < 2) throw new Error('This is the only tab: closing it would end the path. Save the path with "enigma testers save" instead');
        await this.page.close();
        this.page = await this.tab(1);
        await this.page.bringToFront();
        return;
    }
  }

  /** Where the files a tester may upload are: next to the traces and tests folders, as the test expects. */
  fixturesDir(): string {
    return join(this.settings.outDir, "fixtures");
  }

  /**
   * The files a tester names for an upload, checked: each is a file of the fixtures folder,
   * named by its path in it, and stays in it (no link to a file elsewhere).
   */
  fixtures(names: unknown[]): string[] {
    const dir = this.fixturesDir();
    if (!names.length) throw new Error(`Name the files to upload, from ${dir}: enigma testers upload N <file> [<file> ...]`);
    return names.map((name) => {
      const file = fixtureFile(name, "enigma testers upload");
      const full = join(dir, file);
      if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`There is no file "${file}" in ${dir}: put a made-up file there (never a real document), then upload it`);
      if (!realpathSync(full).startsWith(realpathSync(dir) + sep)) throw new Error(`"${file}" is a link to a file outside ${dir}: copy the file into the folder instead`);
      return file;
    });
  }

  async settle(): Promise<void> {
    // The tab may be gone: a popup can close itself after a click. A dialog stops the page loading until it is answered
    if (!this.page.isClosed()) await this.unlessDialog(this.page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {}));
    await new Promise((r) => setTimeout(r, 400));
  }

  /** Refuses what would write a secret's value in the trace: a text to type or to check, an address, a reason. */
  noSecret(value: unknown): void {
    const name = secretIn(this.secrets, value);
    if (name) throw new Error(`This would write the value of ${name} in the trace. Type a secret with --account or --secret only, and check a text that does not show it`);
  }

  /**
   * Runs one action on the page and records it as a step. A failed action is not recorded.
   * An action that opens a dialog does not end while the dialog waits: it is kept as pending, and
   * recorded once the tester answers ("enigma testers dialog"), after the answer.
   */
  async run(action: Action, intent?: string, values: Map<string, string> = new Map()): Promise<void> {
    this.noSecret({ action, intent });
    const done = this.perform(action, values);
    if ((await this.unlessDialog(done.then(() => true))) === undefined) {
      this.pending = { action, intent, done };
      return;
    }
    if (action.kind === "fill" && isParamRef(action.text) && this.params.get(action.text.param)?.secret) this.typed.push(this.locatorFor(action.target, values));
    this.record(action, intent); // before settling: a dialog that opens meanwhile is answered before this action
    await this.settle();
  }

  /** Adds an action that ended as a step. */
  record(action: Action, intent?: string): void {
    const step: Step = { id: `s${this.steps.length + 1}`, action, checkpoints: [] };
    if (intent) step.intent = intent;
    this.steps.push(step);
    // A dialog that opens from now on in this command was opened by this action, so its answer
    // goes before it. Not after a tab change: the answer is planned in the tab the dialog opens in
    if (action.kind !== "switchTab" && action.kind !== "closeTab") this.acted = this.steps.length - 1;
  }

  /**
   * Answers the dialog the tester's tab shows, as a person does: OK or Leave ("accept"), Cancel or
   * Stay ("dismiss"), after typing a text in a prompt. The answer is recorded as a step before the
   * action that opened the dialog, since a test must plan it before that action; the action is
   * recorded after it, once it ends.
   */
  async answer(answer: "accept" | "dismiss", text: Text | undefined, intent: string | undefined, values: Map<string, string>): Promise<Record<string, unknown>> {
    const open = this.dialog;
    if (!open) throw new Error('No dialog is open in this tab: run "enigma testers look" to see the page');
    const name = DIALOG_NAMES[open.type] ?? "a dialog";
    if (open.type === "alert" && answer === "dismiss") throw new Error('An alert has only OK: answer it with "enigma testers dialog accept"');
    if (text !== undefined && (open.type !== "prompt" || answer === "dismiss")) throw new Error(`Only a prompt takes a text, with OK. This is ${name}: answer it with "enigma testers dialog ${answer}" alone`);
    // OK on a prompt sends what its field holds: the test types it too, as engines differ when nothing is typed
    const typed = open.type === "prompt" && answer === "accept" ? (text ?? open.value) : undefined;
    const value = typed === undefined ? undefined : typeof typed === "string" ? typed : (values.get(typed.param) ?? "");
    const pending = this.pending;
    this.dialog = undefined;
    await (answer === "accept" ? open.dialog.accept(value) : open.dialog.dismiss()).catch(() => {});
    const answered = { type: open.type, message: open.message, answer, ...(value === undefined || (typed !== undefined && typeof typed !== "string") ? {} : { text: value }) };
    if (open.type === "beforeunload" && answer === "dismiss" && (pending?.action.kind === "goto" || pending?.action.kind === "back")) {
      // Staying on the page cancels the move: nothing happened, and a test cannot replay a move that fails
      this.pending = undefined;
      this.note(`you stayed on the page: the ${pending.action.kind === "goto" ? "goto" : "back"} and this answer are not recorded`);
      return answered;
    }
    const step: Step = { id: "", action: typed === undefined ? { kind: "dialog", answer } : { kind: "dialog", answer, text: typed }, checkpoints: [] };
    if (intent) step.intent = intent;
    if (open.screen) step.evidence = { screen: open.screen, dialog: { type: open.type, message: open.message } };
    this.steps.splice(Math.min(open.before ?? this.steps.length, this.steps.length), 0, step);
    this.steps.forEach((s, i) => (s.id = `s${i + 1}`));
    this.lastDialog = open.message;
    if (pending) {
      // The action goes on once its dialog is answered, unless it opens another one
      const late = new Promise((r) => setTimeout(() => r("late"), 10000));
      if ((await Promise.race([pending.done.then(() => "done", () => "done"), this.dialogOpens(), late])) === "dialog") return { ...answered, step: step.id };
      this.pending = undefined;
      this.record(pending.action, pending.intent);
      await this.settle();
    }
    return { ...answered, step: step.id };
  }

  /** Whether the page itself can still scroll that way. */
  async pageScrolls(direction: Direction): Promise<boolean> {
    return this.page.evaluate((direction: Direction) => {
      const doc = document.scrollingElement || document.documentElement;
      const vertical = direction === "up" || direction === "down";
      const at = vertical ? doc.scrollTop : doc.scrollLeft;
      const room = vertical ? doc.scrollHeight - innerHeight : doc.scrollWidth - innerWidth;
      return direction === "down" || direction === "right" ? at < room - 1 : at > 0;
    }, direction);
  }

  /** The boxes of the last screen that scroll inside the page, the largest first, with the listed elements in each. */
  async areas(direction: Direction): Promise<{ n: number; ns: number[]; scroll: number; max: number }[]> {
    const areas = (await this.page.evaluate(() => (window as any).__enigmaTesterAreas ?? [])) as { n: number; ns: number[]; axis: string; scroll: number; max: number }[];
    return areas.filter((a) => a.axis === (direction === "up" || direction === "down" ? "y" : "x"));
  }

  /** The largest box of the last screen that can still scroll that way. */
  async largestArea(direction: Direction): Promise<{ n: number } | undefined> {
    const forward = direction === "down" || direction === "right";
    return (await this.areas(direction)).find((a) => (forward ? a.scroll < a.max - 1 : a.scroll > 0));
  }

  /**
   * The target of a scroll of the box element n is in: n itself or, when a test cannot find n (a
   * text drawn in capitals, a control with no name), another listed element of the same box.
   */
  async boxTarget(n: number, direction: Direction): Promise<Target> {
    const box = (await this.areas(direction)).find((a) => a.ns.includes(n));
    let error: unknown;
    for (const m of [n, ...(box?.ns ?? []).filter((m) => m !== n)]) {
      try {
        return (await this.targetFor(m)).target;
      } catch (e) {
        error ??= e;
      }
    }
    throw error;
  }

  /** Runs a check now. Returns whether it holds. */
  async holds(check: Check): Promise<boolean> {
    try {
      switch (check.kind) {
        case "visible":
          return await this.locatorFor(check.target).isVisible();
        case "notVisible":
          return (await this.locatorFor(check.target).filter({ visible: true }).count()) === 0;
        case "url": {
          const url = new URL(this.page.url());
          return url.pathname + url.search + url.hash === check.path || (!check.path.includes("#") && url.pathname + url.search === check.path);
        }
        case "title": // compared as Playwright's toHaveTitle does
          return typeof check.text === "string" && normalizeText(await this.page.title()) === normalizeText(check.text);
        case "dialog":
          return typeof check.message === "string" && this.lastDialog === normalizeText(check.message);
        case "focused":
          // As Playwright's toBeFocused: the element is the focused one of its document or shadow root
          return await this.locatorFor(check.target).evaluate((el: Element) => (el.getRootNode() as Document | ShadowRoot).activeElement === el);
        default:
          // A measured check: measure() decides it, and shows what it found
          return (await this.measure(check)).problems.length === 0;
      }
    } catch {
      return false;
    }
  }

  /**
   * Measures an accessibility check on the page now (a11y.ts), the way its compiled test will:
   * zoom in a viewport half the size, motion with reduced motion asked for. Then rings what it
   * measured on a screenshot, taken in that state, and puts the page back as it was.
   */
  async measure(check: MeasuredCheck): Promise<Measured> {
    const size = this.page.viewportSize();
    const reduce = check.kind === "reducedMotion" && !this.settings.reduceMotion;
    if (check.kind === "zoom") {
      if (!size) throw new Error("This browser has no viewport size to zoom");
      await this.page.setViewportSize({ width: Math.round(size.width / 2), height: Math.round(size.height / 2) });
    }
    if (reduce) await this.page.emulateMedia({ reducedMotion: "reduce" });
    try {
      let element: any = null;
      let result: Measure;
      if (check.kind === "zoom") {
        result = await this.page.evaluate(zoomLayout);
        result.measured = `at 200% zoom, the ${size.width} x ${size.height} px screen laid out as ${result.measured}`;
      } else {
        const target = check.target;
        element = await (target ? this.locatorFor(target) : this.page.locator("html")).elementHandle({ timeout: 5000 });
        if (check.kind === "reducedMotion") result = await element.evaluate(motion, !target);
        else result = await element.evaluate({ targetSize, accessibleName, textContrast }[check.kind]);
      }
      const color = result.unmeasured ? RING.unmeasured : result.problems.length ? RING.fails : RING.holds;
      const offset = element ? await element.evaluate(frameOffset) : { x: 0, y: 0 };
      const boxes = result.boxes.slice(0, 40).map((b) => ({ ...b, x: b.x + offset.x, y: b.y + offset.y }));
      return { ...result, screenshot: await this.ringed(boxes, color) };
    } finally {
      if (check.kind === "zoom" && size) await this.page.setViewportSize(size);
      if (reduce) await this.page.emulateMedia({ reducedMotion: "no-preference" });
    }
  }

  /** A screenshot with boxes ringed, numbered after the others. The ring is gone before the next one. */
  async ringed(boxes: Measure["boxes"], color: string): Promise<string> {
    const dir = join(this.settings.outDir, "runs", this.settings.persona.id);
    mkdirSync(dir, { recursive: true });
    this.shot += 1;
    const file = join(dir, `${String(this.shot).padStart(3, "0")}.png`);
    await this.page.evaluate(ring, [boxes, color]);
    try {
      await this.page.screenshot({ path: file, scale: "css", timeout: 30000, mask: await this.masks([]) });
    } finally {
      await this.page.evaluate(unring);
    }
    return file;
  }

  /**
   * Adds a check to the last step: `held` must be true now, a bug (`failed`) must be false now.
   * A measured check gives what it measured instead of being run again.
   */
  async expect(check: Check, observed: "held" | "failed", measured?: Measure): Promise<Oracle> {
    this.noSecret(check);
    const ok = measured ? measured.problems.length === 0 : await this.holds(check);
    if (check.kind === "dialog" && observed === "held" && !ok) {
      throw new Error(this.lastDialog === undefined ? 'No dialog has been answered in this path: "expect dialog" checks what the last one said, once answered' : `This check is false: the last dialog said "${this.lastDialog}"`);
    }
    if (observed === "held" && !ok) throw new Error('This check is false on the page now. If it should be true, it is a bug: record it with "enigma testers bug" instead');
    if (observed === "failed" && ok) throw new Error('This check is true on the page now, so it is not a bug: record it with "enigma testers expect" instead');
    const step = this.steps[this.steps.length - 1] as Step;
    const oracle: Oracle = { id: `${step.id}-${check.kind}-${step.checkpoints.length + 1}`, check };
    if (observed === "failed") oracle.observed = "failed";
    step.checkpoints.push(oracle);
    return oracle;
  }

  /**
   * Runs axe-core (the file `enigma testers setup --axe` installed) on the page, or in element n of the list,
   * and names each element it reports by its number in the list. The page itself is not changed,
   * but for the axe object axe-core leaves on its window. Iframes are left out: axe-core would
   * need to be in each of them.
   */
  async axe(file: string, n: number): Promise<{ version: string; scope: string; rules: AxeRule[] }> {
    if (n && !(await this.page.evaluate(listElementInfo, n))) throw new Error(`There is no element ${n} on the screen any more: run "enigma testers look" and use a number from the new list`);
    await this.page.evaluate(readFileSync(file, "utf8"));
    return this.page.evaluate(async (n: number) => {
      const w = window as any;
      if (!w.axe) throw new Error("axe-core did not load on this page");
      const kept: Element[] = w.__enigmaTester ?? [];
      const info: { n: number; kind: string; role: string; name: string }[] = w.__enigmaTesterInfo ?? [];
      const listed = (i: number): string => {
        const e = info[i];
        return e ? `[${e.n}] ${e.kind === "text" ? "text" : e.role} "${e.name}"` : "";
      };
      const result = await w.axe.run(n ? kept[n - 1] : document, { resultTypes: ["violations"], iframes: false });
      const rules = (result.violations as any[]).map((v) => ({
        id: String(v.id),
        impact: String(v.impact ?? "minor"),
        help: String(v.help),
        url: String(v.helpUrl),
        elements: (v.nodes as any[]).map((node) => {
          const selector = Array.isArray(node.target) && typeof node.target[0] === "string" ? node.target[0] : "";
          const i = selector ? kept.indexOf(document.querySelector(selector) as Element) : -1;
          return i >= 0 ? { n: i + 1, what: listed(i) } : { n: 0, what: String(node.html).replace(/\s+/g, " ").slice(0, 80) };
        }),
      }));
      return { version: String(w.axe.version), scope: n ? `in ${listed(n - 1)}` : "on the whole page", rules };
    }, n);
  }

  /** The screen after a command; after a key (withFocus), where the focus is and whether it shows. */
  async screen(withFocus = false): Promise<Record<string, unknown>> {
    await this.settle();
    await this.followClosedTab();
    this.announceTabs();
    if (this.dialog) return this.dialogScreen();
    // A dialog can open while the page is read: the page then waits for it, and the dialog is shown instead
    const state = (await this.unlessDialog(this.page.evaluate(listElements))) as Record<string, unknown> | undefined;
    const mask = state ? await this.masks(state.elements as ElementInfo[]) : [];
    const picture = state ? ((await this.unlessDialog(this.page.screenshot({ scale: "css", timeout: 30000, mask }))) as Buffer | undefined) : undefined;
    if (!state || !picture) return this.dialogScreen();
    for (const e of state.elements as ElementInfo[]) if (FORMATS[e.type] && e.type !== "number") (e as ElementInfo & { takes: string }).takes = takes(e);
    const file = this.nextShot();
    writeFileSync(file, picture);
    this.lastShot = file;
    this.lastTitle = await titleOf(this.page);
    const step = this.steps[this.steps.length - 1];
    if (step && step.action.kind !== "dialog") step.evidence = { screen: file.split(sep).slice(-3).join("/") };
    // The size of the screenshot: the persona's screen, whatever the page does to innerWidth
    const { width: w, height: h } = this.page.viewportSize();
    // After the screenshot, which shows the focus as the key left it
    const focus = withFocus ? await focusSeen(this.page).catch((e: Error): FocusSeen => ({ text: `could not be measured: ${e.message.split("\n")[0]}`, seen: "unknown" })) : undefined;
    return { ...state, w, h, screenshot: file, url: this.page.url(), title: this.lastTitle, steps: this.steps.length, ...(await this.around()), ...(focus ? { focus } : {}) };
  }

  /** The file of the next screenshot. */
  nextShot(): string {
    const dir = join(this.settings.outDir, "runs", this.settings.persona.id);
    mkdirSync(dir, { recursive: true });
    this.shot += 1;
    return join(dir, `${String(this.shot).padStart(3, "0")}.png`);
  }

  /** What a screen tells besides the page: what went wrong since the last one, and the tabs. */
  async around(): Promise<Record<string, unknown>> {
    const events = [...this.events.values()].map(([t, more]) => (more ? `${t} (and ${more} more like it)` : t));
    this.events.clear();
    const pages: any[] = this.context.pages();
    this.shownTab = pages.indexOf(this.page) + 1;
    const tabs = await Promise.all(pages.map(async (page, i) => ({ n: i + 1, url: page.url(), title: await titleOf(page) })));
    return { events, tab: this.shownTab, tabs };
  }

  /**
   * The screen while a dialog waits for its answer. The page can be neither read nor pictured (it
   * waits too), so the dialog is drawn over the last picture of the page, in a blank page of the
   * same browser, and nothing on the page is listed.
   */
  async dialogScreen(): Promise<Record<string, unknown>> {
    const open = this.dialog as OpenDialog;
    const file = this.nextShot();
    const viewport = this.page.viewportSize() ?? { width: 1280, height: 720 };
    const scratch = await this.browser.newContext({ viewport, deviceScaleFactor: 1 });
    try {
      const page = await scratch.newPage();
      const behind = this.lastShot && existsSync(this.lastShot) ? `data:image/png;base64,${readFileSync(this.lastShot).toString("base64")}` : "";
      await page.evaluate(drawDialog, { behind, host: new URL(this.page.url()).host, type: open.type, message: open.text, value: open.value });
      await page.screenshot({ path: file });
    } finally {
      await scratch.close().catch(() => {});
    }
    open.screen = file.split(sep).slice(-3).join("/");
    const dialog = { type: open.type, message: open.message, ...(open.type === "prompt" ? { value: open.value } : {}) };
    return { dialog, screenshot: file, w: viewport.width, h: viewport.height, url: this.page.url(), title: (await titleOf(this.page)) || this.lastTitle, steps: this.steps.length, ...(await this.around()) };
  }

  /**
   * What hides the secrets on a screenshot: Playwright draws a box over each element of `mask`.
   * The fields of this path typed from a secret, every element whose text holds a secret's value
   * (Playwright's own text search: in any case, also split by tags), and every field on the screen
   * whose value holds one (filled by the site). A value drawn in a picture or a canvas is not found.
   */
  async masks(elements: ElementInfo[]): Promise<any[]> {
    if (!this.secrets.size) return [];
    const values = [...this.secrets.values()].map((v) => v.toLowerCase());
    // A field typed in another tab is not on this screenshot (and that tab may be closed)
    const masks = [...this.typed.filter((field) => field.page() === this.page), ...values.map((v) => this.page.getByText(v))];
    const used = this.used; // targetFor notes the element for the run log: not this one
    for (const e of elements) {
      if (e.kind !== "field" || !values.some((v) => e.value.toLowerCase().includes(v))) continue;
      masks.push(await this.targetFor(e.n).then(({ target }) => this.locatorFor(target), () => this.page.locator("input, textarea")));
    }
    this.used = used;
    return masks;
  }

  /** Writes the path recorded so far as a trace, then starts a fresh path from the start page. */
  async save(name: string, now = new Date()): Promise<string> {
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new Error("A path name is lowercase letters, digits and dashes, such as add-to-cart");
    if (this.ownSteps() < 1) throw new Error("Nothing to save yet: this path has no step after opening the site");
    this.checkSteps();
    const context: Record<string, unknown> = { device: this.settings.device === "desktop" ? "Desktop Chrome" : this.settings.device };
    if (this.settings.browser) context.browser = this.settings.browser; // only when set: other traces stay as they were
    if (this.settings.theme) context.theme = this.settings.theme;
    if (this.settings.reduceMotion) context.reduceMotion = true;
    if (this.settings.increaseContrast) context.increaseContrast = true;
    const trace: Trace = {
      schema: TRACE_SCHEMA,
      id: `${this.settings.persona.id}-${name}`,
      adapter: { id: ADAPTER_ID, version: "0.1.0" },
      persona: { ...this.settings.persona, context },
      params: [...this.params.values()],
      invariants: [],
      steps: this.steps,
      evidence: { origin: this.origin },
      provenance: { exploredAt: now.toISOString(), agent: "enigma testers" },
    };
    const dir = join(this.settings.outDir, "traces");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${trace.id}.trace.json`);
    writeFileSync(file, JSON.stringify(trace, null, 2) + "\n");
    this.saved.push(file);
    await this.context.close();
    await this.open();
    return file;
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {}); // writes the video, if one is filmed
    await this.browser?.close();
  }
}

/** The title of a tab, or "" if it does not answer within 2 s. */
async function titleOf(page: any): Promise<string> {
  const late = new Promise<string>((r) => setTimeout(() => r(""), 2000).unref());
  return Promise.race([page.title().catch(() => ""), late]);
}

/** The details of element n, as the last listElements kept them (runs in the page). */
function listElementInfo(n: number): unknown {
  const all = (window as any).__enigmaTesterInfo as unknown[] | undefined;
  return all ? (all[n - 1] ?? null) : null;
}

/** One request: the command name and its arguments, as `enigma testers` sends them. */
export interface Command {
  do: string;
  args: Record<string, any>;
}

export async function handle(rec: Recorder, cmd: Command): Promise<Record<string, unknown>> {
  const a = cmd.args;
  const values = new Map<string, string>(Object.entries((a.values ?? {}) as Record<string, string>));
  const secret = ((a.params ?? []) as Param[]).some((p) => p.secret);
  if (secret && process.env.ENIGMA_TESTERS_VIDEO === "1") {
    throw new Error("ENIGMA_TESTERS_VIDEO=1 films the screen, and a video cannot hide a secret: type secrets without filming");
  }
  // A page can link to another site that asks for the same password: a secret goes to this site only
  const on = secret && rec.page ? new URL(rec.page.url()).origin : rec.origin;
  if (on !== rec.origin) {
    throw new Error(`A secret is typed on ${rec.origin} only, and this page is on ${on === "null" ? "no site" : on}: go back to the site (a sign-in through another site is not supported)`);
  }
  for (const p of (a.params ?? []) as Param[]) rec.params.set(p.name, p);
  const intent = typeof a.why === "string" && a.why ? a.why : undefined;
  const element = async (): Promise<Target> => (await rec.targetFor(Number(a.n))).target;
  if (!["ping", "look", "save"].includes(cmd.do) && rec.page.isClosed()) {
    // Never act on a screen the tester has not seen: the tab they were looking at is gone
    await rec.followClosedTab();
    throw new Error('The site closed the tab you were in since your last screen: you are back in tab 1. Run "enigma testers look" to see it, then go on');
  }
  if (rec.dialog && !["ping", "start", "look", "dialog"].includes(cmd.do)) {
    // A dialog stops its page: nothing else can be done there, as for a person, until it is answered
    const name = DIALOG_NAMES[rec.dialog.type] ?? "a dialog";
    throw new Error(`The page shows ${name} and waits for your answer: answer it first with "enigma testers dialog accept" or "enigma testers dialog dismiss" ("enigma testers look" shows it again)`);
  }
  switch (cmd.do) {
    case "ping":
      return { ok: true, browser: `${rec.browser.browserType().name()} ${rec.browser.version()}` };
    case "start": // the first screen, after enigma testers start opened the site: a look the run log tells apart
    case "look":
      return rec.screen();
    case "axe": {
      const n = a.n === undefined || a.n === "" ? 0 : Number(a.n);
      if (!Number.isInteger(n) || n < 0) throw new Error("enigma testers axe [element number from the list]");
      return rec.axe(String(a.file), n);
    }
    case "click":
      await rec.run({ kind: "click", target: await rec.clickTarget(Number(a.n)) }, intent);
      return rec.screen();
    case "fill": {
      const { target, info } = await rec.targetFor(Number(a.n));
      const text = a.text as Text;
      // The value itself is checked (a secret too), but never repeated in the message
      const problem = fillProblem(info, typeof text === "string" ? text : (values.get(text.param) ?? ""));
      if (problem) throw new Error(problem);
      try {
        await rec.run({ kind: "fill", target, text }, intent, values);
      } catch (e) {
        // A well-formed value the field still refuses: 2026-02-30, a slider out of its range, "abc" for a number
        if (FORMATS[info.type] && /Malformed value|Cannot type text into input/.test(String((e as Error).message))) {
          throw new Error(`${FORMATS[info.type]?.field} takes ${takes(info)}: this value is not one`);
        }
        throw e;
      }
      return rec.screen();
    }
    case "select":
      await rec.run({ kind: "select", target: await element(), option: a.option as Text }, intent);
      return rec.screen();
    case "hover":
    case "check":
    case "uncheck":
      await rec.run({ kind: cmd.do, target: await rec.clickTarget(Number(a.n)) }, intent);
      return rec.screen();
    case "upload": {
      const files = rec.fixtures((a.files ?? []) as unknown[]);
      const { target, info } = await rec.targetFor(Number(a.n));
      if (!info.file) throw new Error(`Element ${a.n} is not a file field: use the number of a file field or of its label (the list marks them "file picker")`);
      if (info.file === "one" && files.length > 1) throw new Error(`Element ${a.n} takes one file: upload one`);
      await rec.run({ kind: "upload", target, files }, intent);
      return rec.screen();
    }
    case "drag": {
      if (Number(a.to) === Number(a.n)) throw new Error("Drop the element on another one: enigma testers drag <element to drag> <element to drop it on>");
      // The place to drop it first, so that the run log names the element dragged
      const to = (await rec.targetFor(Number(a.to))).target;
      await rec.run({ kind: "drag", target: await element(), to }, intent);
      return rec.screen();
    }
    case "press": {
      if (!isKey(a.key)) throw new Error(`Unknown key "${String(a.key)}": ${KEY_HELP}`);
      // Meta is Cmd on a Mac but the Windows key elsewhere: a shortcut recorded with it does nothing in CI on Linux
      if (keyParts(a.key).includes("Meta")) throw new Error(`Write ControlOrMeta instead of Meta (${a.key.replace(/(^|\+)Meta(?=\+)/, "$1ControlOrMeta")}): it is Cmd on a Mac and Ctrl elsewhere, so the test replays on every system`);
      const inside = await rec.page.evaluate(() => {
        const el = document.activeElement;
        return el && el.tagName === "INPUT" ? (el.getAttribute("type") || "").toLowerCase() : "";
      });
      const problem = keyInsideProblem(inside, a.key);
      if (problem) throw new Error(problem);
      await rec.run({ kind: "press", key: a.key }, intent);
      return rec.screen(true);
    }
    case "scroll": {
      const direction = a.direction as Direction;
      if (!DIRECTIONS.includes(direction)) throw new Error("enigma testers scroll down|up|left|right [element number]");
      if (a.n !== undefined) {
        await rec.run({ kind: "scroll", direction, target: await rec.boxTarget(Number(a.n), direction) }, intent);
        return rec.screen();
      }
      // The page itself, as before; when it cannot scroll that way, the largest box on the screen that can
      const area = (await rec.pageScrolls(direction)) ? undefined : await rec.largestArea(direction);
      if (!area) {
        await rec.run({ kind: "scroll", direction }, intent);
        return rec.screen();
      }
      const target = await rec.boxTarget(area.n, direction);
      const info = rec.used as ElementInfo;
      await rec.run({ kind: "scroll", direction, target }, intent);
      rec.note(`the page itself does not scroll ${direction}: this scrolled the largest box on the screen that does, the one with "${info.name || info.text}" in it (recorded as a scroll of that box)`);
      return rec.screen();
    }
    case "back":
      await rec.run({ kind: "back" }, intent);
      return rec.screen();
    case "tab": {
      const n = Number(a.n);
      if (!Number.isInteger(n) || n < 1) throw new Error("enigma testers tab <tab number, from 1>");
      if (rec.context.pages()[n - 1] === rec.page) throw new Error(`You are already in tab ${n}`);
      await rec.run({ kind: "switchTab", tab: n }, intent);
      return rec.screen();
    }
    case "close":
      await rec.run({ kind: "closeTab" }, intent);
      return rec.screen();
    case "goto": {
      const url = new URL(String(a.path), rec.origin);
      if (url.origin !== rec.origin) throw new Error(`goto opens pages of the site under test only (${rec.origin}); follow its links to go elsewhere`);
      await rec.run({ kind: "goto", path: url.pathname + url.search + url.hash }, intent);
      return rec.screen();
    }
    case "dialog": {
      if (a.answer !== "accept" && a.answer !== "dismiss") throw new Error('enigma testers dialog accept ["text"] | dismiss');
      const answered = await rec.answer(a.answer, a.text as Text | undefined, intent, values);
      return { ...(await rec.screen()), answered };
    }
    case "expect":
    case "bug": {
      const { check, note } = await checkFrom(rec, a);
      const observed = cmd.do === "bug" ? "failed" : "held";
      if (!isMeasured(check)) return { ok: true, oracle: await rec.expect(check, observed), ...(note ? { note } : {}) };
      // What a measured check found, and its screenshot, are shown and logged even when it is not recorded
      const m = await rec.measure(check);
      const shown = { measured: m.measured, problems: m.problems, screenshot: m.screenshot };
      if (m.unmeasured) return { error: `Not measured: ${m.unmeasured}. This check cannot be recorded: look at the screenshot, and report it in words if it is hard to read`, ...shown };
      try {
        return { ok: true, oracle: await rec.expect(check, observed, m), ...shown };
      } catch (e) {
        return { error: (e as Error).message, ...shown };
      }
    }
    case "save":
      return { ok: true, trace: await rec.save(String(a.name)), signedIn: rec.signIn !== undefined };
    case "save-signin":
      return { ok: true, file: await rec.saveSignIn() };
    default:
      throw new Error(`Unknown command: ${cmd.do}`);
  }
}

async function checkFrom(rec: Recorder, a: Record<string, any>): Promise<{ check: Check; note?: string }> {
  const what = String(a.what);
  const value = String(a.value ?? "").trim();
  if (what === "url") {
    const url = new URL(String(a.value), rec.page.url());
    return { check: { kind: "url", path: url.pathname + url.search + url.hash } };
  }
  if (what === "title") return { check: { kind: "title", text: String(a.value) } };
  if (what === "dialog") return { check: { kind: "dialog", message: normalizeText(String(a.value)) } };
  if (what === "zoom") return { check: { kind: "zoom" } };
  if (what === "focused") return { check: { kind: "focused", target: await measuredTarget(rec, value) } };
  if (what === "motion") return { check: value ? { kind: "reducedMotion", target: await measuredTarget(rec, value) } : { kind: "reducedMotion" } };
  if (what === "contrast") return { check: { kind: "textContrast", target: await measuredTarget(rec, value) } };
  if (what === "size" || what === "name") {
    if (!/^\d+$/.test(value)) throw new Error(`enigma testers expect|bug ${what} <number of a link, a button or a field in the list>`);
    const { target, info } = await rec.targetFor(Number(value), true);
    if (info.kind === "text") throw new Error(`Element ${value} is a text: the ${what} check is for a control (a link, a button, a field)`);
    return { check: { kind: what === "size" ? "targetSize" : "accessibleName", target } };
  }
  if (what !== "visible" && what !== "hidden") {
    throw new Error('enigma testers expect|bug visible|hidden N|"text" | url /path | title "text" | dialog "message" | focused N|"text" | size N | name N | contrast N|"text" | zoom | motion [N|"text"]');
  }
  const kind = what === "visible" ? "visible" : "notVisible";
  if (/^\d+$/.test(String(a.value))) return { check: { kind, target: (await rec.targetFor(Number(a.value))).target } };
  const { target, note } = await rec.textTarget(String(a.value), kind === "visible");
  return { check: { kind, target }, note };
}

/** The element a measured check is about: a number of the list, or a text that is once on the page. */
async function measuredTarget(rec: Recorder, value: string): Promise<Target> {
  if (/^\d+$/.test(value)) return (await rec.targetFor(Number(value), true)).target;
  if (!value) throw new Error('Give the number of an element in the list, or a text of the page in quotes, such as "Free delivery"');
  const { target } = await rec.textTarget(value, false);
  const count: number = await rec.locatorFor(target).count();
  if (count === 0) throw new Error(`There is no text "${value}" on the page: give a number from the list`);
  if (count > 1) throw new Error(`The text "${value}" is on the page ${count} times: give the number of the one to measure`);
  return target;
}

/** A browser no command reaches for this long closes itself. */
const IDLE_MS = 30 * 60 * 1000;

export async function serve(pw: any, settings: Settings): Promise<void> {
  const rec = new Recorder(pw, settings);
  const log = new RunLog(settings); // a new start of the same persona resumes its run log
  rec.shot = log.lastScreenshot(); // and numbers its screens after the earlier ones
  // One set of secrets for the log, the trace, the screenshots and the answers. The test accounts'
  // values are in it from the start: a page can show one before it is typed (when signed in).
  rec.secrets = log.secrets;
  for (const name of settings.mask ?? []) {
    const value = process.env[name];
    if (value) log.secrets.set(name, value);
  }
  if (settings.signIn) rec.signIn = JSON.parse(readFileSync(settings.signIn, "utf8")) as SavedSignIn;
  const key = randomBytes(16).toString("hex");
  let busy = Promise.resolve();
  // An agent that forgets "stop" must not leave a browser running for ever
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stayAwake = (): void => {
    clearTimeout(idle);
    idle = setTimeout(() => void rec.close().catch(() => {}).then(() => process.exit(0)), IDLE_MS);
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const given = Buffer.from(String(req.headers["x-enigma-key"] ?? ""));
    if (given.length !== key.length || !timingSafeEqual(given, Buffer.from(key))) {
      res.writeHead(403).end();
      return;
    }
    stayAwake();
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      busy = busy.then(async () => {
        let out: Record<string, unknown>;
        let cmd: Command | undefined;
        rec.used = undefined;
        rec.acted = undefined;
        try {
          cmd = JSON.parse(body) as Command;
          log.learn(cmd.args); // before the command runs: its own screenshot hides them already
          out = cmd.do === "stop" ? { ok: true } : await handle(rec, cmd);
        } catch (e) {
          out = { error: String((e as Error).message ?? e).split("\n")[0]?.slice(0, 400) };
        }
        rec.acted = undefined; // a dialog that opens between commands is answered after the last step
        if (cmd && cmd.do !== "ping") await log.command(rec, cmd, out);
        // What the tester reads: a secret the page shows back is replaced by its name there too
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(log.redact(out)));
        if (cmd?.do === "stop") {
          setImmediate(async () => {
            await rec.close();
            server.close();
            process.exit(0);
          });
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, "127.0.0.1", () => resolve());
  });
  await rec.open();
  stayAwake();
  writeFileSync(settings.keyFile, key, { mode: 0o600 });
  // Gone with the browser: on "enigma testers stop", or when the browser ends
  process.on("exit", () => rmSync(settings.keyFile, { force: true }));
  console.log(`browser ready on port ${settings.port}`);
}
