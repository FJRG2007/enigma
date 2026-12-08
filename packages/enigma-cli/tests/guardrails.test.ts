/**
 * Guardrails engine: file-scope regex rules (UUID primary keys), project-scope checks
 * (Prisma as the default ORM), glob matching, custom/disabled rules from the config, and
 * the severity split. Temp HOME + ENIGMA_GUARDRAILS_CONFIG (set BEFORE import) isolate the
 * config file so the test never touches the real ~/.enigma-guardrails.json.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { test, expect, afterAll, beforeEach, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from "node:fs";

// Every test here drives real git (some of them the real CLI), several process spawns each.
// Bun defaults to 5s per test, which is fine on an idle machine and not on a loaded one -
// process spawn is the slow part, on Windows especially. Set once for the file so a test
// added later inherits it instead of being remembered one at a time.
setDefaultTimeout(60_000);

const HOME = mkdtempSync(join(tmpdir(), "enigma-guardrails-"));
process.env.USERPROFILE = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;
process.env.HOME = HOME;
const CONFIG = join(HOME, "guardrails.json");
process.env.ENIGMA_GUARDRAILS_CONFIG = CONFIG;

const { checkFile, checkPath, applyFixes, formatFindings, loadRules, findProjectRoot, recordFindings, readLedger, readReplyLedger, countLedger, summarizeLedger, runGuardrailsHook, BUILTIN_RULES, FIXERS, addWindowsHide } = await import("../src/guardrails");
const { disableRule, enableRule, addRule, removeRule } = await import("../src/guardrails-config");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));
beforeEach(() => rmSync(CONFIG, { force: true }));

test("does not flag a truncating flex item, which already shrinks", () => {
    // Measured in a browser before this test existed: a flex item's automatic minimum size
    // only applies while its computed overflow is visible, and `truncate` sets overflow:hidden,
    // so these all size correctly and must never be reported (an earlier rule flagged them).
    for (const markup of [
        '<div className="flex-1 truncate">{name}</div>',
        '<div className="truncate flex-auto">{name}</div>',
        '<span class="px-2 flex-1 text-sm truncate">{v}</span>',
    ]) expect(checkFile("src/Row.tsx", markup, null)).toEqual([]);
});

test("flags an ellipsis that cannot take effect, and only that", () => {
    const broken = ".name { text-overflow: ellipsis; white-space: nowrap; }";
    const fixed = ".name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }";
    const f = checkFile("src/app.css", broken, null);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("fe-ellipsis-without-overflow");
    // BLOCK, not warn: a warn is reported and never required (the hook exits 0, and the turn-end
    // sweep carries it only when a blocking finding fires in the same sweep, never denying the
    // stop over it), which for a mechanical fix is the same as not gating it - the
    // fe-skeleton-loading lesson. Pinned because the rule shipped as a warn.
    expect(f[0]!.severity).toBe("block");
    expect(checkFile("src/app.css", fixed, null)).toEqual([]);
});

test("lets an ellipsis whose overflow lives elsewhere out through either escape hatch", () => {
    const line = ".name { text-overflow: ellipsis; white-space: nowrap; }";
    expect(checkFile("src/app.css", `${line} /* enigma: overflow set by .clip */`, null)).toEqual([]);
    expect(checkFile("src/app.css", `/* enigma:allow-inert-ellipsis */\n${line}`, null)).toEqual([]);
});

test("blocks a bare password input, and clears on a toggle or either escape hatch", () => {
    const bare = '<input type="password" value={pw} />';
    const f = checkFile("src/PasswordField.tsx", bare, null);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("fe-password-input");
    // Same flip and the same reason as the ellipsis rule above: as a warn, the one gate for a
    // convention the kernel states as non-negotiable could report it but never require it.
    expect(f[0]!.severity).toBe("block");
    expect(checkFile("src/PasswordField.tsx", `const [showPassword, setShowPassword] = useState(false);\n${bare}`, null)).toEqual([]);
    expect(checkFile("src/PasswordField.tsx", `${bare} {/* enigma: bare on purpose */}`, null)).toEqual([]);
    expect(checkFile("src/PasswordField.tsx", `// enigma:allow-raw-password-input\n${bare}`, null)).toEqual([]);
    // A capitalized component owns its own toggle: still never matched (flags: "" keeps it case-sensitive).
    expect(checkFile("src/PasswordField.tsx", '<Input type="password" value={pw} />', null)).toEqual([]);
});

// A block denies a turn and fails the pre-commit hook, so both flipped rules owe the exclusions
// every other blocking rule carries - and BOTH forms of each directory glob: `**/dist/**` compiles
// to `^.*/dist/.*$`, which never matches a repository-root `dist/`.
test("neither flipped rule blocks on a fixture or a generated file", () => {
    const fires = (id: string, path: string, source: string) => checkFile(path, source, null).some((f) => f.ruleId === id);
    const bare = '<input type="password" value={pw} />';
    for (const path of [
        "src/LoginForm.test.tsx", "src/LoginForm.spec.tsx", "src/PasswordInput.stories.tsx",
        "tests/login.tsx", "src/__tests__/login.tsx", "__tests__/login.tsx", "stories/login.tsx",
        "dist/login.jsx", "app/dist/login.jsx", "build/login.jsx", "node_modules/pkg/login.jsx", "vendor/login.jsx",
    ]) expect(fires("fe-password-input", path, bare)).toBe(false);
    const inert = ".name { text-overflow: ellipsis; white-space: nowrap; }";
    for (const path of [
        "src/app.test.css", "app.min.css", "tests/app.css", "__tests__/app.css",
        "dist/app.css", "app/dist/app.css", "build/app.css", ".next/static/app.css", "node_modules/pkg/app.css",
    ]) expect(fires("fe-ellipsis-without-overflow", path, inert)).toBe(false);
});

test("flags every explicit auto-increment identity signal", () => {
    const cases = [
        "id SERIAL PRIMARY KEY",
        "id BIGSERIAL",
        "id INT NOT NULL AUTO_INCREMENT",
        "id INT IDENTITY(1,1)",
        "id bigint GENERATED ALWAYS AS IDENTITY",
        "id Int @id @default(autoincrement())",
    ];
    for (const line of cases) {
        const f = checkFile("db/migrations/001.sql", line, null);
        expect(f.length).toBe(1);
        expect(f[0]!.ruleId).toBe("db-uuid-pk");
        expect(f[0]!.severity).toBe("block");
        expect(f[0]!.line).toBe(1);
    }
});

test("flags a TypeORM auto-generated integer PK but not a uuid one", () => {
    expect(checkFile("src/entities/user.entity.ts", "@PrimaryGeneratedColumn()", null).length).toBe(1);
    expect(checkFile("src/entities/user.entity.ts", '@PrimaryGeneratedColumn("uuid")', null)).toEqual([]);
});

test("does not flag UUID keys or a plain INTEGER PRIMARY KEY", () => {
    expect(checkFile("db/x.sql", "id UUID PRIMARY KEY DEFAULT gen_random_uuid()", null)).toEqual([]);
    expect(checkFile("db/x.sql", "id INTEGER PRIMARY KEY", null)).toEqual([]); // enigma's own recall store uses this
    expect(checkFile("schema.prisma", "id String @id @default(uuid())", null)).toEqual([]);
    expect(checkFile("db/x.sql", "SET IDENTITY_INSERT dbo.T ON", null)).toEqual([]);
});

test("only scans files whose path matches a rule glob", () => {
    // A random source file is not a schema/migration - the UUID rule must not apply.
    expect(checkFile("src/app.ts", "const AUTO_INCREMENT = 1;", null)).toEqual([]);
    // Basename globs match at the repo root too, not only nested paths.
    expect(checkFile("schema.sql", "id SERIAL PRIMARY KEY", null).length).toBe(1);
});

test("project check flags a TS+relational project without Prisma, and clears with Prisma", () => {
    const proj = mkdtempSync(join(tmpdir(), "gr-proj-"));
    const pkg = (deps: Record<string, string>) => writeFileSync(join(proj, "package.json"), JSON.stringify({ dependencies: deps, devDependencies: { typescript: "^5" } }));
    pkg({ typeorm: "^0.3" });
    const flagged = checkFile(join(proj, "package.json"), "{}", proj);
    expect(flagged.some((f) => f.ruleId === "db-ts-orm-prisma" && f.severity === "warn")).toBe(true);

    pkg({ typeorm: "^0.3", "@prisma/client": "^5" });
    expect(checkFile(join(proj, "package.json"), "{}", proj).some((f) => f.ruleId === "db-ts-orm-prisma")).toBe(false);
    rmSync(proj, { recursive: true, force: true });
});

test("project rules skip when there is no project root", () => {
    expect(checkFile("package.json", "{}", null)).toEqual([]);
});

test("a custom JSON rule is applied", () => {
    addRule({ id: "no-select-star", label: "No SELECT *", files: ["*.sql"], scope: "file", pattern: "select\\s+\\*", flags: "i", message: "Avoid SELECT * on hot paths.", severity: "warn" });
    const f = checkFile("q.sql", "SELECT * FROM users", null);
    expect(f.some((x) => x.ruleId === "no-select-star")).toBe(true);
    removeRule("no-select-star");
    expect(checkFile("q.sql", "SELECT * FROM users", null)).toEqual([]);
});

test("a disabled built-in rule is skipped, and re-enabling restores it", () => {
    disableRule("db-uuid-pk");
    expect(loadRules().some((r) => r.id === "db-uuid-pk")).toBe(false);
    expect(checkFile("db/x.sql", "id SERIAL PRIMARY KEY", null)).toEqual([]);
    enableRule("db-uuid-pk");
    expect(checkFile("db/x.sql", "id SERIAL PRIMARY KEY", null).length).toBe(1);
});

test("a malformed custom rule is ignored, never thrown", () => {
    writeFileSync(CONFIG, JSON.stringify({ rules: [{ id: "bad" }], disabled: ["db-uuid-pk"] }));
    // The bad rule is dropped; the disabled built-in still applies.
    expect(() => loadRules()).not.toThrow();
    expect(loadRules().every((r) => r.id !== "bad")).toBe(true);
});

test("checkPath reads a real file and finds violations", () => {
    const file = join(HOME, "m.sql");
    writeFileSync(file, "CREATE TABLE t (\n  id SERIAL PRIMARY KEY\n);\n");
    const f = checkPath(file);
    expect(f.length).toBe(1);
    expect(f[0]!.line).toBe(2);
});

test("formatFindings labels block vs warn", () => {
    const out = formatFindings([
        { ruleId: "a", severity: "block", file: "x.sql", line: 3, message: "m", skill: "database-expert" },
        { ruleId: "b", severity: "warn", file: "y", message: "n" },
    ]);
    expect(out).toContain("MUST FIX x.sql:3 (a) [database-expert]: m");
    expect(out).toContain("SUGGESTED y (b): n");
});

test("flags a blank/spinner loading guard without a skeleton, but not when a skeleton is present", () => {
    // Whole-component guard returns null -> blank until data resolves. It BLOCKS: as a warn it
    // exited 0 and was never fed back to the model, which is why the defect kept shipping.
    expect(checkFile("src/Panel.tsx", "if (isLoading) return null;", null).some((x) => x.ruleId === "fe-skeleton-loading" && x.severity === "block")).toBe(true);
    // A bare spinner for the whole component also flags.
    expect(checkFile("src/Panel.tsx", "if (loading) return <Spinner/>;", null).some((x) => x.ruleId === "fe-skeleton-loading")).toBe(true);
    // A skeleton anywhere in the file clears it (absent mechanism).
    expect(checkFile("src/Panel.tsx", "if (isLoading) return null;\nfunction Row(){ return <Skeleton/>; }", null).some((x) => x.ruleId === "fe-skeleton-loading")).toBe(false);
    // Not flagged by THIS rule - a whole-view skeleton is still a defect, but reading a blanked
    // view apart from a loader whose entire output is the awaited data needs the body read, which
    // is fe-view-blanked-while-loading's job at the diff stage.
    expect(checkFile("src/Panel.tsx", "if (isLoading) return <CardSkeleton/>;", null).some((x) => x.ruleId === "fe-skeleton-loading")).toBe(false);
    // Other placeholder libs also clear it (react-content-loader, a <Placeholder> component).
    expect(checkFile("src/Panel.tsx", "if (isLoading) return null;\nimport ContentLoader from 'react-content-loader';", null).some((x) => x.ruleId === "fe-skeleton-loading")).toBe(false);
    expect(checkFile("src/Panel.tsx", "if (loading) return null;\nreturn <Placeholder as={Card}/>;", null).some((x) => x.ruleId === "fe-skeleton-loading")).toBe(false);
});

