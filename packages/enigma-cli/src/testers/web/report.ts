/**
 * `enigma testers report [run folder]`: a run as static HTML pages, to read and to share.
 *
 * Reads what a run leaves in its folder (enigma-testers/ by default): for each persona,
 * runs/<persona>/ with the screenshots, the tester's report.md and, when enigma testers wrote it, the
 * run log (log.jsonl and run.json); traces/ and the tests compiled from them; and REPORT.md,
 * the report merged across personas. Writes report/index.html and one page per persona.
 *
 * The pages open from the disk: relative links, no server, no script, no font or image from
 * elsewhere, light and dark. Every text of the run folder comes from a site under test or
 * from an agent: it is escaped, never trusted as markup, and never turned into a link.
 * The site map of the overview is drawn by sitemap.ts.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import BUILT_IN_PERSONAS from "./personas.json";
import { compileToPlaywright } from "./compile";
import { buildMap, layoutMap, lineSample, lineStyle, mapSvg, type SiteMap } from "./sitemap";
import type { Action, Check, Target, Text } from "./trace";

const PERSONA_ID = /^[a-z0-9-]+$/;
const SCREENSHOT = /^\d+\.png$/;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** One line of runs/<persona>/log.jsonl. Only `command` is sure to be there. */
export interface LogLine {
  command: string;
  args: Json;
  ok: boolean;
  events: string[];
  at?: string;
  target?: string;
  error?: string;
  url?: string;
  title?: string;
  screenshot?: string;
  step?: string;
  oracle?: string;
  check?: Check;
  observed?: string;
  /** What a measured check (an accessibility check) found. */
  measured?: string;
  path?: string;
  trace?: string;
  test?: string;
  flags?: Json;
  /** The dialog the screen shows, waiting for an answer: type, message. */
  dialog?: Json;
}

/** A check recorded on a step: one that held, or a bug (a check that should hold and did not). */
export interface FrameCheck {
  text: string;
  bug: boolean;
  id?: string;
}

/** One screen of a path: what the tester did, and what the screen showed after it. */
export interface Frame {
  action: string;
  shot?: string;
  why?: string;
  url?: string;
  title?: string;
  checks: FrameCheck[];
  error?: string;
  events: string[];
  flags: string[];
}

/** The screens of one saved path, of what was done after the last save, or of screens no saved path shows. */
export interface PathRun {
  label: string;
  saved: boolean;
  trace?: TraceInfo;
  frames: Frame[];
}

export interface StepInfo {
  id: string;
  action?: Action;
  intent?: string;
  screen?: string;
  checkpoints: { id: string; check?: Check; observed?: string }[];
}

/** A check recorded as a bug in a trace: its compiled test reports it as a known bug on every replay. */
export interface Bug {
  persona: string;
  trace: TraceInfo;
  step: StepInfo;
  stepNumber: number;
  oracleId: string;
  check?: Check;
  screens: string[];
}

export interface TraceInfo {
  id: string;
  file: string;
  persona: string;
  name: string;
  exploredAt?: string;
  steps: StepInfo[];
  bugs: Bug[];
  checks: number;
  /** The compiled test, relative to the run folder, when the file is there. */
  test?: string;
  testContent?: string;
  /** matches: the test is what the trace compiles to; stale: compile again; missing: no test; invalid: the trace does not compile. */
  testStatus: "matches" | "stale" | "missing" | "invalid";
  error?: string;
}

/** A problem a tester wrote in a report, with what proves it. */
export interface Finding {
  rank: number;
  title: string;
  details: string[];
  text: string;
  personas: string[];
  screens: string[];
  pages: string[];
  bugs: Bug[];
}

export interface PersonaRun {
  id: string;
  page: string;
  slot: number;
  device?: string;
  engine?: string;
  locale?: string;
  profile?: string;
  goal?: string;
  settings: string[];
  summary?: Json;
  log?: LogLine[];
  paths: PathRun[];
  traces: TraceInfo[];
  findings: Finding[];
  shots: string[];
  report?: string;
}

export interface Run {
  dir: string;
  site?: string;
  siteTitle?: string;
  date?: string;
  personas: PersonaRun[];
  findings: Finding[];
  merged: boolean;
  traces: TraceInfo[];
}

// ---------- reading the run folder ----------

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function readJson(file: string): unknown {
  const text = readText(file);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Width and height of a PNG from its header, so that a page keeps its layout while images load. */
export function pngSize(file: string): [number, number] | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(24);
    if (readSync(fd, head, 0, 24, 0) < 24 || head.toString("latin1", 12, 16) !== "IHDR") return undefined;
    return [head.readUInt32BE(16), head.readUInt32BE(20)];
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The lines of a run log. A line cut short (the browser was killed while writing) is skipped. */
export function readLog(file: string): LogLine[] | undefined {
  const text = readText(file);
  if (text === undefined) return undefined;
  const lines: LogLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObject(value) || typeof value.command !== "string") continue;
    const line: LogLine = {
      command: value.command,
      args: isObject(value.args) ? value.args : {},
      ok: value.ok !== false,
      events: Array.isArray(value.events) ? value.events.filter((e): e is string => typeof e === "string") : [],
      check: isObject(value.check) ? (value.check as unknown as Check) : undefined,
      flags: isObject(value.flags) ? value.flags : undefined,
      dialog: isObject(value.dialog) ? value.dialog : undefined,
    };
    // Only texts are kept from the text fields: a line written by another version cannot break the report
    for (const key of LOG_TEXTS) if (typeof value[key] === "string") line[key] = value[key];
    lines.push(line);
  }
  return lines;
}

const LOG_TEXTS = ["at", "target", "error", "url", "title", "screenshot", "step", "oracle", "observed", "measured", "path", "trace", "test"] as const;

function readTrace(dir: string, file: string): TraceInfo {
  const raw = readJson(join(dir, file));
  const t = isObject(raw) ? raw : {};
  const persona = isObject(t.persona) && typeof t.persona.id === "string" ? t.persona.id : "";
  // the id names the test file: a trace that cannot be read keeps the name of its file
  const id = typeof t.id === "string" && /^[A-Za-z0-9._-]+$/.test(t.id) ? t.id : basename(file, ".trace.json");
  const info: TraceInfo = {
    id,
    file,
    persona,
    name: persona && id.startsWith(`${persona}-`) ? id.slice(persona.length + 1) : id,
    exploredAt: isObject(t.provenance) ? str(t.provenance.exploredAt) : undefined,
    steps: [],
    bugs: [],
    checks: 0,
    testStatus: "missing",
  };
  for (const s of Array.isArray(t.steps) ? t.steps : []) {
    if (!isObject(s)) continue;
    const checkpoints = (Array.isArray(s.checkpoints) ? s.checkpoints : []).filter(isObject).map((o) => ({
      id: String(o.id ?? ""),
      check: isObject(o.check) ? (o.check as unknown as Check) : undefined,
      observed: str(o.observed),
    }));
    const step: StepInfo = {
      id: String(s.id ?? ""),
      action: isObject(s.action) ? (s.action as unknown as Action) : undefined,
      intent: str(s.intent),
      screen: isObject(s.evidence) ? str(s.evidence.screen) : undefined,
      checkpoints,
    };
    info.steps.push(step);
    for (const o of checkpoints) {
      if (o.observed === "failed") {
        info.bugs.push({ persona, trace: info, step, stepNumber: info.steps.length, oracleId: o.id, check: o.check, screens: step.screen ? [step.screen] : [] });
      } else info.checks += 1;
    }
  }
  // The test is the file `enigma testers compile` writes for this trace; it is checked as `enigma testers compile --check` does
  let compiled: { path: string; content: string } | undefined;
  try {
    compiled = compileToPlaywright(raw);
  } catch (e) {
    info.error = String((e as Error).message ?? e);
  }
  const test = `tests/${compiled?.path ?? `${id}.spec.ts`}`;
  info.testContent = readText(join(dir, test));
  if (info.testContent !== undefined) info.test = test;
  info.testStatus = !compiled ? "invalid" : info.testContent === undefined ? "missing" : info.testContent === compiled.content ? "matches" : "stale";
  return info;
}

