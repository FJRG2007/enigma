/**
 * The run log of one persona, written by its browser server in <out>/runs/<persona>/, next to
 * the screenshots and the persona's report.md: what the tester did, when, and on which screen,
 * for a report or to measure a run after the fact.
 *
 * log.jsonl: one JSON object per line, appended after every command the server handles.
 *   at, n          when the command ended, and its number for this persona (from 1)
 *   command, args  the command and its arguments as the tester gave them; a text read from the
 *                  environment (--secret NAME, --param NAME) is logged as { "param": "NAME" }
 *   target         the element it used, as the screen list showed it: [n] role "name"
 *   ok, error      false and the message the tester saw, when it failed
 *   url, title     the page after the command
 *   screenshot     the file name of the screen taken after it, in the same folder
 *   step           the id of the trace step it recorded; expect and bug add oracle, check, observed
 *   measured, problems   for an accessibility check (size, name, contrast, zoom, motion): what it
 *                  measured, and why it does not hold; its screenshot rings what it measured
 *   path, trace, test   for save: the path name and the files written, relative to <out>
 *   events, flags  what went wrong since the previous screen, and counts of what the list flagged
 *   dialog         the dialog the page shows after the command and waits to be answered: type, message
 *                  (and value, what a prompt holds); the screenshot draws it over the last screen
 *   answered       for enigma testers dialog: the dialog answered (type, message), the answer, the text typed
 *                  in a prompt, and the step it recorded
 *   focus          after a key: where the focus is and whether a person can see it, as enigma testers printed it
 *   axe            for enigma testers axe: the rules of axe-core broken, as "impact: rule (number of elements)"
 *
 * run.json: a summary rewritten after every command: persona, device, engine, locale, site,
 * started, ended, and the numbers of commands, screenshots and failed commands, and the paths saved.
 *
 * A new `enigma testers start` for the same persona in the same folder resumes the run: a new `start` line
 * in the log, the earlier counts kept in the summary, screenshots numbered after the earlier ones.
 * The value of a secret is never written: wherever the page shows it (address, title, text, an
 * error), in any case, it is replaced by [secret NAME]. The browser server hides the same values
 * from what `enigma testers` prints, with `redact`, and keeps them out of the trace, with `secretIn`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface Summary {
  persona: string;
  device: string;
  engine: string;
  locale: string;
  site: string;
  started: string;
  ended: string;
  commands: number;
  screenshots: number;
  failed: number;
  paths: string[];
}

/** What the log reads from the recorder (browser.ts) after a command. */
export interface Seen {
  page: any;
  browser?: any;
  steps: { id: string }[];
  /** The element the command used, as listElements described it. */
  used?: { n: number; kind: string; role: string; name: string; text: string };
}

export interface RunSettings {
  url: string;
  outDir: string;
  device: string;
  persona: { id: string; locale?: string };
}

export class RunLog {
  dir: string;
  outDir: string;
  summary: Summary;
  secrets = new Map<string, string>();
  /** The last trace step seen, to tell which command recorded a new one. */
  lastStep?: { id: string };

  constructor(settings: RunSettings) {
    this.outDir = settings.outDir;
    this.dir = join(settings.outDir, "runs", settings.persona.id);
    const earlier = readSummary(join(this.dir, "run.json"));
    const started = earlier?.started ?? new Date().toISOString();
    this.summary = {
      persona: settings.persona.id,
      device: settings.device === "desktop" ? "Desktop Chrome" : settings.device,
      engine: "",
      locale: settings.persona.locale ?? "en-US",
      site: settings.url,
      started,
      ended: started,
      commands: earlier?.commands ?? 0,
      screenshots: earlier?.screenshots ?? 0,
      failed: earlier?.failed ?? 0,
      paths: earlier?.paths ?? [],
    };
  }

  /** The number of the last screenshot in the folder: the next screens go after it, so a resumed run overwrites none. */
  lastScreenshot(): number {
    const files = existsSync(this.dir) ? readdirSync(this.dir) : [];
    return Math.max(0, ...files.map((f) => /^(\d+)\.png$/.exec(f)?.[1]).filter((n) => n !== undefined).map(Number));
  }

  /** Logs one command and what the server answered. Never throws: a log that cannot be written must not stop the tester. */
  async command(rec: Seen, cmd: { do: string; args?: Record<string, unknown> }, out: Record<string, unknown>): Promise<void> {
    try {
      const entry = await this.entry(rec, cmd, out);
      const s = this.summary;
      s.engine = rec.browser?.browserType().name() ?? s.engine;
      s.ended = entry.at as string;
      s.commands += 1;
      if (entry.screenshot) s.screenshots += 1;
      if (!entry.ok) s.failed += 1;
      if (typeof entry.path === "string") s.paths.push(entry.path);
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(join(this.dir, "log.jsonl"), JSON.stringify(this.redact(entry)) + "\n");
      // Written then renamed, so that a reader never sees half a file
      const file = join(this.dir, "run.json");
      writeFileSync(`${file}.tmp`, JSON.stringify(this.redact(s), null, 2) + "\n");
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      console.error(`The run log could not be written: ${(e as Error).message}`);
    }
  }

  /** Keeps the secret values a command carries (a fill with --secret or --account), to hide them from then on. */
  learn(args: Record<string, unknown> | undefined): void {
    const { values, params } = args ?? {};
    for (const p of (Array.isArray(params) ? params : []) as { name: string; secret?: boolean }[]) {
      const value = (values as Record<string, unknown> | undefined)?.[p.name];
      if (p.secret && typeof value === "string" && value) this.secrets.set(p.name, value);
    }
  }