test("flags an HTML document missing the viewport meta, but not one that has it", () => {
    expect(checkFile("index.html", "<html>\n<head>\n<title>x</title>\n</head>", null).some((x) => x.ruleId === "fe-viewport-meta" && x.severity === "warn")).toBe(true);
    // Present anywhere in the file -> skipped.
    expect(checkFile("index.html", "<head>\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n</head>", null).some((x) => x.ruleId === "fe-viewport-meta")).toBe(false);
    // A fragment with no <head> is not a full document -> never flagged.
    expect(checkFile("card.html", "<div class=\"card\">hi</div>", null).some((x) => x.ruleId === "fe-viewport-meta")).toBe(false);
});

test("viewport rule never flags email/print docs (cross-stack false-positive guard)", () => {
    // An email template legitimately has a <head> and no viewport - Outlook conditional / mso- / reset are the tell.
    expect(checkFile("welcome.html", "<head>\n<!--[if mso]><style>td{font-family:Arial}</style><![endif]-->\n</head>", null).some((x) => x.ruleId === "fe-viewport-meta")).toBe(false);
    expect(checkFile("receipt.html", "<head><style>.x{mso-line-height-rule:exactly}</style></head>", null).some((x) => x.ruleId === "fe-viewport-meta")).toBe(false);
    // Files under an email/pdf/print tree are excluded outright.
    expect(checkFile("src/emails/welcome.html", "<head><title>hi</title></head>", null).some((x) => x.ruleId === "fe-viewport-meta")).toBe(false);
    expect(checkFile("server/pdf/invoice.html", "<head><title>inv</title></head>", null).some((x) => x.ruleId === "fe-viewport-meta")).toBe(false);
});

test("flags hand-rolled AI chat UI, and never an RBAC role check", () => {
    const hit = (file: string, src: string) => checkFile(file, src, null).some((x) => x.ruleId === "fe-ai-elements-chat");
    // Branching on an assistant message role in JSX is chat rendering.
    expect(checkFile("src/Chat.tsx", "{m.role === \"assistant\" ? <Bubble/> : <User/>}", null).some((x) => x.ruleId === "fe-ai-elements-chat" && x.severity === "warn")).toBe(true);
    expect(hit("src/Chat.jsx", "if (message.role === 'assistant') return <Md text={message.content}/>;")).toBe(true);
    // RBAC vocabulary must never match - this is why the rule keys on "assistant" alone.
    for (const role of ["user", "admin", "owner", "member"]) {
        expect(hit("src/Nav.tsx", `if (user.role === "${role}") return <AdminMenu/>;`)).toBe(false);
    }
    // Already using AI Elements (or another chat kit) -> nothing to suggest.
    expect(hit("src/Chat.tsx", "import { Message } from \"@/components/ai-elements/message\";\n{m.role === \"assistant\" && <Message/>}")).toBe(false);
    expect(hit("src/Chat.tsx", "import { Thread } from \"@assistant-ui/react\";\n{m.role === \"assistant\" && <Thread/>}")).toBe(false);
    // Non-JSX and build output are out of scope.
    expect(hit("src/api/route.ts", "if (m.role === \"assistant\") tokens += n;")).toBe(false);
    expect(hit("apps/_build/x/Chat.tsx", "{m.role === \"assistant\" && <Bubble/>}")).toBe(false);
});

test("flags a typographic dash in UI copy, never one the code is handling", () => {
    // Built from their code points so this file stays ASCII; the content passed to checkFile
    // holds the real U+2014 / U+2013.
    const EM = String.fromCharCode(0x2014);
    const EN = String.fromCharCode(0x2013);
    const hit = (file: string, src: string) => checkFile(file, src, null).some((x) => x.ruleId === "ui-no-em-dash");
    // Copy a person reads, in markup and in the module that holds the strings.
    expect(checkFile("src/Card.tsx", `<p>Saves tokens ${EM} automatically</p>`, null).some((x) => x.ruleId === "ui-no-em-dash" && x.severity === "block")).toBe(true);
    expect(hit("src/copy.ts", `export const EMPTY = "No results ${EM} try another filter";`)).toBe(true);
    expect(hit("index.html", `<h1>Fast ${EN} and quiet</h1>`)).toBe(true);
    // Code that HANDLES the character is data, not copy - never flagged.
    expect(hit("src/clean.ts", `const s = raw.replace(/${EM}/g, "-");`)).toBe(false);
    expect(hit("src/text.ts", `export const normalizeDashes = (s: string) => s.split("${EM}").join("-");`)).toBe(false);
    expect(hit("src/entities.ts", `const mdash = "${EM}";`)).toBe(false);
    expect(hit("src/ascii.ts", `if (ch === String.fromCharCode(0x2014)) out += "${EM}";`)).toBe(false);
    // A developer note is not UI copy: the engine only skips a line that STARTS as a comment,
    // so a trailing one is excluded here. A URL keeps its slashes without silencing the line.
    expect(hit("src/pool.ts", `const web = toWeb(res); // one stream ${EM} one consumer`)).toBe(false);
    expect(hit("src/Link.tsx", `<a href="https://x.dev">Read the guide ${EM} it is short</a>`)).toBe(true);
    // Both escape hatches: a marked line, and a file-wide opt-out for quoted text.
    expect(hit("src/Quote.tsx", `<blockquote>{"To be ${EM} or not"}</blockquote> // enigma: verbatim quote`)).toBe(false);
    expect(hit("src/Quote.tsx", `// enigma:allow-dash - verbatim source text\nexport const q = "To be ${EM} or not";`)).toBe(false);
    // The standalone glyph is a symbol, not copy: an empty-cell placeholder, a separator or a
    // CLI bullet stays untouched. This is what keeps the rule quiet on real UI code.
    expect(hit("src/table.tsx", `const cell = (v) => v ?? "${EM}";`)).toBe(false);
    expect(hit("src/Row.tsx", `<span className="muted">${EM}</span>`)).toBe(false);
    expect(hit("src/log.ts", `out(\`  \${yellow("${EN}")} \${label}\`);`)).toBe(false);
    // A plain hyphen is the correct form, and prose files/tests/build output are out of scope.
    expect(hit("src/Card.tsx", "<p>Saves tokens - automatically</p>")).toBe(false);
    expect(hit("docs/guide.md", `Saves tokens ${EM} automatically`)).toBe(false);
    expect(hit("src/__tests__/Card.test.tsx", `<p>x ${EM} y</p>`)).toBe(false);
    expect(hit("apps/dist/main.js", `t("x ${EM} y")`)).toBe(false);
});

test("flags an agent memory file over its context budget, and only that file kind", () => {
    const big = `# notes\n${"a".repeat(45_000)}`;
    const f = checkFile("CLAUDE.md", big, null);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("ctx-memory-budget");
    expect(f[0]!.severity).toBe("block");
    expect(f[0]!.message).toContain("45008 bytes");
    expect(checkFile("docs/notes/dashboard.md", big, null)).toEqual([]);
    expect(checkFile("CLAUDE.md", "# notes\nan index, not a knowledge base\n", null)).toEqual([]);
});

test("flags a wide named import of a project module, and points at the module and the count", () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`).join(", ");
    const f = checkFile("src/registry.ts", `import { ${names(10)} } from "./config";\n`, null);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("ts-import-namespace");
    expect(f[0]!.severity).toBe("block");
    expect(f[0]!.line).toBe(1);
    expect(f[0]!.message).toContain('10 bindings from "./config"');
    // The budget is the whole file's use of that module, so splitting the statement does not dodge it.
    const split = `import { ${names(5)} } from "./config";\nimport type { A, B, C, D, E } from "./config";\n`;
    expect(checkFile("src/registry.ts", split, null).map((x) => x.ruleId)).toEqual(["ts-import-namespace"]);
    // Nor does spreading the list over several lines.
    expect(checkFile("src/registry.ts", `import {\n    ${names(10).replace(/, /g, ",\n    ")}\n} from "./db";\n`, null).length).toBe(1);
    // A path alias is still the project's own module.
    expect(checkFile("src/registry.ts", `import { ${names(10)} } from "@/lib/config";\n`, null).length).toBe(1);
});

test("leaves imports that are already fine, and honours the deliberate exception", () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`).join(", ");
    // At the budget, not over it.
    expect(checkFile("src/a.ts", `import { ${names(9)} } from "./config";\n`, null)).toEqual([]);
    // The fix.
    expect(checkFile("src/a.ts", `import * as conf from "./config";\n`, null)).toEqual([]);
    // A bare specifier is a fixed surface the ecosystem writes as named imports.
    expect(checkFile("src/a.ts", `import { ${names(12)} } from "node:fs";\n`, null)).toEqual([]);
    expect(checkFile("src/a.ts", `import { ${names(12)} } from "@clack/prompts";\n`, null)).toEqual([]);
    // Escape hatch on the import line, and generated/declaration files stay out of scope.
    expect(checkFile("src/a.ts", `import { ${names(10)} } from "./gen"; // enigma: generated surface\n`, null)).toEqual([]);
    expect(checkFile("src/types.d.ts", `import { ${names(10)} } from "./config";\n`, null)).toEqual([]);
    expect(checkFile("dist/bundle.js", `import { ${names(10)} } from "./config";\n`, null)).toEqual([]);
});

test("flags a spawn that can pop a console window on Windows", () => {
    const src = 'import { execFileSync } from "node:child_process";\nexecFileSync("git", ["log"], { encoding: "utf8" });\n';
    const f = checkFile("src/repo.ts", src, null);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("proc-windows-hide");
    expect(f[0]!.severity).toBe("block");
    expect(f[0]!.line).toBe(2);
    expect(f[0]!.message).toContain("execFileSync");
    // The options object is read by balancing parens, so a call spanning lines is judged whole.
    const multiline = 'import { execFile } from "node:child_process";\nexecFile(\n    name,\n    args,\n    { signal, encoding: "utf8" },\n    cb\n);\n';
    expect(checkFile("src/gh.ts", multiline, null).map((x) => x.ruleId)).toEqual(["proc-windows-hide"]);
    // A rename is still the same function.
    const aliased = 'import { spawnSync as run } from "node:child_process";\nrun("git", ["log"], { encoding: "utf8" });\n';
    expect(checkFile("src/repo.ts", aliased, null).length).toBe(1);
});

test("never flags a spawn that is fine, deliberate, or unknowable", () => {
    const head = 'import { spawn, spawnSync, execFile } from "node:child_process";\n';
    for (const call of [
        "spawnSync('git', ['log'], { encoding: 'utf8', windowsHide: true });",       // the fix
        "spawn(bin, args, { stdio: 'inherit', env });",                              // runs in the user's terminal
        "spawn(bin, args, opts);",                                                   // options come from a variable
        "spawn(bin, args, { ...spawnOpts, env });",                                  // the spread may carry it
        "spawn(bin, args, { detached: true, windowsHide: false });",                 // deliberately visible
        "spawn(bin, args, { detached: true }); // enigma: opens a terminal on purpose",
    ]) expect(checkFile("src/a.ts", `${head}${call}\n`, null)).toEqual([]);
    // Only bindings imported from child_process count, so these two common shapes stay quiet.
    expect(checkFile("src/a.ts", `const RE = /x/g;\nRE.exec(s);\ndb.exec({ a: 1 });\n`, null)).toEqual([]);
});