function readTraces(dir: string): TraceInfo[] {
  const folder = join(dir, "traces");
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith(".trace.json"))
    .sort()
    .map((f) => readTrace(dir, `traces/${f}`));
}

interface KnownPersona {
  id: string;
  profile?: string;
  goal?: string;
  locale?: string;
  device?: string;
  theme?: string;
  reduce_motion?: boolean;
  increase_contrast?: boolean;
}

function knownPersonas(dir: string): KnownPersona[] {
  // The project's own come first: one replaces the built-in persona of the same id
  const own = readJson(join(dir, "personas.json"));
  return [...(Array.isArray(own) ? (own.filter((p) => isObject(p) && typeof p.id === "string") as unknown as KnownPersona[]) : []), ...BUILT_IN_PERSONAS];
}

// ---------- what each command and check means, in words ----------

const quote = (value: unknown): string => (typeof value === "string" ? `"${value}"` : isObject(value) && typeof value.param === "string" ? `the value of ${value.param}` : "");

function describeTarget(t: Target | undefined): string {
  if (!isObject(t)) return "an element";
  const x = t as Json;
  let base: string;
  if (x.testId !== undefined) base = `the element with test id ${quote(x.testId)}`;
  else if (x.role !== undefined) base = x.name === undefined ? `a ${String(x.role)}` : `${String(x.role)} ${quote(x.name)}`;
  else if (x.label !== undefined) base = `the field labelled ${quote(x.label)}`;
  else if (x.placeholder !== undefined) base = `the field with the placeholder ${quote(x.placeholder)}`;
  else base = quote(x.text);
  return typeof x.nth === "number" ? `${base} (match ${x.nth + 1})` : base;
}

/** A check as a sentence: what had to be true on the page. */
export function describeCheck(c: Check | undefined): string {
  if (!isObject(c)) return "a check";
  switch (c.kind) {
    case "visible":
      return `${describeTarget(c.target)} is visible`;
    case "notVisible":
      return `${describeTarget(c.target)} is not visible`;
    case "url":
      return `the address is ${String(c.path)}`;
    case "title":
      return `the page title is ${quote(c.text)}`;
    case "dialog":
      return `the last dialog said ${quote(c.message)}`;
    case "focused":
      return `${describeTarget(c.target)} has the keyboard focus`;
    case "targetSize":
      return `${describeTarget(c.target)} is at least 24 x 24 px`;
    case "accessibleName":
      return `${describeTarget(c.target)} has a name, not only a placeholder`;
    case "textContrast":
      return `the text of ${describeTarget(c.target)} has enough contrast`;
    case "zoom":
      return "at 200% zoom, the page does not scroll sideways and nothing is cut off or drawn over a text";
    case "reducedMotion":
      return `with reduced motion, nothing moves ${c.target ? `in ${describeTarget(c.target)}` : "on the page"}`;
    default:
      return `a check (${String((c as Json).kind)})`;
  }
}

function describeAction(a: Action | undefined): string {
  if (!isObject(a)) return "A step";
  switch (a.kind) {
    case "goto":
      return `Opens ${String(a.path)}`;
    case "click":
      return `Clicks ${describeTarget(a.target)}`;
    case "hover":
      return `Hovers over ${describeTarget(a.target)}`;
    case "fill":
      return a.text === "" ? `Empties ${describeTarget(a.target)}` : `Types ${quote(a.text)} in ${describeTarget(a.target)}`;
    case "select":
      return `Chooses ${quote(a.option)} in ${describeTarget(a.target)}`;
    case "check":
      return `Checks ${describeTarget(a.target)}`;
    case "uncheck":
      return `Unchecks ${describeTarget(a.target)}`;
    case "press":
      return `Presses ${String(a.key)}`;
    case "scroll":
      return `Scrolls ${String(a.direction)}${isObject(a.target) ? ` the box around ${describeTarget(a.target)}` : ""}`;
    case "back":
      return "Goes back";
    case "dialog":
      return answerWords(a.answer, a.text);
    default:
      return `A step (${String((a as Json).kind)})`;
  }
}

const DIALOGS: Record<string, string> = { alert: "an alert", confirm: "a confirmation", prompt: "a prompt", beforeunload: "a question before leaving the page" };

/** An answer to a dialog in words: OK (or Leave) for accept, Cancel (or Stay) for dismiss. */
function answerWords(answer: unknown, text: unknown): string {
  if (answer === "dismiss") return "Answers the dialog with Cancel";
  return text === undefined ? "Answers the dialog with OK" : `Types ${quote(text) || "a text"} in the prompt and presses OK`;
}

/** A command of the run log in words. `target` is the element as the screen list showed it: [14] button "Add". */
function describeCommand(line: LogLine): string {
  const target = line.target ? line.target.replace(/^\[\d+\]\s*/, "") : typeof line.args.n === "number" ? `element ${line.args.n}` : "an element";
  const a = line.args;
  switch (line.command) {
    case "start":
      return "Opens the site";
    case "look":
      return "Looks at the screen";
    case "click":
      return `Clicks ${target}`;
    case "hover":
      return `Hovers over ${target}`;
    case "fill":
      return `Types ${quote(a.text) || "a text"} in ${target}`;
    case "select":
      return `Chooses ${quote(a.option)} in ${target}`;
    case "check":
      return `Checks ${target}`;
    case "uncheck":
      return `Unchecks ${target}`;
    case "press":
      return `Presses ${str(a.key) ?? "a key"}`;
    case "scroll":
      return `Scrolls ${str(a.direction) ?? "down"}${line.target ? ` the box around ${target}` : ""}`;
    case "back":
      return "Goes back";
    case "goto":
      return `Goes to ${str(a.path) ?? "a page"}`;
    case "dialog":
      return answerWords(a.answer, a.text);
    default:
      // a command enigma testers learnt after this report was written: its name and target
      return `${line.command.slice(0, 40)}${line.target ? ` ${target}` : ""}`;
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What the screen list flagged, from the counts the run log keeps. */
function flagWords(flags: Json | undefined): string[] {
  if (!flags) return [];
  const n = (key: string): number => (typeof flags[key] === "number" ? (flags[key] as number) : 0);
  const out: string[] = [];
  if (n("unnamed")) out.push(plural(n("unnamed"), "control with no name", "controls with no name"));
  if (n("placeholderOnly")) out.push(plural(n("placeholderOnly"), "field with only a placeholder", "fields with only a placeholder"));
  if (n("small")) out.push(plural(n("small"), "target under 24 px", "targets under 24 px"));
  if (flags.sideways === true) out.push("the page scrolls sideways");
  return out;
}

// ---------- the paths, from the run log or else from the traces ----------

/**
 * Splits the run log into paths: every command after a save (or a start) up to the next save
 * is one path. What comes after the last save was explored and not saved. A new `start`
 * (a run resumed) begins a new path too.
 */
function pathsFromLog(dir: string, persona: string, lines: LogLine[], traces: TraceInfo[]): PathRun[] {
  const paths: PathRun[] = [];
  let frames: Frame[] = [];
  let acted = false;
  const close = (saved?: LogLine): void => {
    if (saved) {
      const name = str(saved.path) ?? str(saved.args.name) ?? "path";
      const trace = traces.find((t) => t.file === saved.trace) ?? traces.find((t) => t.id === `${persona}-${name}`);
      paths.push({ label: name, saved: true, trace, frames });
    } else if (acted) {
      paths.push({ label: "Not saved", saved: false, frames });
    }
    frames = [];
    acted = false;
  };
  for (const line of lines) {
    if (line.command === "start" && frames.length) close();
    if (line.command === "save" && line.ok) {
      close(line);
      continue;
    }
    if (line.command === "expect" || line.command === "bug") {
      const last = frames[frames.length - 1];
      const text = line.check ? describeCheck(line.check) : `${String(line.args.what ?? "")} ${String(line.args.value ?? "")}`.trim();
      if (line.ok && last) last.checks.push({ text: line.measured ? `${text} (measured: ${line.measured})` : text, bug: line.command === "bug", id: str(line.oracle) });
      continue;
    }
    if (line.command === "stop" || line.command === "save") continue;
    const shot = line.screenshot && SCREENSHOT.test(line.screenshot) && existsSync(join(dir, "runs", persona, line.screenshot)) ? `runs/${persona}/${line.screenshot}` : undefined;
    if (line.command !== "start" && line.command !== "look") acted = true;
    frames.push({
      // after a save, the browser is back on the start page with a fresh session: the next path starts there
      action: (line.command === "look" && !frames.length && paths.length ? "Starts again from the start page" : describeCommand(line)) + (line.dialog ? `: the page shows ${DIALOGS[String(line.dialog.type)] ?? "a dialog"} that says ${quote(line.dialog.message)}` : ""),
      shot,
      why: str(line.args.why),
      url: str(line.url),
      title: str(line.title),
      checks: [],
      error: line.ok ? undefined : (str(line.error) ?? "the command failed"),
      events: line.events,
      flags: flagWords(line.flags),
    });
  }
  close();
  return paths;
}

/** Without a run log: each trace is a path, its steps with the screen taken after each; other screenshots come last. */
function pathsFromTraces(dir: string, persona: string, traces: TraceInfo[]): PathRun[] {
  const used = new Set<string>();
  const paths: PathRun[] = traces.map((trace) => ({
    label: trace.name,
    saved: true,
    trace,
    frames: trace.steps.map((step, i) => {
      if (step.screen) used.add(step.screen);
      return {
        action: i === 0 && step.action?.kind === "goto" ? "Opens the site" : describeAction(step.action),
        shot: step.screen && existsSync(join(dir, step.screen)) ? step.screen : undefined,
        why: step.intent && step.intent !== "Open the site" ? step.intent : undefined,
        checks: step.checkpoints.map((o) => ({ text: describeCheck(o.check), bug: o.observed === "failed", id: o.id })),
        events: [],
        flags: [],
      };
    }),
  }));
  const folder = join(dir, "runs", persona);
  const others = existsSync(folder) ? readdirSync(folder).filter((f) => SCREENSHOT.test(f)).sort().map((f) => `runs/${persona}/${f}`).filter((f) => !used.has(f)) : [];
  if (others.length) {
    paths.push({ label: "Other screens", saved: false, frames: others.map((shot) => ({ action: `Screenshot ${basename(shot, ".png")}`, shot, checks: [], events: [], flags: [] })) });
  }
  return paths;
}

// ---------- the findings, from the reports the testers wrote ----------

interface Heading {
  line: number;
  level: number;
  text: string;
}

/** Markdown headings, and lines that are only bold text, which agents also use as headings. */
function headings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  let fenced = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) return;
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) out.push({ line: i, level: (h[1] as string).length, text: h[2] as string });
    else if (/^\*\*[^*]+\*\*:?\s*$/.test(line)) out.push({ line: i, level: 7, text: line.replace(/[*:]/g, "").trim() });
  });
  return out;
}