  async entry(rec: Seen, cmd: { do: string; args?: Record<string, unknown> }, out: Record<string, unknown>): Promise<Record<string, unknown>> {
    const at = new Date().toISOString();
    const { values: _, params: __, ...args } = cmd.args ?? {};
    this.learn(cmd.args);
    const ok = typeof out.error !== "string";
    const entry: Record<string, unknown> = { at, n: this.summary.commands + 1, command: cmd.do, args };
    if (rec.used) entry.target = `[${rec.used.n}] ${rec.used.kind === "text" ? "text" : rec.used.role || rec.used.kind} "${rec.used.name || rec.used.text}"`;
    entry.ok = ok;
    if (!ok) entry.error = out.error;
    Object.assign(entry, typeof out.url === "string" ? { url: out.url, title: out.title } : await where(rec.page));
    if (typeof out.screenshot === "string") entry.screenshot = basename(out.screenshot);
    const last = rec.steps[rec.steps.length - 1];
    const oracle = out.oracle as { id: string; check: unknown; observed?: string } | undefined;
    if (oracle && last) Object.assign(entry, { step: last.id, oracle: oracle.id, check: oracle.check, observed: oracle.observed ?? "held" });
    else if (last && last !== this.lastStep && cmd.do !== "save") entry.step = last.id; // save opens the next path: its first step is not this path's
    if (typeof out.measured === "string") entry.measured = out.measured;
    if (Array.isArray(out.problems) && out.problems.length) entry.problems = out.problems;
    this.lastStep = last;
    if (cmd.do === "save" && ok && typeof out.trace === "string") {
      // The test is the one `enigma testers save` compiles from the trace next (named like it, in tests/)
      const test = join(dirname(dirname(out.trace)), "tests", `${basename(out.trace, ".trace.json")}.spec.ts`);
      const fromOut = (file: string): string => relative(this.outDir, file).split(sep).join("/");
      Object.assign(entry, { path: args.name, trace: fromOut(out.trace), test: fromOut(test) });
    }
    if (Array.isArray(out.events) && out.events.length) entry.events = out.events;
    if (Array.isArray(out.rules)) entry.axe = (out.rules as { id: string; impact: string; elements: unknown[] }[]).map((r) => `${r.impact}: ${r.id} (${r.elements.length})`);
    if (out.focus && typeof (out.focus as { text?: unknown }).text === "string") entry.focus = (out.focus as { text: string }).text;
    if (Array.isArray(out.elements)) entry.flags = flags(out.elements, out.sideways === true);
    if (out.dialog) entry.dialog = out.dialog;
    if (out.answered) entry.answered = out.answered;
    return entry;
  }

  /** The value with every secret replaced by its name, in every text, also as written in an address. */
  redact(value: unknown): unknown {
    if (typeof value === "string") {
      let text = value;
      for (const [name, secret] of this.secrets) text = text.replace(secretPattern(secret, "gi"), `[secret ${name}]`);
      return text;
    }
    if (Array.isArray(value)) return value.map((v) => this.redact(v));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.redact(v)]));
    return value;
  }
}

/** A secret in a text: as typed, and as written in an address (%20 or + for a space), in any case. */
function secretPattern(secret: string, flags: string): RegExp {
  const encoded = encodeURIComponent(secret);
  const forms = [...new Set([secret, encoded, encoded.replace(/%20/g, "+")])].sort((a, b) => b.length - a.length);
  return new RegExp(forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), flags);
}

/** The name of a secret whose value is in a text of `value` (as `redact` finds them), or undefined. */
export function secretIn(secrets: Map<string, string>, value: unknown): string | undefined {
  const texts: string[] = [];
  const collect = (v: unknown): void => {
    if (typeof v === "string") texts.push(v);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(collect);
  };
  collect(value);
  for (const [name, secret] of secrets) {
    const pattern = secretPattern(secret, "i");
    if (texts.some((text) => pattern.test(text))) return name;
  }
  return undefined;
}

/** The counts of what the screen list flagged, as `enigma testers` prints them. */
function flags(elements: { kind: string; name: string; small?: boolean; placeholderOnly?: boolean }[], sideways: boolean): Record<string, unknown> {
  return {
    unnamed: elements.filter((e) => e.kind !== "text" && !e.name).length,
    placeholderOnly: elements.filter((e) => e.placeholderOnly).length,
    small: elements.filter((e) => e.small).length,
    sideways,
  };
}

/** The page's address and title now, for a command that took no screenshot. */
async function where(page: any): Promise<{ url?: string; title?: string }> {
  if (!page) return {};
  const done = new AbortController();
  const late = sleep(2000, undefined, { signal: done.signal }).catch(() => undefined);
  const title = await Promise.race([page.title().catch(() => undefined), late]);
  done.abort();
  return { url: page.url(), title };
}

/** The summary of an earlier run in the same folder, if there is a readable one. */
function readSummary(file: string): Partial<Summary> | undefined {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const count = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0);
    return {
      started: typeof s.started === "string" ? s.started : undefined,
      commands: count(s.commands),
      screenshots: count(s.screenshots),
      failed: count(s.failed),
      paths: Array.isArray(s.paths) ? s.paths.filter((p) => typeof p === "string") : [],
    };
  } catch {
    return undefined;
  }
}