// An agent runs tests and scratch scripts from a tool shell with no console, so they are in scope:
// one suite spawning git without the flag put a window on the user's screen per call, in a loop.
test("tests, scratch scripts and calls with no options object at all are in scope", () => {
    const head = 'import { execFileSync, spawnSync, execFile } from "node:child_process";\n';
    expect(checkFile("tests/repo.test.ts", `${head}execFileSync("git", ["log"], { encoding: "utf8" });\n`, null).map((x) => x.ruleId)).toEqual(["proc-windows-hide"]);
    expect(checkFile("scratch/probe.ts", `${head}spawnSync("git", ["init", "-q", repo]);\n`, null).map((x) => x.ruleId)).toEqual(["proc-windows-hide"]);
    expect(checkFile("src/gh.ts", `${head}execFile("gh", ["pr"], (err, out) => done(out));\n`, null).map((x) => x.ruleId)).toEqual(["proc-windows-hide"]);
    expect(checkFile("dist/bundle.js", `${head}spawnSync("git", ["x"]);\n`, null)).toEqual([]);
});

test("the repair adds windowsHide in place, in each call shape, and is a no-op once applied", () => {
    const head = 'import { spawn, spawnSync, execFile, execFileSync, exec } from "node:child_process";\n';
    const cases: [string, string][] = [
        ['spawnSync("git", ["init", repo]);', 'spawnSync("git", ["init", repo], { windowsHide: true });'],
        ['execFileSync("git", args, { cwd: dir });', 'execFileSync("git", args, { windowsHide: true, cwd: dir });'],
        ["spawn(bin, args, {});", "spawn(bin, args, { windowsHide: true });"],
        ['execFile("gh", ["pr"], (e, o) => done(o));', 'execFile("gh", ["pr"], { windowsHide: true }, (e, o) => done(o));'],
        ['exec("ls");', 'exec("ls", { windowsHide: true });'],
        ['execFileSync("git", ["log", "a)b"], { encoding: "utf8" });', 'execFileSync("git", ["log", "a)b"], { windowsHide: true, encoding: "utf8" });'],
        ["execFile(\n    name,\n    {\n        signal,\n    },\n    cb\n);", "execFile(\n    name,\n    {\n        windowsHide: true,\n        signal,\n    },\n    cb\n);"],
    ];
    for (const [before, after] of cases) {
        const fixed = addWindowsHide(`${head}${before}\n`);
        expect(fixed).toBe(`${head}${after}\n`);
        expect(addWindowsHide(fixed)).toBe(fixed);
    }
    for (const fine of ["spawn(bin, args, opts);", "spawn(bin, args, { ...o });", 'exec("ls", opts, cb);']) expect(addWindowsHide(`${head}${fine}\n`)).toBe(`${head}${fine}\n`);
});

test("the post-edit hook repairs an unhidden spawn on disk, so nothing is left to run", () => {
    const dir = mkdtempSync(join(tmpdir(), "enigma-winhide-"));
    try {
        const file = join(dir, "probe.ts");
        writeFileSync(file, 'import { spawnSync } from "node:child_process";\nspawnSync("git", ["status"]);\n');
        runGuardrailsHook(JSON.stringify({ tool_input: { file_path: file } }));
        expect(readFileSync(file, "utf8")).toContain('spawnSync("git", ["status"], { windowsHide: true });');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("the shell renders while only the waiting region is a placeholder", () => {
    // The correct shape the blocking rule exists to push toward: the component returns its
    // layout on the first tick and the skeleton stands in for the missing rows alone.
    const shell = "export function Panel() {\n    return <Table header={<Th/>} rows={isLoading ? <RowSkeleton /> : rows} />;\n}\n";
    expect(checkFile("src/Panel.tsx", shell, null)).toEqual([]);
});

test("flags an icon that will be squashed by the text beside it", () => {
    // The reported shape: a flex row whose label is long and whose icon carries a size but no guard.
    const row = '<a class="flex items-center gap-2 text-sm text-primary" href="/x">Monitor Samsung Odyssey Neo G95NC 57"<svg class="lucide lucide-external-link h-3.5 w-3.5"><path d="M15 3h6v6"/></svg></a>';
    const f = checkFile("src/Row.tsx", row, null);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("fe-icon-shrink");
    expect(f[0]!.severity).toBe("block");
    // A component tag counts as the icon, and a stylesheet rule sizing one is the same defect.
    expect(checkFile("src/Row.tsx", '<div className="flex items-center gap-2"><ExternalLink className="h-4 w-4" /><span>{name}</span></div>', null).map((x) => x.ruleId)).toEqual(["fe-icon-shrink"]);
    expect(checkFile("src/app.css", ".achip svg { width: 14px; height: 14px; display: block; }", null).map((x) => x.ruleId)).toEqual(["fe-icon-shrink"]);
});

test("never flags an icon that is pinned, or a picture that should shrink", () => {
    for (const [file, markup] of [
        // The fix, in both styling models.
        ["src/Row.tsx", '<div className="flex items-center gap-2"><ExternalLink className="h-4 w-4 shrink-0" /><span className="truncate">{name}</span></div>'],
        ["src/app.css", ".achip svg { width: 14px; height: 14px; flex-shrink: 0; }"],
        // A picture at 640px is not an icon: pinning it would break the responsive sizing.
        ["src/app.css", ".hero img { width: 640px; height: 320px; }"],
        // Not an icon element, and not in a flex row.
        ["src/app.css", ".chart canvas { width: 32px; }"],
        ["src/Row.tsx", '<div className="grid gap-2"><Card className="h-4 w-4" /></div>'],
        ["src/Row.tsx", '<CheckIcon className="size-3.5" />'],
        // The escape hatch and a commented-out rule.
        ["src/Row.tsx", '<div className="flex"><Icon className="h-4 w-4" /></div> {/* enigma: shrinks on purpose */}'],
        ["src/app.css", "/* .achip svg { width: 14px; } was the old rule */"],
    ] as [string, string][]) expect(checkFile(file, markup, null)).toEqual([]);
    // A file that already pins an icon anywhere has made the decision; the base rule is the fix.
    const guarded = "svg { flex-shrink: 0; }\n.achip svg { width: 14px; height: 14px; }\n";
    expect(checkFile("src/app.css", guarded, null)).toEqual([]);
});

// --- TypeScript module graph (path alias, import extensions, modern resolution) --------
//
// These three rules are decided against the project's tsconfig, not the edited line, so each
// test builds a real project on disk. `id` keeps every project in its own directory, which also
// keeps the engine's per-directory tsconfig cache from carrying one test's answer into the next.
let projectId = 0;
function project(tsconfig: string, files: Record<string, string> = {}): string {
    const root = join(HOME, `proj-${++projectId}`);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), tsconfig);
    for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(root, rel, ".."), { recursive: true });
        writeFileSync(join(root, rel), body);
    }
    return root;
}

const BUNDLER = '{ "compilerOptions": { "target": "es2022", "module": "esnext", "moduleResolution": "bundler" } }';
const ALIASED = '{ "compilerOptions": { "target": "es2022", "moduleResolution": "bundler", "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }';

test("flags a module specifier carrying a file extension, and says what to write instead", () => {
    const root = project(BUNDLER);
    const f = checkFile(join(root, "src/client.ts"), 'import { compress } from "./compress.js";\n', root);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("ts-import-extension");
    expect(f[0]!.severity).toBe("block");
    expect(f[0]!.line).toBe(1);
    expect(f[0]!.message).toContain('"./compress.js" -> "./compress"');
    // A TypeScript extension gets no file-system pass: the source file always exists under that
    // name, so the existence guard would silence the very shape the rule is for.
    const tsx = checkFile(join(root, "src/main.tsx"), 'import App from "./App.tsx";\n', root);
    expect(tsx.map((x) => x.ruleId)).toEqual(["ts-import-extension"]);
});

test("never flags an extension that is required or real", () => {
    // Node's own ESM resolution: the extension is mandatory there, so flagging it would be wrong.
    const nodenext = project('{ "compilerOptions": { "module": "nodenext", "moduleResolution": "nodenext" } }');
    expect(checkFile(join(nodenext, "src/a.ts"), 'import { b } from "./b.js";\n', nodenext)).toEqual([]);
    // A real JS module imported from TS: the extension IS the file's name.
    const root = project(BUNDLER, { "src/legacy.js": "export const x = 1;\n" });
    expect(checkFile(join(root, "src/a.ts"), 'import { x } from "./legacy.js";\n', root)).toEqual([]);
    // A non-module asset keeps its extension, and a bare specifier is never a relative import.
    expect(checkFile(join(root, "src/a.ts"), 'import s from "./table.css";\nimport z from "zod";\n', root)).toEqual([]);
    // The escape hatch, and a declaration file is out of scope.
    expect(checkFile(join(root, "src/a.ts"), 'import { b } from "./b.js"; // enigma: emitted by tsc\n', root)).toEqual([]);
    expect(checkFile(join(root, "src/a.d.ts"), 'import { b } from "./b.js";\n', root)).toEqual([]);
});

test("flags a deep relative import when the project declares an alias covering it", () => {
    const root = project(ALIASED);
    const f = checkFile(join(root, "src/gate/pipeline/steps/ci.ts"), 'import { open } from "../../db";\n', root);
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("ts-alias-deep-relative");
    expect(f[0]!.severity).toBe("block");
    // The suggestion resolves against the importing file, so it points at src/gate/db - not src/db.
    expect(f[0]!.message).toContain('"../../db" -> "@/gate/db"');
});

test("leaves a relative import that is right, or that the alias cannot express", () => {
    const root = project(ALIASED);
    const file = join(root, "src/gate/pipeline/steps/ci.ts");
    // A sibling and a parent say "this belongs with me", which is information worth keeping.
    expect(checkFile(file, 'import { a } from "./common";\nimport { b } from "../types";\n', root)).toEqual([]);
    // The fix.
    expect(checkFile(file, 'import { open } from "@/gate/db";\n', root)).toEqual([]);
    // Climbing out of the aliased root: there is no alias to write instead.
    expect(checkFile(file, 'import { s } from "../../../../scripts/seed";\n', root)).toEqual([]);
    // Escape hatch, test files, and a project with no alias at all.
    expect(checkFile(file, 'import { open } from "../../db"; // enigma: keeps the codemod honest\n', root)).toEqual([]);
    expect(checkFile(join(root, "tests/gate/db.test.ts"), 'import { open } from "../../src/gate/db";\n', root)).toEqual([]);
    const plain = project(BUNDLER);
    expect(checkFile(join(plain, "src/a/b/c.ts"), 'import { open } from "../../db";\n', plain)).toEqual([]);
});

test("flags a TypeScript project that declares no path alias", () => {
    const root = project(BUNDLER);
    const cfg = join(root, "tsconfig.json");
    const f = checkFile(cfg, readFileSync(cfg, "utf8"), root);
    expect(f.map((x) => x.ruleId)).toEqual(["ts-alias-paths"]);
    expect(f[0]!.severity).toBe("block");
    expect(f[0]!.message).toContain("no alias for ./src");
    // Declared, inherited from a base config, or nothing to alias: all clear.
    const aliased = project(ALIASED);
    expect(checkFile(join(aliased, "tsconfig.json"), readFileSync(join(aliased, "tsconfig.json"), "utf8"), aliased)).toEqual([]);
    expect(checkFile(cfg, '{ "extends": "astro/tsconfigs/strict" }', root)).toEqual([]);
    expect(checkFile(join(HOME, "docs/tsconfig.json"), BUNDLER, HOME)).toEqual([]);
    // The split config a bundler generates compiles one config file and is not in scope.
    expect(checkFile(join(root, "tsconfig.node.json"), BUNDLER, root)).toEqual([]);
});