const LIST_ITEM = /^(\s*)(?:\d+[.)]|[-*+])\s+(.*)$/;

/**
 * The problems of a report, in its order (most serious first, as the testers are asked to
 * write them). They are the items of the first section about problems, issues or findings:
 * its sub-headings if it has some, else its top-level list items.
 */
export function problemItems(markdown: string): string[][] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const heads = headings(lines);
  const section = heads.find((h) => /problem|issue|finding/i.test(h.text)) ?? heads.find((h) => /\bbugs?\b/i.test(h.text) && !/path|test|work/i.test(h.text));
  if (!section) return [];
  const end = heads.find((h) => h.line > section.line && h.level <= section.level)?.line ?? lines.length;
  const subs = heads.filter((h) => h.line > section.line && h.line < end && h.level > section.level);
  if (subs.length) {
    return subs.map((h, i) => [h.text.replace(/^\d+[.)]\s*/, ""), ...lines.slice(h.line + 1, subs[i + 1]?.line ?? end)].filter((l) => l.trim()));
  }
  const body = lines.slice(section.line + 1, end);
  const indents = body.map((l) => LIST_ITEM.exec(l)?.[1]?.length).filter((n): n is number => n !== undefined);
  if (!indents.length) return [];
  const base = Math.min(...indents);
  const items: string[][] = [];
  let current: string[] | undefined;
  let blank = false;
  for (const line of body) {
    const item = LIST_ITEM.exec(line);
    const indent = line.length - line.trimStart().length;
    if (!line.trim()) {
      blank = true;
      continue;
    }
    if (item && indent === base) {
      current = [item[2] as string];
      items.push(current);
    } else if (current && (indent > base || !blank)) {
      current.push(line.trim());
    } else {
      current = undefined; // a paragraph after the list
    }
    blank = false;
  }
  return items;
}

