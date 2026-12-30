/**
 * `enigma testers replay`: the compiled tests run with Playwright and no model, without installing
 * anything in the project. The tests import `@playwright/test`, which Node looks for next to them,
 * so they run from a copy inside the testers' own folder, where it is installed.
 */
import { summarize } from "../app/cli";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { die, HOME, OUT, type Flags } from "./cli";
import { basename, dirname, join, relative } from "node:path";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

const ENGINES = ["chromium", "webkit", "firefox"];

interface JsonTest {
  projectName: string;
  results: { status: string; errors?: { message?: string; }[]; annotations?: { type: string; description?: string; }[]; steps?: { title: string; error?: unknown }[]; attachments?: { path?: string }[] }[];
}
interface JsonSuite {
  specs?: { title: string; file: string; tests: JsonTest[]; }[];
  suites?: JsonSuite[];
}

export interface PathResult {
  name: string;
  /** How many of its replays passed, and of how many. */
  passed: number;
  runs: number;
  notes: string[];
}

/** The check a known bug of a compiled test makes, as the test writes it: the line after its id. */
export function bugCheck(source: string, id: string): string {
  const lines = source.split("\n");
  const at = lines.findIndex((line) => line.includes(`knownBug(${JSON.stringify(id)}`));
  return at < 0 ? "" : (lines[at + 1] ?? "").trim().replace(/^await /, "").replace(/;$/, "");
}

/** The variables a compiled test reads its typed values from. */
const paramsOf = (source: string): string[] => [...source.matchAll(/(?:param|typeCode)\((?:.*, )?"([A-Za-z_][A-Za-z0-9_]*)"\)/g)].map((m) => m[1] as string);

/** What a replay says about each path, from Playwright's JSON report. A typed value never shows. */
export function readResults(report: JsonSuite, sourceOf: (file: string) => string = () => ""): PathResult[] {
  const specs = (suite: JsonSuite): NonNullable<JsonSuite["specs"]> => [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)];
  const paths = new Map<string, PathResult>();
  for (const spec of specs(report)) {
    const source = sourceOf(basename(spec.file));
    const hide = (text: string): string => paramsOf(source).reduce((t, name) => (process.env[name] ? t.replaceAll(process.env[name] as string, `[secret ${name}]`) : t), text);
    for (const test of spec.tests) {
      const name = `${basename(spec.file).replace(/\.spec\.ts$/, "")}${test.projectName ? ` (${test.projectName})` : ""}`;
      const path = paths.get(name) ?? { name, passed: 0, runs: 0, notes: [] };
      paths.set(name, path);
      path.runs++;
      const failed = test.results.find((r) => r.status !== "passed");
      if (!failed && test.results.length) path.passed++;
      const notes = test.results.flatMap((r) => (r.annotations ?? []).map((a) => {
        const check = bugCheck(source, (a.description ?? "").split(" ")[0] ?? "");
        return `${a.type}: ${a.description ?? ""}${check ? ` - ${check}` : ""}`;
      }));
      if (failed) {
        const step = failed.steps?.find((s) => s.error)?.title;
        const message = (failed.errors?.[0]?.message ?? failed.status).replace(/\u001b\[[0-9;]*m/g, "").split("\n").filter((l) => l.trim()).slice(0, 3).join(" ");
        notes.push(`${step ? `${step}: ` : ""}${message}`);
      }
      path.notes = [...new Set([...path.notes, ...notes.map(hide)])];
    }
  }
  return [...paths.values()];
}

/** A screenshot of a path that types a secret may show it: what Playwright kept of that failure goes. */
function dropSecretEvidence(report: JsonSuite, sourceOf: (file: string) => string, out: string): void {
  for (const spec of report.specs ?? []) {
    if (!paramsOf(sourceOf(basename(spec.file))).length) continue;
    for (const { path } of spec.tests.flatMap((t) => t.results.flatMap((r) => r.attachments ?? []))) {
      if (path && dirname(dirname(path)) === out) rmSync(dirname(path), { recursive: true, force: true });
    }
  }
  for (const suite of report.suites ?? []) dropSecretEvidence(suite, sourceOf, out);
}

/** The tests a word names: a file, or the id of a path. */
function chosen(words: string[]): string[] {
  const dir = join(OUT, "tests");
  const all = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".spec.ts")).sort() : [];
  if (!all.length) die(`No test in ${relative(process.cwd(), dir)}: a tester writes one with "enigma testers save"`);
  return words.length ? words.map((w) => all.find((f) => f === basename(w) || f === `${w}.spec.ts`) ?? die(`No test "${w}" in ${relative(process.cwd(), dir)}`)) : all;
}