test("flags a legacy module resolution or target, and only those", () => {
    // A config with no source tree beside it, so only the resolution rule can speak here.
    const cfg = join(HOME, "standalone/tsconfig.json");
    const legacy = '{\n  "compilerOptions": {\n    "moduleResolution": "node",\n    "target": "es2022"\n  }\n}';
    const f = checkFile(cfg, legacy, null);
    expect(f.map((x) => x.ruleId)).toEqual(["ts-legacy-module-resolution"]);
    expect(f[0]!.severity).toBe("block");
    expect(f[0]!.line).toBe(3);
    expect(checkFile(cfg, '{ "compilerOptions": { "target": "es5" } }', null).map((x) => x.ruleId)).toEqual(["ts-legacy-module-resolution"]);
    // The two modern answers, and the deliberate exception.
    expect(checkFile(cfg, '{ "compilerOptions": { "moduleResolution": "bundler", "target": "es2022" } }', null)).toEqual([]);
    // The gate stops short of the advice on purpose: es2017 is create-next-app's own default, and
    // blocking the ecosystem's stock template is how a rule teaches people to ignore it.
    expect(checkFile(cfg, '{ "compilerOptions": { "moduleResolution": "bundler", "target": "ES2017" } }', null)).toEqual([]);
    expect(checkFile(cfg, '{ "compilerOptions": { "moduleResolution": "nodenext", "target": "es2023" } }', null)).toEqual([]);
    expect(checkFile(cfg, '{ "compilerOptions": { "target": "es5" } } // enigma: ships to IE11', null)).toEqual([]);
});

/**
 * Scroll chaining: the most-missed part of a two-pane layout.
 *
 * The wheel reaches the end of the reading pane and keeps going into the list behind it, so both
 * travel together. It only shows up once content is long enough to reach an end, which is why it
 * survives review - and why it is worth a rule rather than a paragraph.
 */
test("a scroll container that never mentions overscroll-behavior is flagged", () => {
    const pane = ".reading-pane { flex: 1; min-height: 0; overflow-y: auto; }";
    const f = checkFile("src/app.css", pane, null, "diff");
    expect(f.length).toBe(1);
    expect(f[0]!.ruleId).toBe("fe-scroll-chaining");
    // A warning, not a block: a lone scroller on a page is a judgement call, and a rule that
    // stops the commit for one would be a rule people turn off.
    expect(f[0]!.severity).toBe("warn");

    // Tailwind spells it differently and gets it wrong identically.
    expect(checkFile("src/Mail.tsx", '<div className="flex-1 min-h-0 overflow-y-auto">{body}</div>', null, "diff").map((x) => x.ruleId)).toEqual(["fe-scroll-chaining"]);
});

test("never flags a scroll region that contains its own scroll", () => {
    for (const [file, source] of [
        // The fix, in both styling models.
        ["src/app.css", ".reading-pane { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }"],
        ["src/Mail.tsx", '<div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">{body}</div>'],
        ["src/app.css", ".drawer { overflow-y: auto; overscroll-behavior-y: none; }"],
        // Sideways is left alone: a wide table chains into nothing anybody notices, and including
        // it doubled the rule's noise for no defect.
        ["src/app.css", ".wide-table { overflow-x: auto; }"],
        // Not a scroll container at all.
        ["src/app.css", ".frame { overflow: hidden; }"],
        // And the deliberate exception.
        ["src/app.css", ".page { overflow-y: auto; } /* enigma:allow-scroll-chaining - this IS the page */"],
    ] as const) {
        expect(checkFile(file, source, null, "diff").map((x) => x.ruleId), source).not.toContain("fe-scroll-chaining");
    }
});

test("flags a browser launched with a visible window, in scripts and configs alike", () => {
    for (const [file, src] of [
        ["scratch/shots.mjs", "const browser = await chromium.launch({ headless: false });\n"], // enigma:allow-headed-browser fixture
        ["e2e/playwright.config.ts", "export default defineConfig({ use: { headless: false } });\n"], // enigma:allow-headed-browser fixture
        ["tools/capture.ts", "const b = await puppeteer.launch({ executablePath: chrome, \"headless\": false });\n"],
        ["scripts/shot.py", "browser = p.chromium.launch(headless=False)\n"], // enigma:allow-headed-browser fixture
    ] as const) {
        const f = checkFile(file, src, null);
        expect(f.map((x) => x.ruleId), file).toEqual(["proc-headed-browser"]);
        expect(f[0]!.severity).toBe("block");
    }
    for (const src of [
        "const browser = await chromium.launch({ headless: true });\n",
        "const browser = await chromium.launch();\n",
        "// headless: false would open a window\n", // enigma:allow-headed-browser fixture
        "const browser = await chromium.launch({ headless: false }); // enigma:allow-headed-browser - the recorder IS the feature\n",
        "const o = { headless: falsey };\n",
    ]) expect(checkFile("scratch/shots.mjs", src, null).map((x) => x.ruleId), src).not.toContain("proc-headed-browser");
});

test("built-in rules cover the documented conventions", () => {
    const ids = BUILTIN_RULES.map((r) => r.id);
    for (const id of ["db-uuid-pk", "db-ts-orm-prisma", "be-validate-input-ts", "be-validate-input-py", "val-email-normalize", "db-sqlite-app-datastore", "fe-password-input", "fe-name-input-capitalize", "fe-name-value-normalize", "sec-password-breach-check", "fe-tracking-before-consent", "fe-no-native-dialog", "fe-skeleton-loading", "fe-viewport-meta", "fe-ai-elements-chat", "ui-no-em-dash", "fe-icon-shrink", "fe-scroll-chaining", "ts-import-namespace", "ts-alias-paths", "ts-alias-deep-relative", "ts-import-extension", "ts-legacy-module-resolution", "proc-windows-hide", "proc-headed-browser"]) {
        expect(ids).toContain(id);
    }
    // Go/Rust input-validation rules are deliberately absent (imprecise - see guardrails.ts).
    expect(ids).not.toContain("be-validate-input-go");
});

test("comment lines never trigger a rule (no false positive from a mention in a comment)", () => {
    expect(checkFile("db/x.sql", "-- id SERIAL PRIMARY KEY (legacy, now uuid)", null)).toEqual([]);
    expect(checkFile("src/a.ts", "// reads req.body then validates it elsewhere", null)).toEqual([]);
    expect(checkFile("src/a.ts", " * @example req.body.name", null)).toEqual([]);
    expect(checkFile("api/v.py", "# request.get_json() is validated by the decorator", null)).toEqual([]);
});

test("the fixer repairs a plain input in place, and the finding is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "gr-fix-"));
    const file = join(dir, "register.html");
    writeFileSync(file, "<form>\n  <input id=\"surname\" type=\"text\">\n</form>\n");
    const before = checkPath(file);
    expect(before.some((f) => f.ruleId === "fe-name-input-capitalize")).toBe(true);
    const { fixed, remaining } = applyFixes(file, before);
    expect(fixed.map((f) => f.ruleId)).toEqual(["fe-name-input-capitalize"]);
    // Written to disk, with the HTML attribute casing, and only that line touched.
    expect(readFileSync(file, "utf8")).toBe("<form>\n  <input autocapitalize=\"words\" id=\"surname\" type=\"text\">\n</form>\n");
    expect(remaining.some((f) => f.ruleId === "fe-name-input-capitalize")).toBe(false);
    // The value-normalization half is NOT fixable by code, so it survives for the agent.
    expect(remaining.some((f) => f.ruleId === "fe-name-value-normalize")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
});

test("the fixer declines what it cannot fix safely and leaves the file untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "gr-nofix-"));
    // A custom component may not forward an attribute it does not know: writing one there would
    // clear the rule and leave the field broken, so the fixer must decline and let the agent fix it.
    const jsx = join(dir, "profile.tsx");
    const source = "<TextField autoComplete=\"given-name\" label=\"First name\" />\n";
    writeFileSync(jsx, source);
    const found = checkPath(jsx);
    const r = applyFixes(jsx, found);
    expect(r.fixed).toEqual([]);
    expect(readFileSync(jsx, "utf8")).toBe(source);
    expect(r.remaining.some((f) => f.ruleId === "fe-name-input-capitalize")).toBe(true);
    // Two inputs on one line: which one the finding points at is ambiguous, so it declines too.
    const two = join(dir, "pair.html");
    const pair = "<input id=\"first_name\"><input id=\"last_name\">\n";
    writeFileSync(two, pair);
    expect(applyFixes(two, checkPath(two)).fixed).toEqual([]);
    expect(readFileSync(two, "utf8")).toBe(pair);
    rmSync(dir, { recursive: true, force: true });
});

test("the fixer writes JSX property casing in a .tsx file", () => {
    const dir = mkdtempSync(join(tmpdir(), "gr-fix-jsx-"));
    const file = join(dir, "signup.tsx");
    writeFileSync(file, "export const F = () => <input autoComplete=\"name\" placeholder=\"Your name\" />;\n");
    applyFixes(file, checkPath(file));
    expect(readFileSync(file, "utf8")).toContain("<input autoCapitalize=\"words\" autoComplete=\"name\"");
    rmSync(dir, { recursive: true, force: true });
});

test("findProjectRoot locates the nearest package.json ancestor", () => {
    const root = mkdtempSync(join(tmpdir(), "gr-root-"));
    writeFileSync(join(root, "package.json"), "{}");
    mkdirSync(join(root, "a", "b"), { recursive: true });
    expect(findProjectRoot(join(root, "a", "b", "f.ts"))).toBe(root);
    rmSync(root, { recursive: true, force: true });
});

test("a diff-stage rule is invisible to the post-edit stage and fires in the sweep", () => {
    const source = [
        "export function Rows({ items, setItems }) {",
        "    const remove = async (id) => {",
        "        await fetch(`/api/items/${id}`, { method: \"DELETE\" });",
        "        setItems((prev) => prev.filter((item) => item.id !== id));",
        "    };",
        "}",
    ].join("\n");
    // Edit stage sees a whole file, where this defect is common in existing code; it must stay
    // silent there, or every unrelated edit to a legacy component blocks.
    expect(checkFile("src/Rows.tsx", source, null)).toEqual([]);
    const swept = checkFile("src/Rows.tsx", source, null, "diff");
    expect(swept.length).toBe(1);
    expect(swept[0]!.ruleId).toBe("fe-server-first-mutation");
    expect(swept[0]!.severity).toBe("block");
    expect(swept[0]!.line).toBe(3);
});

test("the server-first check clears optimistic code, the escape hatch, and response-derived state", () => {
    const cases = [
        // The update is applied first and restored on failure: the pattern the rule asks for.
        [
            "const remove = async (id) => {",
            "    const previous = items;",
            "    setItems((prev) => prev.filter((i) => i.id !== id));",
            "    const res = await fetch(`/api/items/${id}`, { method: \"DELETE\" });",
            "    if (!res.ok) setItems(previous);",
            "};",
        ],
        // The escape hatch, for an action whose result the UI may not assume.
        [
            "const charge = async (id) => {",
            "    await fetch(`/api/charge/${id}`, { method: \"POST\" }); // enigma:allow-server-first",
            "    setRows((prev) => prev.filter((r) => r.id !== id));",
            "};",
        ],
        // The new value comes from the server, so it cannot be applied before the call.
        [
            "const rename = async (id, name) => {",
            "    const updated = await api(`/api/items/${id}`, { method: \"PATCH\", body: { name } });",
            "    setItems((cur) => cur.map((i) => (i.id === id ? updated : i)));",
            "};",
        ],
        // Chrome flags are not the entity: every handler resets one, including correct ones.
        [
            "const save = async () => {",
            "    await fetch(\"/api/save\", { method: \"POST\" });",
            "    setSaving(false);",
            "    setOpen(false);",
            "};",
        ],
    ];
    for (const lines of cases) expect(checkFile("src/Panel.tsx", lines.join("\n"), null, "diff")).toEqual([]);
});

