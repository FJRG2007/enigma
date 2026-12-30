/**
 * Compiles a trace to a Playwright test (https://playwright.dev): a plain `.spec.ts`
 * file that runs with `npx playwright test`, without this plugin and without a model.
 *
 * Pure: the same trace gives the same bytes (ECR law L1). Each step maps to one
 * `test.step` block, and the source map says which lines (law L3). A secret is
 * written by name and read from the environment at replay time (law L7). A one-time
 * code is too: its variable holds a command, which the test runs when it types the code.
 */
import { sourceOf } from "./a11y";
import { frameSelector, hashTrace, isParamRef, parseTrace, type Action, type Browser, type Check, type Oracle, type Target, type Text, type Trace } from "./trace"; // enigma: kept as upstream, so a refresh stays a small diff

export interface SourceRange {
  stepId: string;
  startLine: number;
  endLine: number;
}

export interface CompiledTest {
  target: "playwright";
  path: string;
  content: string;
  traceHash: string;
  sourceMap: SourceRange[];
}

const q = (value: string): string => JSON.stringify(value);
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

function text(value: Text): string {
  return isParamRef(value) ? `param(${q(value.param)})` : q(value);
}

function locator(target: Target): string {
  // An element of an iframe is found through each iframe it is in, from the outermost
  let scope = "page";
  for (const f of target.frame ?? []) {
    scope = f.nth === undefined ? `${scope}.frameLocator(${q(frameSelector(f))})` : `${scope}.locator(${q(frameSelector(f))}).nth(${f.nth}).contentFrame()`;
  }
  let base: string;
  if ("testId" in target) base = `${scope}.getByTestId(${q(target.testId)})`;
  else if ("role" in target) base = target.name === undefined ? `${scope}.getByRole(${q(target.role)})` : `${scope}.getByRole(${q(target.role)}, { name: ${text(target.name)}, exact: true })`;
  else if ("label" in target) base = `${scope}.getByLabel(${text(target.label)}, { exact: true })`;
  else if ("placeholder" in target) base = `${scope}.getByPlaceholder(${text(target.placeholder)}, { exact: true })`;
  else base = `${scope}.getByText(${text(target.text)}, { exact: true })`;
  return target.nth === undefined ? base : `${base}.nth(${target.nth})`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/** The files of an upload, found in the fixtures folder when the test runs. */
function fixtures(files: string[]): string {
  const paths = files.map((file) => `fixture(${q(file)})`);
  return paths.length === 1 ? (paths[0] as string) : `[${paths.join(", ")}]`;
}

/**
 * The lines of one action. `page` is the tab the path is in: a tab step points it to another one.
 * `commands`: the params whose variable holds a command that prints the value (typeCode).
 */
function actionLines(action: Action, commands: Set<string>): string[] {
  switch (action.kind) {
    case "goto":
      return [`await page.goto(${q(action.path)});`];
    case "click":
      return [`await ${locator(action.target)}.click();`];
    case "hover":
      return [`await ${locator(action.target)}.hover();`];
    case "fill":
      if (isParamRef(action.text) && commands.has(action.text.param)) return [`await typeCode(${locator(action.target)}, ${q(action.text.param)});`];
      return [`await ${locator(action.target)}.fill(${action.text === "" ? '""' : text(action.text)});`];
    case "select":
      return [`await ${locator(action.target)}.selectOption({ label: ${text(action.option)} });`];
    case "check":
      return [`await ${locator(action.target)}.check();`];
    case "uncheck":
      return [`await ${locator(action.target)}.uncheck();`];
    case "upload":
      return [`await ${locator(action.target)}.setInputFiles(${fixtures(action.files)});`];
    case "drag":
      return [`await ${locator(action.target)}.dragTo(${locator(action.to)});`];
    case "press":
      return [`await page.keyboard.press(${q(action.key)});`];
    case "scroll":
      if (action.target) return [`await scrollArea(${locator(action.target)}, ${q(action.direction)});`];
      if (action.direction === "left" || action.direction === "right") return [`await page.evaluate(() => window.scrollBy(${action.direction === "left" ? "-" : ""}Math.round(window.innerWidth * 0.6), 0));`];
      return [`await page.evaluate(() => window.scrollBy(0, ${action.direction === "up" ? "-" : ""}Math.round(window.innerHeight * 0.6)));`];
    case "back":
      return ["await page.goBack();"];
    case "switchTab":
      return [`page = await tab(context, ${action.tab});`];
    case "closeTab":
      return ["await page.close();", "page = await tab(context, 1);"];
    case "dialog":
      // Set up before the action that opens the dialog: that action waits until the dialog is answered
      if (action.answer === "dismiss") return ["answerNextDialog(page, (dialog) => dialog.dismiss());"];
      return [`answerNextDialog(page, (dialog) => dialog.accept(${action.text === undefined ? "" : action.text === "" ? '""' : text(action.text)}));`];
  }
}

function usesTabs(trace: Trace): boolean {
  return trace.steps.some((s) => s.action.kind === "switchTab" || s.action.kind === "closeTab");
}

function scrollsBoxes(trace: Trace): boolean {
  return trace.steps.some((s) => s.action.kind === "scroll" && s.action.target !== undefined);
}

function usesDialogs(trace: Trace): boolean {
  const oracles = [...trace.invariants, ...trace.steps.flatMap((s) => s.checkpoints)];
  return trace.steps.some((s) => s.action.kind === "dialog") || oracles.some((o) => o.check.kind === "dialog");
}

/**
 * One assertion. `options` (such as a shorter timeout for a known bug) goes last in the matcher's
 * arguments, or to expect.poll for a measured check: it measures again until the check holds.
 */
function checkLine(check: Check, options?: string): string {
  const last = (args: string): string => [args, options].filter(Boolean).join(", ");
  const poll = options ? `, ${options}` : "";
  switch (check.kind) {
    case "targetSize":
    case "accessibleName":
    case "textContrast":
      return `await expect.poll(() => problems(${locator(check.target)}, ${check.kind})${poll}).toEqual([]);`;
    case "zoom":
      return `await expect.poll(() => problemsAtZoom(page)${poll}).toEqual([]);`;
    case "reducedMotion":
      return `await expect.poll(() => problemsWithReducedMotion(page${check.target ? `, ${locator(check.target)}` : ""})${poll}).toEqual([]);`;
    case "visible":
      return `await expect(${locator(check.target)}).toBeVisible(${last("")});`;
    case "focused":
      return `await expect(${locator(check.target)}).toBeFocused(${last("")});`;
    case "notVisible":
      return `await expect(${locator(check.target)}.filter({ visible: true })).toHaveCount(${last("0")});`;
    case "url":
      // A path with a hash (#/active) must match it; a path without one matches any hash
      return `await expect(page).toHaveURL(${last(`/^[^:]+:\\/\\/[^/]+${escapeRegExp(check.path)}${check.path.includes("#") ? "" : "(#.*)?"}$/`)});`;
    case "title":
      return `await expect(page).toHaveTitle(${last(text(check.text))});`;
    case "dialog":
      // Polled: a dialog can open a moment after the action, from a timer
      return `await expect.poll(() => lastDialog(page)${options ? `, ${options}` : ""}).toBe(${text(check.message)});`;
  }
}

function oracleLines(oracle: Oracle, indent: string): string[] {
  if (oracle.observed === "failed") {
    return [
      `${indent}// Known bug ${oneLine(oracle.id)}: this check was false when the path was recorded.`,
      `${indent}await knownBug(${q(oracle.id)}, async () => {`,
      `${indent}  ${checkLine(oracle.check, "{ timeout: 2000 }")}`,
      `${indent}});`,
    ];
  }
  return [`${indent}${checkLine(oracle.check)} // ${oneLine(oracle.id)}`];
}

/**
 * The engine Playwright opens a device in (its defaultBrowserType), told from the device's name so
 * that the compiler needs no Playwright. tests/compile.test.ts checks it against Playwright's list.
 */
export function deviceEngine(device: string): Browser {
  if (device.startsWith("Desktop Firefox")) return "firefox";
  if (/^(Desktop Safari|iPhone|iPad|BlackBerry|Blackberry|Galaxy Note (3|II)|Galaxy S III|Kindle Fire|Nokia N9)/.test(device)) return "webkit";
  return "chromium";
}

/** Where the persona's browser comes from: a Playwright device and the person's settings. */
function useLines(trace: Trace, origin: string | undefined): string[] {
  const context = trace.persona.context ?? {};
  const device = typeof context.device === "string" ? context.device : "Desktop Chrome";
  const options = [`...devices[${q(device)}]`];
  // A persona on another engine than its device's. defaultBrowserType rather than browserName: it
  // picks the engine when the replay config does not, and a config's per-engine projects still choose.
  if (typeof context.browser === "string" && context.browser !== deviceEngine(device)) options.push(`defaultBrowserType: ${q(context.browser)}`);
  if (trace.persona.locale) options.push(`locale: ${q(trace.persona.locale)}`);
  if (context.theme === "dark" || context.theme === "light") options.push(`colorScheme: ${q(context.theme)}`);
  if (context.reduceMotion === true) options.push('reducedMotion: "reduce"');
  if (context.increaseContrast === true) options.push('contrast: "more"');
  options.push(`baseURL: process.env.BASE_URL${origin ? ` ?? ${q(origin)}` : ""}`);
  return ["test.use({", ...options.map((o) => `  ${o},`), "});"];
}

/** Compiles one trace. `origin` is the address the path was recorded on, used when BASE_URL is not set. */
export function compileToPlaywright(value: unknown): CompiledTest {
  const trace = parseTrace(value);
  const origin = typeof trace.evidence?.origin === "string" ? trace.evidence.origin : undefined;
  const params = trace.params.map((p) => p.name);
  const commands = new Set(trace.params.filter((p) => p.command === true).map((p) => p.name));
  const hasBug = trace.steps.some((s) => s.checkpoints.some((o) => o.observed === "failed"));
  const tabs = usesTabs(trace);
  const uploads = trace.steps.some((s) => s.action.kind === "upload");
  const dialogs = usesDialogs(trace);
  const boxes = scrollsBoxes(trace);
  const run = [...(params.length ? params.map((n) => `${n}=...`) : []), "BASE_URL=https://your.site", "npx playwright test <this file>"].join(" ");
  const measures = measuresOf(trace);
  // Only a path that uses tabs needs the browser context, and only the helpers a path uses need their types
  const locators = boxes || measures.some((m) => m.element) || commands.size > 0; // typeCode's field too
  const pages = tabs || dialogs || measures.some((m) => m.fn === "zoomLayout" || m.fn === "motion");
  const names = ["test", "expect", "devices", ...(tabs ? ["type BrowserContext"] : []), ...(dialogs ? ["type Dialog"] : []), ...(locators ? ["type Locator"] : []), ...(pages ? ["type Page"] : [])];

  const lines: string[] = [
    "// Compiled by enigma testers from an Explore-Compile-Replay trace.",
    `// Trace: ${oneLine(trace.id)}`,
    `// Trace hash: sha256:${hashTrace(trace)}`,
    "// Do not edit by hand. Change the trace and compile again.",
    `// Run: ${run}`,
    ...(commands.size ? ['import { execSync } from "node:child_process";'] : []),
    `import { ${names.join(", ")} } from "@playwright/test";`,
    ...(uploads ? ['import { dirname, join } from "node:path";'] : []),
    "",
    ...useLines(trace, origin),
  ];
  if (params.length) {
    lines.push(
      "",
      "/** A value given at replay time, never stored in the test. */",
      "function param(name: string): string {",
      "  const value = process.env[name];",
      "  if (value === undefined) throw new Error(`Set ${name} to replay this test`);",
      "  return value;",
      "}",
    );
  }
  if (commands.size) {
    lines.push(
      "",
      "/**",
      " * Types a one-time code. Once the site asks for it, the command in the variable `name` prints it",
      " * (from a test mailbox, say). It runs again every half second, for up to 15 s, until it prints one.",
      " */",
      "async function typeCode(field: Locator, name: string): Promise<void> {",
      "  await field.waitFor();",
      "  const command = param(name);",
      "  for (let tries = 0; tries < 30; tries++) {",
      "    try {",
      '      const code = execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }).trim();',
      "      if (code) return await field.fill(code);",
      "    } catch {",
      "      // no code yet: the site may still be sending it",
      "    }",
      "    await new Promise((resolve) => setTimeout(resolve, 500));",
      "  }",
      "  throw new Error(`The command in ${name} printed no code in 15 s: run it in a terminal to see why`);",
      "}",
    );
  }
  if (hasBug) {
    lines.push(
      "",
      "/** A bug written as a test: reported while it is there, without stopping the path; reported again once fixed. */",
      "async function knownBug(id: string, check: () => Promise<void>): Promise<void> {",
      "  try {",
      "    await check();",
      "  } catch {",
      '    test.info().annotations.push({ type: "known bug", description: `${id} is still there` });',
      "    return;",
      "  }",
      '  test.info().annotations.push({ type: "bug fixed", description: `${id} now holds: record it as held in the trace` });',
      "}",
    );
  }
  if (tabs) {
    // Waits for the tab instead of sleeping: the site may open it a moment after the click
    lines.push(
      "",
      "/** Tab n, counted from 1 in the order the tabs opened, once it is open. The steps after this one act in it. */",
      "async function tab(context: BrowserContext, n: number): Promise<Page> {",
      "  await expect.poll(() => context.pages().length, { message: `tab ${n} should be open` }).toBeGreaterThanOrEqual(n);",
      "  const page = context.pages()[n - 1] as Page;",
      "  await page.bringToFront();",
      '  await page.waitForLoadState("domcontentloaded");',
      "  return page;",
      "}",
    );
  }
  if (trace.steps.some((s) => s.action.kind === "switchTab" && s.action.closed)) {
    // A popup that closes itself: Playwright may say the tab is closed before the click returns
    lines.push(
      "",
      "/** Runs a step after which the site closes this tab, and waits until it is closed. */",
      "async function closesTab(page: Page, step: () => Promise<void>): Promise<void> {",
      "  await step().catch((error: Error) => {",
      "    if (!/closed/i.test(error.message)) throw error;",
      "  });",
      '  await expect.poll(() => page.isClosed(), { message: "the site should close this tab" }).toBe(true);',
      "}",
    );
  }
  if (uploads) {
    // Found from the test file, not from the folder the tests run in: test.info().file is
    // there in ES modules and CommonJS alike
    lines.push(
      "",
      "/** A file of the fixtures folder, the folder next to the one this test is in. */",
      "function fixture(name: string): string {",
      '  return join(dirname(test.info().file), "..", "fixtures", name);',
      "}",
    );
  }
  if (dialogs) {
    // One handler at a time, each handing over to the next: Playwright gives every dialog to all
    // the handlers waiting, and answers by itself the dialogs no handler waits for
    lines.push(
      "",
      "/** The answers the tester gave to the dialogs still to come, in order, and what the last dialog said. */",
      "type Dialogs = { answers: ((dialog: Dialog) => Promise<void>)[]; last?: string };",
      "const dialogs = new WeakMap<Page, Dialogs>();",
      "",
      "/** Answers the next dialog the page opens (alert, confirm, prompt) as the tester did, after the ones planned before it. */",
      "function answerNextDialog(page: Page, answer: (dialog: Dialog) => Promise<void>): void {",
      "  const planned: Dialogs = dialogs.get(page) ?? { answers: [] };",
      "  dialogs.set(page, planned);",
      "  planned.answers.push(answer);",
      "  if (planned.answers.length > 1) return; // the dialog before it hands over",
      "  const next = (dialog: Dialog): void => {",
      '    planned.last = dialog.message().replace(/[\\u200b\\u00ad]/g, "").trim().replace(/\\s+/g, " ");',
      "    const given = planned.answers.shift() as (dialog: Dialog) => Promise<void>;",
      '    if (planned.answers.length) page.once("dialog", next);',
      "    given(dialog).catch(() => {});",
      "  };",
      '  page.once("dialog", next);',
      "}",
      "",
      "/** What the last dialog the page opened said, with spaces and line breaks as single spaces. */",
      "function lastDialog(page: Page): string | undefined {",
      "  return dialogs.get(page)?.last;",
      "}",
    );
  }
  if (boxes) {
    // As the recorder does it (scrollArea in page.js): a wheel over the element, at once, by 60% of the box
    lines.push(
      "",
      "/** Scrolls as a mouse wheel or a swipe over the element does: the nearest box around it (itself first) that can still scroll that way, else the page. */",
      'async function scrollArea(target: Locator, direction: "up" | "down" | "left" | "right"): Promise<void> {',
      "  await target.evaluate((el, direction) => {",
      '    const down = direction === "down" || direction === "right";',
      '    const y = direction === "up" || direction === "down";',
      "    const doc = el.ownerDocument;",
      "    for (let box: Element | null = el; box && box !== doc.scrollingElement && box !== doc.body; box = box.parentElement) {",
      "      const s = getComputedStyle(box);",
      "      const room = y ? box.scrollHeight - box.clientHeight : box.scrollWidth - box.clientWidth;",
      "      const at = y ? box.scrollTop : box.scrollLeft;",
      "      if (!/auto|scroll|overlay/.test(y ? s.overflowY : s.overflowX) || room < 1 || (down ? at >= room - 1 : at <= 0)) continue;",
      "      const step = Math.round((y ? box.clientHeight : box.clientWidth) * 0.6) * (down ? 1 : -1);",
      '      box.scrollBy({ left: y ? 0 : step, top: y ? step : 0, behavior: "instant" });',
      "      return;",
      "    }",
      "    const view = doc.defaultView as Window;",
      "    const step = Math.round((y ? view.innerHeight : view.innerWidth) * 0.6) * (down ? 1 : -1);",
      '    view.scrollBy({ left: y ? 0 : step, top: y ? step : 0, behavior: "instant" });',
      "  }, direction);",
      "}",
    );
  }
  lines.push(...measureHelpers(measures));
  lines.push("", `test(${q(oneLine(`${trace.persona.id}: ${trace.persona.goal}`))}, async ({ ${tabs ? "page, context" : "page"} }) => {`);

  const sourceMap: SourceRange[] = [];
  for (const [i, step] of trace.steps.entries()) {
    const startLine = lines.length + 1;
    const title = oneLine(step.intent ? `${step.id}: ${step.intent}` : step.id);
    lines.push(`  await test.step(${q(title)}, async () => {`);
    const next = trace.steps[i + 1]?.action;
    // The site closes the tab during this step: the checks of the path run in the next tab
    const closes = next?.kind === "switchTab" && next.closed === true;
    if (closes) {
      lines.push("    await closesTab(page, async () => {");
      for (const line of actionLines(step.action, commands)) lines.push(`      ${line}`);
      lines.push("    });");
    } else {
      for (const line of actionLines(step.action, commands)) lines.push(`    ${line}`);
    }
    for (const oracle of step.checkpoints) lines.push(...oracleLines(oracle, "    "));
    if (!closes) for (const oracle of trace.invariants) lines.push(...oracleLines(oracle, "    "));
    lines.push("  });");
    sourceMap.push({ stepId: step.id, startLine, endLine: lines.length });
  }
  lines.push("});", "");
  if (measures.length) {
    // The functions run in the page come last, so that the path reads first
    const used = MEASURE_ORDER.filter((name) => measures.some((m) => m.fn === name));
    lines.splice(
      lines.length - 1,
      0,
      "",
      "// The measures of the accessibility checks above, run in the page. They are copied from",
      "// enigma testers, so that this test needs nothing but Playwright.",
      "",
      sourceOf("Measure"),
      ...used.flatMap((name) => ["", sourceOf(name)]),
    );
  }

  return {
    target: "playwright",
    path: `${trace.id}.spec.ts`,
    content: lines.join("\n"),
    traceHash: hashTrace(trace),
    sourceMap,
  };
}

/** The functions of a11y.ts a compiled test may carry, in the order it carries them. */
const MEASURE_ORDER = ["targetSize", "accessibleName", "textContrast", "zoomLayout", "motion"] as const;

interface UsedMeasure {
  fn: (typeof MEASURE_ORDER)[number];
  /** Measured on an element (a locator), not on the whole page. */
  element: boolean;
}

/** The measured checks of a trace, from its steps and its invariants. */
function measuresOf(trace: Trace): UsedMeasure[] {
  const out: UsedMeasure[] = [];
  for (const { check: c } of [...trace.steps.flatMap((s) => s.checkpoints), ...trace.invariants]) {
    if (c.kind === "targetSize" || c.kind === "accessibleName" || c.kind === "textContrast") out.push({ fn: c.kind, element: true });
    else if (c.kind === "zoom") out.push({ fn: "zoomLayout", element: false });
    else if (c.kind === "reducedMotion") out.push({ fn: "motion", element: c.target !== undefined });
  }
  return out;
}

/** The helpers the measured checks of a test call, each written once and only when used. */
function measureHelpers(measures: UsedMeasure[]): string[] {
  const lines: string[] = [];
  if (measures.some((m) => m.fn === "targetSize" || m.fn === "accessibleName" || m.fn === "textContrast")) {
    lines.push(
      "",
      "/** The problems an accessibility measure finds on an element now: none when its check holds. */",
      "async function problems(element: Locator, measure: (el: Element) => Measure): Promise<string[]> {",
      "  // Said as a problem rather than waited for, so that expect.poll measures again until the element is there",
      '  if ((await element.count()) === 0) return ["the element is not on the page"];',
      "  return (await element.evaluate(measure)).problems;",
      "}",
    );
  }
  if (measures.some((m) => m.fn === "zoomLayout")) {
    lines.push(
      "",
      "/** The layout problems at 200% zoom: the page in a viewport half as wide and half as high, as a browser zoomed to 200% lays it out. */",
      "async function problemsAtZoom(page: Page): Promise<string[]> {",
      "  const size = page.viewportSize();",
      '  if (!size) throw new Error("The zoom check needs a viewport: the device of this test gives one");',
      "  await page.setViewportSize({ width: Math.round(size.width / 2), height: Math.round(size.height / 2) });",
      "  try {",
      "    return (await page.evaluate(zoomLayout)).problems;",
      "  } finally {",
      "    await page.setViewportSize(size);",
      "  }",
      "}",
    );
  }
  if (measures.some((m) => m.fn === "motion")) {
    lines.push(
      "",
      "/** What still moves once the person asks for less motion: on the element, or on the whole page. */",
      "async function problemsWithReducedMotion(page: Page, element?: Locator): Promise<string[]> {",
      '  if (element && (await element.count()) === 0) return ["the element is not on the page"];',
      '  const asked = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);',
      '  if (!asked) await page.emulateMedia({ reducedMotion: "reduce" });',
      "  try {",
      '    return (await (element ?? page.locator("html")).evaluate(motion, !element)).problems;',
      "  } finally {",
      '    if (!asked) await page.emulateMedia({ reducedMotion: "no-preference" });',
      "  }",
      "}",
    );
  }
  return lines;
}

/** The trace hash a compiled test was made from, or undefined if the file was not compiled by us. */
export function hashInTest(content: string): string | undefined {
  return /^\/\/ Trace hash: sha256:([0-9a-f]{64})$/m.exec(content)?.[1];
}