/** The title of a problem (its bold start, else its first sentence) and the rest of its text. */
function titleAndDetails(item: string[]): { title: string; details: string[] } {
  const [first = "", ...rest] = item;
  const bold = /^\*\*(.+?)\*\*[\s:.-]*(.*)$/.exec(first);
  if (bold) return { title: (bold[1] as string).replace(/[.:]\s*$/, ""), details: [bold[2] as string, ...rest].filter((l) => l.trim()) };
  const sentence = /^(.{8,160}?[.!?:])\s+(.+)$/.exec(first);
  if (sentence) return { title: (sentence[1] as string).replace(/[.:]$/, ""), details: [sentence[2] as string, ...rest] };
  return { title: first, details: rest };
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The problems of one report. `owner` is the persona whose report it is: a bare "003.png" in
 * it is that persona's screenshot. Screenshots that are not in the run folder are left out.
 */
export function readFindings(dir: string, markdown: string, personaIds: string[], owner?: string): Finding[] {
  return problemItems(markdown).map((item, i) => {
    const text = item.join("\n");
    const screens = new Set<string>();
    for (const m of text.matchAll(/runs\/([a-z0-9-]+)\/(\d+\.png)/g)) screens.add(`runs/${m[1]}/${m[2]}`);
    if (owner) for (const m of text.matchAll(/(?<![\w/])(\d{3,})\.png\b/g)) screens.add(`runs/${owner}/${m[1]}.png`);
    const named = personaIds.filter((id) => new RegExp(`(?<![\\w-])${escapeRegExp(id)}(?![\\w-])`, "i").test(text));
    return {
      rank: i + 1,
      ...titleAndDetails(item),
      text,
      personas: owner ? [owner] : named,
      screens: [...screens].filter((s) => existsSync(join(dir, s))),
      pages: [...new Set([...text.matchAll(/https?:\/\/[^\s<>()"'`\][]+/g)].map((m) => m[0].replace(/[.,;:!?*_]+$/, "")))],
      bugs: [],
    };
  });
}

/** The words a check looks for on the page, to find the problem a report describes with them. */
function checkWords(c: Check | undefined): string | undefined {
  if (!isObject(c)) return undefined;
  if (c.kind === "url") return typeof c.path === "string" && c.path.length > 1 ? c.path : undefined;
  if (c.kind === "title") return typeof c.text === "string" ? c.text : undefined;
  if (c.kind === "dialog") return typeof c.message === "string" ? c.message : undefined;
  const t = "target" in c && isObject(c.target) ? (c.target as Json) : {};
  for (const key of ["text", "name", "label", "placeholder", "testId"]) if (typeof t[key] === "string") return t[key] as string;
  return undefined;
}

/**
 * Ties each bug of the traces to the problems of a report that describe it, among those of
 * the same persona: a problem that quotes what the check looks for ("Cart (1)"), else one
 * that names the screenshot of the step where the bug was recorded. A screenshot can show
 * several problems, so it only counts when no problem quotes the check.
 */
export function linkBugs(findings: Finding[], bugs: Bug[]): void {
  const flat = (s: string): string => s.toLowerCase().replace(/\s+/g, " ");
  for (const bug of bugs) {
    const candidates = findings.filter((f) => !f.personas.length || f.personas.includes(bug.persona));
    const words = checkWords(bug.check);
    const quoting = words && words.trim().length >= 3 ? candidates.filter((f) => flat(f.text).includes(flat(words))) : [];
    const showing = quoting.length ? [] : candidates.filter((f) => f.screens.some((s) => bug.screens.includes(s)));
    for (const f of [...quoting, ...showing]) if (!f.bugs.includes(bug)) f.bugs.push(bug);
  }
}

// ---------- the whole run ----------

/** Reads a run folder. Throws when it holds no run. */
export function readRun(dir: string): Run {
  const runs = join(dir, "runs");
  if (!existsSync(join(dir, "traces")) && !existsSync(runs) && !existsSync(join(dir, "REPORT.md"))) {
    throw new Error(`No run in ${dir}: give the folder enigma testers writes to (enigma-testers/ by default), with runs/ and traces/ in it`);
  }
  const traces = readTraces(dir);
  const known = knownPersonas(dir);
  const fromRuns = existsSync(runs) ? readdirSync(runs).filter((n) => PERSONA_ID.test(n) && statSync(join(runs, n)).isDirectory()) : [];
  const order = (id: string): number => {
    const i = known.findIndex((p) => p.id === id);
    return i < 0 ? known.length : i;
  };
  // The plugin's order (desktop first, then phones), then the others by name: the same run gives the same colors
  const ids = [...new Set([...fromRuns, ...traces.map((t) => t.persona).filter((p) => PERSONA_ID.test(p))])].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const personas = ids.map((id, i) => readPersona(dir, id, i, traces, known.find((p) => p.id === id), ids));
  addLogScreens(dir, personas);

  const merged = readText(join(dir, "REPORT.md"));
  const copy = (f: Finding, rank: number): Finding => ({ ...f, rank, bugs: [] });
  let findings: Finding[];
  if (merged !== undefined) {
    findings = readFindings(dir, merged, ids);
  } else {
    // No merged report: each tester's problems, the first of each persona first
    const lists = personas.map((p) => p.findings);
    findings = [];
    for (let rank = 0; lists.some((l) => l[rank]); rank++) for (const l of lists) if (l[rank]) findings.push(copy(l[rank] as Finding, findings.length + 1));
  }
  linkBugs(findings, traces.flatMap((t) => t.bugs));
  for (const p of personas) {
    // A tester with no report of its own: the problems of the merged report that name it
    if (!p.report) p.findings = findings.filter((f) => f.personas.includes(p.id)).map((f, i) => copy(f, i + 1));
    linkBugs(p.findings, p.traces.flatMap((t) => t.bugs));
  }

  const starts = personas.map((p) => str(p.summary?.started)).filter((s): s is string => !!s);
  const explored = traces.map((t) => t.exploredAt).filter((s): s is string => !!s);
  const logged = personas.flatMap((p) => p.log ?? []).map((l) => str(l.at)).filter((s): s is string => !!s);
  const firstLine = personas.flatMap((p) => p.log ?? []).find((l) => l.command === "start");
  const origin = traces.map((t) => readJson(join(dir, t.file))).find((t) => isObject(t) && isObject(t.evidence) && typeof t.evidence.origin === "string") as Json | undefined;
  return {
    dir,
    site:
      personas.map((p) => str(p.summary?.site)).find(Boolean) ??
      str(firstLine?.url) ??
      (origin ? `${String((origin.evidence as Json).origin)}/` : undefined) ??
      (merged ? /https?:\/\/[^\s<>()"'`\][]+/.exec(merged)?.[0]?.replace(/[.,;:!?*_]+$/, "") : undefined),
    siteTitle: str(firstLine?.title),
    date: [starts, explored, logged].map((list) => [...list].sort()[0]).find(Boolean),
    personas,
    findings,
    merged: merged !== undefined,
    traces,
  };
}

function readPersona(dir: string, id: string, index: number, allTraces: TraceInfo[], known: KnownPersona | undefined, ids: string[]): PersonaRun {
  const folder = join(dir, "runs", id);
  const summary = readJson(join(folder, "run.json"));
  const log = readLog(join(folder, "log.jsonl"));
  const traces = allTraces.filter((t) => t.persona === id).sort((a, b) => (a.exploredAt ?? "").localeCompare(b.exploredAt ?? "") || a.id.localeCompare(b.id));
  const raw = traces.map((t) => readJson(join(dir, t.file))).find((t) => isObject(t) && isObject(t.persona)) as Json | undefined;
  const persona = (raw?.persona ?? {}) as Json;
  const context = isObject(persona.context) ? persona.context : undefined;
  const run = isObject(summary) ? summary : undefined;
  // The settings the browser ran with are in the traces; else they are the persona's defaults
  const settings: string[] = [];
  if (context ? context.theme === "dark" : known?.theme === "dark") settings.push("dark mode");
  if (context ? context.reduceMotion === true : known?.reduce_motion === true) settings.push("reduced motion");
  if (context ? context.increaseContrast === true : known?.increase_contrast === true) settings.push("more contrast");
  const report = readText(join(folder, "report.md"));
  return {
    id,
    page: id === "index" ? "persona-index.html" : `${id}.html`,
    slot: index,
    device: str(run?.device) ?? str(context?.device) ?? known?.device,
    engine: str(run?.engine),
    locale: str(run?.locale) ?? str(persona.locale) ?? known?.locale,
    profile: str(persona.profile) ?? known?.profile,
    goal: str(persona.goal) ?? known?.goal,
    settings,
    summary: run,
    log,
    paths: log ? pathsFromLog(dir, id, log, traces) : pathsFromTraces(dir, id, traces),
    traces,
    findings: report === undefined ? [] : readFindings(dir, report, ids, id),
    shots: existsSync(folder) ? readdirSync(folder).filter((f) => SCREENSHOT.test(f)).sort().map((f) => `runs/${id}/${f}`) : [],
    report: report === undefined ? undefined : `runs/${id}/report.md`,
  };
}

/** A bug of the run log was recorded on the screen the tester was looking at: that screenshot proves it too. */
function addLogScreens(dir: string, personas: PersonaRun[]): void {
  for (const p of personas) {
    let shot: string | undefined;
    const seen: { oracle: string; shot: string }[] = [];
    for (const line of p.log ?? []) {
      const own = line.screenshot && SCREENSHOT.test(line.screenshot) ? `runs/${p.id}/${line.screenshot}` : undefined;
      // A measured check rings what it measured on a screenshot of its own: the proof of that check only
      const check = line.command === "expect" || line.command === "bug";
      if (own && !check) shot = own;
      if (line.command === "start") seen.length = 0;
      const proof = check ? (own ?? shot) : shot;
      if (line.command === "bug" && line.ok && line.oracle && proof) seen.push({ oracle: line.oracle, shot: proof });
      if (line.command === "save" && line.ok) {
        const trace = p.traces.find((t) => t.file === line.trace) ?? p.traces.find((t) => t.id === `${p.id}-${str(line.path) ?? ""}`);
        for (const s of seen) {
          const bug = trace?.bugs.find((b) => b.oracleId === s.oracle);
          if (bug && !bug.screens.includes(s.shot) && existsSync(join(dir, s.shot))) bug.screens.push(s.shot);
        }
        seen.length = 0;
      }
    }
  }
}

// ---------- HTML ----------

const esc = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/** A link from report/ to a file of the run folder. */
const fileUrl = (file: string): string => esc(`../${file.split("/").map(encodeURIComponent).join("/")}`);

/** The little markdown a report uses: `code`, **bold** and *emphasis*. A link keeps its text, not its address. */
export function inline(text: string): string {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part) => {
      if (/^`[^`\n]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
      const plain = part.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");
      return esc(plain)
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, "$1<em>$2</em>");
    })
    .join("");
}

function day(iso: string | undefined): string | undefined {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? undefined : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(t);
}

function clock(iso: string | undefined): string | undefined {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? undefined : new Date(t).toISOString().slice(11, 16);
}

const slot = (p: PersonaRun): string => (p.slot < 8 ? `p${p.slot + 1}` : "px");
const deviceLine = (p: PersonaRun): string => [p.device ?? "device unknown", p.locale, ...p.settings].filter(Boolean).join(", ");

function personaOf(run: Run, id: string): PersonaRun | undefined {
  return run.personas.find((p) => p.id === id);
}

/** A screenshot, linked to the full image. Width and height come from the file, so nothing moves while it loads. */
function shot(run: Run, file: string, alt: string, cls = "shot"): string {
  const size = pngSize(join(run.dir, file));
  const shape = size && size[1] > size[0] ? " portrait" : "";
  const dims = size ? ` width="${size[0]}" height="${size[1]}"` : "";
  return `<a class="${cls}${shape}" href="${fileUrl(file)}"><img src="${fileUrl(file)}" alt="${esc(alt)}"${dims}></a>`;
}

const LOGO = `<svg class="logo" viewBox="0 0 96 96" width="28" height="28" aria-hidden="true" focusable="false"><rect x="1" y="1" width="94" height="94" rx="22" fill="#18181B" stroke="#3F3F46" stroke-width="2"/><rect x="18" y="24" width="60" height="44" rx="6" fill="none" stroke="#fff" stroke-width="3.2"/><line x1="18" y1="35" x2="78" y2="35" stroke="#fff" stroke-width="3.2"/><path d="M55 44 L55 66 L60.5 60.8 L64.6 70 L68.6 68.2 L64.6 59.2 L72 58.6 Z" fill="#fff" stroke="#18181B" stroke-width="2" stroke-linejoin="round"/></svg>`;

// Light and dark are both chosen, not inverted: the dark tokens are those of the
// mobile-agent-testers dashboard. Text tokens keep 4.5:1 on their surfaces. The persona
// colors are a validated categorical palette, one step per mode, in a fixed order.
const CSS = `
:root {
  color-scheme: light;
  --bg: #f5f6f8; --panel: #fff; --panel-2: #eef0f3; --line: #d9dde3;
  --text: #16191e; --muted: #555e6b; --accent: #1f5fd6;
  --bad: #b42331; --bad-bg: #fbe9eb; --ok: #0f7a3d; --ok-bg: #e6f4ec; --warn: #8a5a00; --warn-bg: #fbf1dc;
  --shadow: 0 1px 2px rgba(16, 24, 40, .05), 0 2px 12px rgba(16, 24, 40, .05);
  --p1: #257de0; --p2: #f47230; --p3: #00b894; --p4: #f2a600; --p5: #ee7fac; --p6: #008a17; --p7: #6a4ce2; --p8: #ec4647; --px: #6b7686;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0e1013; --panel: #16191e; --panel-2: #1c2026; --line: #2a2f37;
    --text: #e8ebf0; --muted: #9aa3b0; --accent: #7aa7ff;
    --bad: #ff8a95; --bad-bg: #3a1d22; --ok: #3ecf8e; --ok-bg: #14322a; --warn: #f5a524; --warn-bg: #3a2c12;
    --shadow: none;
    --p1: #338ced; --p2: #e76624; --p3: #00a888; --p4: #d28e05; --p5: #e24d8b; --p6: #0aac23; --p7: #9887ef; --p8: #eb6263; --px: #8b94a1;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
a { color: var(--accent); text-underline-offset: 2px; }
a:focus-visible, [tabindex]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
code { font: .88em/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--panel-2); border-radius: 4px; padding: 1px 4px; overflow-wrap: anywhere; }
h1, h2, h3 { line-height: 1.25; margin: 0; }
h1 { font-size: 1.75rem; overflow-wrap: anywhere; }
h2 { font-size: 1.2rem; margin: 40px 0 14px; }
h3 { font-size: 1rem; }
.skip { position: absolute; left: 12px; top: -60px; background: var(--panel); color: var(--accent); padding: 8px 12px; border-radius: 8px; z-index: 2; }
.skip:focus { top: 10px; }
.top { display: flex; align-items: center; gap: 12px 18px; flex-wrap: wrap; padding: 10px 20px; background: var(--panel); border-bottom: 1px solid var(--line); }
.brand { display: flex; align-items: center; gap: 10px; color: var(--text); text-decoration: none; font-weight: 600; }
.logo { flex: none; }
.top nav ul { display: flex; flex-wrap: wrap; gap: 4px 6px; list-style: none; margin: 0; padding: 0; }
.top nav a { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 14px; text-decoration: none; color: var(--text); }
.top nav a:hover { background: var(--panel-2); }
.top nav a[aria-current] { background: var(--panel-2); font-weight: 600; }
main { max-width: 1180px; margin: 0 auto; padding: 24px 20px 48px; }
footer { max-width: 1180px; margin: 0 auto; padding: 0 20px 32px; color: var(--muted); font-size: .85rem; }
.eyebrow { margin: 0 0 6px; color: var(--muted); font-size: .8rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; }
.lead { margin: 8px 0 0; color: var(--muted); max-width: 72ch; }
.muted { color: var(--muted); }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 20px 0 0; }
.stat { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 10px 14px; box-shadow: var(--shadow); }
.stat dd { margin: 0; font-size: 1.6rem; font-weight: 650; line-height: 1.2; }
.stat dt { color: var(--muted); font-size: .85rem; }
.stats .stat { display: flex; flex-direction: column-reverse; }
.swatch { display: inline-block; flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--px); vertical-align: 1px; }
.p1 { --c: var(--p1); } .p2 { --c: var(--p2); } .p3 { --c: var(--p3); } .p4 { --c: var(--p4); }
.p5 { --c: var(--p5); } .p6 { --c: var(--p6); } .p7 { --c: var(--p7); } .p8 { --c: var(--p8); } .px { --c: var(--px); }
.swatch[class*=" p"] { background: var(--c); }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 14px; list-style: none; margin: 0; padding: 0; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 12px; box-shadow: var(--shadow); display: flex; gap: 12px; }
.card .shot { flex: none; width: 96px; }
.card .shot.portrait { width: 56px; }
.card h3 { display: flex; align-items: center; gap: 8px; font-size: 1.05rem; }
.card p { margin: 4px 0 0; font-size: .9rem; }
.card .profile { color: var(--muted); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.shot { display: block; }
.shot img { display: block; width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--line); background: var(--panel-2); }
.findings { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px; }
.finding { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 16px; box-shadow: var(--shadow); display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 16px; }
.finding h3 { display: flex; gap: 10px; align-items: baseline; font-size: 1.05rem; }
.rank { flex: none; display: inline-grid; place-items: center; min-width: 26px; height: 26px; padding: 0 6px; border-radius: 13px; background: var(--panel-2); font-size: .85rem; font-weight: 700; }
.finding p { margin: 8px 0 0; }
.details { overflow-wrap: anywhere; }
.meta { color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
.proofs { display: flex; gap: 10px; align-items: flex-start; }
.proofs figure { margin: 0; width: 260px; }
.proofs figure.portrait { width: 104px; }
.proofs figcaption { color: var(--muted); font-size: .8rem; margin-top: 4px; }
.checks { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 6px; }
.checks li { font-size: .9rem; overflow-wrap: anywhere; }
.badge { display: inline-block; font-size: .75rem; font-weight: 650; line-height: 1.5; padding: 0 7px; border-radius: 9px; margin-right: 6px; white-space: nowrap; }
.badge.bad { color: var(--bad); background: var(--bad-bg); }
.badge.ok { color: var(--ok); background: var(--ok-bg); }
.badge.warn { color: var(--warn); background: var(--warn-bg); }
.badge.plain { color: var(--muted); background: var(--panel-2); }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; margin: 18px 0 0; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; box-shadow: var(--shadow); }
.facts dt { color: var(--muted); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.path { margin: 0 0 24px; }
.path h3 { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; font-size: 1.05rem; }
.path .meta { margin: 4px 0 10px; }
.strip { display: flex; gap: 14px; overflow-x: auto; list-style: none; margin: 0; padding: 4px 2px 14px; scroll-snap-type: x proximity; }
.frame { flex: none; width: 300px; scroll-snap-align: start; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 8px; box-shadow: var(--shadow); }
.frame.portrait { width: 196px; }
.frame.text { width: 220px; }
.frame .act { margin: 8px 2px 0; font-size: .9rem; font-weight: 600; overflow-wrap: anywhere; }
.frame .num { display: inline-grid; place-items: center; min-width: 20px; height: 20px; margin-right: 6px; border-radius: 10px; background: var(--panel-2); font-size: .75rem; }
.frame p { margin: 4px 2px 0; font-size: .85rem; overflow-wrap: anywhere; }
.frame .why { font-style: italic; color: var(--muted); }
.frame .checks { margin: 6px 2px 0; }
.frame .checks li { font-size: .82rem; }
.frame .error { color: var(--bad); }
.frame .noshot { display: grid; place-items: center; min-height: 80px; border: 1px dashed var(--line); border-radius: 8px; color: var(--muted); font-size: .85rem; padding: 8px; text-align: center; }
.events { list-style: none; margin: 6px 2px 0; padding: 0; font-size: .8rem; color: var(--muted); }
.events li { overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow); }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
th, td { text-align: left; vertical-align: top; padding: 9px 12px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
td ul { margin: 0; padding-left: 18px; }
td code { white-space: nowrap; overflow-wrap: normal; }
.empty { color: var(--muted); background: var(--panel); border: 1px dashed var(--line); border-radius: 12px; padding: 14px 16px; margin: 0; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 22px; list-style: none; margin: 0 0 12px; padding: 0; }
.legend li { display: flex; align-items: center; gap: 8px; }
.sample { flex: none; }
.sample .line, .sitemap .line { fill: none; stroke: var(--c); stroke-linejoin: round; }
.sample .tip, .sitemap marker path, .sitemap .tag circle { fill: var(--c); }
.map-wrap { overflow-x: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow); }
.sitemap { display: block; max-width: none; }
.sitemap .halo { fill: none; stroke: var(--panel); stroke-linejoin: round; }
.sitemap .screen-card { fill: var(--panel-2); stroke: var(--line); }
.sitemap .thumb { fill: none; stroke: var(--line); }
.sitemap .noshot { fill: var(--panel); stroke: var(--line); stroke-dasharray: 3 3; }
.sitemap text { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; fill: var(--text); }
.sitemap .screen-path { font-size: 12.5px; font-weight: 600; }
.sitemap .screen-title { font-size: 11px; fill: var(--muted); }
.sitemap .tag text, .sitemap .more { font-size: 10.5px; }
.sitemap .more { fill: var(--muted); }
.routes { margin: 12px 0 0; }
.routes summary { cursor: pointer; color: var(--accent); width: max-content; max-width: 100%; }
.routes summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
.routes .table-wrap { margin-top: 10px; }
td .sample { vertical-align: middle; margin-right: 6px; }
.status { margin: 6px 0 0; }
h3.sub { margin: 22px 0 0; }
.list { margin: 8px 0 0; padding-left: 20px; }
.list li { margin: 4px 0; overflow-wrap: anywhere; }
@media (max-width: 720px) {
  main { padding: 18px 14px 40px; }
  h1 { font-size: 1.4rem; }
  .top { padding: 10px 14px; }
  .finding { grid-template-columns: minmax(0, 1fr); }
  .proofs figure { width: 200px; }
  .proofs figure.portrait { width: 90px; }
  .frame { width: 250px; }
  .frame.portrait { width: 168px; }
  .facts { grid-template-columns: minmax(0, 1fr); }
  .facts dd { margin-bottom: 6px; }
}
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
`;

function page(run: Run, title: string, current: string, body: string): string {
  const nav = [
    `<li><a href="index.html"${current === "index" ? ' aria-current="page"' : ""}>Overview</a></li>`,
    ...run.personas.map((p) => `<li><a href="${esc(p.page)}"${current === p.id ? ' aria-current="page"' : ""}><span class="swatch ${slot(p)}"></span>${esc(p.id)}</a></li>`),
  ].join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to the report</a>
<header class="top">
<a class="brand" href="index.html">${LOGO}<span>Test report</span></a>
<nav aria-label="Pages of this report"><ul>${nav}</ul></nav>
</header>
<main id="main">
${body}
</main>
<footer>
<p>Written by <code>enigma testers report</code> (enigma-testers) from the run folder <code>${esc(basename(run.dir))}</code>. Screenshots are in <code>runs/</code>, traces in <code>traces/</code>, tests in <code>tests/</code>.</p>
</footer>
</body>
</html>
`;
}

function checkItem(c: FrameCheck): string {
  return c.bug
    ? `<li><span class="badge bad">Bug</span>${esc(c.text)}: false when recorded</li>`
    : `<li><span class="badge ok">Check</span>${esc(c.text)}</li>`;
}

function frameHtml(run: Run, p: PersonaRun, f: Frame, n: number): string {
  const size = f.shot ? pngSize(join(run.dir, f.shot)) : undefined;
  const cls = !f.shot ? " text" : size && size[1] > size[0] ? " portrait" : "";
  const alt = `${p.id}'s screen after: ${f.action}${f.title ? `. Page: ${f.title}` : ""}`;
  const image = f.shot ? shot(run, f.shot, alt) : `<div class="noshot">${f.error ? "No screen: the command failed" : "No screenshot"}</div>`;
  return `<li class="frame${cls}">
${image}
<p class="act"><span class="num">${n}</span>${esc(f.action)}</p>
${f.why ? `<p class="why">“${esc(f.why)}”</p>` : ""}${f.error ? `<p class="error"><span class="badge bad">Failed</span>${esc(f.error)}</p>` : ""}${f.url ? `<p class="meta">${esc(f.url)}</p>` : ""}${f.checks.length ? `<ul class="checks">${f.checks.map(checkItem).join("")}</ul>` : ""}${
    f.flags.length ? `<p class="meta">Flagged: ${esc(f.flags.join(", "))}</p>` : ""
  }${f.events.length ? `<ul class="events" aria-label="What went wrong since the screen before">${f.events.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
</li>`;
}

function testLink(t: TraceInfo): string {
  if (!t.test) return `<span class="badge warn">No test file</span>run <code>enigma testers compile ${esc(t.file)}</code>`;
  const status =
    t.testStatus === "matches"
      ? ""
      : t.testStatus === "stale"
        ? ` <span class="badge warn">Out of date</span>run <code>enigma testers compile</code>`
        : ` <span class="badge warn">Trace does not compile</span>${esc(t.error ?? "")}`;
  return `<a href="${fileUrl(t.test)}"><code>${esc(t.test)}</code></a>${status}`;
}

/** Whether the compiled test of a bug's path reports it as a known bug, on every replay until it is fixed. */
const inTest = (b: Bug): boolean => !!b.trace.test && !!b.trace.testContent?.includes(`knownBug(${JSON.stringify(b.oracleId)}`);

function testBadge(f: Finding): string {
  if (f.bugs.some(inTest)) return `<span class="badge ok">Has a test</span>`;
  return f.bugs.length ? `<span class="badge warn">Bug recorded, no test file</span>` : `<span class="badge warn">No test yet</span>`;
}

/** The test that reports a bug, or what to run to write it. */
function bugTest(b: Bug): string {
  return inTest(b)
    ? `<a href="${fileUrl(b.trace.test as string)}"><code>${esc(b.trace.test)}</code></a> <span class="muted">(${esc(b.oracleId)})</span>`
    : `<span class="badge warn">No test file</span>run <code>enigma testers compile ${esc(b.trace.file)}</code>`;
}

/**
 * Which findings a test guards. A finding has a test when the tester recorded it with
 * `enigma testers bug` on a path that was saved: that path's test reports it as a known bug. A finding
 * that is only in a report has no test yet.
 */
function coverageHtml(run: Run): string {
  const linked = new Set(run.findings.flatMap((f) => f.bugs));
  const others = run.traces.flatMap((t) => t.bugs).filter((b) => !linked.has(b));
  if (!run.findings.length && !others.length) return `<p class="empty">No finding and no bug recorded.</p>`;
  const tested = run.findings.filter((f) => f.bugs.some(inTest)).length;
  const rows = run.findings.map((f, i) => {
    const status = f.bugs.length ? `${testBadge(f)}<ul>${f.bugs.map((b) => `<li>${bugTest(b)}</li>`).join("")}</ul>` : testBadge(f);
    const who = f.personas
      .map((id) => personaOf(run, id))
      .filter((p): p is PersonaRun => !!p)
      .map((p) => `<a href="${esc(p.page)}">${esc(p.id)}</a>`);
    return `<tr><td>${f.rank}</td><td><a href="#finding-${i + 1}">${inline(f.title)}</a></td><td>${who.join(", ") || '<span class="muted">not said</span>'}</td><td>${status}</td></tr>`;
  });
  const table = run.findings.length
    ? `<p>${tested} of ${plural(run.findings.length, "finding", "findings")} ${tested === 1 ? "has" : "have"} a test. A finding has one when the tester recorded it with <code>enigma testers bug</code> on a path that was saved: the path's test reports it as a known bug on every replay, until it is fixed. For one with no test yet, record the check that fails with <code>enigma testers bug</code> on the step where the problem shows, then <code>enigma testers save</code> the path.</p>
<div class="table-wrap" role="region" aria-label="Findings and their tests" tabindex="0"><table>
<thead><tr><th scope="col">#</th><th scope="col">Finding</th><th scope="col">Seen by</th><th scope="col">Test</th></tr></thead>
<tbody>${rows.join("\n")}</tbody>
</table></div>`
    : "";
  const extra = others.length
    ? `<h3 class="sub">Known bugs that no finding names</h3>
<ul class="list">${others.map((b) => `<li>${esc(describeCheck(b.check))}, in ${esc(b.persona)}'s path <code>${esc(b.trace.name)}</code>, step ${b.stepNumber}: ${bugTest(b)}</li>`).join("")}</ul>`
    : "";
  return `${table}${extra}`;
}

/** The site map, its legend, and the routes in words for those who do not see it. */
function mapHtml(run: Run, map: SiteMap): string {
  if (!map.screens.length) {
    return `<p class="empty">No site map: it is drawn from the run log of each persona (<code>runs/&lt;persona&gt;/log.jsonl</code>), and this run has none.</p>`;
  }
  const label = new Map(map.screens.map((s) => [s.key, s.label]));
  const legend = map.personas.map((mp) => {
    const p = personaOf(run, mp.id);
    return `<li>${lineSample(mp.slot)}<span><a href="${esc(p?.page ?? "")}">${esc(mp.id)}</a> <span class="muted">${esc([p?.device, lineStyle(mp.slot).name].filter(Boolean).join(", "))}</span></span></li>`;
  });
  const routes = map.routes.map((r) => {
    const mp = map.personas.find((x) => x.id === r.persona);
    return `<tr><td>${mp ? lineSample(mp.slot) : ""}${esc(r.persona)}</td><td>${r.saved ? `<code>${esc(r.label)}</code>` : esc(r.label)}</td><td>${r.screens.map((k) => esc(label.get(k) ?? k)).join(" → ")}</td></tr>`;
  });
  return `<p class="muted">Each card is a screen: a page of the site, by its address without the query. Each line is the route of one persona, in its color and dash, with an arrow at the end of each move. Columns count the moves from the start page.</p>
<ul class="legend" aria-label="Personas on the map">${legend.join("")}</ul>
<div class="map-wrap" role="region" aria-label="Site map" tabindex="0">
${mapSvg(map, layoutMap(map), fileUrl)}
</div>
${map.left.length ? `<p class="muted">Not on the map: ${map.left.map((l) => `${esc(l.id)} (${esc(l.reason)})`).join(", ")}.</p>` : ""}
<details class="routes"><summary>The routes in words</summary>
<div class="table-wrap" role="region" aria-label="The routes in words" tabindex="0"><table>
<thead><tr><th scope="col">Persona</th><th scope="col">Path</th><th scope="col">Screens, in order</th></tr></thead>
<tbody>${routes.join("\n")}</tbody>
</table></div>
</details>`;
}

/** One problem, with its proof: the screenshots it names (or those of its bugs) and the checks that failed. */
function findingHtml(run: Run, f: Finding, id: string, withPersonas: boolean): string {
  const screens = f.screens.length ? f.screens : [...new Set(f.bugs.flatMap((b) => b.screens))].filter((s) => existsSync(join(run.dir, s)));
  const proofs = screens.slice(0, 2).map((s) => {
    const owner = s.split("/")[1] ?? "";
    const size = pngSize(join(run.dir, s));
    return `<figure${size && size[1] > size[0] ? ' class="portrait"' : ""}>${shot(run, s, `Screenshot ${basename(s)} of ${owner}, the proof of: ${f.title}`)}<figcaption>${esc(owner)}, ${esc(basename(s))}</figcaption></figure>`;
  });
  const who = f.personas
    .map((id) => personaOf(run, id))
    .filter((p): p is PersonaRun => !!p)
    .map((p) => `<a href="${esc(p.page)}">${esc(p.id)}</a> (${esc(p.device ?? "device unknown")})`);
  const failed = f.bugs.map(
    (b) =>
      `<li><span class="badge bad">Check that failed</span>${esc(describeCheck(b.check))}, in ${esc(b.persona)}'s path <code>${esc(b.trace.name)}</code>, step ${b.stepNumber} (<code>${esc(b.oracleId)}</code>)</li>`,
  );
  return `<li class="finding" id="${esc(id)}">
<div>
<h3><span class="rank" aria-hidden="true">${f.rank}</span><span>${inline(f.title)}</span></h3>
${f.details.length ? `<p class="details">${f.details.map(inline).join("<br>")}</p>` : ""}
<p class="meta status">${testBadge(f)}${withPersonas && who.length ? `Seen by ${who.join(", ")}` : ""}</p>${f.pages.length ? `<p class="meta">Page: ${f.pages.map(esc).join(", ")}</p>` : ""}
${failed.length ? `<ul class="checks">${failed.join("")}</ul>` : ""}
</div>
${proofs.length ? `<div class="proofs">${proofs.join("")}</div>` : ""}
</li>`;
}

function testsTable(run: Run, traces: TraceInfo[], withPersona: boolean): string {
  if (!traces.length) return `<p class="empty">No path was saved: there is no trace in <code>traces/</code>.</p>`;
  const rows = traces.map((t) => {
    const p = personaOf(run, t.persona);
    const bugs = t.bugs.length ? `<ul>${t.bugs.map((b) => `<li>${esc(describeCheck(b.check))} <span class="muted">(${esc(b.oracleId)})</span></li>`).join("")}</ul>` : `<span class="muted">none</span>`;
    return `<tr>${withPersona ? `<td>${p ? `<a href="${esc(p.page)}">${esc(t.persona)}</a>` : esc(t.persona)}</td>` : ""}<td><code>${esc(t.name)}</code></td><td>${t.steps.length}</td><td>${t.checks}</td><td>${bugs}</td><td>${testLink(t)}</td></tr>`;
  });
  return `<div class="table-wrap" role="region" aria-label="Paths saved and their tests" tabindex="0"><table>
<thead><tr>${withPersona ? "<th scope=\"col\">Persona</th>" : ""}<th scope="col">Path</th><th scope="col">Steps</th><th scope="col">Checks</th><th scope="col">Known bugs</th><th scope="col">Test</th></tr></thead>
<tbody>${rows.join("\n")}</tbody>
</table></div>`;
}

export function renderIndex(run: Run): string {
  const paths = run.traces.length;
  const shots = run.personas.reduce((n, p) => n + p.shots.length, 0);
  const devices = run.personas.map((p) => `${p.id} (${p.device ?? "device unknown"})`).join(", ");
  const heading = run.siteTitle ?? run.site ?? "A website";
  const lead = [
    run.site && run.siteTitle ? run.site : undefined,
    day(run.date),
    `${plural(run.personas.length, "persona", "personas")}: ${devices || "none"}`,
  ].filter(Boolean);
  const map = buildMap(run);
  const stats: [string, number][] = [
    ["personas", run.personas.length],
    ...(map.screens.length ? [["screens", map.screens.length] as [string, number]] : []),
    ["findings", run.findings.length],
    ["findings with a test", run.findings.filter((f) => f.bugs.some(inTest)).length],
    ["paths saved as tests", paths],
    ["screenshots", shots],
  ];
  const personas = run.personas.map((p) => {
    const first = p.paths.flatMap((x) => x.frames).find((f) => f.shot)?.shot ?? p.shots[0];
    const counts = [plural(p.traces.length, "path saved", "paths saved"), plural(p.findings.length, "finding", "findings"), plural(p.shots.length, "screenshot", "screenshots")];
    return `<li class="card">${first ? shot(run, first, `${p.id}'s first screen`) : ""}<div>
<h3><span class="swatch ${slot(p)}"></span><a href="${esc(p.page)}">${esc(p.id)}</a></h3>
<p>${esc(deviceLine(p))}</p>
${p.profile ? `<p class="profile">${esc(p.profile)}</p>` : ""}
<p class="muted">${esc(counts.join(" · "))}</p>
</div></li>`;
  });
  const findings = run.findings.length
    ? `<p class="muted">${run.merged ? "From <code>REPORT.md</code>, the report merged across personas." : "From each tester's <code>report.md</code>: there is no merged <code>REPORT.md</code>. The first problem of each persona comes first."}</p>
<ol class="findings">${run.findings.map((f, i) => findingHtml(run, f, `finding-${i + 1}`, true)).join("\n")}</ol>`
    : `<p class="empty">No problem written in ${run.merged ? "<code>REPORT.md</code>" : "the testers' reports"}.</p>`;
  return page(
    run,
    `Test report: ${heading}`,
    "index",
    `<section aria-labelledby="title">
<p class="eyebrow">Test report</p>
<h1 id="title">${esc(heading)}</h1>
<p class="lead">${esc(lead.join(" · "))}</p>
<dl class="stats">${stats.map(([label, n]) => `<div class="stat"><dt>${esc(label)}</dt><dd>${n}</dd></div>`).join("")}</dl>
</section>
<section aria-labelledby="personas">
<h2 id="personas">Personas</h2>
${personas.length ? `<ul class="cards">${personas.join("\n")}</ul>` : `<p class="empty">No persona in <code>runs/</code>.</p>`}
</section>
<section aria-labelledby="map">
<h2 id="map">Site map</h2>
${mapHtml(run, map)}
</section>
<section aria-labelledby="findings">
<h2 id="findings">Findings, most serious first</h2>
${findings}
</section>
<section aria-labelledby="coverage">
<h2 id="coverage">Findings and their tests</h2>
${coverageHtml(run)}
</section>
<section aria-labelledby="tests">
<h2 id="tests">Paths saved as tests</h2>
${testsTable(run, [...run.personas.flatMap((p) => p.traces), ...run.traces.filter((t) => !personaOf(run, t.persona))], true)}
</section>`,
  );
}

export function renderPersona(run: Run, p: PersonaRun): string {
  const s = p.summary;
  const started = str(s?.started);
  const ended = str(s?.ended);
  const minutes = started && ended ? Math.round((Date.parse(ended) - Date.parse(started)) / 60000) : undefined;
  const facts: [string, string | undefined][] = [
    ["Device", p.device ? `${p.device}${p.engine ? ` (${p.engine})` : ""}` : undefined],
    ["Language", p.locale],
    ["Settings", p.settings.length ? p.settings.join(", ") : "none"],
    ["Goal", p.goal],
    ["Run", started ? `${day(started)}, ${clock(started)} to ${clock(ended) ?? "?"} UTC${minutes !== undefined && !Number.isNaN(minutes) ? ` (${minutes} min)` : ""}` : undefined],
    [
      "Commands",
      typeof s?.commands === "number" ? `${s.commands} commands, ${typeof s.screenshots === "number" ? s.screenshots : p.shots.length} screenshots, ${typeof s.failed === "number" ? s.failed : 0} failed` : undefined,
    ],
  ];
  const paths = p.paths.length
    ? p.paths
        .map((path, i) => {
          const t = path.trace;
          const bugs = path.frames.reduce((n, f) => n + f.checks.filter((c) => c.bug).length, 0);
          const failed = path.frames.filter((f) => f.error).length;
          const meta = [
            plural(path.frames.filter((f) => f.shot).length, "screen", "screens"),
            failed ? plural(failed, "failed command", "failed commands") : "",
            path.saved ? (t ? `test: ${testLink(t)}` : "saved") : path.label === "Not saved" ? "explored after the last save, not saved as a path" : "screenshots that no saved path shows",
            bugs ? `<span class="badge bad">${plural(bugs, "bug", "bugs")}</span>` : "",
          ].filter(Boolean);
          return `<article class="path" aria-labelledby="path-${i + 1}">
<h3 id="path-${i + 1}">${path.saved ? `<span class="muted">Path</span> <code>${esc(path.label)}</code>` : esc(path.label)}</h3>
<p class="meta">${meta.join(" · ")}</p>
<ol class="strip" tabindex="0" aria-label="${esc(`Screens of ${path.saved ? `the path ${path.label}` : path.label.toLowerCase()}, in order`)}">
${path.frames.map((f, n) => frameHtml(run, p, f, n + 1)).join("\n")}
</ol>
</article>`;
        })
        .join("\n")
    : `<p class="empty">No screen recorded for ${esc(p.id)}.</p>`;
  const findings = p.findings.length
    ? `<ol class="findings">${p.findings.map((f, i) => findingHtml(run, f, `finding-${i + 1}`, false)).join("\n")}</ol>`
    : `<p class="empty">${p.report ? "No problem written in this tester's report." : "This tester wrote no report."}</p>`;
  return page(
    run,
    `${p.id}: test report`,
    p.id,
    `<section aria-labelledby="title">
<p class="eyebrow">Persona</p>
<h1 id="title"><span class="swatch ${slot(p)}"></span> ${esc(p.id)}</h1>
${p.profile ? `<p class="lead">${esc(p.profile)}</p>` : ""}
<dl class="facts">${facts
      .filter(([, v]) => v)
      .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
      .join("")}</dl>
</section>
<section aria-labelledby="paths">
<h2 id="paths">Paths, screen by screen</h2>
${p.log ? "" : `<p class="muted">From the traces: this run has no run log (<code>runs/${esc(p.id)}/log.jsonl</code>), so only the saved steps are shown, each with the last screen taken on it.</p>`}
${paths}
</section>
<section aria-labelledby="findings">
<h2 id="findings">Findings</h2>
${p.report ? `<p class="muted">From the tester's report, <a href="${fileUrl(p.report)}"><code>${esc(p.report)}</code></a>, most serious first.</p>` : ""}
${findings}
</section>
<section aria-labelledby="tests">
<h2 id="tests">Paths saved and their tests</h2>
${testsTable(run, p.traces, false)}
</section>`,
  );
}

/** Writes report/index.html and one page per persona into the run folder. Returns the path of index.html. */
export function writeReport(dir: string): string {
  const run = readRun(resolve(dir));
  const out = join(run.dir, "report");
  mkdirSync(out, { recursive: true });
  for (const p of run.personas) writeFileSync(join(out, p.page), renderPersona(run, p));
  const index = join(out, "index.html");
  writeFileSync(index, renderIndex(run));
  return index;
}