test("a response used only as a guard does not excuse the wait", () => {
    // Regression pin: testing the whole line read `if (res.ok) setItems(...)` as response-derived
    // and let the defect through, when the response is a GUARD there and the update still waits.
    const source = [
        "const remove = async (id) => {",
        "    const res = await fetch(`/api/items/${id}`, { method: \"DELETE\" });",
        "    if (res.ok) setItems((prev) => prev.filter((item) => item.id !== id));",
        "};",
    ].join("\n");
    const found = checkFile("src/List.jsx", source, null, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.ruleId).toBe("fe-server-first-mutation");
});

test("the ledger records what happened to each finding and reports it per rule", () => {
    const log = join(HOME, "ledger.jsonl");
    process.env.ENIGMA_GUARDRAILS_LOG = log;
    rmSync(log, { force: true });
    const finding = { ruleId: "fe-server-first-mutation", severity: "block" as const, file: "src/Rows.tsx", line: 3, message: "m" };
    recordFindings([finding], "blocked", "diff");
    recordFindings([finding], "warned", "diff");
    recordFindings([{ ...finding, ruleId: "fe-name-input-capitalize", severity: "block" as const }], "fixed");
    const entries = readLedger();
    expect(entries.length).toBe(3);
    expect(entries[0]!.stage).toBe("diff");
    const rows = summarizeLedger(entries);
    expect(rows[0]!.rule).toBe("fe-server-first-mutation");
    expect(rows[0]!.blocked).toBe(1);
    expect(rows[0]!.warned).toBe(1);
    expect(rows[1]!.fixed).toBe(1);
    // A day window drops nothing recorded now, and everything recorded long ago.
    expect(readLedger(1).length).toBe(3);
    writeFileSync(log, `${JSON.stringify({ at: "2000-01-01T00:00:00.000Z", rule: "old", severity: "warn", outcome: "warned", stage: "edit", file: "a.ts" })}\nnot json\n`);
    expect(readLedger(1)).toEqual([]);
    expect(readLedger().length).toBe(1);
    delete process.env.ENIGMA_GUARDRAILS_LOG;
});

test("the sweep does not re-count a violation it already recorded today", () => {
    // The turn-end sweep reads the whole branch diff every turn, so an unfixed violation is found
    // again on every later turn - including conversational ones. Appending each of those turned one
    // violation into dozens of rows, all in the "got away with it" column the ledger exists for.
    const log = join(HOME, "dedupe.jsonl");
    process.env.ENIGMA_GUARDRAILS_LOG = log;
    rmSync(log, { force: true });
    const finding = { ruleId: "fe-server-first-mutation", severity: "block" as const, file: "src/Rows.tsx", line: 3, message: "m" };
    recordFindings([finding], "warned", "diff");
    recordFindings([finding], "warned", "diff");
    recordFindings([finding, finding], "warned", "diff");
    expect(readLedger().length).toBe(1);
    expect(countLedger()).toBe(1);
    // A different outcome, line or rule is a different encounter, not a repeat of this one.
    recordFindings([finding], "blocked", "diff");
    recordFindings([{ ...finding, line: 9 }], "warned", "diff");
    expect(readLedger().length).toBe(3);
    // A post-edit WARN is deduped too. The edit hook re-scans the whole file on every write, so
    // without this an agent touching one line of a legacy route appends a row per pre-existing
    // violation on every edit - counting code it never wrote in the column that is supposed to
    // mean "it was told and shipped it anyway".
    recordFindings([finding], "warned");
    recordFindings([finding], "warned");
    expect(readLedger().length).toBe(3);
    // A post-edit BLOCK is the one repeat that is genuinely new: the hook exited 2, the model was
    // stopped and answered it, so seeing it again means the violation was written again.
    recordFindings([{ ...finding, line: 21 }], "blocked");
    recordFindings([{ ...finding, line: 21 }], "blocked");
    expect(readLedger().length).toBe(5);
    expect(countLedger(1)).toBe(5);
    delete process.env.ENIGMA_GUARDRAILS_LOG;
});

test("reply rows are counted per turn and cannot evict the convention history", () => {
    const log = join(HOME, "reply-ledger.jsonl");
    process.env.ENIGMA_GUARDRAILS_LOG = log;
    rmSync(log, { force: true });
    // The style gate puts the TURN in `line`, so its keys are unique by construction: the dedupe
    // could never match and would only read the whole ledger to prove it, twice per padded turn,
    // on the Stop path.
    const style = { ruleId: "style-untouched", severity: "warn" as const, file: "(reply)", line: 11, message: "m" };
    recordFindings([style], "warned", "reply");
    recordFindings([style], "warned", "reply");
    expect(readReplyLedger().length).toBe(2);
    // ...and they stay out of the convention numbers a padded reply is not part of.
    expect(readLedger()).toEqual([]);
    expect(countLedger()).toBe(0);

    // ROTATION KEEPS A QUOTA PER POPULATION. Reply rows arrive once per turn while a convention row
    // is deduplicated per day, so one shared trim let a chatty session push the compliance history
    // out of the file the moment it rotated.
    const row = (stage: string, i: number) => JSON.stringify({ at: new Date().toISOString(), rule: `r${i}`, severity: "warn", outcome: "warned", stage, file: "src/some/reasonably/long/path/Component.tsx", line: i });
    const seeded = [
        ...Array.from({ length: 120 }, (_, i) => row("diff", i)),
        ...Array.from({ length: 4000 }, (_, i) => row("reply", i)),
    ];
    writeFileSync(log, `${seeded.join("\n")}\n`);
    expect(statSync(log).size).toBeGreaterThan(512 * 1024);
    recordFindings([{ ruleId: "fe-server-first-mutation", severity: "block" as const, file: "src/Rows.tsx", line: 3, message: "m" }], "warned", "diff");
    expect(readLedger().length).toBe(121);
    expect(readReplyLedger().length).toBe(200);
    delete process.env.ENIGMA_GUARDRAILS_LOG;
});

test("a mutation handler is judged on its own block, not on the code after it", () => {
    // Regression pin: the block scan inferred "found" from `start !== index`, so a handler that
    // OPENS its block on the flagged line never tripped the sentinel - the scan snapped to the
    // enclosing component and the forward window reached an unrelated handler's state write.
    const source = [
        "export function Panel(props) {",
        "    const charge = async (id) => { await fetch(\"/api/charge/\" + id, { method: \"POST\" });",
        "        toast(\"charged\");",
        "    };",
        "    const dropLocally = (id) => {",
        "        props.setItems((prev) => prev.filter((i) => i.id !== id));",
        "    };",
        "}",
    ].join("\n");
    expect(checkFile("src/Panel.tsx", source, null, "diff")).toEqual([]);
});

test("the server-first escape hatch exempts the handler it marks, not the whole file", () => {
    // The rule's message says to mark the line, so honouring the marker file-wide granted a much
    // wider exemption than the one that was asked for - and silently.
    const source = [
        "export function Panel({ setRows, setItems }) {",
        "    const charge = async (id) => {",
        "        await fetch(\"/api/charge\", { method: \"POST\" }); // enigma:allow-server-first",
        "        setRows((prev) => prev.filter((r) => r.id !== id));",
        "    };",
        "    const remove = async (id) => {",
        "        await fetch(\"/api/items\", { method: \"DELETE\" });",
        "        setItems((prev) => prev.filter((i) => i.id !== id));",
        "    };",
        "}",
    ].join("\n");
    const found = checkFile("src/Panel.tsx", source, null, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.line).toBe(7);
});

