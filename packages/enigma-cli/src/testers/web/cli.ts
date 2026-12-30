/**
 * The commands a web tester uses (one browser per persona), and the compiler. Each command is a
 * separate process that talks to the persona's browser server (browser.ts), so an agent drives a
 * browser with plain shell commands. The usage text is in ../help.ts.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { enigmaHome } from "../../util"; // enigma: runs under plain tsx from any folder, where the alias does not resolve
import { ensureOut } from "../out";
import { selfCommand } from "../self";
import BUILT_IN_PERSONAS from "./personas.json";
import { ACCOUNTS_EXAMPLE, CODE_EXAMPLE, accountField, accountVariables, readAccounts, type Accounts } from "./accounts";
import { compileToPlaywright, hashInTest } from "./compile";
import { engineOf, personaError, type Devices, type Persona } from "./personas";
import type { SavedSignIn } from "./browser";
import type { Browser } from "./trace";

export const HOME = process.env.ENIGMA_TESTERS_HOME ?? join(enigmaHome(), ".enigma", "testers");
export const OUT = resolve(process.env.ENIGMA_TESTERS_OUT ?? "enigma-testers");
const RUN = join(OUT, "run");
export const PLAYWRIGHT_VERSION = "1.63.0";

export function die(message: string): never {
  console.error(message);
  process.exit(1);
}

export type Flags = Record<string, string | true>;

/** Splits argv into positional words and --flags (a flag takes the next word unless it is boolean). */
export function parse(argv: string[]): { words: string[]; flags: Record<string, string | true> } {
  const BOOLEAN = new Set(["all", "axe", "check", "dark", "reduce-motion", "increase-contrast", "signed-in", "keep-data", "force", "with-deps"]);
  const words: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (BOOLEAN.has(name)) flags[name] = true;
      else {
        const value = argv[++i];
        if (value === undefined) die(`--${name} needs a value`);
        flags[name] = value;
      }
    } else words.push(arg);
  }
  return { words, flags };
}

/** The project's own personas: enigma-testers/personas.json, a list like the built-in one. */
const PERSONAS_FILE = join(OUT, "personas.json");

/** The built-in personas and the project's own; a project persona replaces the built-in one of the same id. */
export function personas(): Persona[] {
  const own = existsSync(PERSONAS_FILE) ? readPersonas() : [];
  const ids = new Set(own.map((p) => p.id));
  return [...(BUILT_IN_PERSONAS as Persona[]).filter((p) => !ids.has(p.id)), ...own];
}