export function replay(words: string[], flags: Flags): void {
  const files = chosen(words);
  const url = typeof flags.url === "string" ? flags.url : process.env.BASE_URL;
  if (url && !/^https?:\/\/[^\s]+$/.test(url)) die("--url takes an http(s) address");
  const times = flags.times === undefined ? 1 : Number(flags.times);
  if (!Number.isInteger(times) || times < 1 || times > 100) die("--times is a whole number from 1 to 100");
  const browsers = typeof flags.browsers === "string" ? flags.browsers.split(",").map((b) => b.trim()) : [];
  if (browsers.some((b) => !ENGINES.includes(b))) die(`--browsers takes engines among ${ENGINES.join(", ")}`);
  const home = join(HOME, "node_modules", "@playwright", "test");
  if (!existsSync(home)) die('Playwright is not installed: run "enigma testers setup"');
  const { devices } = createRequire(join(home, "package.json"))("@playwright/test") as { devices: Record<string, { isMobile?: boolean; }>; };
  const isPhone = (file: string): boolean => devices[/devices\["(.+?)"\]/.exec(readFileSync(join(OUT, "tests", file), "utf8"))?.[1] ?? ""]?.isMobile === true;

  const work = mkdtempSync(join(HOME, "replay-"));
  const out = join(OUT, "replay");
  let results: PathResult[] = [];
  try {
    mkdirSync(join(work, "tests"));
    for (const file of files) cpSync(join(OUT, "tests", file), join(work, "tests", file));
    if (existsSync(join(OUT, "fixtures"))) cpSync(join(OUT, "fixtures"), join(work, "fixtures"), { recursive: true });
    // With no engine asked for, each test runs on its persona's; Playwright has no phone emulation in Firefox
    const phones = files.filter(isPhone);
    const projects = browsers
      .filter((b) => b !== "firefox" || phones.length < files.length)
      .map((b) => ({ name: b, use: { browserName: b }, ...(b === "firefox" ? { testIgnore: phones.map((f) => `**/${f}`) } : {}) }));
    if (browsers.length && !projects.length) die("Every one of these tests emulates a phone, which Firefox cannot do: choose chromium or webkit");
    const report = join(work, "report.json");
    const config = {
      testDir: join(work, "tests"),
      outputDir: join(out, "results"),
      fullyParallel: true,
      repeatEach: times,
      retries: 0,
      reporter: [["json", { outputFile: report }]],
      // A trace records what a test types, secrets too: never by default
      use: { screenshot: "only-on-failure", trace: "off" },
      ...(projects.length ? { projects } : {}),
    };
    writeFileSync(join(work, "playwright.config.json"), JSON.stringify(config));
    writeFileSync(join(work, "playwright.config.cjs"), 'module.exports = require("./playwright.config.json");\n');
    console.log(`Replaying ${files.length} path(s)${url ? ` on ${url}` : ""}${times > 1 ? `, ${times} times each` : ""} ...`);
    const done = spawnSync(process.execPath, [join(home, "cli.js"), "test", "--config", join(work, "playwright.config.cjs")], {
      cwd: work,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...(url ? { BASE_URL: url } : {}) },
    });
    if (!existsSync(report)) die(`Playwright could not run the tests:\n${`${done.stdout}${done.stderr}`.slice(-1500)}`);
    const read = JSON.parse(readFileSync(report, "utf8")) as JsonSuite & { errors?: { message?: string; }[]; };
    const sourceOf = (file: string): string => readFileSync(join(OUT, "tests", file), "utf8");
    results = readResults(read, sourceOf);
    dropSecretEvidence(read, sourceOf, join(out, "results"));
    if (!results.length) die(`Playwright ran no test: ${read.errors?.[0]?.message ?? `${done.stderr}`.slice(-800)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "replay.json"), `${JSON.stringify({ at: new Date().toISOString(), url, times, results }, null, 2)}\n`);
  for (const r of results) {
    console.log(`${r.passed === r.runs ? "passed" : "FAILED"}  ${r.name}${r.runs > 1 ? `  ${r.passed} of ${r.runs}` : ""}`);
    for (const note of r.notes) console.log(`        ${note}`);
  }
  summarize(results.map((r) => ({ ok: r.passed === r.runs, name: r.name, notes: r.notes })));
  const failed = results.filter((r) => r.passed < r.runs).length;
  if (failed) die(`${failed} of ${results.length} path(s) no longer work. Screenshots, except of paths that type a secret: ${relative(process.cwd(), join(out, "results"))}`);
  console.log(`${results.length} path(s) still work`);
}