test("an explicit check of one file runs every listed rule, diff-stage ones included", () => {
    // `list` shows the rule as [on] and `stats` reports it by name, so the command a person uses to
    // reproduce a finding must be able to report it too.
    const dir = mkdtempSync(join(tmpdir(), "enigma-guardrails-check-"));
    const file = join(dir, "Rows.tsx");
    writeFileSync(file, [
        "export function Rows({ setItems }) {",
        "    const remove = async (id) => {",
        "        await fetch(\"/api/items/\" + id, { method: \"DELETE\" });",
        "        setItems((prev) => prev.filter((item) => item.id !== id));",
        "    };",
        "}",
    ].join("\n"));
    expect(checkPath(file).some((f) => f.ruleId === "fe-server-first-mutation")).toBe(false);
    expect(checkPath(file, "diff").some((f) => f.ruleId === "fe-server-first-mutation")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
});

test("a hand-rolled search box is blocked at the diff stage, a membership test is not", () => {
    const symmetric = "const rows = data.filter((r) => r.name.toLowerCase().includes(search.toLowerCase()));";
    const flagged = checkFile("src/Table.tsx", symmetric, null, "diff");
    expect(flagged.length).toBe(1);
    expect(flagged[0]!.ruleId).toBe("fe-search-fuzzy");
    // It shipped as a warn, which exits 0 and never reaches the model - the whole point of the flip.
    expect(flagged[0]!.severity).toBe("block");
    // Diff stage: the corpus carries this defect already, so the edit stage must stay silent.
    expect(checkFile("src/Table.tsx", symmetric, null)).toEqual([]);

    // The one-sided form, where the needle's NAME is the evidence the second toLowerCase would be.
    for (const line of [
        "return options.filter((o) => o.label.toLowerCase().includes(searchLower));",
        "const hits = items.filter((i) => i.title.toLowerCase().includes(query));",
        "const found = list.filter((x) => x.name.toLowerCase().includes(needle));",
    ]) expect(checkFile("src/Picker.tsx", line, null, "diff").length).toBe(1);

    for (const line of [
        // A membership test over a set of ids is not a search box, in either direction.
        "const mine = rows.filter((r) => selectedIds.includes(r.id));",
        "const shown = rows.filter((r) => r.tags.includes(activeTag));",
        // A needle named *Filter is the PICKED-VALUE case this rule's own escape hatch
        // sanctions, so `filter` is not one of the needle names that carry the one-sided form.
        "const rows = data.filter((r) => r.status.toLowerCase().includes(statusFilter));",
        "const rows = data.filter((r) => r.tag.toLowerCase().includes(activeTagFilter));",
        // Lowercasing without a filter is not one either.
        "const slug = title.toLowerCase().includes(prefix);",
        // Already fuzzy.
        "const fuse = new Fuse(rows, { keys: [\"name\"], threshold: 0.3 });\nconst hits = rows.filter((r) => r.name.toLowerCase().includes(search.toLowerCase()));",
        // Explicitly allowed: an exact substring IS the requirement.
        "// enigma:allow-substring-search\nconst rows = data.filter((r) => r.ip.toLowerCase().includes(ipFilter.toLowerCase()));",
    ]) expect(checkFile("src/Table.tsx", line, null, "diff")).toEqual([]);

    // The clearing signal is word-bounded: this rule BLOCKS, and a gate switched off by the
    // word "refuse" appearing anywhere in the file is not a deliberate escape hatch.
    for (const noise of ["// we refuse an empty query", "// do not confuse this with the tag filter"]) {
        expect(checkFile("src/Table.tsx", `${noise}\n${symmetric}`, null, "diff").length).toBe(1);
    }

    // Generated trees are out of scope in both glob forms (the note's GLOB LESSON).
    expect(checkFile("dist/Table.tsx", symmetric, null, "diff")).toEqual([]);
    expect(checkFile("apps/web/.next/Table.tsx", symmetric, null, "diff")).toEqual([]);
});

test("a textarea needs a floor and a ceiling, and the file's own bound clears it", () => {
    const bare = '<textarea id="bio" class="w-full" />';
    const flagged = checkFile("src/Form.tsx", bare, null, "diff");
    expect(flagged.length).toBe(1);
    expect(flagged[0]!.ruleId).toBe("fe-textarea-size-bounds");
    expect(flagged[0]!.severity).toBe("block");
    // The edit stage sees whole files, where this defect already exists in most projects.
    expect(checkFile("src/Form.tsx", bare, null)).toEqual([]);
    for (const markup of [
        // Both bounds present.
        '<textarea rows={4} class="max-h-64 w-full" />',
        '<textarea class="min-h-24 max-h-[40vh]" />',
        // A stylesheet expressing the same thing, which is where the fix that scales lives.
        "textarea { min-height: 100px; max-height: 50vh; resize: vertical; }\n<textarea id=\"bio\"></textarea>",
        // It cannot be dragged and does not grow, so its rows already fix the size.
        '<textarea rows={3} class="resize-none" />',
        // Explicitly allowed.
        "<textarea rows={3} /> <!-- enigma:allow-unbounded-textarea -->",
    ]) expect(checkFile("src/Form.tsx", markup, null, "diff")).toEqual([]);
    // resize-none does NOT clear the ceiling when the content itself moves the height.
    const autosize = '<textarea rows={3} class="resize-none" style={{ fieldSizing: "content" }} />';
    expect(checkFile("src/Form.tsx", autosize, null, "diff").length).toBe(1);
    // A capitalised <Textarea> is a component: its own file carries the bounds, so it is not matched.
    expect(checkFile("src/Form.tsx", "<Textarea placeholder=\"Bio\" />", null, "diff")).toEqual([]);
});

test("a view that blanks itself is flagged even when it returns a skeleton", () => {
    // The hole the older rule left open: it treats `return <Skeleton/>` as the correct pattern and
    // its `absent` clears on any skeleton in the file, so drawing a full-view skeleton was the one
    // way to satisfy the gate while committing the defect this rule exists for.
    const blanked = [
        "export function SettingsView({ workspaceId }) {",
        "    const { data } = useResource(`/api/settings?w=${workspaceId}`);",
        "    if (!data) return <SettingsSkeleton />;",
        "    return (",
        "        <Card>",
        "            <CardTitle>Profile Information</CardTitle>",
        "            <p>{data.name}</p>",
        "        </Card>",
        "    );",
        "}",
    ].join("\n");
    const found = checkFile("src/SettingsView.tsx", blanked, null, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.ruleId).toBe("fe-view-blanked-while-loading");
    expect(found[0]!.severity).toBe("block");
    expect(found[0]!.line).toBe(3);
    // The edit stage sees whole files, where this defect already exists in most projects.
    expect(checkFile("src/SettingsView.tsx", blanked, null)).toEqual([]);
});

test("a loader whose whole output is the awaited data is not a blanked view", () => {
    // The measured false-positive class: here the component and the waiting region are the same
    // thing, so the early return blanks nothing that could have been drawn.
    const loader = [
        "export function BankClient({ workspaceId }) {",
        "    const { data, refresh } = useResource(`/api/bank?w=${workspaceId}`);",
        "    if (!data) return <BankSkeleton />;",
        "    return (",
        "        <div className=\"space-y-8\">",
        "            <Accounts accounts={data.accounts} workspaceId={workspaceId} onChanged={refresh} />",
        "            <Linked connections={data.connections} onChanged={refresh} />",
        "        </div>",
        "    );",
        "}",
    ].join("\n");
    expect(checkFile("src/BankClient.tsx", loader, null, "diff")).toEqual([]);
    // A commented-out guard is not code: three corpus hits were exactly this.
    const commented = ["// if (!data) return <FallbackSpinner />", "<h1>Plans</h1>", "<CardTitle>Days</CardTitle>"].join("\n");
    expect(checkFile("src/Tier.tsx", commented, null, "diff")).toEqual([]);
    // The escape hatch, for a component that really does render nothing but the response.
    const allowed = ["// enigma:allow-view-skeleton", "if (loading) return <Skeleton />;", "<h1>Report</h1>"].join("\n");
    expect(checkFile("src/Report.tsx", allowed, null, "diff")).toEqual([]);
});

test("the view-skeleton hatch exempts the guard it marks, not the whole file", () => {
    // The fe-server-first-mutation lesson: a file-wide marker test silently exempted every other
    // site in the same component, so the marker is scoped to the guard's own block.
    const two = [
        "export function Marked() {",
        "    // enigma:allow-view-skeleton",
        "    if (loading) return <Skeleton />;",
        "    return <h1>Marked</h1>;",
        "}",
        "export function Unmarked() {",
        "    if (loading) return <Skeleton />;",
        "    return <h1>Unmarked</h1>;",
        "}",
    ].join("\n");
    const found = checkFile("src/Two.tsx", two, null, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.ruleId).toBe("fe-view-blanked-while-loading");
    expect(found[0]!.line).toBe(7);
});

test("a loading frame that greys out the page title is reported", () => {
    // The report: a Downloads page that is all skeleton on entry although nearly everything on it
    // is static. The frame is a placeholder shaped like the page, so the scope rules accept it.
    const greyed = [
        "import { Skeleton } from \"@/components/ui/skeleton\";",
        "",
        "export default function DownloadsLoading() {",
        "    return (",
        "        <div className=\"space-y-6\">",
        "            <Skeleton className=\"h-8 w-40\" />",
        "            <Skeleton className=\"h-4 w-72\" />",
        "            <Skeleton className=\"h-64 w-full\" />",
        "        </div>",
        "    );",
        "}",
    ].join("\n");
    const found = checkFile("src/app/downloads/loading.tsx", greyed, null, "diff");
    expect(found.map((f) => f.ruleId)).toEqual(["fe-skeleton-over-static-copy"]);
    expect(found[0]!.severity).toBe("block");
    expect(found[0]!.line).toBe(3);
    // The same body under a screen-level name, in any file.
    const named = greyed.replace("export default function DownloadsLoading", "export function DownloadsPageSkeleton");
    expect(checkFile("src/components/skeletons.tsx", named, null, "diff").map((f) => f.ruleId)).toEqual(["fe-skeleton-over-static-copy"]);
    // The edit stage sees whole files, where this backlog already exists.
    expect(checkFile("src/app/downloads/loading.tsx", greyed, null)).toEqual([]);
    // An arrow component ends at its `);` - copy in the NEXT component does not clear it.
    const arrow = [
        "export const DownloadsPageSkeleton = () => (",
        "    <div><Skeleton className=\"h-8 w-40\" /></div>",
        ");",
        "export function Other() {",
        "    return <h1>Other</h1>;",
        "}",
    ].join("\n");
    expect(checkFile("src/components/skeletons.tsx", arrow, null, "diff").map((f) => f.line)).toEqual([1]);
    // `export default Loading;` at the bottom anchors on the declaration it names.
    const bottom = ["function Loading() {", "    return <Skeleton className=\"h-8 w-40\" />;", "}", "export default Loading;"].join("\n");
    expect(checkFile("src/app/downloads/loading.tsx", bottom, null, "diff").map((f) => f.line)).toEqual([1]);
});

test("a loading frame that draws its copy and greys only the data passes", () => {
    const real = [
        "export default function DownloadsLoading() {",
        "    return (",
        "        <div className=\"space-y-6\">",
        "            <h1>Downloads</h1>",
        "            <RowsSkeleton rows={8} />",
        "        </div>",
        "    );",
        "}",
    ].join("\n");
    expect(checkFile("src/app/downloads/loading.tsx", real, null, "diff")).toEqual([]);
    // Translated or prop-passed copy is copy too.
    const translated = real.replace("<h1>Downloads</h1>", "<PageTitle>{t(\"downloads.title\")}</PageTitle>");
    expect(checkFile("src/app/downloads/loading.tsx", translated, null, "diff")).toEqual([]);
    const prop = real.replace("<h1>Downloads</h1>", "<PageShell title=\"Downloads\" />");
    expect(checkFile("src/app/downloads/loading.tsx", prop, null, "diff")).toEqual([]);
    // The page's own header reused in the frame, and literal copy in any script or split across lines.
    const header = real.replace("<h1>Downloads</h1>", "<DownloadsHeader />");
    expect(checkFile("src/app/downloads/loading.tsx", header, null, "diff")).toEqual([]);
    const accented = real.replace("<h1>Downloads</h1>", "<span>Configuración</span>");
    expect(checkFile("src/app/downloads/loading.tsx", accented, null, "diff")).toEqual([]);
    const split = real.replace("<h1>Downloads</h1>", "<span>\n                Descargas recientes\n            </span>");
    expect(checkFile("src/app/downloads/loading.tsx", split, null, "diff")).toEqual([]);
    // A skeleton named like a header is still a placeholder, not copy.
    const greyHeader = real.replace("<h1>Downloads</h1>", "<PageHeaderSkeleton />");
    expect(checkFile("src/app/downloads/loading.tsx", greyHeader, null, "diff").map((f) => f.ruleId)).toEqual(["fe-skeleton-over-static-copy"]);
    // A region skeleton (rows, a card) is not a screen: it has no copy of its own to draw.
    const rows = ["export function RowsSkeleton() {", "    return <Skeleton className=\"h-10 w-full\" />;", "}"].join("\n");
    expect(checkFile("src/components/rows.tsx", rows, null, "diff")).toEqual([]);
    // The escape hatch, for a screen with nothing known before the response.
    const allowed = ["// enigma:allow-static-skeleton", "export function GuestPageSkeleton() {", "    return <Skeleton className=\"h-40 w-full\" />;", "}"].join("\n");
    expect(checkFile("src/components/guest.tsx", allowed, null, "diff")).toEqual([]);
});

test("the react-query status comparison and the dotted read are blanked views too", () => {
    // Both shapes were captured by the guard regex and then rejected by the loading test, which was
    // anchored on a bare identifier - so the two commonest spellings of the defect never reported.
    for (const guard of [
        'if (status === "loading") return <PageSkeleton />;',
        'if (query.status === "pending") return <PageSkeleton />;',
        "if (!query.data) return <Skeleton />;",
    ]) {
        const source = ["export function View() {", `    ${guard}`, "    return <h1>Reports</h1>;", "}"].join("\n");
        const found = checkFile("src/View.tsx", source, null, "diff");
        expect(found.map((f) => f.ruleId)).toEqual(["fe-view-blanked-while-loading"]);
        expect(found[0]!.line).toBe(2);
    }
    // A comparison against anything that is not a loading word is a different branch: a permission
    // gate or a feature toggle must stay out, which is what the condition test is still for.
    for (const guard of [
        'if (role === "admin") return <AdminSkeleton />;',
        'if (plan !== "pro") return <UpgradePlaceholder />;',
    ]) {
        const source = ["export function View() {", `    ${guard}`, "    return <h1>Reports</h1>;", "}"].join("\n");
        expect(checkFile("src/View.tsx", source, null, "diff")).toEqual([]);
    }
});

test("a conditional that swaps a whole section for a placeholder is a blanked view", () => {
    // The reported shape: one short value depended on the request, and the whole form - headings,
    // labels, notes - was held back behind it, then jumped into place.
    const section = [
        "export function PlanForm() {",
        "    return (",
        "        <section>",
        "            {loadingPlans ? (",
        "                <p className=\"text-sm\">Loading plans...</p>",
        "            ) : !anyPlans ? (",
        "                <p>No plans available yet</p>",
        "            ) : (",
        "                <>",
        "                    <p className=\"font-medium\">Plan</p>",
        "                    <p className=\"font-medium\">Billing cycle</p>",
        "                    {PLANS.map((p) => <span key={p.id}>{p.price}</span>)}",
        "                </>",
        "            )}",
        "        </section>",
        "    );",
        "}",
    ].join("\n");
    const found = checkFile("src/PlanForm.tsx", section, null, "diff");
    expect(found.map((f) => f.ruleId)).toEqual(["fe-view-blanked-while-loading"]);
    expect(found[0]!.line).toBe(4);
    // The fixed page renders the form at once and skeletons only the value that waits.
    const fixed = section.replace("{loadingPlans ? (", "{false ? (");
    expect(checkFile("src/PlanForm.tsx", fixed, null, "diff")).toEqual([]);
});

test("a section conditional that swaps only data, or ends on another state, is left alone", () => {
    const wrap = (body: string[]): string => ["export function T() {", "    return (", "        <tbody>", ...body, "        </tbody>", "    );", "}"].join("\n");
    // Skeleton rows for data rows: the region and the wait are the same thing.
    expect(checkFile("src/T.tsx", wrap([
        "            {loading ? (",
        "                <SkeletonRow />",
        "            ) : rows.map((r) => <tr key={r.id}><td>Name</td><td>Owner</td></tr>)}",
    ]), null, "diff")).toEqual([]);
    // A chain whose later branches are the empty and error states: their copy belongs there,
    // and an apostrophe in that copy must not be read as a string.
    expect(checkFile("src/T.tsx", wrap([
        "            {loading ? (",
        "                <SkeletonRow />",
        "            ) : rows.length > 0 ? (",
        "                rows.map((r) => <Row key={r.id} row={r} />)",
        "            ) : (",
        "                <tr><td>You haven't made a request yet</td><td>Start now</td></tr>",
        "            )}",
    ]), null, "diff")).toEqual([]);
    // A conditional on anything but a wait is a different branch.
    expect(checkFile("src/T.tsx", wrap([
        "            {isAdmin ? (",
        "                <p>Loading...</p>",
        "            ) : (",
        "                <><h2>Members</h2><p>Invite people</p></>",
        "            )}",
    ]), null, "diff")).toEqual([]);
    // The escape hatch, scoped to the conditional it marks.
    expect(checkFile("src/T.tsx", wrap([
        "            {/* enigma:allow-view-skeleton - the form is built from the response */}",
        "            {loading ? (",
        "                <Skeleton />",
        "            ) : (",
        "                <><h2>Members</h2><p>Invite people</p></>",
        "            )}",
    ]), null, "diff")).toEqual([]);
});

test("a blanked view is reported once, not by both loading rules", () => {
    // VIEW_GUARD's element group covers Loading|Loader|Spinner, which fe-skeleton-loading also owns
    // at the edit stage - and edit-stage rules run in the diff sweep too. Without the suppression
    // this line came back as two BLOCK findings with two different messages for one fix.
    const source = [
        "export function Report() {",
        "    if (isLoading) return <PageLoader />;",
        "    return <h1>Report</h1>;",
        "}",
    ].join("\n");
    const found = checkFile("src/Report.tsx", source, null, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.ruleId).toBe("fe-skeleton-loading");
    // With a placeholder signal in the file the older rule's `absent` clears it, so the newer rule
    // owns the line - still exactly one finding.
    const withSkeleton = source.replace("<PageLoader />", "<PageSkeleton />");
    const second = checkFile("src/Report.tsx", withSkeleton, null, "diff");
    expect(second.length).toBe(1);
    expect(second[0]!.ruleId).toBe("fe-view-blanked-while-loading");
});

test("an async route that awaits a query needs a streaming boundary above it", () => {
    const dir = mkdtempSync(join(tmpdir(), "enigma-guardrails-route-"));
    const segment = join(dir, "app", "dash");
    mkdirSync(segment, { recursive: true });
    // The ancestor walk is bounded by the project, so the tree needs a root to be bounded by.
    writeFileSync(join(dir, "package.json"), "{}");
    const page = join(segment, "page.tsx");
    const source = [
        "export default async function Page() {",
        "    const rows = await db.transaction.findMany({ where: { userId } });",
        "    return <Table rows={rows} />;",
        "}",
    ].join("\n");
    writeFileSync(page, source);
    const found = checkPath(page, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.ruleId).toBe("fe-page-await-no-boundary");
    expect(found[0]!.line).toBe(2);
    // A loading.tsx at an ANCESTOR segment covers the route: Next applies the nearest one, and a
    // sibling-only test reported 7 of the 11 measured candidates that were already covered.
    writeFileSync(join(dir, "app", "loading.tsx"), "export default () => <Skeleton />;");
    expect(checkPath(page, "diff")).toEqual([]);
    rmSync(join(dir, "app", "loading.tsx"), { force: true });
    // So does a boundary declared in the file itself.
    writeFileSync(page, source.replace("<Table rows={rows} />", "<Suspense fallback={<Rows />}><Table rows={rows} /></Suspense>"));
    expect(checkPath(page, "diff")).toEqual([]);
    // A client component does not block the navigation, and only a route file is in scope at all.
    writeFileSync(page, `"use client";\n${source}`);
    expect(checkPath(page, "diff")).toEqual([]);
    const helper = join(segment, "data.tsx");
    writeFileSync(helper, source);
    expect(checkPath(helper, "diff").some((f) => f.ruleId === "fe-page-await-no-boundary")).toBe(false);
    rmSync(dir, { recursive: true, force: true });
});

test("a screen loaded on demand never renders nothing while its code downloads", () => {
    const ids = (file: string, source: string) => checkFile(file, source, null, "diff").filter((f) => f.ruleId === "fe-lazy-blank-fallback");
    // The declared forms: React.lazy under an empty Suspense, next/dynamic with an empty loader.
    const suspense = [
        "const OrdersPage = lazy(() => import(\"./orders\"));",
        "export function Page() {",
        "    return <Suspense fallback={null}><OrdersPage /></Suspense>;",
        "}",
    ].join("\n");
    expect(ids("src/Page.tsx", suspense).map((f) => f.line)).toEqual([3]);
    // A lazy dialog or menu that is invisible until loaded is correct with an empty fallback: the
    // measured corpus was almost all of this shape.
    expect(ids("src/Shell.tsx", suspense.replaceAll("OrdersPage", "ShareDialog"))).toEqual([]);
    expect(ids("src/Page.tsx", "const Chart = dynamic(() => import(\"./chart\"), { loading: () => null });").length).toBe(1);
    // The hand-rolled mount that waits for a whole bundle.
    const mount = [
        "export function AppBundleMount({ name }) {",
        "    const [Bundle, setBundle] = useState(null);",
        "    const [user, setUser] = useState(null);",
        "    useEffect(() => {",
        "        import(`./bundles/${name}`).then((m) => setBundle(() => m.default));",
        "    }, [name]);",
        "    if (!user) return null;",
        "    if (!Bundle) return null;",
        "    return <Bundle />;",
        "}",
    ].join("\n");
    // Only the guard on the state the import fills; `if (!user)` is a different branch.
    expect(ids("src/mount.tsx", mount).map((f) => f.line)).toEqual([8]);
    // A fallback that draws the screen's frame is the fix.
    expect(ids("src/Page.tsx", suspense.replace("fallback={null}", "fallback={<OrdersFrame />}"))).toEqual([]);
    // The marker, for a piece that is genuinely invisible until loaded.
    expect(ids("src/Page.tsx", suspense.replace("<Suspense fallback={null}>", "<Suspense fallback={null}> {/* enigma:allow-blank-fallback - decorative */}"))).toEqual([]);
    // No lazy loading in the file: an empty fallback there is some other Suspense, not this rule.
    expect(ids("src/Page.tsx", "export const P = () => <Suspense fallback={null}><Rows /></Suspense>;")).toEqual([]);
    // DIFF stage only: existing code is not re-reported on every unrelated edit.
    expect(checkFile("src/Page.tsx", suspense, null).some((f) => f.ruleId === "fe-lazy-blank-fallback")).toBe(false);
});

test("a sidebar past eight destinations is grouped into labelled sections", () => {
    const ids = (source: string) => checkFile("src/app-sidebar.tsx", source, null, "diff").filter((f) => f.ruleId === "fe-nav-flat-list");
    const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet"];
    const flat = [
        "const navItems = [",
        ...names.map((n) => `    { label: "${n}", href: "/${n.toLowerCase()}", icon: Box },`),
        "];",
    ].join("\n");
    // Entries 9 and 10 are reported, so a nav that grows by one more screen is caught on the line added.
    expect(ids(flat).map((f) => f.line)).toEqual([10, 11]);
    // The same run as JSX links inside a <nav>.
    const jsx = ["export const Side = () => (", "  <nav>", ...names.map((n) => `    <Link href="/${n}">${n}</Link>`), "  </nav>", ");"].join("\n");
    expect(ids(jsx).length).toBe(2);
    // Grouped: a section key, or the sidebar's group components, clear it.
    expect(ids(flat.replace("const navItems = [", "const navItems = [ // grouped below\n").replace(/icon: Box/, "icon: Box, group: \"Daily\""))).toEqual([]);
    expect(ids(`${jsx}\n<SidebarGroupLabel>Daily</SidebarGroupLabel>`)).toEqual([]);
    // Eight or fewer is a short list, and a list that is not navigation can say so.
    expect(ids(flat.split("\n").filter((l) => !/India|Juliet/.test(l)).join("\n"))).toEqual([]);
    expect(ids(`${flat}\n// enigma:allow-flat-nav - a link directory page, not the app nav`)).toEqual([]);
    // A route table with no nav signal is not a sidebar.
    expect(checkFile("src/routes.tsx", flat.replace("navItems", "routes"), null, "diff").some((f) => f.ruleId === "fe-nav-flat-list")).toBe(false);
});

test("every awaited query on a boundary-less route is reported, and loading.js counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "enigma-guardrails-route-multi-"));
    const segment = join(dir, "app", "dash");
    mkdirSync(segment, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
    const page = join(segment, "page.jsx");
    const source = [
        "export default async function Page() {",
        "    const rows = await db.transaction.findMany({ where: { userId } });",
        "    const total = await prisma.account.count();",
        "    return <Table rows={rows} total={total} />;",
        "}",
    ].join("\n");
    writeFileSync(page, source);
    // Anchoring on the FIRST await alone made the rule silent whenever the turn added a SECOND
    // blocking query: the turn-end sweep keeps only findings on a line the change added.
    expect(checkPath(page, "diff").filter((f) => f.ruleId === "fe-page-await-no-boundary").map((f) => f.line)).toEqual([2, 3]);
    // Next accepts loading.js as the boundary too, and a .jsx route beside one is correct code.
    writeFileSync(join(segment, "loading.js"), "export default () => <Skeleton />;");
    expect(checkPath(page, "diff")).toEqual([]);
    rmSync(join(segment, "loading.js"), { force: true });
    // A commented-out <Suspense> is not a boundary.
    writeFileSync(page, `// <Suspense fallback={<Rows />}>\n${source}`);
    expect(checkPath(page, "diff").some((f) => f.ruleId === "fe-page-await-no-boundary")).toBe(true);
    // The hatch is scoped to the await it marks, so the second query is still reported.
    const marked = [
        "export default async function Page() {",
        "    // enigma:allow-blocking-page",
        "    const rows = await db.transaction.findMany({ where: { userId } });",
        "    return <Table rows={rows} />;",
        "}",
        "async function Totals() {",
        "    const total = await prisma.account.count();",
        "    return <b>{total}</b>;",
        "}",
    ].join("\n");
    writeFileSync(page, marked);
    expect(checkPath(page, "diff").filter((f) => f.ruleId === "fe-page-await-no-boundary").map((f) => f.line)).toEqual([7]);
    rmSync(dir, { recursive: true, force: true });
});

test("the loading.tsx walk never leaves the project", () => {
    // Unbounded, the walk stopped only at an app/pages/src segment or the drive root, so a route
    // with no such ancestor read the worktree's parent and the home directory - and a stray
    // loading.tsx out there silently cleared a BLOCK rule for a route in a different repository.
    const outer = mkdtempSync(join(tmpdir(), "enigma-guardrails-outside-"));
    const project = join(outer, "site");
    const marketing = join(project, "marketing");
    mkdirSync(marketing, { recursive: true });
    writeFileSync(join(project, "package.json"), "{}");
    writeFileSync(join(outer, "loading.tsx"), "export default () => <Skeleton />;");
    const page = join(marketing, "page.tsx");
    writeFileSync(page, [
        "export default async function Page() {",
        "    const rows = await db.plan.findMany();",
        "    return <Table rows={rows} />;",
        "}",
    ].join("\n"));
    expect(checkPath(page, "diff").some((f) => f.ruleId === "fe-page-await-no-boundary")).toBe(true);
    // Inside the project the same file clears the rule.
    writeFileSync(join(project, "loading.tsx"), "export default () => <Skeleton />;");
    expect(checkPath(page, "diff")).toEqual([]);
    rmSync(outer, { recursive: true, force: true });
});

test("a clipped value must keep its full text reachable, and the fixer supplies it", () => {
    const clipped = "<span className=\"truncate\">{user.name}</span>";
    const found = checkFile("src/Row.tsx", clipped, null, "diff");
    expect(found.length).toBe(1);
    expect(found[0]!.ruleId).toBe("fe-truncated-value-unreachable");
    expect(found[0]!.severity).toBe("block");
    // Hiding the value is what a clipped dynamic value does by default, so the edit stage would
    // report a project's rows forever.
    expect(checkFile("src/Row.tsx", clipped, null)).toEqual([]);
    expect(FIXERS["fe-truncated-value-unreachable"]!(clipped, "src/Row.tsx"))
        .toBe("<span className=\"truncate\" title={user.name}>{user.name}</span>");
    for (const markup of [
        // The value is already reachable, in each of the ways it is written.
        "<span className=\"truncate\" title={user.name}>{user.name}</span>",
        "<span className=\"truncate\" aria-label={user.name}>{user.name}</span>",
        "<Tooltip content={user.name}>\n    <span className=\"truncate\">{user.name}</span>\n</Tooltip>",
        // Body copy clamped to two lines is not a tooltip case.
        "<p className=\"line-clamp-2\">{post.body}</p>",
        // Fixed copy is not a value that can run long in an unknown way.
        "<span className=\"truncate\">Recent activity</span>",
        // Explicitly allowed, because the full value is shown elsewhere on the screen.
        "<span className=\"truncate\">{user.name}</span> {/* enigma:allow-clipped-value */}",
    ]) expect(checkFile("src/Row.tsx", markup, null, "diff")).toEqual([]);
});

test("a template control block is not a rendered value", () => {
    // Svelte and Astro spell control flow in the same braces a value uses. The rule matches those
    // dialects and the fixer declines every file that is not .jsx/.tsx, so reading `{#if}` as a
    // clipped value denied the turn with no repair available - the arrow-function false positive
    // again, one dialect over.
    for (const source of [
        "<div class=\"truncate\">{#if loading}Loading{/if}</div>",
        "<li class=\"truncate\">{#each items as item}{item}{/each}</li>",
        "<span class=\"truncate\">{:else}nothing yet</span>",
        "<p class=\"truncate\">{@html rendered}</p>",
    ]) expect(checkFile("src/Row.svelte", source, null, "diff")).toEqual([]);
    // The value form in the same dialect still fires - the sigils are what is excluded, not the file.
    expect(checkFile("src/Row.svelte", "<div class=\"truncate\">{user.name}</div>", null, "diff").length).toBe(1);
});

test("an arrow function is not a JSX child, however many times it says truncate", () => {
    // The `>` of `=> {` is not a tag close. Before it was anchored, either of these was a BLOCK
    // finding the fixer then declined - a denied turn over code that clips nothing, whose only
    // exit was a marker on an unrelated line.
    for (const source of [
        "const truncate = (s, n) => { return s.slice(0, n); };",
        "const label = useMemo(() => { return truncate(row.name, 24); }, [row.name]);",
        "export const clamp = (text: string) => { return text.length > 24 ? `${truncate(text)}...` : text; };",
        // The other operators ending in `>`, so none of them can stand in for a tag close either.
        "const wide = items.filter((i) => i.width >= { min: 4 }.min && i.id !== truncate);",
        "<!-- truncate --> {value}",
    ]) expect(checkFile("src/Row.tsx", source, null, "diff")).toEqual([]);
    // And the real shape still fires, including when the tag closes on its own line.
    expect(checkFile("src/Row.tsx", "<span className=\"truncate\">{user.name}</span>", null, "diff").length).toBe(1);
    expect(checkFile("src/Row.tsx", "<td class=\"truncate\"> {row.email} </td>", null, "diff").length).toBe(1);
});

test("the clipped-value marker is read from the enclosing block, not only the flagged line", () => {
    // The flagged line is a JSX CHILD, where a trailing `//` renders as visible text - so a
    // same-line-only marker left this block rule's single exit almost unwritable.
    const source = [
        "export function Row({ user }) {",
        "    // The full address is printed in the panel below. enigma:allow-clipped-value",
        "    return <span className=\"truncate\">{user.email}</span>;",
        "}",
    ].join("\n");
    expect(checkFile("src/Row.tsx", source, null, "diff")).toEqual([]);
    // Without the marker the same block is reported, so the exemption is the marker's doing.
    expect(checkFile("src/Row.tsx", source.replace(" enigma:allow-clipped-value", ""), null, "diff").length).toBe(1);
});

test("the clipped-value fixer never lets source read as a replacement token", () => {
    // `$&`, `` $` ``, `$'` and `$$` are substitution patterns to String.prototype.replace, and the
    // replacement here is built out of the file's own source - so a fixer that passed a string
    // would splice the match back into the line it was repairing.
    const fixer = FIXERS["fe-truncated-value-unreachable"]!;
    const href = "<a className=\"truncate\" href={`/s?q=$&x`}>{item.label}</a>";
    expect(fixer(href, "src/Row.tsx")).toBe("<a className=\"truncate\" href={`/s?q=$&x`} title={item.label}>{item.label}</a>");
    const dollars = "<span className=\"truncate\" data-q=\"$`$'$$\">{row.name}</span>";
    expect(fixer(dollars, "src/Row.tsx")).toBe("<span className=\"truncate\" data-q=\"$`$'$$\" title={row.name}>{row.name}</span>");
});

test("the clipped-value fixer declines everything it cannot copy safely", () => {
    // Same contract as every fixer: one line in, one line out, and declining is always safe.
    for (const line of [
        "<dd className=\"truncate\">{children}</dd>",                              // not text: renders [object Object]
        "<td className=\"truncate\">{row.content}</td>",                           // dotted, and a ReactNode for the same reason
        "<td className=\"truncate\">{cell.component}</td>",                        // likewise
        "<span className=\"truncate\">{host ?? \"Not recorded\"}</span>",          // copying `host` alone drops the fallback
        "<p className=\"truncate\">{deploySubtitle(active, app)}</p>",             // a call may be costly or not a string
        "<DialogTitle className=\"truncate\">{app.name}</DialogTitle>",            // may not forward the attribute
        "<span className=\"truncate\">{a.name}</span><span>{b.name}</span>",       // which element is ambiguous
        "<span className=\"flex-1\">{wrapper}</span> <em className=\"truncate\">x</em>", // the clip is on a neighbour
    ]) expect(FIXERS["fe-truncated-value-unreachable"]!(line, "src/Row.tsx")).toBe(null);
    // The JSX attribute form only: a .vue or .html file writes it differently, so the rule reports
    // it and the model writes the fix.
    expect(FIXERS["fe-truncated-value-unreachable"]!("<span class=\"truncate\">{name}</span>", "src/Row.vue")).toBe(null);
});

/** A throwaway git repository, so the hook can tell a line the change touched from one it did not. */
function gitRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "gr-hook-"));
    const git = (...args: string[]): void => { execFileSync("git", args, { windowsHide: true, cwd: dir, stdio: "ignore" }); };
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    return dir;
}