function readPersonas(): Persona[] {
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(PERSONAS_FILE, "utf8"));
  } catch (e) {
    die(`${PERSONAS_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(list)) die(`${PERSONAS_FILE} is a list of personas: [{ "id": ..., "profile": ..., "goal": ..., "device": ... }]`);
  // An app persona (a phone, not a browser) has its own commands: enigma testers app
  return (list as Record<string, unknown>[])
    .filter((p) => p?.platform === undefined || p.platform === "web")
    .map((p) => {
      const { platform: _, ...persona } = p ?? {};
      return persona as unknown as Persona;
    });
}

/** Playwright's device list, to check personas against; undefined before "enigma testers setup". */
async function playwrightDevices(): Promise<Devices | undefined> {
  const { loadPlaywright } = await import("./browser");
  try {
    return loadPlaywright(HOME).devices as Devices;
  } catch {
    return undefined; // "enigma testers start" says how to install it
  }
}

function stateFile(as: string): string {
  return join(RUN, `${as}.json`);
}

const ACCOUNTS_FILE = join(OUT, "accounts.json");

/** The test accounts, undefined when there is no accounts.json; a bad file stops enigma testers with what to fix. */
function accounts(): Accounts | undefined {
  try {
    return readAccounts(ACCOUNTS_FILE);
  } catch (e) {
    die((e as Error).message);
  }
}

/** enigma testers accounts: each account's fields, the variable of each, and whether it is set. Never a value. */
function listAccounts(): void {
  const file = relative(process.cwd(), ACCOUNTS_FILE);
  const list = accounts();
  if (!list) {
    console.log(
      [
        `No test accounts: ${file} does not exist.`,
        "For a site with a sign-in, write it with the names of environment variables, never values:",
        `  ${ACCOUNTS_EXAMPLE}`,
        "then set those variables in the environment enigma testers runs in.",
        `A one-time code is a field such as "code": ${CODE_EXAMPLE}, whose variable holds`,
        "a command that prints the latest code, from a test mailbox such as Mailpit.",
      ].join("\n"),
    );
    return;
  }
  console.log(`Test accounts in ${file} (each field's environment variable; enigma testers never prints a value):`);
  let unset = 0;
  for (const [account, fields] of Object.entries(list)) {
    const shown = Object.entries(fields).map(([field, { env, command }]) => {
      if (!process.env[env]) unset++;
      return `${field} ${env} (${command ? "a command, " : ""}${process.env[env] ? "set" : "NOT SET"})`;
    });
    console.log(`  ${account}: ${shown.join(", ")}`);
  }
  const [account, fields] = Object.entries(list)[0] as [string, Record<string, unknown>];
  console.log(`Type a field with: enigma testers fill N --account ${account}.${Object.keys(fields)[0]}`);
  if (unset) die(`${unset} variable(s) not set: set them in the environment enigma testers runs in. The fields that are set can be used.`);
}

/**
 * The saved sign-in a browser starts from with --signed-in, checked before it starts. Its secrets
 * must be set: a signed-in page can show them, enigma testers hides them from the start, and the test of the
 * path types them again.
 */
function savedSignIn(as: string, url: string): { file: string; secrets: string[] } {
  const file = join(OUT, "signin", `${as}.json`);
  const shown = relative(process.cwd(), file);
  const again = `start without --signed-in, sign in, then run "enigma testers save-signin --as ${as}"`;
  if (!existsSync(file)) die(`No saved sign-in for ${as} (${shown}): ${again}`);
  let saved: SavedSignIn;
  try {
    saved = JSON.parse(readFileSync(file, "utf8")) as SavedSignIn;
    if (typeof saved.origin !== "string" || !Array.isArray(saved.steps) || !Array.isArray(saved.params)) throw new Error();
  } catch {
    die(`${shown} is not a saved sign-in: delete it, ${again}`); // never the parser's message: it quotes the file
  }
  const origin = new URL(url).origin;
  if (saved.origin !== origin) die(`The saved sign-in of ${as} is for ${saved.origin}, not ${origin}: ${again}`);
  const needed = saved.params.filter((p) => p.secret);
  const unset = needed.filter((p) => !process.env[p.name]).map((p) => p.name);
  if (unset.length) die(`Set ${unset.join(", ")} in the environment first: the saved sign-in of ${as} needs every variable it was typed with (enigma testers hides their values on the screen, and the test types them again)`);
  if (needed.length && process.env.ENIGMA_TESTERS_VIDEO === "1") die("ENIGMA_TESTERS_VIDEO=1 films the screen, and a video cannot hide a secret: start signed in without filming");
  // A command's variable holds the command, not a value a page could show
  return { file, secrets: needed.filter((p) => !p.command).map((p) => p.name) };
}

function running(): string[] {
  return existsSync(RUN) ? readdirSync(RUN).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
}

/** Which persona's browser a command is for: --as, ENIGMA_TESTERS_AS, or the only one running. */
function who(flags: Record<string, string | true>): string {
  const as = typeof flags.as === "string" ? flags.as : process.env.ENIGMA_TESTERS_AS;
  if (as) return as;
  const all = running();
  if (all.length === 1) return all[0] as string;
  die(all.length ? `Several browsers run (${all.join(", ")}): add --as <persona>` : 'No browser runs: start one with "enigma testers start <url> --as <persona>"');
}

/** Sends a command to the browser of a persona. Rejects, with what to do, when the browser is gone. */
async function send(as: string, cmd: string, args: Record<string, unknown> = {}, timeout = 120000): Promise<Record<string, any>> {
  const state = JSON.parse(readFileSync(stateFile(as), "utf8")) as { port: number; keyFile: string };
  // The browser removes its key file when it ends
  if (!existsSync(state.keyFile)) throw new Error(`The browser of ${as} has ended: start it again with "enigma testers start"`);
  const key = readFileSync(state.keyFile, "utf8").trim();
  const res = await fetch(`http://127.0.0.1:${state.port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Enigma-Key": key },
    body: JSON.stringify({ do: cmd, args }),
    signal: AbortSignal.timeout(timeout),
  }).catch((e: Error) => {
    throw new Error(`The browser of ${as} does not answer (${e.name}): start it again with "enigma testers start"`);
  });
  // 403: the browser on that port is not this session's, or no longer has this key
  if (!res.ok) throw new Error(`The browser on port ${state.port} refused the key of ${as} (HTTP ${res.status}): start it again with "enigma testers start"`);
  return (await res.json()) as Record<string, any>;
}

async function call(as: string, cmd: string, args: Record<string, unknown> = {}, timeout = 120000): Promise<Record<string, any>> {
  if (!existsSync(stateFile(as))) die(`No browser runs for ${as}: start it with "enigma testers start <url> --as ${as}"`);
  return send(as, cmd, args, timeout).catch((e: Error) => die(e.message));
}

function freePort(): Promise<number> {
  return new Promise((ok, ko) => {
    const s = createServer();
    s.once("error", ko);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
  });
}

/** What the tester reads after each command: where the screenshot is, then what is on the screen. */
function show(state: Record<string, any>): void {
  if (state.error) die(`failed: ${state.error}`);
  if (state.dialog) return showDialog(state);
  const tabs = state.tabs as { n: number; url: string; title: string }[];
  const lines = [
    `screenshot: ${relative(process.cwd(), state.screenshot)} (${state.w}x${state.h}; read it to see the screen)`,
    `page: ${state.url} "${String(state.title).slice(0, 70)}"  tab ${state.tab} of ${tabs.length}  steps in this path: ${state.steps}`,
    state.max ? `scrolled ${state.scroll} of ${state.max} px` : "the page does not scroll",
  ];
  // Boxes that scroll inside the page: what is hidden in them shows in the list once scrolled
  for (const a of (state.areas ?? []) as { n: number; axis: string; w: number; h: number; scroll: number; max: number }[]) {
    const way = a.axis === "y" ? "down" : "right";
    lines.push(`a box around [${a.n}] scrolls ${a.axis === "y" ? "inside the page" : "sideways"} (${a.w}x${a.h}): scrolled ${a.scroll} of ${a.max} px ("enigma testers scroll ${way} ${a.n}")`);
  }
  for (const t of tabs) if (t.n !== state.tab) lines.push(`other tab: [${t.n}] ${t.url} "${t.title.slice(0, 70)}" ("enigma testers tab ${t.n}" goes to it)`);
  if (state.sideways) lines.push(`WARNING: the page is wider than the screen (${state.pageWidth} px for ${state.screenWidth} px): it scrolls sideways, or shows zoomed out`);
  for (const e of state.elements as any[]) {
    let line = `[${e.n}] ${e.kind === "text" ? "text" : e.role || e.kind} "${e.name || e.text}"`;
    if (e.value && e.value !== e.name) line += ` value "${e.value}"`;
    if (e.takes) line += ` (${e.type}: fill with ${e.takes})`;
    if (e.options) line += ` options: ${e.options.join(" | ")}`;
    if (e.focused) line += " (focused)";
    if (e.covered) line += " (its label is drawn over it: a click goes to the label)";
    if (e.small) line += ` (small target ${e.w}x${e.h})`;
    if (e.placeholderOnly) line += " (no label: only a placeholder)";
    if (e.file) line += ` (file picker: "enigma testers upload ${e.n} <file>"${e.file === "several" ? ", several files allowed" : ""})`;
    if (e.draggable) line += ` (draggable: "enigma testers drag ${e.n} <number to drop it on>")`;
    if (e.frames?.length) line += ` (in frame ${e.frames.map((f: { title: string }) => (f.title ? `"${f.title}"` : "with no title")).join(" > ")})`;
    lines.push(line);
  }
  const frames = (state.frames ?? []) as { title: string; src: string; readable: boolean }[];
  for (const f of frames.filter((f) => !f.readable)) lines.push(`not listed: the iframe ${f.title ? `"${f.title}"` : "with no title"} (${f.src}) is from another origin`);
  const flagged = (pick: (e: any) => boolean): string => (state.elements as any[]).filter(pick).map((e) => `[${e.n}]`).join(" ");
  const found = [
    ["control(s) with no name", flagged((e) => e.kind !== "text" && !e.name)],
    ["field(s) with only a placeholder", flagged((e) => e.placeholderOnly)],
    ["target(s) under 24 px", flagged((e) => e.small)],
  ].filter(([, numbers]) => numbers);
  for (const [what, numbers] of found) lines.push(`accessibility: ${numbers?.split(" ").length} ${what}: ${numbers}`);
  const untitled = frames.filter((f) => !f.title).length;
  if (untitled) lines.push(`accessibility: ${untitled} iframe(s) with no title`);
  // The screen list only flags: the checks measure, ring the element on a screenshot, and go in the test
  if (found.length) lines.push('accessibility: to record one, "enigma testers bug name N" or "enigma testers bug size N"; "bug contrast N", "bug zoom" and "bug motion" measure too');
  if (state.focus) lines.push(`focus: ${state.focus.text}`);
  if (state.events?.length) lines.push("SINCE THE LAST SCREEN:", ...state.events.map((e: string) => `  ${e}`));
  console.log(lines.join("\n"));
}

async function start(words: string[], flags: Record<string, string | true>): Promise<void> {
  const url = words[0];
  if (!url || !/^https?:\/\//.test(url)) die("enigma testers start <http(s) url> --as <persona>");
  // The address is printed and logged: a password in it would be too
  if (new URL(url).username || new URL(url).password) die("The address holds a user name or password, which enigma testers would print and log: give it without them");
  const as = typeof flags.as === "string" ? flags.as : die("enigma testers start needs --as <persona> (enigma testers personas lists them)");
  const known = personas().find((p) => p.id === as);
  const persona: Persona = known ?? {
    id: as,
    profile: typeof flags.profile === "string" ? flags.profile : "A visitor",
    goal: typeof flags.goal === "string" ? flags.goal : "Use the main feature of the site",
    device: "Desktop Chrome",
  };
  if (typeof flags.goal === "string") persona.goal = flags.goal;
  if (typeof flags.device === "string") persona.device = flags.device === "desktop" ? "Desktop Chrome" : flags.device;
  if (typeof flags.browser === "string") persona.browser = flags.browser as Browser;
  if (typeof flags.locale === "string") persona.locale = flags.locale;
  if (flags.dark) persona.theme = "dark";
  const problem = personaError(persona, await playwrightDevices());
  if (problem) die(problem);
  const signIn = flags["signed-in"] ? savedSignIn(as, url) : undefined;
  // The browser this persona had, if it still answers: one that died is only forgotten
  if (existsSync(stateFile(as))) await send(as, "stop").catch(() => undefined);
  ensureOut(OUT);
  mkdirSync(RUN, { recursive: true });
  const port = await freePort();
  // A name of its own for each start: start waits for this file, so a file left on the same port
  // by an earlier browser, or written by another session given the same port, is never taken for it
  const keyFile = join(tmpdir(), `enigma-testers-${process.getuid?.() ?? "u"}-${port}-${randomBytes(6).toString("hex")}.key`);
  const settings = {
    url,
    persona: { id: persona.id, profile: persona.profile, goal: persona.goal, ...(persona.locale ? { locale: persona.locale } : {}) },
    device: persona.device,
    browser: persona.browser,
    theme: persona.theme,
    reduceMotion: persona.reduce_motion === true || flags["reduce-motion"] === true,
    increaseContrast: persona.increase_contrast === true || flags["increase-contrast"] === true,
    outDir: OUT,
    port,
    keyFile,
    // Names only: the browser reads the values from the environment it inherits, never from its command line
    mask: [...new Set([...accountVariables(accounts()), ...(signIn?.secrets ?? [])])],
    ...(signIn ? { signIn: signIn.file } : {}),
  };
  const log = join(RUN, `${as}.log`);
  const child = spawn(process.execPath, selfCommand("serve", JSON.stringify(settings)), {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", openSync(log, "w"), openSync(log, "a")],
    env: process.env,
  });
  child.unref();
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (existsSync(keyFile)) {
      writeFileSync(stateFile(as), JSON.stringify({ port, keyFile, pid: child.pid, url }));
      // The engine as the running browser reports it, such as "firefox 155.0"
      const { browser } = await call(as, "ping");
      console.log(`${persona.id} opened ${url} on ${persona.device} in ${browser}${persona.locale ? `, ${persona.locale}` : ""}${persona.theme === "dark" ? ", dark mode" : ""}${signIn ? ", signed in" : ""}`);
      const { as: _, ...given } = flags; // for the run log
      show(await call(as, "start", { url, ...given }));
      return;
    }
    if (child.exitCode !== null) break;
  }
  const text = existsSync(log) ? readFileSync(log, "utf8") : "";
  if (child.exitCode === null) child.kill(); // nothing would ever stop it: it has no state file yet
  // The browser is fine and the site is not: most often, its server is not running
  const unopened = /page\.goto: (.*)/.exec(text)?.[1];
  if (unopened) die(`${url} did not open: ${unopened.split(/ at https?:/)[0]}. Is the site running at that address?`);
  // The engine itself did not start (system libraries missing, browser not downloaded): say what to do
  const launch = text.indexOf("browserType.launch:");
  if (launch >= 0) die(await cannotStartMessage(engineOf(persona), text.slice(launch)));
  die(`The browser did not start. Its log: ${relative(process.cwd(), log)}\n${text.slice(-1500)}`);
}

/**
 * What a field's command prints now, such as a one-time code. It runs again every half second, for
 * up to 15 s, until it prints something: the site may still be sending the code. Its output is never shown.
 */
async function commandOutput(env: string, command: string): Promise<string> {
  let status: number | null = null;
  for (let tries = 0; tries < 30; tries++) {
    const run = spawnSync(command, { shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000, windowsHide: true });
    status = run.status;
    const output = run.status === 0 ? run.stdout.trim() : "";
    if (output) return output;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  die(`The command in ${env} printed nothing for 15 s (exit status ${status}): run it in your terminal to see why`);
}

/** Text typed by the tester: a literal, or a value read from the environment (or printed by a command) and kept by name. */
export async function textArg(words: string[], flags: Record<string, string | true>): Promise<{ text: unknown; params: unknown[]; values: Record<string, string>; account?: string }> {
  if (typeof flags.account === "string") {
    let field: ReturnType<typeof accountField>;
    try {
      field = accountField(accounts(), flags.account, relative(process.cwd(), ACCOUNTS_FILE));
    } catch (e) {
      die((e as Error).message);
    }
    const set = process.env[field.env];
    const what = `the ${field.field} of the test account ${field.account}`;
    if (!set) die(`Set ${field.env} in the environment first: it holds ${field.command ? `a command that prints ${what}, such as the latest code in a test mailbox` : what} (the trace keeps the name, never the value)`);
    // A code is used once: the test runs the same command again at replay, and the code is stored nowhere
    const value = field.command ? await commandOutput(field.env, set) : set;
    const param = { name: field.env, secret: true, ...(field.command ? { command: true } : {}), description: field.command ? `${what}, printed by the command in ${field.env}` : what };
    return { text: { param: field.env }, params: [param], values: { [field.env]: value }, account: flags.account };
  }
  for (const kind of ["secret", "param"] as const) {
    const name = flags[kind];
    if (typeof name !== "string") continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) die(`--${kind} takes a variable name such as PASSWORD`);
    const value = process.env[name] ?? (kind === "param" ? words[0] : undefined);
    if (value === undefined) die(`Set ${name} in the environment first (the trace keeps the name, never the value)`);
    return { text: { param: name }, params: [{ name, secret: kind === "secret" }], values: { [name]: value } };
  }
  const text = words[0];
  if (text === undefined) die('Give the text to type, or --account NAME.FIELD / --secret NAME / --param NAME');
  return { text, params: [], values: {} };
}

const ANSWERS: Record<string, string> = {
  alert: 'Answer it with "enigma testers dialog accept" (OK)',
  confirm: 'Answer it with "enigma testers dialog accept" (OK) or "enigma testers dialog dismiss" (Cancel)',
  prompt: 'Answer it with "enigma testers dialog accept" (OK, keeps what it holds), "enigma testers dialog accept "text"" (types the text, then OK) or "enigma testers dialog dismiss" (Cancel)',
  beforeunload: 'Answer it with "enigma testers dialog accept" (Leave the page) or "enigma testers dialog dismiss" (Stay)',
};

/** What the tester reads when the page shows a dialog: the page waits for the answer, nothing else can be done. */
function showDialog(state: Record<string, any>): void {
  const d = state.dialog as { type: string; message: string; value?: string };
  const tabs = state.tabs as { n: number; url: string; title: string }[];
  const lines = [
    `screenshot: ${relative(process.cwd(), state.screenshot)} (${state.w}x${state.h}; the dialog drawn over the last screen)`,
    `page: ${state.url} "${String(state.title).slice(0, 70)}"  tab ${state.tab} of ${tabs.length}  steps in this path: ${state.steps}`,
    `DIALOG (${d.type}): ${d.type === "beforeunload" ? "the browser asks whether to leave the page" : `"${d.message}"`}`,
  ];
  if (d.type === "prompt") lines.push(`its field holds: "${d.value ?? ""}"`);
  lines.push(`The page waits for your answer: nothing else can be done on it until then. ${ANSWERS[d.type] ?? 'Answer it with "enigma testers dialog accept" or "enigma testers dialog dismiss"'}`);
  for (const t of tabs) if (t.n !== state.tab) lines.push(`other tab: [${t.n}] ${t.url} "${t.title.slice(0, 70)}"`);
  if (state.events?.length) lines.push("SINCE THE LAST SCREEN:", ...state.events.map((e: string) => `  ${e}`));
  console.log(lines.join("\n"));
}

async function page(cmd: string, words: string[], flags: Record<string, string | true>): Promise<void> {
  const as = who(flags);
  const why = typeof flags.why === "string" ? flags.why : undefined;
  const n = words[0];
  const needsNumber = ["click", "hover", "fill", "select", "check", "uncheck"].includes(cmd);
  if (needsNumber && !/^\d+$/.test(n ?? "")) die(`enigma testers ${cmd} <element number from the list>`);
  switch (cmd) {
    case "look":
      return show(await call(as, "look"));
    case "axe": {
      if (n !== undefined && !/^\d+$/.test(n)) die("enigma testers axe [element number from the list]");
      const { axeFile, axeLines, axeMissing } = await import("./axe");
      if (!existsSync(axeFile(HOME))) die(axeMissing(HOME));
      const out = await call(as, "axe", { n, file: axeFile(HOME) });
      if (out.error) die(`failed: ${out.error}`);
      console.log(axeLines(out.version, out.rules, out.scope).join("\n"));
      return;
    }
    case "click":
    case "hover":
    case "check":
    case "uncheck":
      return show(await call(as, cmd, { n: Number(n), why }));
    case "fill":
      return show(await call(as, "fill", { n: Number(n), why, ...(await textArg(words.slice(1), flags)) }));
    case "select":
      if (!words[1]) die('enigma testers select N "option text"');
      return show(await call(as, "select", { n: Number(n), option: words[1], why }));
    case "press":
      if (!words[0]) die("enigma testers press <key>, such as Enter, Tab, Shift+Tab or ControlOrMeta+a");
      return show(await call(as, "press", { key: words[0], why }));
    case "scroll": {
      const direction = words[0] ?? "down";
      if (!["down", "up", "left", "right"].includes(direction) || (words[1] !== undefined && !/^\d+$/.test(words[1]))) {
        die("enigma testers scroll down|up|left|right [element number: scrolls the box it is in]");
      }
      return show(await call(as, "scroll", { direction, ...(words[1] ? { n: Number(words[1]) } : {}), why }));
    }
    case "back":
      return show(await call(as, "back", { why }));
    case "tab":
      if (!/^[1-9]\d*$/.test(n ?? "")) die("enigma testers tab <tab number, from 1>");
      return show(await call(as, "tab", { n: Number(n), why }));
    case "close":
      return show(await call(as, "close", { why }));
    case "upload":
      if (!/^\d+$/.test(n ?? "") || words.length < 2) die(`enigma testers upload <element number> <file> [<file> ...], with files of ${relative(process.cwd(), join(OUT, "fixtures")) || "."} (made-up files only)`);
      return show(await call(as, "upload", { n: Number(n), files: words.slice(1), why }));
    case "drag":
      if (!/^\d+$/.test(n ?? "") || !/^\d+$/.test(words[1] ?? "")) die("enigma testers drag <element to drag> <element to drop it on>, both numbers from the list");
      return show(await call(as, "drag", { n: Number(n), to: Number(words[1]), why }));
    case "dialog": {
      const answer = words[0];
      if (answer !== "accept" && answer !== "dismiss") die('enigma testers dialog accept ["text to type in a prompt"] | dismiss');
      const typed = words.length > 1 || typeof flags.secret === "string" || typeof flags.param === "string" || typeof flags.account === "string" ? await textArg(words.slice(1), flags) : {};
      return show(await call(as, "dialog", { answer, why, ...typed }));
    }
    case "goto":
      if (!words[0]) die("enigma testers goto /path");
      return show(await call(as, "goto", { path: words[0], why }));
    case "expect":
    case "bug": {
      // zoom and motion can be about the whole page: they need no element
      if (words.length < 2 && words[0] !== "zoom" && words[0] !== "motion") {
        die(`enigma testers ${cmd} visible|hidden <number or "text"> | url /path | title "text" | dialog "message" | focused <number or "text"> | size N | name N | contrast <number or "text"> | zoom | motion [number or "text"]`);
      }
      const out = await call(as, cmd, { what: words[0], value: words.slice(1).join(" ") });
      // A measured check says what it found, and where its screenshot is, even when it is refused
      if (typeof out.measured === "string") console.log(`measured: ${out.measured}`);
      for (const problem of (out.problems ?? []) as string[]) console.log(`  ${problem}`);
      if (typeof out.screenshot === "string") console.log(`screenshot: ${relative(process.cwd(), out.screenshot)} (what was measured is ringed: green holds, red fails, amber not measured)`);
      if (out.error) die(`failed: ${out.error}`);
      console.log(`${cmd === "bug" ? "bug recorded" : "check recorded"} on the last step: ${JSON.stringify(out.oracle.check)}`);
      if (out.note) console.log(out.note);
      return;
    }
    case "save": {
      const out = await call(as, "save", { name: words[0] });
      if (out.error) die(`failed: ${out.error}`);
      const test = compileFile(out.trace);
      const fresh = out.signedIn ? "a fresh session, signed in again from the saved sign-in" : "a fresh session";
      console.log(`trace: ${relative(process.cwd(), out.trace)}\ntest: ${relative(process.cwd(), test)}\nThe browser is back on the start page with ${fresh}, for the next path:`);
      return show(await call(as, "look"));
    }
    case "save-signin": {
      const out = await call(as, "save-signin");
      if (out.error) die(`failed: ${out.error}`);
      console.log(
        [
          `sign-in saved: ${relative(process.cwd(), out.file)}`,
          "It holds the site's cookies, which are credentials: only you can read it, and git ignores its folder.",
          `Start signed in with: enigma testers start <url> --as ${as} --signed-in`,
          "This path goes on; a path started signed in begins with its steps, so its test signs in the same way.",
        ].join("\n"),
      );
      return;
    }
  }
}

function compileFile(traceFile: string): string {
  const compiled = compileToPlaywright(JSON.parse(readFileSync(traceFile, "utf8")));
  const dir = join(dirname(dirname(traceFile)), "tests");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, compiled.path);
  writeFileSync(file, compiled.content);
  return file;
}

function compile(words: string[], flags: Record<string, string | true>): void {
  const traces = words.length ? words : existsSync(join(OUT, "traces")) ? readdirSync(join(OUT, "traces")).filter((f) => f.endsWith(".trace.json")).map((f) => join(OUT, "traces", f)) : [];
  if (!traces.length) die(`No trace found in ${relative(process.cwd(), join(OUT, "traces")) || "."}`);
  let stale = 0;
  for (const traceFile of traces) {
    const compiled = compileToPlaywright(JSON.parse(readFileSync(traceFile, "utf8")));
    const file = join(dirname(dirname(resolve(traceFile))), "tests", compiled.path);
    if (flags.check) {
      const found = existsSync(file) ? hashInTest(readFileSync(file, "utf8")) : undefined;
      if (found !== compiled.traceHash || readFileSync(file, "utf8") !== compiled.content) {
        stale++;
        console.log(`stale: ${relative(process.cwd(), file)} (compile ${basename(traceFile)} again)`);
      }
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, compiled.content);
    console.log(`${basename(traceFile)} -> ${relative(process.cwd(), file)} (${compiled.sourceMap.length} steps)`);
  }
  if (flags.check) {
    if (stale) die(`${stale} test(s) do not match their trace`);
    console.log(`${traces.length} test(s) match their trace`);
  }
}

/** The engines `enigma testers setup` downloads. A persona's device, or its `browser`, picks one of them. */
const ENGINES = ["chromium", "webkit", "firefox"];

/** The personas whose browser runs on this engine, as "id: device". */
function usersOf(engine: string): string[] {
  return personas()
    .filter((p) => engineOf(p) === engine)
    .map((p) => `${p.id}: ${p.device}`);
}

/** The clear message when an engine does not start, from Playwright's error. */
async function cannotStartMessage(engine: string, error: string): Promise<string> {
  const { cannotStart, findPlaywright } = await import("./browser");
  const cli = join(dirname(findPlaywright(HOME)), "cli.js");
  return cannotStart(engine, usersOf(engine), error, { platform: process.platform, node: process.execPath, cli, root: process.getuid?.() === 0 });
}

/** The engines a command is about: --only chromium,firefox, or all of them. */
function enginesOf(flags: Record<string, string | true>): string[] {
  if (typeof flags.only !== "string") return ENGINES;
  const wanted = flags.only.split(",").map((e) => e.trim()).filter(Boolean);
  if (!wanted.length || wanted.some((e) => !ENGINES.includes(e))) die(`--only takes engines among ${ENGINES.join(", ")}`);
  return wanted;
}

/** npm install in the testers' own folder: never in the project under test. */
function npmInstall(name: string, version: string): void {
  mkdirSync(HOME, { recursive: true });
  if (!existsSync(join(HOME, "package.json"))) writeFileSync(join(HOME, "package.json"), '{ "private": true }\n');
  console.log(`Installing ${name} ${version} in ${HOME} ...`);
  // npm is a .cmd on Windows, which only a shell starts; every word here is a constant
  const words = ["npm", "install", "--no-audit", "--no-fund", "--save-exact", `${name}@${version}`];
  const npm = spawnSync(words.join(" "), { cwd: HOME, stdio: "inherit", shell: true, windowsHide: true });
  if (npm.status !== 0) die(`npm install failed: ${name} is not installed`);
}

function install(engines: string[], deps: boolean): void {
  // The test runner, which brings the browser library: "enigma testers replay" runs the compiled tests with it
  npmInstall("@playwright/test", PLAYWRIGHT_VERSION);
  const cli = join(HOME, "node_modules", "playwright", "cli.js");
  const browsers = spawnSync(process.execPath, [cli, "install", ...(deps ? ["--with-deps"] : []), ...engines], { stdio: "inherit", windowsHide: true });
  if (browsers.status !== 0) die("The browser download failed: run it again, or see https://playwright.dev/docs/browsers");
}

/** Installs axe-core in ENIGMA_TESTERS_HOME at the version enigma testers expects, for enigma testers axe: never in the project under test. */
async function installAxe(): Promise<void> {
  const { AXE_VERSION, axeFile } = await import("./axe");
  npmInstall("axe-core", AXE_VERSION);
  if (!existsSync(axeFile(HOME))) die("npm install failed: axe-core is not installed");
  console.log(`axe-core ${AXE_VERSION} is in ${HOME}: "enigma testers axe" runs it on the screen of a persona`);
}

/** Installs Playwright and its browsers (unless --check), then starts each engine once, as `enigma testers start` would. */
async function setup(flags: Record<string, string | true>): Promise<void> {
  if (flags.axe) return installAxe();
  const engines = enginesOf(flags);
  if (!flags.check) install(engines, flags["with-deps"] === true);
  const { engineError, findPlaywright, loadPlaywright } = await import("./browser");
  let pw: any;
  try {
    pw = loadPlaywright(HOME);
  } catch (e) {
    die((e as Error).message);
  }
  const dir = dirname(findPlaywright(HOME));
  const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;
  console.log(`Checking that the browsers start (Playwright ${version} in ${dir}):`);
  let failed = 0;
  for (const engine of engines) {
    const error = await engineError(pw, engine);
    if (!error) {
      console.log(`${engine}: starts (${usersOf(engine).join(", ") || "no persona uses it"})`);
      continue;
    }
    failed++;
    console.log(await cannotStartMessage(engine, error));
  }
  if (failed) die(`${failed} of ${engines.length} browser engines do not start: the personas that need them cannot test until they do.`);
  console.log(`Ready: ${engines.join(", ")}`);
}

/** Runs one web command. Exits with 1 and what to do on a failure, 2 on an unknown command. */
export async function runWeb(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  const { words, flags } = parse(rest);
  switch (cmd) {
    case "serve": {
      const { loadPlaywright, serve } = await import("./browser");
      return serve(loadPlaywright(HOME), JSON.parse(words[0] as string));
    }
    case "setup":
      return setup(flags);
    case "personas": {
      const devices = await playwrightDevices();
      let bad = 0;
      for (const p of personas()) {
        const problem = personaError(p, devices);
        if (problem) {
          bad++;
          console.log(`error: ${problem}`);
        } else {
          console.log(`${p.id.padEnd(8)} ${p.device.padEnd(18)} ${engineOf(p).padEnd(8)} ${p.locale ?? ""}  ${p.profile}\n${" ".repeat(9)}goal: ${p.goal}`);
        }
      }
      if (bad) die(`${bad} persona(s) to fix in ${PERSONAS_FILE}; the others can be used`);
      return;
    }
    case "accounts":
      return listAccounts();
    case "start":
      return start(words, flags);
    case "stop": {
      const all = flags.all ? running() : [who(flags)];
      for (const as of all) {
        if (!existsSync(stateFile(as))) die(`No browser runs for ${as}: start it with "enigma testers start <url> --as ${as}"`);
        await send(as, "stop").catch(() => undefined); // one that died is only forgotten
        rmSync(stateFile(as), { force: true });
        console.log(`stopped ${as}`);
      }
      return;
    }
    case "compile":
      return compile(words, flags);
    case "replay": {
      const { replay } = await import("./replay");
      return replay(words, flags);
    }
    case "report": {
      const { writeReport } = await import("./report");
      try {
        const index = writeReport(words[0] ? resolve(words[0]) : OUT);
        console.log(relative(process.cwd(), index).startsWith("..") ? index : relative(process.cwd(), index));
      } catch (e) {
        die((e as Error).message);
      }
      return;
    }
    case "look":
    case "axe":
    case "click":
    case "hover":
    case "fill":
    case "select":
    case "check":
    case "uncheck":
    case "press":
    case "scroll":
    case "back":
    case "tab":
    case "close":
    case "upload":
    case "drag":
    case "dialog":
    case "goto":
    case "expect":
    case "bug":
    case "save":
    case "save-signin":
      return page(cmd, words, flags);
    default:
      console.error(["size", "name", "contrast", "zoom", "motion", "visible", "hidden"].includes(cmd) ? `"${cmd}" is a check: use "enigma testers expect ${argv.join(" ")}", or "bug" when it fails` : `Unknown command: ${cmd} ("enigma testers --help" lists them)`);
      process.exit(2);
  }
}