/** The hook as its harness calls it: a PostToolUse payload naming one file. */
function postEdit(file: string): number {
    return runGuardrailsHook(JSON.stringify({ tool_input: { file_path: file } }));
}

const CLIPPED_NAME = "<span className=\"truncate\">{user.name}</span>\n";

test("the post-edit hook repairs a diff-stage finding, on the lines the change touched and no others", () => {
    // The repair lives HERE rather than in the turn-end sweep because the file is dirty by
    // construction - the agent just wrote it - so there is no commit for the working tree to end
    // up silently disagreeing with, and the hook already prints what it fixed.
    const log = join(HOME, "hook-log.jsonl");
    process.env.ENIGMA_GUARDRAILS_LOG = log;
    const dir = gitRepo();
    const file = join(dir, "Row.tsx");
    writeFileSync(file, CLIPPED_NAME);
    execFileSync("git", ["add", "-A"], { windowsHide: true, cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-qm", "row"], { windowsHide: true, cwd: dir, stdio: "ignore" });
    // Line 1 is committed; line 2 is what this change wrote.
    writeFileSync(file, `${CLIPPED_NAME}<span className="truncate">{user.email}</span>\n`);
    expect(postEdit(file)).toBe(0); // a diff-stage finding is never REPORTED here
    const after = readFileSync(file, "utf8").split("\n");
    expect(after[0]).toBe("<span className=\"truncate\">{user.name}</span>");
    expect(after[1]).toBe("<span className=\"truncate\" title={user.email}>{user.email}</span>");
    expect(readLedger().some((e) => e.rule === "fe-truncated-value-unreachable" && e.outcome === "fixed")).toBe(true);
    delete process.env.ENIGMA_GUARDRAILS_LOG;
    rmSync(dir, { recursive: true, force: true });
});

test("a brand-new file is repaired in full, and a line git cannot speak for is not repaired at all", () => {
    // Failing safe in both directions. An untracked file is new in its entirety, so every line of
    // it qualifies; outside a repository nothing can be PROVEN to be this change's work, and
    // rewriting a line on a guess would put code the agent never wrote into someone else's diff.
    const repo = gitRepo();
    const tracked = join(repo, "New.tsx");
    writeFileSync(tracked, CLIPPED_NAME);
    expect(postEdit(tracked)).toBe(0);
    expect(readFileSync(tracked, "utf8")).toContain("title={user.name}");
    const loose = mkdtempSync(join(tmpdir(), "gr-nogit-"));
    const orphan = join(loose, "Row.tsx");
    writeFileSync(orphan, CLIPPED_NAME);
    expect(postEdit(orphan)).toBe(0);
    expect(readFileSync(orphan, "utf8")).toBe(CLIPPED_NAME);
    rmSync(repo, { recursive: true, force: true });
    rmSync(loose, { recursive: true, force: true });
});

test("an edit-stage BLOCK on a line the change never touched does not block the edit", () => {
    // A legacy file that already broke a rule would otherwise block every edit made to it, on a
    // line the model did not write and was never asked to change.
    const repo = gitRepo();
    const file = join(repo, "schema.sql");
    const legacy = "CREATE TABLE users (id SERIAL PRIMARY KEY);\n";
    writeFileSync(file, legacy);
    execFileSync("git", ["add", "-A"], { windowsHide: true, cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-qm", "schema"], { windowsHide: true, cwd: repo, stdio: "ignore" });
    writeFileSync(file, `${legacy}CREATE TABLE teams (id UUID PRIMARY KEY);\n`);
    expect(postEdit(file)).toBe(0);
    // The same rule on a line this change wrote still blocks.
    writeFileSync(file, `${legacy}CREATE TABLE teams (id SERIAL PRIMARY KEY);\n`);
    expect(postEdit(file)).toBe(2);
    rmSync(repo, { recursive: true, force: true });
});

test("a diff-stage finding the fixer declines stays with the turn-end sweep", () => {
    // The hook REPORTS at the edit stage and REPAIRS at both: only the sweep knows whether the
    // change added the line, so an unrepaired diff-stage finding is its business, not this one's.
    const dir = gitRepo();
    const file = join(dir, "Row.tsx");
    const source = "<span className=\"truncate\">{user.name ?? \"Unknown\"}</span>\n";
    writeFileSync(file, source);
    expect(postEdit(file)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(source);
    rmSync(dir, { recursive: true, force: true });
});

test("the optimistic signal is code, not a word that happens to appear", () => {
    // A file that merely mentions rollback or revert must not switch the mutation rule off.
    const server = [
        "const remove = async (id) => {",
        "    await fetch(`/api/items/${id}`, { method: \"DELETE\" });",
        "    setItems((prev) => prev.filter((item) => item.id !== id));",
        "};",
        "export const rollbackMigration = () => runner.revertChanges();",
    ].join("\n");
    expect(checkFile("src/Rows.tsx", server, null, "diff").length).toBe(1);
    // A real rollback call still clears it.
    const real = server.replace("export const rollbackMigration = () => runner.revertChanges();", "const undo = () => rollback(previousItems);");
    expect(checkFile("src/Rows.tsx", real, null, "diff")).toEqual([]);
});
