/**
 * Rule precision matrix for the convention guardrails: realistic, multi-framework fixtures
 * for each heuristic rule, split into cases that MUST flag (true positives) and cases that
 * MUST NOT (false positives). False positives are the priority - one wrong flag trains the
 * agent to ignore the gate - so the "no flag" tables are deliberately exhaustive across the
 * common validators/frameworks, and include the exact patterns that false-positived when
 * scanning real reference repos. Temp HOME + isolated config set before import.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { test, expect, afterAll } from "bun:test";

const HOME = mkdtempSync(join(tmpdir(), "enigma-gr-rules-"));
process.env.USERPROFILE = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_GUARDRAILS_CONFIG = join(HOME, "guardrails.json");

const { BUILTIN_RULES, checkFile, operatorHomePathLeak } = await import("../src/guardrails");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

/**
 * Whether `ruleId` fired on the given file/content.
 *
 * The stage comes from the rule itself. A diff-stage rule is invisible to an edit-stage
 * check by design, so hardcoding the default silently turns every one of its true-positive
 * rows into a failure the moment a rule is promoted to that stage - which is exactly what
 * happened to `fe-search-fuzzy`.
 */
function flagged(ruleId: string, file: string, code: string): boolean {
    const stage = BUILTIN_RULES.find((r) => r.id === ruleId)?.stage ?? "edit";
    return checkFile(file, code, null, stage).some((f) => f.ruleId === ruleId);
}

/** Run a table of {name, file, code} against `ruleId`, asserting the expected flag outcome. */
function matrix(ruleId: string, expected: boolean, cases: Array<{ name: string; file: string; code: string; }>): void {
    for (const c of cases) {
        test(`${ruleId} ${expected ? "flags" : "ignores"}: ${c.name}`, () => {
            expect(flagged(ruleId, c.file, c.code)).toBe(expected);
        });
    }
}

// --- be-validate-input-ts ----------------------------------------------------------

matrix("be-validate-input-ts", true, [
    { name: "express req.body destructure, no validation", file: "src/routes/user.ts", code: `app.post("/u", (req, res) => {\n  const { name } = req.body;\n  save(name);\n});` },
    { name: "next.js request.json(), no validation", file: "app/api/route.ts", code: `export async function POST(request: Request) {\n  const body = await request.json();\n  return create(body);\n}` },
    { name: "koa ctx.request.body, no validation", file: "src/user.ts", code: `router.post("/u", (ctx) => {\n  const data = ctx.request.body;\n  ctx.body = save(data);\n});` },
    { name: "hono c.req.json(), no validation", file: "src/hono.ts", code: `app.post("/u", async (c) => {\n  const body = await c.req.json();\n  return c.json(save(body));\n});` },
]);

matrix("be-validate-input-ts", false, [
    // Real-world false-positive sources found by scanning claude-mem/headroom - must NOT flag:
    { name: "req.query scalar (validated inline, not a body)", file: "src/routes/list.ts", code: `const page = Number(req.query.page) || 1;\nconst topic = (req.query.topic as string) || "all";` },
    { name: "req.params scalar", file: "src/handler.ts", code: `const value = parseInt(req.params[name], 10);\nif (isNaN(value)) return badRequest(res);` },
    { name: "req.body passed as a bare arg (e.g. to a logger)", file: "src/middleware.ts", code: `const summary = summarizeRequestBody(req.method, req.path, req.body);\nlogger.debug("HTTP", summary);` },
    { name: "test file is excluded", file: "src/routes/user.test.ts", code: `const body = req.body;\nexpect(body).toEqual({});` },
    // Validated by a library - the broad absent set skips the whole file:
    { name: "zod parse", file: "src/routes/user.ts", code: `import { z } from "zod";\nconst S = z.object({ name: z.string() });\nconst { name } = S.parse(req.body);` },
    { name: "zod safeParse", file: "src/routes/user.ts", code: `const r = Schema.safeParse(req.body);\nif (!r.success) return res.status(400);\nconst data = req.body;` },
    { name: "joi validate", file: "src/routes/user.ts", code: `const { error, value } = schema.validate(req.body);\nif (error) return res.status(400);\nconst body = req.body;` },
    { name: "yup validate", file: "src/routes/user.ts", code: `import * as yup from "yup";\nconst data = await schema.validate(req.body);` },
    { name: "valibot parse", file: "src/routes/user.ts", code: `import { parse } from "valibot";\nconst data = parse(Schema, req.body);` },
    { name: "typebox Type.Object", file: "src/routes/user.ts", code: `import { Type } from "@sinclair/typebox";\nconst S = Type.Object({ name: Type.String() });\nconst body = req.body;` },
    { name: "ajv compiled validate", file: "src/routes/user.ts", code: `const validate = ajv.compile(schema);\nconst body = req.body;\nif (!validate(body)) throw new Error("bad");` },
    { name: "express-validator checkSchema", file: "src/routes/user.ts", code: `app.post("/u", checkSchema(rules), (req, res) => {\n  const { name } = req.body;\n});` },
    { name: "nestjs @Body decorator (no req.body)", file: "src/user.controller.ts", code: `@Post()\nasync create(@Body() dto: CreateUserDto) {\n  return this.svc.create(dto);\n}` },
    { name: "fastify request.body is not req.body", file: "src/routes/user.ts", code: `fastify.post("/u", async (request) => {\n  const body = request.body;\n  return save(body);\n});` },
    { name: "req.body only inside a comment", file: "src/routes/user.ts", code: `// destructure req.body after the middleware validates it\nreturn handler();` },
]);

// --- be-validate-input-py ----------------------------------------------------------

matrix("be-validate-input-py", true, [
    { name: "flask get_json, no schema", file: "api/views.py", code: `data = request.get_json()\nname = data["name"]` },
    { name: "flask form, no schema", file: "api/views.py", code: `name = request.form["name"]\nsave(name)` },
    { name: "fastapi raw request.json()", file: "api/routes.py", code: `async def handler(request):\n    body = await request.json()\n    return create(body)` },
    { name: "django request.POST, no form", file: "api/views.py", code: `def create(request):\n    name = request.POST["name"]\n    return save(name)` },
]);

matrix("be-validate-input-py", false, [
    { name: "pydantic model_validate", file: "api/routes.py", code: `from pydantic import BaseModel\nclass In(BaseModel):\n    name: str\nbody = await request.json()\nIn.model_validate(body)` },
    { name: "fastapi typed param (no raw read)", file: "api/routes.py", code: `from pydantic import BaseModel\nclass Item(BaseModel):\n    name: str\n@app.post("/")\nasync def create(item: Item):\n    return item` },
    { name: "marshmallow load", file: "api/views.py", code: `from marshmallow import Schema\ndata = schema.load(request.get_json())` },
    { name: "django form is_valid", file: "api/views.py", code: `form = MyForm(request.POST)\nif form.is_valid():\n    save(form.cleaned_data)` },
    { name: "jsonschema validate", file: "api/views.py", code: `import jsonschema\njsonschema.validate(request.get_json(), schema)` },
    { name: "raw request.data is not flagged (webhook bytes)", file: "api/hook.py", code: `payload = request.data\nverify_hmac(payload, signature)` },
    { name: "request body passed as a bare arg (not assigned)", file: "api/log.py", code: "log_request(request.method, request.get_json())" },
    { name: "test file is excluded", file: "tests/test_views.py", code: `data = request.get_json()\nassert data == {}` },
    { name: "request.get_json only in a comment", file: "api/views.py", code: `# request.get_json() is validated by the @use_args decorator below\n@use_args(schema)\ndef create(args):\n    return save(args)` },
]);

// --- fe-password-input -------------------------------------------------------------

matrix("fe-password-input", true, [
    { name: "raw password input, double quotes", file: "src/Login.tsx", code: "<input type=\"password\" name=\"pw\" />" },
    { name: "raw password input, single quotes", file: "src/Login.jsx", code: "<input type='password' />" },
    { name: "raw password input, other attrs first", file: "src/Login.tsx", code: "<input className=\"field\" type=\"password\" required />" },
]);

matrix("fe-password-input", false, [
    { name: "reusable Input component (capitalized)", file: "src/Login.tsx", code: "<Input type=\"password\" name=\"pw\" />" },
    { name: "file implements a show/hide toggle", file: "src/PasswordField.tsx", code: `const [showPassword, setShowPassword] = useState(false);\nreturn <input type="password" />;` },
    { name: "dynamic type (toggle via expression)", file: "src/PasswordField.tsx", code: "<input type={visible ? \"text\" : \"password\"} />" },
    { name: "plain text input", file: "src/Login.tsx", code: "<input type=\"text\" name=\"user\" />" },
    { name: "type as an object key, not a JSX attr", file: "src/schema.tsx", code: "const field = { name: \"pw\", type: \"password\" };" },
    { name: "password input inside a JSX comment", file: "src/Login.tsx", code: `{/* <input type="password" /> was the old field */}\nreturn <Input type="password" />;` },
]);

// --- fe-no-native-dialog -----------------------------------------------------------

matrix("fe-no-native-dialog", true, [
    { name: "alert with a string", file: "src/Page.tsx", code: "alert(\"Saved!\")" },
    { name: "confirm with a string", file: "src/Page.tsx", code: "if (confirm(\"Delete this item?\")) remove();" },
    { name: "bare prompt with a string", file: "src/Page.tsx", code: "const name = prompt(\"Enter your name\");" },
    { name: "window.alert", file: "src/util.ts", code: "window.alert(message);" },
    { name: "window.confirm", file: "src/Page.tsx", code: "const ok = window.confirm(msg);" },
    { name: "window.prompt", file: "src/Page.tsx", code: "const v = window.prompt(\"Name?\");" },
]);

matrix("fe-no-native-dialog", false, [
    { name: "method call toast.alert", file: "src/Page.tsx", code: "toast.alert(\"could not save\");" },
    { name: "custom confirm with a config object", file: "src/Page.tsx", code: "confirm({ title: \"Delete?\", onConfirm });" },
    { name: "clack p.confirm (method + object)", file: "src/cli.ts", code: "const ok = await p.confirm({ message: \"Proceed?\" });" },
    { name: "inquirer bare confirm with object", file: "src/cli.ts", code: "const ok = await confirm({ message: \"Go ahead?\" });" },
    { name: "AI prompt variable (string, not a dialog)", file: "src/chat.tsx", code: "const prompt = buildPrompt(messages);" },
    { name: "AI prompt passed as an argument", file: "src/chat.tsx", code: "const res = await llm.complete(prompt);" },
    { name: "capitalized custom Confirm component/fn", file: "src/Page.tsx", code: "Confirm(\"really?\");" },
    { name: "identifier ending in Prompt", file: "src/chat.tsx", code: "const t = renderPrompt(\"template\", vars);" },
    { name: "test file is excluded", file: "src/Page.test.tsx", code: "alert(\"x\");" },
]);

// --- fe-date-moment ----------------------------------------------------------------

matrix("fe-date-moment", true, [
    { name: "default import, double quotes", file: "src/Row.tsx", code: `import moment from "moment";\nreturn <span>{moment(ts).fromNow()}</span>;` },
    { name: "default import, single quotes", file: "src/Row.jsx", code: "import moment from 'moment';" },
    { name: "require form", file: "src/Row.jsx", code: "const moment = require(\"moment\");" },
    { name: "moment-timezone", file: "src/Row.tsx", code: "import moment from \"moment-timezone\";" },
    { name: "multiline named import (from line matches)", file: "src/Row.tsx", code: `import {\n  duration,\n} from "moment";` },
]);

matrix("fe-date-moment", false, [
    { name: "react-moment is a different package", file: "src/Row.tsx", code: "import Moment from \"react-moment\";" },
    { name: "date-fns is fine", file: "src/Row.tsx", code: "import { formatDistanceToNow } from \"date-fns\";" },
    { name: "dayjs is fine", file: "src/Row.tsx", code: "import dayjs from \"dayjs\";" },
    { name: "relative-time (the recommended element)", file: "src/Row.tsx", code: "return <relative-time datetime={iso}>{fallback}</relative-time>;" },
    { name: "prose mentioning moment in a comment", file: "src/Row.tsx", code: `// migrated away from moment to Intl\nreturn <time>{fmt(ts)}</time>;` },
    { name: "moment only inside a string, not an import", file: "src/Row.tsx", code: "const note = \"ported from moment.js\";" },
    { name: "test file is excluded", file: "src/Row.test.tsx", code: "import moment from \"moment\";" },
]);

// --- fe-search-fuzzy ---------------------------------------------------------------

matrix("fe-search-fuzzy", true, [
    { name: "classic case-insensitive substring finder", file: "src/List.tsx", code: "const results = items.filter(i => i.name.toLowerCase().includes(query.toLowerCase()));" },
    { name: "different field/query names", file: "src/Search.jsx", code: "const shown = rows.filter(r => r.title.toLowerCase().includes(q.toLowerCase()));" },
    // One-sided: the needle is lowercased once into a binding, and its NAME carries the
    // evidence the second toLowerCase would have. Half the real corpus is written this way.
    { name: "one-sided, needle named for a search box", file: "src/List.tsx", code: "const r = items.filter(i => i.name.toLowerCase().includes(query));" },
    { name: "one-sided, needle named search", file: "src/Picker.tsx", code: "const r = options.filter(o => o.label.toLowerCase().includes(searchLower));" },
    // The clearing signal is word-bounded, so an unrelated "refuse" in the copy no longer
    // switches a blocking rule off - which it did, in a real file, for two search boxes.
    { name: "the word refuse does not clear it", file: "src/List.tsx", code: "// we refuse an empty query\nconst r = items.filter(i => i.name.toLowerCase().includes(q.toLowerCase()));" },
]);

matrix("fe-search-fuzzy", false, [
    { name: "file already uses fuse.js", file: "src/Search.tsx", code: `import Fuse from "fuse.js";\nconst r = items.filter(i => i.name.toLowerCase().includes(q.toLowerCase()));` },
    { name: "exact structured filter (no search)", file: "src/List.tsx", code: "const open = items.filter(i => i.status === \"open\");" },
    { name: "one-sided, needle not named for a search box", file: "src/List.tsx", code: "const r = items.filter(i => i.name.toLowerCase().includes(prefix));" },
    // A needle named *Filter is the picked-value case the rule's own escape hatch sanctions,
    // so `filter` is deliberately not one of the names that carry the one-sided form.
    { name: "picked-value filter, not a typed search", file: "src/Table.tsx", code: "const r = rows.filter(x => x.status.toLowerCase().includes(statusFilter));" },
    { name: "symmetric includes but not inside a filter", file: "src/util.tsx", code: "if (a.toLowerCase().includes(b.toLowerCase())) merge();" },
    { name: "test file is excluded", file: "src/List.test.tsx", code: "const r = items.filter(i => i.name.toLowerCase().includes(q.toLowerCase()));" },
]);

// --- fe-fuse-loose-threshold -------------------------------------------------------

matrix("fe-fuse-loose-threshold", true, [
    { name: "defaults with ignoreLocation", file: "src/Search.tsx", code: `import Fuse from "fuse.js";\nconst fuse = new Fuse(items, { keys: ["title", "description"], ignoreLocation: true });` },
    { name: "no options at all", file: "src/useSearch.ts", code: "const fuse = new Fuse(items);" },
    { name: "threshold raised to get more results", file: "src/Palette.tsx", code: `const fuse = new Fuse(items, { keys: ["name"], threshold: 0.6 });` },
    { name: "generic construction", file: "src/useSearch.ts", code: `const fuse = new Fuse<Item>(items, { keys: ["name"], threshold: 1 });` },
]);

matrix("fe-fuse-loose-threshold", false, [
    { name: "strict threshold beside the call", file: "src/Search.tsx", code: `const fuse = new Fuse(items, { keys: ["title"], threshold: 0.3, ignoreLocation: true });` },
    { name: "options object defined in the file", file: "src/useSearch.ts", code: `const options = {\n  keys: ["name"],\n  threshold: .25,\n};\nconst fuse = new Fuse(items, options);` },
    { name: "exact matching only", file: "src/useSearch.ts", code: `const fuse = new Fuse(items, { keys: ["id"], threshold: 0 });` },
    { name: "shared options, marked", file: "src/Search.tsx", code: "const fuse = new Fuse(items, SEARCH_OPTIONS); // enigma:allow-fuse-threshold" },
    { name: "mentioned in a comment", file: "src/Search.tsx", code: `// new Fuse(items) was too loose here\nconst r = search(items, q);` },
    { name: "test file is excluded", file: "src/Search.test.tsx", code: "const fuse = new Fuse(items);" },
]);

// --- doc-no-file-tree --------------------------------------------------------------
// Fixtures embed the literal box-drawing connectors (U+251C/U+2514 + U+2500) the rule detects.

matrix("doc-no-file-tree", true, [
    { name: "tree branch connector in README", file: "README.md", code: "## Project Structure\n├── src/\n└── package.json" },
    { name: "tree in a nested package README", file: "packages/app/README.md", code: "└── package.json" },
]);

matrix("doc-no-file-tree", false, [
    { name: "normal README prose", file: "README.md", code: "## Install\nRun `npm install` then `npm start`." },
    { name: "markdown table (no box-drawing)", file: "README.md", code: "| Key | Value |\n| --- | --- |\n| a | b |" },
    { name: "mermaid diagram (arrows, not box-drawing)", file: "README.md", code: "graph TD\n  A --> B" },
    { name: "legit tree in a non-README doc (authoring guide) is allowed", file: "assets/skills/skill-creator/SKILL.md", code: "skill-name/\n├── SKILL.md\n└── reference.md" },
]);

// --- be-no-leak-internal-error -----------------------------------------------------

matrix("be-no-leak-internal-error", true, [
    { name: "5xx returning err.message (the Prisma leak)", file: "src/routes/user.ts", code: "res.status(500).json({ error: err.message });" },
    { name: "5xx sending error.message", file: "src/api.ts", code: "return res.status(500).send(error.message);" },
    { name: "stack trace in any response", file: "src/api.ts", code: "res.send(err.stack);" },
    { name: "503 with e.message", file: "src/api.ts", code: "res.status(503).json({ detail: e.message });" },
    // The shape that leaked a Prisma "Argument id must not be null" message from a billing route.
    { name: "5xx body spread over several lines", file: "src/routes/billing.ts", code: "} catch (error: any) {\n    console.error(error);\n    return res.status(500).json({\n        success: false,\n        message: error.message\n    });\n}" },
    { name: "raw error object, shorthand", file: "src/api.ts", code: "} catch (error) {\n    return res.status(500).json({ error });\n}" },
    { name: "raw error object under a key", file: "src/api.ts", code: "res.status(500).json({ message: \"Error updating profile.\", error });" },
    { name: "a catch binding with any name", file: "src/api.ts", code: "} catch (failure) {\n    res.status(500).json({ detail: failure.message });\n}" },
    { name: "stringified into a template", file: "src/api.ts", code: "res.status(500).send(`failed: ${err}`);" },
    { name: "Prisma meta", file: "src/api.ts", code: "res.status(500).json({ fields: err?.meta });" },
    { name: "fastify reply.code(500)", file: "src/api.ts", code: "reply.code(500).send({ error: err.message });" },
    { name: "fetch Response with a 500 status", file: "src/app/api/x/route.ts", code: "return Response.json({ error: error.message }, { status: 500 });" },
    { name: "a `//` inside a string before the leak", file: "src/api.ts", code: "res.status(500).json({ message: \"see docs // retry\", detail: error.message });" },
    { name: "a URL in the body before the leak", file: "src/api.ts", code: "res.status(500).json({ docs: \"https://example.com\", detail: error.message });" },
    { name: "NextResponse over several lines", file: "src/app/api/x/route.ts", code: "return NextResponse.json(\n    { error: String(error) },\n    { status: 500 }\n);" },
    { name: "Hono c.json with a 500", file: "src/api.ts", code: "return c.json({ message: e.message }, 500);" },
    { name: "status from a fallback expression", file: "src/api.ts", code: "res.status(err.status || 500).json({ message: err.message });" },
]);

matrix("be-no-leak-internal-error", false, [
    { name: "5xx with a generic constructed message", file: "src/api.ts", code: "res.status(500).json({ error: \"Something went wrong\" });" },
    { name: "4xx validation reply may carry a safe message", file: "src/api.ts", code: "res.status(400).json({ error: err.message });" },
    { name: "logging the real error server-side is fine", file: "src/api.ts", code: "console.error(err.message);" },
    { name: "logger.error with the stack is fine (not a response)", file: "src/api.ts", code: "logger.error(err.stack);" },
    { name: "generic 500, no error internals", file: "src/api.ts", code: "res.status(500).json({ error: \"internal_error\" });" },
    { name: "test file is excluded", file: "src/api.test.ts", code: "res.status(500).json({ error: err.message });" },
    { name: "multi-line 5xx with a generic message and a code", file: "src/api.ts", code: "} catch (error) {\n    console.error(error);\n    return res.status(500).json({\n        success: false,\n        code: \"internal_error\",\n        message: \"Something went wrong.\"\n    });\n}" },
    { name: "a key named error holding a string", file: "src/api.ts", code: "res.status(500).json({ error: \"Error validating session token.\" });" },
    { name: "fetch Response with a 4xx", file: "src/app/api/x/route.ts", code: "return Response.json({ error: error.message }, { status: 400 });" },
    { name: "the leak commented out", file: "src/api.ts", code: "res.status(500).json({\n//  message: error.message\n    message: \"Something went wrong.\"\n});" },
    { name: "the old leak named in a trailing comment", file: "src/api.ts", code: "res.status(500).json({\n    message: \"Something went wrong.\", // was error.message\n});" },
    { name: "a generic message from a helper", file: "src/api.ts", code: "res.status(500).json({ message: publicErrorMessage(error) });" },
    { name: "a helper call spread over several lines", file: "src/api.ts", code: "res.status(500).json({\n    message: publicErrorMessage(\n        error\n    )\n});" },
    { name: "the raw error handed to a helper as an object", file: "src/api.ts", code: "res.status(500).json(toPublicError({ error }));" },
    { name: "a string that reads like a raw object", file: "src/api.ts", code: "res.status(500).json({ message: \"failed: { error }\" });" },
    { name: "escape hatch on the line", file: "src/api.ts", code: "res.status(500).json({ message: err.message }); // enigma:allow-internal-error (admin-only debug route)" },
]);

// --- ui-no-em-dash -----------------------------------------------------------------
// The dashes are built from their code points so this file stays ASCII. Every "ignores"
// case below is a real shape found while scanning ~1100 UI files across reference repos.

const EM_DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);

matrix("ui-no-em-dash", true, [
    { name: "JSX copy", file: "src/Hero.tsx", code: `<p>Saves tokens ${EM_DASH} automatically</p>` },
    { name: "string constant holding an empty state", file: "src/copy.ts", code: `export const EMPTY = "No results ${EM_DASH} try another filter";` },
    { name: "page title in an HTML document", file: "index.html", code: `<title>Enigma ${EM_DASH} local dashboard</title>` },
    { name: "metadata description in a layout", file: "app/layout.tsx", code: `default: "Headroom ${EM_DASH} Context Optimization Layer",` },
    { name: "console message a person reads", file: "src/cli.js", code: `console.log("Account rotated ${EM_DASH} switching on the next request");` },
    { name: "numeric range with an en dash", file: "src/Stats.tsx", code: `<span>60${EN_DASH}95% fewer tokens</span>` },
    { name: "no spaces around the dash", file: "src/Hero.tsx", code: `<h2>fast${EM_DASH}quiet</h2>` },
]);

matrix("ui-no-em-dash", false, [
    { name: "plain hyphen is the correct form", file: "src/Hero.tsx", code: "<p>Saves tokens - automatically</p>" },
    { name: "standalone glyph as an empty-cell placeholder", file: "src/table.tsx", code: `const cell = (v) => v ?? "${EM_DASH}";` },
    { name: "standalone glyph in markup", file: "src/Row.tsx", code: `<span class="muted">${EM_DASH}</span>` },
    { name: "standalone glyph as a CLI bullet", file: "src/log.ts", code: `out(\`  \${yellow("${EN_DASH}")} \${label}\`);` },
    { name: "dash-stripping sanitizer", file: "src/clean.ts", code: `const s = raw.replace(/${EM_DASH}/g, "-");` },
    { name: "normalizer helper", file: "src/text.ts", code: `export const normalizeDashes = (s) => s.split("${EM_DASH}").join("-");` },
    { name: "entity/character table", file: "src/entities.ts", code: `const mdash = "${EM_DASH}";` },
    { name: "code point comparison", file: "src/ascii.ts", code: `if (ch === String.fromCharCode(0x2014)) out += "${EM_DASH}";` },
    { name: "trailing developer comment, not UI copy", file: "src/pool.ts", code: `const web = toWeb(res); // one stream ${EM_DASH} one consumer` },
    { name: "line marked with an enigma note", file: "src/Quote.tsx", code: `<blockquote>{"To be ${EM_DASH} or not"}</blockquote> // enigma: verbatim quote` },
    { name: "file-wide opt-out for quoted source text", file: "src/Quote.tsx", code: `// enigma:allow-dash\nexport const q = "To be ${EM_DASH} or not";` },
    { name: "markdown prose is out of scope", file: "docs/guide.md", code: `Saves tokens ${EM_DASH} automatically` },
    { name: "test fixture is excluded", file: "src/__tests__/Hero.test.tsx", code: `<p>x ${EM_DASH} y</p>` },
    { name: "build output is excluded", file: "apps/dist/main.js", code: `t("x ${EM_DASH} y")` },
    { name: "vendored tree is excluded", file: "vendor/pkg/ui.js", code: `el.textContent = "a ${EM_DASH} b";` },
]);

// --- fe-icon-action-button ---------------------------------------------------------
// The "ignores" table is the load-bearing half: a button that already has an icon, a
// label that is a whole phrase, and a primary form action must all stay untouched, or
// the rule would flag correct markup on every screen that has a form.

matrix("fe-icon-action-button", true, [
    { name: "bare Copy button in JSX", file: "src/Row.tsx", code: "<button onClick={copy}>Copy</button>" },
    { name: "bare Remove button", file: "src/Member.tsx", code: "<button className=\"danger\" onClick={onRemove}>Remove</button>" },
    { name: "capitalized Button component", file: "src/Row.tsx", code: "<Button variant=\"ghost\" onClick={onEdit}>Edit</Button>" },
    { name: "table row Delete in plain HTML", file: "assets/review.html", code: "<td><button class=\"btn-delete\" onclick=\"deleteRow(1)\">Delete</button></td>" },
    { name: "string-concatenated row action", file: "assets/index.html", code: "const html = '<button type=\"button\" data-name=\"' + esc(s.name) + '\" data-action=\"remove\">Remove</button>';" },
    { name: "Rename in a profile row", file: "assets/index.html", code: "'<button type=\"button\" class=\"toggle\" data-prof-act=\"rename\">Rename</button>'" },
    { name: "Refresh with surrounding whitespace", file: "src/Panel.vue", code: "<button class=\"ghost\"> Refresh </button>" },
    { name: "Download action", file: "src/Export.svelte", code: "<button on:click={save}>Download</button>" },
    // The shapes the single-line regex never matched, and agents write most.
    { name: "arrow-function onClick before the label", file: "src/Tools.tsx", code: "<Button variant=\"ghost\" onClick={() => onRemove(t.id)}>Remove</Button>" },
    { name: "label on its own line", file: "src/Tools.tsx", code: "<Button\n  size=\"sm\"\n  onClick={() => onEdit(row)}\n>\n  Edit\n</Button>" },
    { name: "a bare creating action", file: "src/Tools.tsx", code: "<Button type=\"submit\">Create</Button>" },
    { name: "a short label naming what it acts on is still a bare word", file: "src/Danger.tsx", code: "<button onClick={destroy}>Delete project</button>" },
]);

matrix("fe-icon-action-button", false, [
    { name: "already an icon button with an accessible name", file: "src/Row.tsx", code: "<button title=\"Copy\" aria-label=\"Copy token\"><CopyIcon aria-hidden=\"true\" /></button>" },
    { name: "inline svg inside the button", file: "assets/index.html", code: "<button type=\"button\" class=\"iconbtn\" title=\"Refresh\" aria-label=\"Refresh\"><svg viewBox=\"0 0 24 24\"><path d=\"M23 4v6h-6\"/></svg></button>" },
    { name: "icon beside the label is not the defect", file: "src/Row.tsx", code: "<button onClick={copy}><CopyIcon aria-hidden=\"true\" />Copy</button>" },
    { name: "a sentence, not an action label", file: "src/Danger.tsx", code: "<button onClick={destroy}>Remove all of the selected items now</button>" },
    { name: "translated label is dynamic text", file: "src/Row.tsx", code: "<Button onClick={() => x()}>{t(\"remove\")}</Button>" },
    { name: "primary form action keeps its text", file: "src/Form.tsx", code: "<button type=\"submit\">Save</button>" },
    { name: "cancel is not an iconified action", file: "src/Form.tsx", code: "<button onClick={close}>Cancel</button>" },
    { name: "the verb as a heading, not a button", file: "src/Row.tsx", code: "<span className=\"label\">Copy</span>" },
    { name: "the verb in an option, not a button", file: "src/Menu.tsx", code: "<option value=\"copy\">Copy</option>" },
    { name: "deliberate text label marked on the line", file: "src/Dialog.tsx", code: "<button className=\"destructive\" onClick={destroy}>Delete</button> // enigma: confirmation dialog reads as text" },
    { name: "file-wide opt-out", file: "src/Dialog.tsx", code: "// enigma:allow-text-actions\n<button onClick={destroy}>Delete</button>" },
    { name: "test fixture is excluded", file: "src/__tests__/Row.test.tsx", code: "<button>Copy</button>" },
    { name: "build output is excluded", file: "apps/dist/main.js", code: "h('<button class=\"x\">Remove</button>')" },
]);

// --- auth-password-reset-entry ------------------------------------------------------

matrix("auth-password-reset-entry", true, [
    { name: "sign-in form with no way to recover the password", file: "src/app/oauth/login/page.tsx", code: "<form onSubmit={onSubmit}>\n  <Input autoComplete=\"username\" />\n  <Input type=\"password\" autoComplete=\"current-password\" />\n  <Button type=\"submit\">Sign in</Button>\n</form>" },
    { name: "named login form component", file: "src/components/login-form.tsx", code: "<input type=\"password\" name=\"password\" />" },
    { name: "App Router sign-in segment", file: "app/(auth)/sign-in/page.tsx", code: "<input type=\"password\" />" },
    { name: "root-level login segment", file: "login/page.jsx", code: "<input type=\"password\" />" },
    { name: "Vue sign-in view", file: "src/views/login/Index.vue", code: "<input type=\"password\" v-model=\"credentials.password\" />" },
    { name: "JSX expression form of the type prop", file: "src/SignIn.tsx", code: "<Input type={\"password\"} value={pw} />" },
]);

matrix("auth-password-reset-entry", false, [
    { name: "the forgot-password link is right there", file: "src/app/login/page.tsx", code: "<input type=\"password\" />\n<a href=\"/forgot-password\">Forgot your password?</a>" },
    { name: "reset route spelled the other way", file: "src/views/login/Index.vue", code: "<input type=\"password\" />\n<router-link to=\"auth/reset/password\">{{ $t('LOGIN.FORGOT_PASSWORD') }}</router-link>" },
    { name: "Spanish copy", file: "src/pages/login.tsx", code: "<input type=\"password\" />\n<a href=\"/recuperar\">Olvide mi contrasena</a>" },
    { name: "passwordless magic-link form", file: "src/app/login/page.tsx", code: "<input type=\"password\" />\n// magic-link fallback offered below" },
    { name: "the page only composes the form", file: "src/app/login/page.tsx", code: "export default function Page() {\n  return <LoginForm />;\n}" },
    { name: "deliberate opt-out", file: "src/app/login/page.tsx", code: "// enigma:allow-no-reset internal tool, SSO only\n<input type=\"password\" />" },
    { name: "a password field outside any sign-in surface", file: "src/settings/profile.tsx", code: "<input type=\"password\" name=\"newPassword\" />" },
    { name: "storybook fixture is excluded", file: "src/app/login/page.stories.tsx", code: "<input type=\"password\" />" },
]);

// --- auth-signup-auto-login ---------------------------------------------------------

matrix("auth-signup-auto-login", true, [
    { name: "registration pushes the user to the login screen", file: "src/app/register/page.tsx", code: "await createAccount(values);\nrouter.push(\"/login\");" },
    { name: "signup redirect helper", file: "app/(auth)/signup/actions.ts", code: "await db.user.create({ data });\nredirect(\"/sign-in\");" },
    { name: "location assignment", file: "src/pages/sign-up.jsx", code: "await api.register(form);\nwindow.location.href = \"/signin?registered=1\";" },
    { name: "named route push", file: "src/views/signup/Index.vue", code: "await register(credentials);\nrouter.push({ name: \"login\" });" },
]);

matrix("auth-signup-auto-login", false, [
    { name: "signs the user in after registering", file: "src/app/register/page.tsx", code: "await createAccount(values);\nawait signIn(\"credentials\", { email, password });\nrouter.push(\"/app\");" },
    { name: "session established server-side", file: "app/signup/actions.ts", code: "const user = await db.user.create({ data });\nawait createSession(user.id);\nredirect(\"/dashboard\");" },
    { name: "the 'already have an account' link is not a redirect", file: "src/app/register/page.tsx", code: "<p>Already have an account? <a href=\"/login\">Sign in</a></p>" },
    { name: "verification step instead of the login form", file: "src/views/signup/Index.vue", code: "await register(credentials);\nrouter.push({ name: \"auth_verify_email\" });" },
    { name: "deliberate redirect", file: "src/app/register/page.tsx", code: "// enigma:allow-login-redirect admin creates the account, the user signs in themselves\nrouter.push(\"/login\");" },
    { name: "test file is excluded", file: "src/app/register/page.test.tsx", code: "router.push(\"/login\");" },
]);

// --- auth-rate-limit ----------------------------------------------------------------

matrix("auth-rate-limit", true, [
    { name: "App Router login handler with no limiter", file: "app/api/auth/login/route.ts", code: "export async function POST(request: Request) {\n  const { email, password } = await request.json();\n  return NextResponse.json(await verify(email, password));\n}" },
    { name: "express register route", file: "src/routes/register.ts", code: "router.post(\"/register\", async (req, res) => {\n  const user = await createUser(req.body);\n  res.json(user);\n});" },
    { name: "2FA verification endpoint", file: "app/api/auth/2fa/route.ts", code: "export const POST = async (req: Request) => verifyTotp(await req.json());" },
    { name: "OTP check in FastAPI", file: "api/otp.py", code: "@app.post(\"/otp/verify\")\nasync def verify(payload: OtpIn):\n    return check(payload.code)" },
    { name: "server action reachable from the sign-in page", file: "src/app/oauth/login/actions.ts", code: "\"use server\";\n\nexport async function resolveIdentifier(identifier: string) {\n  return prisma.user.findUnique({ where: { username: identifier } });\n}" },
]);

matrix("auth-rate-limit", false, [
    { name: "upstash ratelimit in the handler", file: "app/api/auth/login/route.ts", code: "const ratelimit = new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(5, \"60 s\") });\nexport async function POST(request: Request) {\n  const { success } = await ratelimit.limit(ip);\n  if (!success) return new Response(null, { status: 429 });\n}" },
    { name: "express-rate-limit middleware on the route", file: "src/routes/login.ts", code: "import rateLimit from \"express-rate-limit\";\nrouter.post(\"/login\", rateLimit({ windowMs: 60000, max: 5 }), handler);" },
    { name: "server action that throttles the probe", file: "src/app/oauth/login/actions.ts", code: "\"use server\";\nimport { rateLimit } from \"@/lib/rate-limit-service\";\nexport async function resolveIdentifier(value: string) {\n  const throttle = await rateLimit(`hint:${value}`, 10, 600000);\n  if (!throttle.ok) return null;\n}" },
    { name: "failed-attempt accounting per account", file: "api/login.py", code: "@app.post(\"/login\")\nasync def login(body: LoginIn):\n    if attempts_remaining(body.email) <= 0:\n        raise HTTPException(429)" },
    { name: "a CLI that signs in against a remote API", file: "src/commands/login.ts", code: "const res = await fetch(`${apiUrl}/api/tokens`, { method: \"POST\", body });" },
    { name: "a local admin reset script", file: "apps/dokploy/reset-password.ts", code: "(async () => {\n  const owner = await findOwner();\n  await db.update(account).set({ password });\n})();" },
    { name: "the client component that posts to the endpoint", file: "src/app/login/page.tsx", code: "await fetch(\"/api/auth/login\", { method: \"POST\", body: JSON.stringify(values) });" },
    { name: "limit enforced upstream, noted in the file", file: "app/api/auth/login/route.ts", code: "// enigma:allow-unlimited-auth the gateway limits this route\nexport async function POST(request: Request) { return handle(request); }" },
    { name: "test file is excluded", file: "app/api/auth/login/route.test.ts", code: "export async function POST(request: Request) { return handle(request); }" },
]);

// --- file-name casing (ignoreFileCase) ----------------------------------------------

matrix("auth-password-reset-entry", true, [
    { name: "PascalCase component name", file: "src/components/LoginForm.tsx", code: "<input type=\"password\" />" },
    { name: "PascalCase sign-in file", file: "src/pages/SignIn.tsx", code: "<input type=\"password\" />" },
    { name: "capitalized directory segment", file: "src/views/Login/Index.vue", code: "<input type=\"password\" />" },
]);

test("case-insensitive matching is opt-in per rule, so an exact-name glob stays exact", () => {
    // ctx-memory-budget owns CLAUDE.md/AGENTS.md by their exact names: a lowercase claude.md is
    // somebody's ordinary doc, not the always-on memory file, and must not inherit its budget.
    const big = "x".repeat(41_000);
    expect(flagged("ctx-memory-budget", "CLAUDE.md", big)).toBe(true);
    expect(flagged("ctx-memory-budget", "docs/claude.md", big)).toBe(false);
});

// --- fe-mobile-drawer-full-width ----------------------------------------------------

matrix("fe-mobile-drawer-full-width", true, [
    // The two real defects the reference corpus produced, verbatim.
    { name: "520px drawer pinned to the edge", file: "dashboard/templates/dashboard.html", code: "<div class=\"fixed top-0 right-0 h-full w-[520px] bg-surface border-l border-border z-50 flex flex-col\">" },
    { name: "200px mobile sidebar", file: "src/components/sidebar/Sidebar.vue", code: "<aside class=\"flex flex-col fixed top-0 ltr:left-0 h-full z-40 w-[200px] md:w-auto\">" },
    { name: "Tailwind step width on an inset panel", file: "src/components/Drawer.tsx", code: "<div className=\"fixed inset-y-0 right-0 w-96 bg-white shadow-xl\">" },
    { name: "three-quarter sheet, the shadcn default", file: "src/components/ui/sheet.tsx", code: "<SheetPrimitive.Content className=\"fixed inset-y-0 right-0 h-full w-3/4 border-l\" />" },
    { name: "rem width", file: "src/Panel.svelte", code: "<div class=\"fixed inset-y-0 start-0 w-[20rem] bg-surface\">" },
    { name: "width declared before the panel classes", file: "src/Nav.tsx", code: "<nav className=\"w-80 fixed inset-y-0 left-0 bg-card\">" },
]);

matrix("fe-mobile-drawer-full-width", false, [
    { name: "full width with the desktop size at a breakpoint", file: "src/components/Drawer.tsx", code: "<div className=\"fixed inset-y-0 right-0 w-full md:w-96 bg-white\">" },
    { name: "capped by max-w-full", file: "src/EditContact.vue", code: "<div class=\"fixed inset-y-0 ltr:right-0 z-50 flex flex-col w-[30rem] max-w-full h-full bg-n-surface-2\">" },
    { name: "full width capped at a max on larger screens", file: "src/Drilldown.vue", code: "<aside class=\"fixed inset-y-0 end-0 flex w-full max-w-xl flex-col bg-n-solid-1\">" },
    { name: "hidden on phones, a drawer serves that size", file: "packages/ui/src/shell/app-shell.tsx", code: "<aside className=\"sticky top-14 hidden h-[calc(100vh-3.5rem)] w-60 shrink-0 self-start overflow-y-auto md:block\">" },
    { name: "hairline chart cursor", file: "packages/ui/src/components/charts.tsx", code: "<div className=\"absolute inset-y-0 w-px bg-foreground/25\" />" },
    { name: "resize handle", file: "src/components/sidebar/Sidebar.vue", code: "<div class=\"absolute top-0 h-full w-px ltr:right-0 bg-transparent group-hover:bg-n-brand\" />" },
    { name: "pseudo-element guide line", file: "src/components/sidebar/SidebarSubGroup.vue", code: "<div class=\"before:absolute before:top-0 before:bottom-0 before:w-0.5 before:bg-n-slate-4\" />" },
    { name: "a wide element that is not an off-canvas panel", file: "src/Card.tsx", code: "<section className=\"w-96 rounded-lg border p-4\">Settings</section>" },
    { name: "deliberate partial panel marked on the line", file: "src/Peek.tsx", code: "<div className=\"fixed inset-y-0 right-0 w-80\"> {/* enigma: the design keeps the page visible behind the peek */}" },
    { name: "file-wide opt-out", file: "src/Peek.tsx", code: "// enigma:allow-partial-drawer\n<div className=\"fixed inset-y-0 right-0 w-80\">" },
    { name: "build output is excluded", file: "apps/web/dist/index.html", code: "<div class=\"fixed inset-y-0 right-0 w-[520px]\">" },
]);

// --- fe-name-input-capitalize -------------------------------------------------------

matrix("fe-name-input-capitalize", true, [
    // The autofill tokens the HTML spec defines as a PERSON's name, in the shapes the corpus uses.
    { name: "full-name field via the autocomplete token", file: "src/components/account/identity-form.tsx", code: "<TextField label=\"Full name\" autoComplete=\"name\" value={draft.fullName} />" },
    { name: "given/family name pair", file: "src/app/account/profile/index.tsx", code: "<Input id=\"first\" autoComplete=\"given-name\" />\n<Input id=\"last\" autoComplete=\"family-name\" />" },
    { name: "sign-up name field", file: "app/(auth)/register/page.tsx", code: "<input autoComplete=\"name\" placeholder=\"Your name\" />" },
    { name: "field named for the person's first name", file: "src/views/profile/AccountView.tsx", code: "<Controller name='firstname' control={control} />" },
    { name: "snake_case last name", file: "src/forms/member.vue", code: "<input name=\"last_name\" type=\"text\" />" },
    { name: "surname in a plain form", file: "public/contact.html", code: "<input id=\"surname\" type=\"text\">" },
    { name: "Spanish apellidos", file: "src/pages/alta.tsx", code: "<input name=\"apellidos\" type=\"text\" />" },
]);

matrix("fe-name-input-capitalize", false, [
    // Already handled: the attribute anywhere in the file clears it (a shared Input sets it once).
    { name: "the attribute is present", file: "src/app/account/profile/index.tsx", code: "<Input autoComplete=\"given-name\" autoCapitalize=\"words\" />" },
    { name: "set once in the shared field component", file: "src/components/ui/text-field.tsx", code: "const capitalize = kind === \"name\" ? \"words\" : \"none\";\n<input autoComplete=\"name\" autocapitalize={capitalize} />" },
    // Entity names are NOT person names: title-casing a project, team, token or webhook is wrong.
    // Every corpus hit for these tokens was one of those, which is why they are excluded.
    { name: "a project's name field", file: "src/views/project/DialogEditView.tsx", code: "<Controller name='fullname' control={control} /> {/* label: Name */}" },
    { name: "a team name", file: "src/views/teams/DialogCreateView.tsx", code: "<TextField id={'fullname'} label={'Team Name'} />" },
    { name: "a generic entity name input", file: "src/views/developer/DialogCreateToken.tsx", code: "<TextField id='name' label='Token name' />" },
    { name: "a name prop forwarded to a non-input component", file: "src/components/MemberAvatar.tsx", code: "<MemberAvatar avatar={avatarUrl} name={name} />" },
    { name: "a username, which must keep its case", file: "src/components/LoginForm.tsx", code: "<input name=\"username\" autoComplete=\"username\" />" },
    { name: "deliberate opt-out", file: "src/forms/legal.tsx", code: "// enigma:allow-no-capitalize legal names are entered exactly as they appear on the document\n<input name=\"first_name\" />" },
    { name: "build output is excluded", file: "apps/web/dist/register.html", code: "<input autocomplete=\"name\">" },
]);

// --- fe-name-value-normalize --------------------------------------------------------

matrix("fe-name-value-normalize", true, [
    // The exact shape the user hit: the attribute is there, so fe-name-input-capitalize is
    // clear, and the value is still stored as it was typed on a physical keyboard.
    { name: "attribute present but nothing normalizes the value", file: "app/(auth)/register/page.tsx", code: "<input autoComplete=\"name\" autoCapitalize=\"words\" placeholder=\"Your name\" />" },
    { name: "given/family pair with no normalizer", file: "src/app/account/profile/index.tsx", code: "<Input autoComplete=\"given-name\" />\n<Input autoComplete=\"family-name\" />" },
    { name: "plain form field", file: "public/contact.html", code: "<input id=\"surname\" type=\"text\">" },
]);

matrix("fe-name-value-normalize", false, [
    { name: "shared normalizer called on blur", file: "src/components/account/identity-form.tsx", code: "<input autoComplete=\"name\" onBlur={(e) => setName(capitalizeWords(e.target.value))} />" },
    { name: "normalizer imported from the schema module", file: "src/forms/member.vue", code: "import { normalizeName } from \"@/lib/normalize\";\n<input name=\"last_name\" type=\"text\" />" },
    { name: "lodash startCase", file: "src/pages/alta.tsx", code: "<input name=\"apellidos\" onBlur={(e) => set(startCase(e.target.value))} />" },
    { name: "inline first-letter uppercase", file: "src/views/profile/AccountView.tsx", code: "const fix = (s) => s.charAt(0).toUpperCase() + s.slice(1);\n<Controller name='firstname' control={control} />" },
    { name: "deliberate opt-out", file: "src/forms/legal.tsx", code: "// enigma:allow-no-capitalize legal names are entered exactly as they appear on the document\n<input name=\"first_name\" />" },
    { name: "an entity name is not a person name", file: "src/views/developer/DialogCreateToken.tsx", code: "<TextField id='name' label='Token name' />" },
    { name: "build output is excluded", file: "apps/web/dist/register.html", code: "<input autocomplete=\"name\">" },
]);

// --- sec-password-breach-check ------------------------------------------------------

matrix("sec-password-breach-check", true, [
    { name: "sign-up password field", file: "app/(auth)/register/page.tsx", code: "<input type=\"password\" autoComplete=\"new-password\" value={pw} onChange={onChange} />" },
    { name: "reset confirmation screen", file: "src/pages/reset-password.tsx", code: "<Input type=\"password\" autoComplete=\"new-password\" />\n<Input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "plain change-password form", file: "public/account/password.html", code: "<input type=\"password\" autocomplete=\"new-password\">" },
]);

matrix("sec-password-breach-check", false, [
    // The sign-in form is the other autofill token, and a breach check there would be wrong:
    // the password already exists, and telling the user at login is not the moment to change it.
    { name: "sign-in form", file: "app/(auth)/login/page.tsx", code: "<input type=\"password\" autoComplete=\"current-password\" />" },
    { name: "the range API is called in the same file", file: "src/pages/signup.tsx", code: "const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`);\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "delegated to a shared hook", file: "src/pages/signup.tsx", code: "const { breached } = usePwnedPassword(pw);\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "deliberate opt-out", file: "src/pages/kiosk-enroll.tsx", code: "// enigma:allow-no-breach-check offline kiosk, no outbound network\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "build output is excluded", file: "apps/web/dist/signup.html", code: "<input type=\"password\" autocomplete=\"new-password\">" },
]);

// --- sec-password-identity-match ----------------------------------------------------

matrix("sec-password-identity-match", true, [
    { name: "sign-up form with only a length rule", file: "app/(auth)/register/page.tsx", code: "const schema = z.object({ email: z.email(), password: z.string().min(12) });\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "reset confirmation screen", file: "src/pages/reset-password.tsx", code: "<Input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "plain change-password form", file: "public/account/password.html", code: "<input type=\"password\" autocomplete=\"new-password\">" },
    // The email being PRESENT in the file is the normal case, not evidence of a comparison -
    // this is why `absent` cannot key on the identifier names themselves.
    { name: "email field beside it but never compared", file: "src/pages/signup.tsx", code: "<input name=\"email\" type=\"email\" />\n<input type=\"password\" autoComplete=\"new-password\" />" },
]);

matrix("sec-password-identity-match", false, [
    { name: "sign-in form is the other autofill token", file: "app/(auth)/login/page.tsx", code: "<input type=\"password\" autoComplete=\"current-password\" />" },
    { name: "direct comparison against the email", file: "src/pages/signup.tsx", code: "if (pwd.toLowerCase() === email.toLowerCase()) return \"Password cannot be your email\";\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "containment check the other way round", file: "src/pages/signup.tsx", code: "const bad = username && password.includes(username);\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "zxcvbn fed the user's own inputs", file: "src/pages/signup.tsx", code: "const res = zxcvbn(pw, { userInputs: [email, name] });\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "django-style similarity validator", file: "src/auth/password.ts", code: "validators: [UserAttributeSimilarityValidator]\n<input type=\"password\" autocomplete=\"new-password\">" },
    { name: "delegated to a named helper", file: "src/pages/signup.tsx", code: "const err = sameAsEmail(pw, form.email);\n<Input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "deliberate opt-out", file: "src/pages/device-enroll.tsx", code: "// enigma:allow-identity-password no account identity exists at enrolment\n<input type=\"password\" autoComplete=\"new-password\" />" },
    { name: "build output is excluded", file: "apps/web/dist/signup.html", code: "<input type=\"password\" autocomplete=\"new-password\">" },
]);

// --- fe-tracking-before-consent -----------------------------------------------------

matrix("fe-tracking-before-consent", true, [
    { name: "GA snippet pasted into the layout", file: "app/layout.tsx", code: "<Script src=\"https://www.googletagmanager.com/gtag/js?id=G-XYZ\" />" },
    { name: "dataLayer push on load", file: "src/analytics.ts", code: "window.dataLayer = window.dataLayer || [];\ndataLayer.push({ event: \"page_view\" });" },
    { name: "meta pixel", file: "public/index.html", code: "<script>fbq('init', '123');</script>" },
    { name: "posthog init at module scope", file: "src/lib/posthog.ts", code: "posthog.init(KEY, { api_host: HOST });" },
    { name: "hotjar loader", file: "src/app/head.astro", code: "<script src=\"https://static.hotjar.com/c/hotjar-1.js\"></script>" },
]);

matrix("fe-tracking-before-consent", false, [
    { name: "loaded behind the stored decision", file: "src/lib/analytics.ts", code: "if (consent.analytics) posthog.init(KEY);" },
    { name: "consent mode denied by default", file: "app/layout.tsx", code: "gtag('consent', 'default', { analytics_storage: 'denied' });\n<Script src=\"https://www.googletagmanager.com/gtag/js?id=G-XYZ\" />" },
    { name: "the banner component itself", file: "src/components/CookieBanner.tsx", code: "export function CookieBanner() { return <button onClick={acceptAll}>Accept</button>; }" },
    { name: "deliberate opt-out", file: "src/lib/replay.ts", code: "// enigma:allow-no-consent this module is mounted by the gate itself\nload(\"https://www.clarity.ms/tag/abc\");" },
    { name: "build output is excluded", file: "apps/web/dist/index.html", code: "<script src=\"https://www.googletagmanager.com/gtag/js\"></script>" },
]);

// --- val-email-normalize ------------------------------------------------------------

matrix("val-email-normalize", true, [
    { name: "zod 4 email schema", file: "src/lib/schemas.ts", code: "const EmailSchema = z.email();" },
    { name: "zod 3 chained email", file: "src/contracts/api/common.ts", code: "export const EmailSchema = z.string().email();" },
    { name: "yup form schema", file: "src/views/teams/DialogInvitationView.tsx", code: "const schema = yup.object().shape({\n  email: yup.string().email().required()\n});" },
    { name: "request body schema on the server", file: "src/routes/reviews.schemas.ts", code: "export const reviewIn = z.object({\n  email: z.string().email(),\n  score: z.number()\n});" },
    { name: "valibot pipeline", file: "src/lib/validators.ts", code: "const Email = v.pipe(v.string(), v.email());" },
]);

matrix("val-email-normalize", false, [
    { name: "normalized inside the schema", file: "src/lib/schemas.ts", code: "export const email = z.string().trim().toLowerCase().pipe(z.email());" },
    { name: "yup lowercase transform", file: "src/forms/invite.tsx", code: "const schema = yup.object({ email: yup.string().trim().lowercase().email().required() });" },
    { name: "normalized by a helper before parsing", file: "src/server/auth.ts", code: "const address = normalizeEmail(raw);\nconst parsed = z.string().email().parse(address);" },
    { name: "deliberate opt-out", file: "src/legacy/import.ts", code: "// enigma:allow-raw-email the upstream export is case-sensitive\nconst schema = z.string().email();" },
    { name: "no email schema at all", file: "src/lib/schemas.ts", code: "export const name = z.string().min(1).max(120);" },
    { name: "a method call that is not a schema", file: "src/mailer.ts", code: "await user.email().catch(() => null);" },
    { name: "tests are excluded", file: "tests/schemas.test.ts", code: "expect(z.string().email().safeParse(\"a@b.com\").success).toBe(true);" },
    { name: "build output is excluded", file: "dist/schemas.js", code: "const EmailSchema = z.email();" },
]);

// --- db-sqlite-app-datastore --------------------------------------------------------

matrix("db-sqlite-app-datastore", true, [
    { name: "prisma datasource on sqlite", file: "prisma/schema.prisma", code: "datasource db {\n  provider = \"sqlite\"\n  url      = env(\"DATABASE_URL\")\n}" },
    { name: "root-level schema (basename glob)", file: "schema.prisma", code: "datasource db {\n  provider = \"sqlite\"\n  url      = \"file:./dev.db\"\n}" },
    { name: "single quotes and loose spacing", file: "packages/core/prisma/core.prisma", code: "datasource db {\n  provider='sqlite'\n}" },
]);

matrix("db-sqlite-app-datastore", false, [
    { name: "postgres datasource", file: "prisma/schema.prisma", code: "datasource db {\n  provider = \"postgresql\"\n  url      = env(\"DATABASE_URL\")\n}" },
    { name: "the generator's provider is not a datastore", file: "prisma/schema.prisma", code: "generator client {\n  provider = \"prisma-client-js\"\n}" },
    { name: "deliberate local-first store", file: "prisma/schema.prisma", code: "// enigma:allow-sqlite the desktop app ships its library as one file\ndatasource db {\n  provider = \"sqlite\"\n}" },
    { name: "a sqlite mention in a comment", file: "prisma/schema.prisma", code: "// migrated off provider = \"sqlite\" in v2\ndatasource db {\n  provider = \"postgresql\"\n}" },
    { name: "not a prisma schema", file: "src/db/config.ts", code: "export const config = { provider: \"sqlite\" };" },
]);

// --- sec-operator-env-leak ---------------------------------------------------------

// Keyed on the REAL home of the machine running the check, which here is the temp HOME set
// above - so the fixtures build their paths from it rather than hardcoding one, and a path
// belonging to anybody else must stay clean no matter how much it looks like a home.
const WIN_HOME = HOME.replace(/\//g, "\\");

matrix("sec-operator-env-leak", true, [
    { name: "home path in a readme", file: "README.md", code: `Run it from ${WIN_HOME}\\ai and it works.` },
    { name: "slash-normalized home path in source", file: "src/paths.ts", code: `const root = "${HOME.replace(/\\/g, "/")}/ai";` },
    { name: "home path inside a committed traceback", file: "logs/scraper.log", code: `  File "${WIN_HOME}\\Documents\\x.py", line 61, in save` },
    { name: "home path in a comment", file: "src/a.ts", code: `// generated from ${WIN_HOME}\\fixtures` },
]);

matrix("sec-operator-env-leak", false, [
    { name: "somebody else's home", file: "README.md", code: "Run it from C:\\Users\\alice\\ai and it works." },
    { name: "a placeholder", file: "README.md", code: "Run it from <project-root>, or $HOME/ai on a mac." },
    { name: "the home read at runtime", file: "src/paths.ts", code: "const root = join(homedir(), \"ai\");" },
    { name: "a generic CI account path", file: ".github/workflows/ci.yml", code: "      working-directory: /home/runner/work/repo" },
    { name: "vendored code is out of scope", file: "node_modules/pkg/README.md", code: `installed from ${WIN_HOME}\\ai` },
    { name: "a lockfile is out of scope", file: "package-lock.json", code: `{ "resolved": "file:${HOME.replace(/\\/g, "/")}/ai/pkg" }` },
]);

/**
 * The match is built from a home path this machine happens to have, so the two shapes that
 * silently break it cannot be reached through the temp HOME above: an account name carrying a
 * regex metacharacter, and an account name another one starts with. Both drive the function
 * directly with a synthetic home, which is also the only way to assert the second - a home that
 * is a prefix of somebody else's belongs to a different person by definition.
 */
function leaksUnder(home: string, content: string): boolean {
    const prevWin = process.env.USERPROFILE, prevPosix = process.env.HOME;
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    try { return operatorHomePathLeak(content).length > 0; } finally {
        process.env.USERPROFILE = prevWin;
        process.env.HOME = prevPosix;
    }
}

test("operatorHomePathLeak: an account name with a metacharacter still matches its own home", () => {
    expect(leaksUnder("/home/john.doe", "cd /home/john.doe/ai && ./run")).toBe(true);
    expect(leaksUnder("C:\\Users\\ad(min)", "File \"C:\\Users\\ad(min)\\Documents\\x.py\", line 61")).toBe(true);
    expect(leaksUnder("C:\\Users\\john.doe", "the root is C:/Users/john.doe/ai")).toBe(true);
});

test("operatorHomePathLeak: a longer neighbouring account is not the operator's home", () => {
    expect(leaksUnder("/home/dev", "cd /home/developer/ai && ./run")).toBe(false);
    expect(leaksUnder("/home/dev", "cd /home/dev.old/ai && ./run")).toBe(false);
    expect(leaksUnder("C:\\Users\\ana", "Run it from C:\\Users\\anabel\\ai and it works.")).toBe(false);
});

test("operatorHomePathLeak: the home path still matches at the end of a sentence", () => {
    expect(leaksUnder("/home/dev", "Everything lives under /home/dev.")).toBe(true);
    expect(leaksUnder("C:\\Users\\ana", "Everything lives under C:\\Users\\ana.")).toBe(true);
});

// A gate PR listed every local evidence file by absolute path, which put the operator's OS,
// account name and temp layout on a public page. Text the gate sends is scrubbed before it goes.
test("redactOperatorHome replaces every spelling of this machine's home, and nothing else", async () => {
    const { redactOperatorHome } = await import("../src/guardrails");
    const prevWin = process.env.USERPROFILE, prevPosix = process.env.HOME;
    process.env.USERPROFILE = "C:\\Users\\fixture-op";
    process.env.HOME = "C:\\Users\\fixture-op";
    try {
        const body = "- Evidence: shot (C:\\Users\\fixture-op\\AppData\\Local\\Temp\\enigma-gate-evidence\\01M\\a.png)\nran in /c/Users/fixture-op/repo and C:/Users/fixture-op/repo\nsee C:\\Users\\fixture-operator\\x";
        const out = redactOperatorHome(body);
        expect(out).not.toContain("fixture-op\\");
        expect(out).not.toContain("fixture-op/");
        expect(out).toContain("~\\AppData\\Local\\Temp\\enigma-gate-evidence");
        expect(out).toContain("ran in ~/repo and ~/repo");
        // A longer neighbouring account is someone else's path, kept as written.
        expect(out).toContain("C:\\Users\\fixture-operator\\x");
    } finally {
        process.env.USERPROFILE = prevWin;
        process.env.HOME = prevPosix;
    }
});

// --- fe-unbounded-remote-list ------------------------------------------------------

matrix("fe-unbounded-remote-list", true, [
    {
        name: "useQuery collection mapped whole",
        file: "src/OrdersTable.tsx",
        code: `export function Orders() {\n  const { data: orders } = useQuery({ queryKey: ["orders"], queryFn: getOrders });\n  return <tbody>{orders.map((o) => <Row key={o.id} order={o} />)}</tbody>;\n}`,
    },
    {
        name: "generated RTK Query hook",
        file: "src/Invoices.tsx",
        code: `export function Invoices() {\n  const { data: invoices } = useGetInvoicesQuery();\n  return <ul>{invoices.map((i) => <li key={i.id}>{i.total}</li>)}</ul>;\n}`,
    },
    {
        name: "server component awaiting findMany",
        file: "app/orders/page.tsx",
        code: `export default async function Page() {\n  const rows = await prisma.order.findMany({ where: { userId } });\n  return <ul>{rows.map((r) => <li key={r.id} />)}</ul>;\n}`,
    },
    {
        name: "svelte each over a fetched list",
        file: "src/routes/Orders.svelte",
        code: `<script>\n  const orders = await getDocs(query);\n</script>\n{#each orders as order}\n  <Row {order} />\n{/each}`,
    },
    {
        name: "vue v-for over a fetched list",
        file: "src/Orders.vue",
        code: `<script setup>\nconst { data: orders } = useSWR("/api/orders");\n</script>\n<template>\n  <li v-for="o in orders" :key="o.id" />\n</template>`,
    },
]);

matrix("fe-unbounded-remote-list", false, [
    // The false positives the first cut produced when it only asked "fetches?" and "maps?":
    // every one of these maps a module constant in a component that fetches something else.
    {
        name: "maps a module constant, not the fetched list",
        file: "src/Wizard.tsx",
        code: `const STEPS = ["one", "two", "three"];\nexport function Wizard() {\n  const { data: draft } = useQuery({ queryKey: ["draft"] });\n  return <ol>{STEPS.map((s) => <li key={s}>{s}</li>)}</ol>;\n}`,
    },
    {
        name: "maps a literal array with no fetch at all",
        file: "src/Nav.tsx",
        code: `const links = [{ href: "/a" }, { href: "/b" }];\nexport const Nav = () => <nav>{links.map((l) => <a key={l.href} href={l.href} />)}</nav>;`,
    },
    // Every dialect of "the author already bounded it":
    {
        name: "asks the server for a page",
        file: "src/Orders.tsx",
        code: `const { data: orders } = useQuery({ queryKey: ["orders", page], queryFn: () => get({ pageSize: 50 }) });\nreturn <ul>{orders.map((o) => <li key={o.id} />)}</ul>;`,
    },
    {
        name: "infinite query",
        file: "src/Feed.tsx",
        code: `const { data: posts, fetchNextPage } = useInfiniteQuery({ queryKey: ["posts"] });\nreturn <ul>{posts.map((p) => <li key={p.id} />)}</ul>;`,
    },
    {
        name: "virtualized",
        file: "src/Rows.tsx",
        code: `const { data: rows } = useQuery({ queryKey: ["rows"] });\nconst v = useVirtualizer({ count: rows.length });\nreturn <ul>{rows.map((r) => <li key={r.id} />)}</ul>;`,
    },
    {
        name: "bounded in the query itself",
        file: "app/page.tsx",
        code: `const rows = await prisma.order.findMany({ where: { userId }, take: 50 });\nreturn <ul>{rows.map((r) => <li key={r.id} />)}</ul>;`,
    },
    {
        name: "sliced before rendering",
        file: "src/Recent.tsx",
        code: `const { data: events } = useQuery({ queryKey: ["events"] });\nreturn <ul>{events.slice(0, 5).map((e) => <li key={e.id} />)}</ul>;`,
    },
    {
        name: "marked as bounded by construction",
        file: "src/Cards.tsx",
        code: `const { data: cards } = useQuery({ queryKey: ["cards"] });\n// enigma:allow-unbounded-list - at most three payment methods per account\nreturn <ul>{cards.map((c) => <li key={c.id} />)}</ul>;`,
    },
    {
        name: "fetches a single record, renders its fields",
        file: "src/Profile.tsx",
        code: `const { data: user } = useQuery({ queryKey: ["me"] });\nreturn <dl><dt>{user.name}</dt><dd>{user.email}</dd></dl>;`,
    },
    {
        name: "test file is excluded",
        file: "src/Orders.test.tsx",
        code: `const { data: orders } = useQuery({ queryKey: ["orders"] });\nreturn <ul>{orders.map((o) => <li key={o.id} />)}</ul>;`,
    },
]);
// --- ui-no-flag-emoji --------------------------------------------------------------

/**
 * Built from code points so this file never contains what the rule forbids - the same
 * discipline the rule's own pattern follows, and the reason a self-flagging test cannot
 * happen here.
 */
const flag = (first: number, second: number): string => String.fromCodePoint(0x1f1e6 + first, 0x1f1e6 + second);
/** England: the black flag plus a tag sequence, the other encoding a flag emoji has. */
const tagFlag = (subdivision: string): string =>
    String.fromCodePoint(0x1f3f4, ...[...`gb${subdivision}`].map((char) => 0xe0000 + char.charCodeAt(0)), 0xe007f);

matrix("ui-no-flag-emoji", true, [
    { name: "language switcher label", file: "src/LanguagePicker.tsx", code: `const LANGUAGES = [{ id: "es", label: "${flag(4, 18)} Espanol" }];` },
    { name: "i18n locale map", file: "src/locales/index.json", code: `{ "fr": { "name": "Francais", "flag": "${flag(5, 17)}" } }` },
    { name: "readme language table", file: "README.md", code: `| ${flag(20, 18)} English | done |` },
    { name: "tag sequence flag", file: "src/Regions.tsx", code: `<span>${tagFlag("eng")} England</span>` },
]);

matrix("ui-no-flag-emoji", false, [
    { name: "the country as text", file: "src/LanguagePicker.tsx", code: "const LANGUAGES = [{ id: 'es', label: 'Espanol' }];" },
    { name: "the flag primitive", file: "src/LanguagePicker.tsx", code: "<Flag code='es' /> <span>Espanol</span>" },
    { name: "the word flag", file: "src/config.ts", code: "const featureFlag = process.env.FLAG_NEW_NAV === '1';" },
    { name: "a plain black flag, no tags", file: "src/Icons.tsx", code: `const CHECKPOINT = "${String.fromCodePoint(0x1f3f4)}";` },
    { name: "a single regional indicator", file: "src/Alphabet.ts", code: `const A = "${String.fromCodePoint(0x1f1e6)}";` },
    { name: "generated bundle is excluded", file: "dist/bundle.js", code: `var l=[{id:"es",label:"${flag(4, 18)} Espanol"}];` },
]);
// --- fe-new-password-affordance-on-signin ------------------------------------------

const SIGN_IN = 'autoComplete="current-password"';
const NEW_PASSWORD_FIELD = 'autoComplete="new-password"';

matrix("fe-new-password-affordance-on-signin", true, [
    {
        name: "strength meter on a sign-in field",
        file: "src/SignIn.tsx",
        code: `<form>
  <Input type="password" ${SIGN_IN} strength required minLength={12} />
</form>`
    },
    {
        name: "generator on a sign-in field, props one per line",
        file: "app/login/page.tsx",
        code: `<Input
  type="password"
  ${SIGN_IN}
  generate
/>`
    },
    {
        name: "breach check on every sign-in attempt",
        file: "src/SignIn.tsx",
        code: `return <Input type="password" ${SIGN_IN} breach={checkPasswordBreach} />;`
    },
]);

matrix("fe-new-password-affordance-on-signin", false, [
    {
        name: "sign-in keeps its validation, which is the point",
        file: "src/SignIn.tsx",
        code: `<Input type="password" ${SIGN_IN} required minLength={12} pattern={PASSWORD_RULE} />`
    },
    {
        name: "registration, where all three belong",
        file: "src/Register.tsx",
        code: `<Input type="password" ${NEW_PASSWORD_FIELD} strength generate breach={check} />`
    },
    {
        name: "a change-password screen has both fields",
        file: "src/ChangePassword.tsx",
        code: `<Input type="password" ${SIGN_IN} />
<Input type="password" ${NEW_PASSWORD_FIELD} strength generate />`
    },
    {
        name: "a variable that happens to be called strength",
        file: "src/SignIn.tsx",
        code: `const strength = score(password);
<Input type="password" ${SIGN_IN} />`
    },
    {
        name: "a props interface that declares one",
        file: "src/SignIn.tsx",
        code: `export interface Props { strength?: boolean }
<Input type="password" ${SIGN_IN} />`
    },
    {
        name: "marked as a creation form on the line",
        file: "src/SetPassword.tsx",
        code: `<Input type="password" ${SIGN_IN} strength /> {/* enigma: this screen creates the password */}`
    },
]);

/**
 * The two component rules below are a THREE-part signature each, and the fixtures are chosen
 * to separate the parts: a handler with no coordinates, coordinates with no handler, a
 * modifier key with no selection model. Measured over 13,108 source files (this repo, the
 * docs site, the vendored reference repos and a real dashboard): 4 hits, all genuine
 * hand-rolled selections, 0 false positives.
 */
const HAND_MENU = [
    "const [menu, setMenu] = useState(null);",
    "<ul onContextMenu={(event) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY }); }}>",
    "{menu && <div style={{ position: \"fixed\", left: menu.x, top: menu.y }}>Delete</div>}",
].join("\n");

matrix("fe-context-menu-hand-rolled", true, [
    { name: "handler, coordinates and the state holding them", file: "src/Rows.tsx", code: HAND_MENU },
    {
        name: "the listener form",
        file: "src/board.ts",
        code: "let menuPosition = null;\nel.addEventListener(\"contextmenu\", (event) => { event.preventDefault(); menuPosition = { x: event.pageX, y: event.pageY }; });",
    },
]);

matrix("fe-context-menu-hand-rolled", false, [
    { name: "already the primitive", file: "src/Rows.tsx", code: `import { ContextMenu } from "@enigmax/primitives/react/context-menu";\n${HAND_MENU}` },
    { name: "another menu library", file: "src/Rows.tsx", code: `import * as ContextMenu from "@radix-ui/react-context-menu";\n${HAND_MENU}` },
    { name: "suppressing the browser menu over a canvas", file: "src/Board.tsx", code: "const [pan, setPan] = useState({ x: 0, y: 0 });\n<canvas onContextMenu={(event) => event.preventDefault()} onPointerMove={(e) => setPan({ x: e.clientX, y: e.clientY })} />" },
    { name: "a drag handle: coordinates, no menu", file: "src/Handle.tsx", code: "const [pos, setPos] = useState({ x: 0, y: 0 });\n<div onPointerMove={(event) => setPos({ x: event.clientX, y: event.clientY })} />" },
    { name: "a dropdown with no pointer behind it", file: "src/More.tsx", code: "const [menuOpen, setMenuOpen] = useState(false);\n<button onClick={() => setMenuOpen(true)}>More</button>" },
    { name: "deliberate, marked in the file", file: "src/Rows.tsx", code: HAND_MENU.replace("<ul onContextMenu", "// enigma:allow-hand-rolled-menu\n<ul onContextMenu") },
]);

const HAND_PICK = [
    "const [selected, setSelected] = useState(new Set());",
    "function onClick(event, index) {",
    "    if (event.shiftKey) return setSelected(range(anchor, index));",
    "    if (event.ctrlKey || event.metaKey) return setSelected(toggle(index));",
    "    setSelected(new Set([files[index].id]));",
    "}",
].join("\n");

matrix("fe-selection-hand-rolled", true, [
    { name: "Shift, Ctrl and a set of ids", file: "src/Files.tsx", code: HAND_PICK },
    {
        name: "the same model over an id array",
        file: "src/Table.vue",
        code: "let selectedIds = [];\nfunction pick(event, i) { if (event.shiftKey) selectedIds = range(i); else if (event.metaKey) selectedIds = [...selectedIds, i]; }",
    },
]);

matrix("fe-selection-hand-rolled", false, [
    { name: "already the primitive", file: "src/Files.tsx", code: `import { useSelection } from "@enigmax/primitives/react/selection";\n${HAND_PICK}` },
    { name: "a save shortcut beside a checkbox column", file: "src/Form.tsx", code: "const [selectedIds, setSelectedIds] = useState([]);\nconst onKey = (event) => { if ((event.ctrlKey || event.metaKey) && event.key === \"s\") save(); };" },
    { name: "Shift held for something that is not a range", file: "src/Editor.tsx", code: "const onKey = (event) => { if (event.shiftKey && event.key === \"Tab\") outdent(); if (event.ctrlKey) run(); };" },
    { name: "a checkbox list with no range model", file: "src/Filters.tsx", code: "const [selectedIds, setSelectedIds] = useState([]);\n<input type=\"checkbox\" onChange={() => setSelectedIds(toggle(id))} />" },
    { name: "deliberate, marked in the file", file: "src/Files.tsx", code: HAND_PICK.replace("    if (event.shiftKey)", "    // enigma:allow-hand-rolled-selection\n    if (event.shiftKey)") },
]);

const HAND_COLOR = [
    'const [color, setColor] = useState("#3b82f6");',
    "function onDown(event) {",
    "    const rect = event.currentTarget.getBoundingClientRect();",
    "    const s = (event.clientX - rect.left) / rect.width;",
    "    setColor(hsvToRgb({ h: hue, s, v }));",
    "}",
    '<div className="saturation" onPointerDown={onDown} />',
].join("\n");

matrix("fe-color-picker-hand-rolled", true, [
    { name: "a conversion, a drag measured off the box, and the colour it sets", file: "src/Picker.tsx", code: HAND_COLOR },
    {
        name: "the same square in Vue",
        file: "src/Swatch.vue",
        code: "let hue = 0;\nfunction pick(e) { const r = el.getBoundingClientRect(); hue = ((e.clientX - r.left) / r.width) * 360; paint(hslToHex(hue, 1, 0.5)); }\n<div @pointerdown=\"pick\" />",
    },
]);

matrix("fe-color-picker-hand-rolled", false, [
    { name: "already the primitive", file: "src/Picker.tsx", code: `import { Input } from "@enigmax/primitives/react/input";\n${HAND_COLOR}` },
    { name: "another picker library", file: "src/Picker.tsx", code: `import { HexColorPicker } from "react-colorful";\n${HAND_COLOR}` },
    { name: "conversions in a theme file, with nothing to drag", file: "src/theme.ts", code: "export const shade = (hex) => rgbToHex(darken(hexToRgb(hex), 0.2));" },
    { name: "a chart palette built from HSL", file: "src/chart.ts", code: "const series = keys.map((key, i) => hslToRgb((i / keys.length) * 360, 0.6, 0.5));" },
    { name: "a slider with no colour in it", file: "src/Slider.tsx", code: "const [value, setValue] = useState(0);\nconst onDown = (e) => { const r = e.currentTarget.getBoundingClientRect(); setValue((e.clientX - r.left) / r.width); };\n<div onPointerDown={onDown} />" },
    { name: "a colour field that is the plain native input", file: "src/Form.tsx", code: "const [color, setColor] = useState(\"#000\");\n<input type=\"color\" value={color} onChange={(e) => setColor(e.target.value)} />" },
    { name: "deliberate, marked in the file", file: "src/Picker.tsx", code: HAND_COLOR.replace("function onDown(event) {", "// enigma:allow-hand-rolled-color-picker\nfunction onDown(event) {") },
]);

/**
 * The two the media surfaces are made of. Both signatures need FOUR parts, because each part on
 * its own is ordinary: an `<img>` is an image, a wheel handler is a chart or a map, a scale in
 * state is any transform, and `<video controls>` is the browser's own player - which is exactly
 * what the "no flag" tables below hold.
 */
const HAND_LIGHTBOX = [
    "const [open, setOpen] = useState(false);",
    "const [scale, setScale] = useState(1);",
    "const onWheel = (e) => setScale((s) => s * (e.deltaY < 0 ? 1.1 : 0.9));",
    "return open ? (",
    "  <div role=\"dialog\" onClick={() => setOpen(false)}>",
    "    <img src={photo} style={{ transform: `scale(${scale})` }} onWheel={onWheel} />",
    "  </div>",
    ") : <img src={photo} onClick={() => setOpen(true)} />;",
].join("\n");

matrix("fe-lightbox-hand-rolled", true, [
    { name: "a picture in a dialog, a wheel that scales it, and the zoom it keeps", file: "src/Gallery.tsx", code: HAND_LIGHTBOX },
    {
        name: "the same viewer in Vue",
        file: "src/Lightbox.vue",
        code: "let zoom = 1;\nfunction onWheel(e) { zoom = zoom * (e.deltaY < 0 ? 1.1 : 0.9); }\n<div class=\"backdrop\"><img :src=\"photo\" :style=\"{ transform: `scale(${zoom})` }\" @wheel=\"onWheel\" /></div>",
    },
]);

matrix("fe-lightbox-hand-rolled", false, [
    { name: "already the primitive", file: "src/Gallery.tsx", code: `import { Image } from "@enigmax/primitives/react/image";\n${HAND_LIGHTBOX}` },
    { name: "another viewer library", file: "src/Gallery.tsx", code: `import Lightbox from "yet-another-react-lightbox";\n${HAND_LIGHTBOX}` },
    { name: "a plain image that opens a page", file: "src/Card.tsx", code: "<a href={photo.href}><img src={photo.thumb} alt={photo.alt} /></a>" },
    { name: "a chart that zooms on the wheel, with no picture in it", file: "src/Chart.tsx", code: "const [scale, setScale] = useState(1);\n<svg onWheel={(e) => setScale(scale * (e.deltaY < 0 ? 1.1 : 0.9))} />" },
    { name: "a modal with an image and no zoom at all", file: "src/Modal.tsx", code: "<div role=\"dialog\"><img src={photo} alt=\"\" /><button onClick={close}>Close</button></div>" },
    { name: "deliberate, marked in the file", file: "src/Gallery.tsx", code: HAND_LIGHTBOX.replace("const onWheel", "// enigma:allow-hand-rolled-lightbox\nconst onWheel") },
]);

const HAND_PLAYER = [
    "const ref = useRef(null);",
    "const [isPlaying, setIsPlaying] = useState(false);",
    "const [time, setTime] = useState(0);",
    "const toggle = () => { const v = ref.current; if (v.paused) { v.play(); setIsPlaying(true); } else { v.pause(); setIsPlaying(false); } };",
    "return (<div>",
    "  <video ref={ref} src={src} onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)} />",
    "  <button aria-label=\"Play\" onClick={toggle}>{isPlaying ? \"Pause\" : \"Play\"}</button>",
    "  <div className=\"rail\" onClick={(e) => { ref.current.currentTime = fraction(e) * ref.current.duration; }} />",
    "</div>);",
].join("\n");

matrix("fe-video-player-hand-rolled", true, [
    { name: "an element driven by code, with a bar of its own over it", file: "src/Player.tsx", code: HAND_PLAYER },
    {
        name: "the same player in Svelte",
        file: "src/Player.svelte",
        code: "let video;\nlet isPlaying = false;\nfunction toggle() { if (video.paused) { video.play(); } else { video.pause(); } }\n<video bind:this={video} on:timeupdate={() => (t = video.currentTime)}></video>\n<button aria-label=\"Play\" on:click={toggle}></button>",
    },
]);

matrix("fe-video-player-hand-rolled", false, [
    { name: "already the primitive", file: "src/Player.tsx", code: `import { Video } from "@enigmax/primitives/react/video";\n${HAND_PLAYER}` },
    { name: "another player library", file: "src/Player.tsx", code: `import Plyr from "plyr";\n${HAND_PLAYER}` },
    { name: "the browser's own controls", file: "src/Clip.tsx", code: "<video src={src} controls poster={poster} playsInline />" },
    { name: "an autoplaying background loop with no controls", file: "src/Hero.tsx", code: "const ref = useRef(null);\nuseEffect(() => { ref.current?.play(); }, []);\n<video ref={ref} muted loop playsInline src={clip} />" },
    { name: "an audio element with a play button", file: "src/Sound.tsx", code: "const ref = useRef(null);\n<audio ref={ref} src={src} />\n<button aria-label=\"Play\" onClick={() => ref.current.play()}>Play</button>" },
    { name: "deliberate, marked in the file", file: "src/Player.tsx", code: HAND_PLAYER.replace("const toggle", "// enigma:allow-hand-rolled-video-player\nconst toggle") },
]);

/**
 * The three a dashboard is made of. Measured over the 556 tracked UI files in this repo at the
 * diff stage: 1 hit, and it is a genuine hand-rolled listbox in the docs site - 0 false
 * positives. The "no flag" tables below carry the shapes that share one part of each signature
 * without being the component: a native select, a dropdown menu, a tab list, a debounce timer,
 * and a shortcut that only focuses a field.
 */
const HAND_SELECT = [
    "const [open, setOpen] = useState(false);",
    "const [selected, setSelected] = useState(options[0]);",
    "<button aria-expanded={open} onClick={() => setOpen(!open)}>{selected.label}</button>",
    '{open && <ul role="listbox">{options.map((o) => (',
    '    <li role="option" aria-selected={o === selected} onClick={() => setSelected(o)}>{o.label}</li>',
    "))}</ul>}",
].join("\n");

matrix("fe-select-hand-rolled", true, [
    { name: "a listbox role, an open panel and an options list", file: "src/Picker.tsx", code: HAND_SELECT },
    {
        name: "the same control in Vue",
        file: "src/Dropdown.vue",
        code: 'let isOpen = false;\nconst options = props.choices;\n<ul role="listbox"><li role="option" v-for="o in options">{{ o.label }}</li></ul>',
    },
]);

matrix("fe-select-hand-rolled", false, [
    { name: "already the primitive", file: "src/Picker.tsx", code: `import { Select } from "@enigmax/primitives/react/select";\n${HAND_SELECT}` },
    { name: "another listbox library", file: "src/Picker.tsx", code: `import { Listbox } from "@headlessui/react";\n${HAND_SELECT}` },
    { name: "the native element, which needs no role at all", file: "src/Form.tsx", code: "const [value, setValue] = useState(\"\");\n<select value={value} onChange={(e) => setValue(e.target.value)}>{options.map((o) => <option key={o.id}>{o.label}</option>)}</select>" },
    { name: "a dropdown menu, which is role=menu", file: "src/More.tsx", code: 'const [open, setOpen] = useState(false);\nconst options = actions;\n<div role="menu" aria-expanded={open}>{options.map((a) => <button role="menuitem">{a.label}</button>)}</div>' },
    { name: "a tab strip", file: "src/Tabs.tsx", code: 'const [selected, setSelected] = useState(0);\nconst options = tabs;\n<div role="tablist">{options.map((t, i) => <button role="tab" aria-selected={i === selected}>{t.label}</button>)}</div>' },
    { name: "deliberate, marked in the file", file: "src/Picker.tsx", code: HAND_SELECT.replace("const [open,", "// enigma:allow-hand-rolled-select\nconst [open,") },
]);

// The native element is fine in general - `fe-select-hand-rolled` says so explicitly - and
// stops being fine once the project ships a better one. The primitive's presence in the same
// file is the whole trigger, so a project without it can never match.
const NATIVE_SELECT = [
    'import { useSearch } from "@enigmax/primitives/react";',
    "const [category, setCategory] = useState(\"\");",
    "<select value={category} onChange={(e) => setCategory(e.target.value)}>",
    "    {categories.map((c) => <option key={c} value={c}>{c}</option>)}",
    "</select>",
].join("\n");

matrix("fe-native-select-over-primitive", true, [
    { name: "a native select over mapped options beside the primitive", file: "src/Filters.tsx", code: NATIVE_SELECT },
    {
        name: "the same control in an Astro page that uses the package",
        file: "src/Browser.astro",
        code: '---\nimport { createSearch } from "@enigmax/primitives/search";\n---\n<select aria-label="Category">\n  {items.map((i) => <option>{i}</option>)}\n</select>',
    },
]);

matrix("fe-native-select-over-primitive", false, [
    { name: "a project that does not have the primitive", file: "src/Filters.tsx", code: NATIVE_SELECT.replace('import { useSearch } from "@enigmax/primitives/react";', 'import { useState } from "react";') },
    { name: "the primitive's own implementation", file: "src/select/root.tsx", code: `import { SelectRoot } from "@enigmax/primitives";\n${NATIVE_SELECT}` },
    { name: "already the primitive", file: "src/Filters.tsx", code: 'import { Select } from "@enigmax/primitives/react/select";\n<Select options={categories} value={category} onValueChange={setCategory} />' },
    { name: "the package is there but nothing renders a select", file: "src/Search.tsx", code: 'import { useSearch } from "@enigmax/primitives/react";\nconst { results } = useSearch({ items, keys: ["name"] });' },
    { name: "deliberate, marked on the line", file: "src/Filters.tsx", code: NATIVE_SELECT.replace("<select", "// enigma:allow-native-select\n<select") },
]);

// A custom radio (role="radio" with its own aria-checked) is flagged anywhere; a native one only
// where the project already ships RadioGroup, decided by the import in the file here because
// the test files have no manifest depending on the package.
const HAND_RADIO = [
    "const [plan, setPlan] = useState(\"free\");",
    '<div role="radiogroup">{plans.map((p) => (',
    '    <div role="radio" aria-checked={plan === p.id} tabIndex={plan === p.id ? 0 : -1} onClick={() => setPlan(p.id)}>{p.label}</div>',
    "))}</div>",
].join("\n");

const NATIVE_RADIO = [
    'import { Button } from "@enigmax/primitives/react/button";',
    "{plans.map((p) => (",
    '    <label key={p.id}><input type="radio" name="plan" value={p.id} checked={plan === p.id} onChange={() => setPlan(p.id)} />{p.label}</label>',
    "))}",
].join("\n");

matrix("fe-radio-hand-rolled", true, [
    { name: "a role=radio element with its own aria-checked", file: "src/PlanPicker.tsx", code: HAND_RADIO },
    { name: "the same control in Vue", file: "src/Plan.vue", code: '<div role="radio" :aria-checked="plan === p.id" v-for="p in plans" @click="plan = p.id">{{ p.label }}</div>' },
    { name: "a native radio beside the primitives package", file: "src/Plan.tsx", code: NATIVE_RADIO },
    { name: "the Input primitive used as a bare radio", file: "src/Plan.tsx", code: 'import { Input } from "@enigmax/primitives/react/input";\n<Input type="radio" name="plan" value="pro" />' },
]);

matrix("fe-radio-hand-rolled", false, [
    { name: "already the primitive", file: "src/Plan.tsx", code: 'import { RadioGroup } from "@enigmax/primitives/react/radio-group";\n<RadioGroup label="Plan" options={plans} value={plan} onValueChange={setPlan} />' },
    { name: "the primitive's own parts", file: "src/radio-group/root.tsx", code: `import { RadioGroupRoot } from "@enigmax/primitives";\n${NATIVE_RADIO}` },
    { name: "another radio library", file: "src/Plan.tsx", code: `import * as RadioGroup from "@radix-ui/react-radio-group";\n${HAND_RADIO}` },
    { name: "a native radio in a project without the package", file: "src/Plan.tsx", code: NATIVE_RADIO.replace('import { Button } from "@enigmax/primitives/react/button";', 'import { useState } from "react";') },
    { name: "a menu radio row, which is menuitemradio", file: "src/Menu.tsx", code: '<div role="menuitemradio" aria-checked={sort === "name"}>Name</div>' },
    { name: "deliberate, marked in the file", file: "src/PlanPicker.tsx", code: `// enigma:allow-hand-rolled-radio\n${HAND_RADIO}` },
    { name: "a test file", file: "src/Plan.test.tsx", code: HAND_RADIO },
]);

const HAND_TOAST = [
    "const [toasts, setToasts] = useState([]);",
    "function notify(message) {",
    "    const id = Date.now();",
    "    setToasts((current) => [...current, { id, message }]);",
    "    setTimeout(() => setToasts((current) => current.filter((t) => t.id !== id)), 4000);",
    "}",
].join("\n");

matrix("fe-toast-hand-rolled", true, [
    { name: "a queue of toasts on a timer", file: "src/Toasts.tsx", code: HAND_TOAST },
    {
        name: "the same stack in Svelte",
        file: "src/toasts.js",
        code: "let toastQueue = [];\nexport function push(message) { toastQueue = [...toastQueue, message]; setTimeout(() => toastQueue.shift(), 3000); }",
    },
]);

matrix("fe-toast-hand-rolled", false, [
    { name: "already the primitive", file: "src/Toasts.tsx", code: `import { toast } from "@enigmax/primitives/react/toast";\n${HAND_TOAST}` },
    { name: "another toast library", file: "src/Toasts.tsx", code: `import toast from "react-hot-toast";\n${HAND_TOAST}` },
    { name: "a debounce, which is a timer and nothing else", file: "src/search.ts", code: "let handle;\nexport function debounce(fn) { clearTimeout(handle); handle = setTimeout(fn, 200); }" },
    { name: "a list of banners with no timer", file: "src/Banners.tsx", code: "const [toasts, setToasts] = useState(alerts);\nreturn toasts.map((t) => <Banner key={t.id} {...t} />);" },
    { name: "deliberate, marked in the file", file: "src/Toasts.tsx", code: HAND_TOAST.replace("const [toasts,", "// enigma:allow-hand-rolled-toast\nconst [toasts,") },
]);

const HAND_PALETTE = [
    "const [open, setOpen] = useState(false);",
    "const [query, setQuery] = useState(\"\");",
    "useEffect(() => {",
    '    const onKey = (event) => { if (event.key === "k" && (event.metaKey || event.ctrlKey)) setOpen(true); };',
    '    window.addEventListener("keydown", onKey);',
    '    return () => window.removeEventListener("keydown", onKey);',
    "}, []);",
    "const rows = commands.filter((c) => c.label.includes(query));",
].join("\n");

matrix("fe-palette-hand-rolled", true, [
    { name: "Ctrl/Cmd+K, a panel and a filtered list", file: "src/Palette.tsx", code: HAND_PALETTE },
]);

matrix("fe-palette-hand-rolled", false, [
    { name: "already the primitive", file: "src/Palette.tsx", code: `import { SearchPalette } from "@enigmax/primitives/react/palette";\n${HAND_PALETTE}` },
    { name: "another palette library", file: "src/Palette.tsx", code: `import { Command } from "cmdk";\n${HAND_PALETTE}` },
    { name: "a shortcut that only focuses the search field", file: "src/Header.tsx", code: 'const onKey = (event) => { if (event.key === "k" && event.metaKey) inputRef.current?.focus(); };\nconst query = "";' },
    { name: "a save shortcut beside a filter", file: "src/Editor.tsx", code: 'const [open, setOpen] = useState(false);\nconst rows = items.filter(Boolean);\nconst onKey = (event) => { if (event.key === "s" && event.metaKey) save(); };' },
    { name: "deliberate, marked in the file", file: "src/Palette.tsx", code: HAND_PALETTE.replace("const [open,", "// enigma:allow-hand-rolled-palette\nconst [open,") },
]);

/**
 * The 2FA setup that re-asks for the password. Swept over 15,482 files (this repo, the docs
 * site and the vendored reference repos): 0 hits, because none of them enrols a factor - so the
 * "no flag" table below carries the shapes that would be false positives if it did, including
 * the two that legitimately hold a password beside the word "2fa": a settings page whose
 * change-password form is elsewhere in the file, and a re-auth that measures session freshness.
 */
const TWOFA_SETUP = [
    "export function EnableTwoFactor() {",
    "    const [password, setPassword] = useState(\"\");",
    "    const [code, setCode] = useState(\"\");",
    "    return (",
    "        <form onSubmit={() => enableTotp({ password, code })}>",
    "            <input type=\"password\" value={password} onChange={(e) => setPassword(e.target.value)} />",
    "            <input value={code} onChange={(e) => setCode(e.target.value)} />",
    "        </form>",
    "    );",
    "}",
].join("\n");

matrix("sec-2fa-reauth-prompt", true, [
    { name: "a password field inside the enrollment form", file: "src/EnableTwoFactor.tsx", code: TWOFA_SETUP },
    {
        name: "the same thing on the server",
        file: "src/routes/mfa.ts",
        code: "export async function setupMfa(req) {\n  const { password, token } = req.body;\n  if (!(await verifyPassword(req.user, password))) throw new Error(\"bad password\");\n  return provisionTotp(req.user, token);\n}",
    },
]);

matrix("sec-2fa-reauth-prompt", false, [
    {
        name: "re-auth that actually measures freshness",
        file: "src/EnableTwoFactor.tsx",
        code: `const fresh = Date.now() - session.authenticatedAt < 10 * 60 * 1000;\n${TWOFA_SETUP}`,
    },
    {
        name: "the enrollment asks for the CODE, which is the step that proves the factor",
        file: "src/EnableTwoFactor.tsx",
        code: "export function EnableTwoFactor() {\n  const [code, setCode] = useState(\"\");\n  return <form onSubmit={() => enableTotp({ code })}><input value={code} /></form>;\n}",
    },
    {
        name: "a settings page whose change-password form is far from the 2FA panel",
        file: "src/Settings.tsx",
        code: [
            "export function Settings() {",
            "  return (<>",
            "    <ChangePassword />",
            "    <input type=\"password\" name=\"newPassword\" />",
            ...Array.from({ length: 30 }, (_, i) => `    <Row key={${i}} />`),
            "    <button onClick={() => setupTotp()}>Enable two-factor authentication</button>",
            "  </>);",
            "}",
        ].join("\n"),
    },
    {
        name: "disabling a factor, which is the sensitive change re-auth is actually for",
        file: "src/DisableTwoFactor.tsx",
        code: "export function DisableTwoFactor() {\n  const [password, setPassword] = useState(\"\");\n  return <form onSubmit={() => disableTotp({ password })}><input type=\"password\" value={password} /></form>;\n}",
    },
    { name: "deliberate, marked in the file", file: "src/EnableTwoFactor.tsx", code: TWOFA_SETUP.replace("export function EnableTwoFactor", "// enigma:allow-2fa-password-prompt\nexport function EnableTwoFactor") },
]);

// --- fe-mutation-without-optimistic ----------------------------------------------------

/**
 * The complement of fe-server-first-mutation: a mutation whose handler writes no local state
 * and then asks the server for the answer. The evidence is the REVALIDATION, never the absence
 * of a local write - "a mutation and no local write" matched 445 sites across 1038 real
 * component files, `fetch("/api/shutdown", { method: "POST" })` among them, where waiting is
 * the only correct behaviour. With the revalidation required, the same corpus yields 3.
 */
const { mutationWithoutOptimisticUpdate } = await import("../src/guardrails");

const WAITS_FOR_THE_SERVER: Array<[string, string]> = [
    ["refetch after a save", `
async function onSave(values) {
    await fetch("/api/settings", { method: "PUT", body: JSON.stringify(values) });
    refetch();
}`],
    ["router refresh after a delete", `
async function remove(id) {
    await fetch(\`/api/rows/\${id}\`, { method: "DELETE" });
    router.refresh();
}`],
    ["swr revalidation after a create", `
async function create(row) {
    await api.post("/rows", row);
    await mutate();
}`],
    ["query invalidation after a patch", `
async function rename(id, name) {
    await fetch(\`/api/rows/\${id}\`, { method: "PATCH", body: name });
    queryClient.invalidateQueries({ queryKey: ["rows"] });
}`],
];

const LEAVES_IT_ALONE: Array<[string, string]> = [
    ["a mutation with no revalidation at all", `
async function shutdown() {
    await fetch("/api/shutdown", { method: "POST" });
}`],
    ["a handler that already writes local state (the sibling rule owns it)", `
async function remove(id) {
    await fetch(\`/api/rows/\${id}\`, { method: "DELETE" });
    setRows(rows.filter(r => r.id !== id));
    refetch();
}`],
    ["a file that acts optimistically somewhere", `
const [items, setItems] = useOptimistic(rows);
async function remove(id) {
    await fetch(\`/api/rows/\${id}\`, { method: "DELETE" });
    router.refresh();
}`],
    ["an explicitly allowed server-first handler", `
async function pay(cart) {
    // enigma:allow-server-first
    await fetch("/api/checkout", { method: "POST", body: JSON.stringify(cart) });
    router.refresh();
}`],
    ["a react-query mutate CALL, which sends rather than reloads", `
async function save(values) {
    await fetch("/api/settings", { method: "PUT" });
    mutate(values);
}`],
    ["a refetch set up above the call, belonging to someone else", `
async function save(values) {
    refetch();
    await fetch("/api/settings", { method: "PUT" });
}`],
];

test("fe-mutation-without-optimistic flags a handler that waits for the server to redraw", () => {
    for (const [name, source] of WAITS_FOR_THE_SERVER) {
        expect(mutationWithoutOptimisticUpdate(source).length, name).toBeGreaterThan(0);
    }
});

test("fe-mutation-without-optimistic leaves everything it has no evidence about alone", () => {
    for (const [name, source] of LEAVES_IT_ALONE) {
        expect(mutationWithoutOptimisticUpdate(source), name).toEqual([]);
    }
});

test("fe-mutation-without-optimistic warns rather than blocks, and points at frontend-policy", () => {
    const rule = BUILTIN_RULES.find(r => r.id === "fe-mutation-without-optimistic");

    expect(rule?.severity, "an absence-adjacent rule must not block").toBe("warn");
    expect(rule?.stage, "an edit-stage version would fire on the whole legacy backlog").toBe("diff");
    expect(rule?.skill).toBe("frontend-policy");
});

// --- perf-unbounded-fanout -------------------------------------------------------------

/**
 * The shape that takes a machine down without looking dangerous. Measured over 6296 real source
 * files: 17 findings in 16 of them, after the Object.values narrowing removed the only false
 * positive the first pass produced.
 */
const { unboundedFanout } = await import("../src/guardrails");

const FANS_OUT_UNBOUNDED: Array<[string, string]> = [
    ["a fetch per element of a response", `
const ids = await listIds();
await Promise.all(ids.map(async (id) => {
    const res = await fetch(\`/api/items/\${id}\`);
    return res.json();
}));`],
    ["a file read per glob hit", `
const files = await glob("**/*.ts");
await Promise.all(files.map((f) => readFile(f, "utf8")));`],
    ["a process per row", `
await Promise.all(rows.map((row) => spawn("convert", [row.path])));`],
    ["allSettled counts too", `
await Promise.allSettled(targets.map((t) => fetch(t.url)));`],
];

const STAYS_QUIET: Array<[string, string]> = [
    ["a literal list, bounded by construction", `
await Promise.all([fetch("/a"), fetch("/b"), fetch("/c")]);`],
    ["cheap per-item work over any number of items", `
await Promise.all(items.map(async (i) => ({ ...i, label: i.name.trim() })));`],
    ["a concurrency limiter in the file", `
const limit = pLimit(8);
await Promise.all(files.map((f) => limit(() => readFile(f))));`],
    ["an explicit concurrency option", `
await Promise.all(chunks.map((c) => upload(c, { concurrency: 4 })));`],
    ["work processed in chunks", `
for (const batch of chunk(files, 50)) {
    await Promise.all(batch.map((f) => readFile(f)));
}`],
    ["an object's own values, whose size the source declares", `
await Promise.all(Object.values(runtimeDirs).map((d) => mkdir(d, { recursive: true })));`],
];

test("perf-unbounded-fanout flags expensive work per element of an uncounted list", () => {
    for (const [name, source] of FANS_OUT_UNBOUNDED) {
        expect(unboundedFanout(source).length, name).toBeGreaterThan(0);
    }
});

test("perf-unbounded-fanout stays off every fan-out that is already bounded or cheap", () => {
    for (const [name, source] of STAYS_QUIET) {
        expect(unboundedFanout(source), name).toEqual([]);
    }
});

test("perf-unbounded-fanout warns, at the diff stage, and points at the priority hierarchy", () => {
    const rule = BUILTIN_RULES.find(r => r.id === "perf-unbounded-fanout");

    // The right cap depends on the list and the work; the file cannot say, so this makes the
    // count a decision rather than an accident and leaves the number to the author.
    expect(rule?.severity).toBe("warn");
    expect(rule?.stage, "an existing fan-out is somebody's decision; a new one is not").toBe("diff");
    expect(rule?.skill).toBe("core-engineering-policy");
});

// --- val-email-regex-hand-rolled ---------------------------------------------------
// Fixtures are real lines from the measurement corpus. The flagged shape accepts
// "user@example.com," - the reported bug - and every form carried its own copy.

matrix("val-email-regex-hand-rolled", true, [
    { name: "the common loose validator", file: "src/NewsletterForm.tsx", code: "if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {" },
    { name: "same shape, other class order", file: "src/route.ts", code: "const EMAIL_RE = /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/;" },
    { name: "letters-only TLD variant", file: "src/aliases.service.ts", code: "const EMAIL_RE = /^[a-z0-9._+-]+@[a-z0-9.-]+\\.[a-z]{2,}$/;" },
    { name: "group around the domain", file: "src/url.ts", code: "const pattern = /^[\\w-\\.]+@([\\w-]+\\.)+[\\w-]{2,4}$/;" },
    { name: "inside a zod refine", file: "src/schema.ts", code: "email: z.string().regex(/^\\S+@\\S+\\.\\S+$/)," },
]);

matrix("val-email-regex-hand-rolled", false, [
    { name: "schema library check", file: "src/schema.ts", code: "email: z.string().trim().toLowerCase().email()," },
    { name: "unanchored extraction (linkify, PII mask)", file: "src/piiSanitizer.ts", code: "regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g," },
    { name: "git URL with credentials", file: "src/triage.ts", code: "return url.replace(/^https:\\/\\/[^@/\\s]+@github\\.com\\//i, \"https://[REDACTED]@github.com/\");" },
    { name: "chat JID", file: "src/normalize-target.ts", code: "const WHATSAPP_LEGACY_USER_JID_RE = /^(\\d+)@c\\.us$/i;" },
    { name: "IRC prefix", file: "src/protocol.ts", code: "const nickHostPart = prefix.match(/^([^@]+)@(.+)$/);" },
    { name: "marked shared validator", file: "src/validators.ts", code: "export const NIP05_RE = /^[a-z0-9._-]+@[a-z0-9.-]+\\.[a-z]{2,}$/i; // enigma:allow-email-regex" },
    { name: "test file is excluded", file: "src/form.test.ts", code: "expect(/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(\"a@b.co\")).toBe(true);" },
]);

// --- fe-raw-img-over-component -----------------------------------------------------

test("fe-raw-img-over-component flags a content <img> only where the project already has an image component", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { rawImgOverComponent } = await import("../src/guardrails");
    const project = (deps: Record<string, string>, extra: Record<string, string> = {}): string => {
        const root = mkdtempSync(join(tmpdir(), "enigma-raw-img-"));
        writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", dependencies: deps, devDependencies: { next: "15.0.0" } }));
        for (const [file, body] of Object.entries(extra)) {
            mkdirSync(join(root, file, ".."), { recursive: true });
            writeFileSync(join(root, file), body);
        }
        return root;
    };
    const page = `export function Hero() {\n  return <img src={hero.url} alt="The team at the launch" />;\n}`;
    const hits = (root: string, code = page, file = "src/pages/Hero.tsx") => rawImgOverComponent(code, join(root, file));

    expect(hits(project({ "@enigmax/primitives": "1.0.0" }))[0]?.detail).toContain("@enigmax/primitives");
    expect(hits(project({ next: "15.0.0" }))[0]?.detail).toContain("next/image");
    expect(hits(project({ astro: "5.0.0" }))[0]?.detail).toContain("astro:assets");
    expect(hits(project({}, { "src/components/Image.tsx": "export function Image() {}" }))[0]?.detail).toContain("src/components/Image.tsx");
    // No component anywhere, and a framework only as a dev dependency (a library): nothing to point at.
    expect(hits(project({ react: "19.0.0" }))).toEqual([]);
    const lib = project({ "@enigmax/primitives": "1.0.0" });
    // The component's own file, decoration, the escape hatch and the answer itself stay quiet.
    expect(hits(lib, page, "src/components/image.tsx")).toEqual([]);
    expect(hits(lib, "export function Image() { return <img src={p.src} alt={p.alt} />; }")).toEqual([]);
    expect(hits(lib, `<img src={logo.src} alt="" />`)).toEqual([]);
    expect(hits(lib, `<img src="/brand/mark.svg" alt="Acme" />`)).toEqual([]);
    expect(hits(lib, `<img src={pixel} alt="x" /> {/* enigma:allow-raw-img */}`)).toEqual([]);
    expect(hits(lib, `<Image src={hero.url} alt="The team" />`)).toEqual([]);
    // Every raw <img> is reported, so a new one below a legacy one still lands on its changed line.
    expect(hits(lib, `<img src={a.url} alt="First" />\n<p>text</p>\n<img src={b.url} alt="Second" />`).map((h) => h.line)).toEqual([1, 3]);
    // Attributes on their own lines: decoration and the escape hatch are read from the whole element.
    expect(hits(lib, `<img\n  src="/brand/mark.svg"\n  alt="Acme"\n/>`)).toEqual([]);
    expect(hits(lib, `<img\n  src={hero.url}\n  alt=""\n/>`)).toEqual([]);
    expect(hits(lib, `<img\n  src={hero.url}\n  alt="Hero" // enigma:allow-raw-img\n/>`)).toEqual([]);
    expect(hits(lib, `<img\n  src={hero.url}\n  alt="The team"\n/>\n<span>logo</span>`).map((h) => h.line)).toEqual([1]);
});

// --- fe-native-title-tooltip -------------------------------------------------------

test("fe-native-title-tooltip flags a title only where nothing in the project mounts the tooltip layer", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { nativeTitleTooltip } = await import("../src/guardrails");
    const project = (files: Record<string, string> = {}): string => {
        const root = mkdtempSync(join(tmpdir(), "enigma-title-"));
        writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app" }));
        for (const [file, body] of Object.entries(files)) {
            mkdirSync(join(root, file, ".."), { recursive: true });
            writeFileSync(join(root, file), body);
        }
        return root;
    };
    const toolbar = `export function Row() {\n  return (\n    <button aria-label="Delete" title="Delete" onClick={() => remove(id)}>\n      <TrashIcon />\n    </button>\n  );\n}`;
    const hits = (root: string, code = toolbar, file = "src/Row.tsx") => nativeTitleTooltip(code, join(root, file));

    const bare = project();
    expect(hits(bare).map((h) => h.line)).toEqual([3]);
    expect(hits(bare)[0]?.detail).toContain("<button title>");
    // Every framework's spelling of the attribute.
    expect(hits(bare, `<span class="truncate" :title="user.email">{{ user.email }}</span>`, "src/Cell.vue")).toHaveLength(1);
    expect(hits(bare, "<abbr title={full}>{short}</abbr>", "src/Cell.svelte")).toHaveLength(1);
    expect(hits(bare, `<button [title]="label">x</button>`, "src/app.component.html")).toHaveLength(1);
    expect(hits(bare, `<a\n  href={url}\n  title={url}\n>{name}</a>`).map((h) => h.line)).toEqual([3]);

    // Mounted anywhere in the project - React, vanilla, or a layer of the project's own - and every title is fine.
    expect(hits(project({ "src/main.tsx": "root.render(<><Tooltips /><App /></>);" }))).toEqual([]);
    expect(hits(project({ "src/layouts/Base.astro": `<script>import { createTooltips } from "@enigmax/primitives"; createTooltips();</script>` }))).toEqual([]);
    expect(hits(project({ "src/tooltips.ts": "// enigma:tooltip-layer - tippy delegate over every [title]" }))).toEqual([]);
    // A shared package in a workspace is covered by the app beside it that mounts the layer.
    const workspace = project({ "apps/web/src/main.tsx": "root.render(<><Tooltips /><App /></>);", "packages/ui/package.json": "{}" });
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "mono", workspaces: ["apps/*", "packages/*"] }));
    expect(hits(workspace, toolbar, "packages/ui/Row.tsx")).toEqual([]);
    // A mount inside a dependency or a build does not count: it is not this project mounting it.
    expect(hits(project({ "node_modules/lib/index.js": "createTooltips();", "dist/app.js": "createTooltips();" })).length).toBe(1);

    // Not a tooltip: a component prop, a frame's name, an empty title that silences an ancestor,
    // a title outside any tag, the escape hatch, a comment, and the explicit attribute itself.
    expect(hits(bare, `<Card title="Usage" />`)).toEqual([]);
    expect(hits(bare, `<Dialog.Title title="x" />`)).toEqual([]);
    expect(hits(bare, `<iframe title="Map of the office" src={src} />`)).toEqual([]);
    expect(hits(bare, `<span title="">{label}</span>`)).toEqual([]);
    expect(hits(bare, "<p>Set the title= field in the config.</p>")).toEqual([]);
    expect(hits(bare, `<button title="Delete" /> {/* enigma:allow-native-title */}`)).toEqual([]);
    expect(hits(bare, `// <button title="Delete" />`)).toEqual([]);
    expect(hits(bare, `<button data-enigma-tooltip="Delete" />`)).toEqual([]);
    expect(hits(bare, `const meta = { title: "Home" };\ndocument.title = "Home";`)).toEqual([]);
});

// --- fe-load-more-button -----------------------------------------------------------

matrix("fe-load-more-button", true, [
    { name: "infinite query paged by a click", file: "src/Feed.tsx", code: `const { data, fetchNextPage } = useInfiniteQuery({ queryKey: ["posts"] });\nreturn <><List rows={data} /><button onClick={() => fetchNextPage()}>Load more</button></>;` },
    { name: "label behind a pending state", file: "src/Feed.tsx", code: `<Button\n  disabled={busy}\n  onClick={() => next()}\n>\n  {busy ? "Loading..." : "Show more"}\n</Button>` },
    { name: "counted label", file: "src/Feed.tsx", code: "<button onClick={next}>Show {remaining} more</button>" },
    { name: "client-side cap raised by a click", file: "src/Feed.tsx", code: "<button onClick={() => setVisible(visible + 20)}>See more</button>" },
    { name: "icon plus label", file: "src/Feed.tsx", code: "<Button onClick={next}><ChevronDown /> Load older messages</Button>" },
    { name: "translation key", file: "src/Feed.vue", code: `<button @click="next">{{ $t("common.loadMore") }}</button>` },
    { name: "Spanish label", file: "src/Feed.svelte", code: "<button on:click={next}>Cargar m\u00e1s</button>" },
    { name: "label assigned from a script", file: "src/feed.ts", code: `const b = document.createElement("button");\nb.textContent = "Load more";\nb.onclick = next;` },
]);

matrix("fe-load-more-button", false, [
    { name: "fallback beside an observer", file: "src/Feed.tsx", code: "const io = new IntersectionObserver(next);\nreturn <button onClick={next}>Load more</button>;" },
    { name: "text expander", file: "src/Bio.tsx", code: `<button aria-expanded={open} onClick={flip}>{open ? "Show less" : "Show more"}</button>` },
    { name: "text expander without aria", file: "src/Bio.tsx", code: "<button onClick={() => setExpanded(true)}>Show more</button>" },
    { name: "a link styled as a button", file: "src/Home.tsx", code: `<Button asChild><Link href="/blog">View more</Link></Button>` },
    { name: "opens more options, not more rows", file: "src/Form.tsx", code: "<button onClick={reveal}>Show more options</button>" },
    { name: "retry after a failed page", file: "src/Feed.tsx", code: "<p>Could not load more.</p><button onClick={retry}>Try again</button>" },
    { name: "marked with a reason", file: "src/Feed.tsx", code: "{/* enigma:allow-load-more - the legal footer has to stay reachable */}\n<button onClick={next}>Load more</button>" },
    { name: "pagination", file: "src/Orders.tsx", code: "<button onClick={() => fetchNextPage()}>Next</button>" },
]);

// --- fe-picker-without-server-search -----------------------------------------------

matrix("fe-picker-without-server-search", true, [
    {
        name: "every project fetched into the select primitive",
        file: "src/ProjectPicker.tsx",
        code: `export function ProjectPicker() {\n  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: listProjects });\n  return <Select options={projects ?? []} placeholder="Project" />;\n}`,
    },
    {
        name: "a project's own wrapper, options on a later line",
        file: "src/AssignUser.tsx",
        code: `export function AssignUser() {\n  const { data: users } = useGetUsersQuery();\n  return (\n    <UserSelect\n      value={value}\n      options={users}\n      onChange={setValue}\n    />\n  );\n}`,
    },
    {
        name: "native select over a fetched list, even with a limit",
        file: "src/CustomerField.tsx",
        code: `export function CustomerField() {\n  const { data: customers } = useQuery({ queryKey: ["customers"], queryFn: () => get({ limit: 100 }) });\n  return <select name="customer">{customers.map((c) => (\n    <option key={c.id} value={c.id}>{c.name}</option>\n  ))}</select>;\n}`,
    },
    {
        name: "Select.Root from a server component's findMany",
        file: "app/move/page.tsx",
        code: `export default async function Page() {\n  const folders = await prisma.folder.findMany({ where: { ownerId } });\n  return <Select.Root options={folders}><Select.Trigger /></Select.Root>;\n}`,
    },
]);

matrix("fe-picker-without-server-search", false, [
    {
        name: "remote select with load",
        file: "src/ProjectPicker.tsx",
        code: `export function ProjectPicker() {\n  const { data: recent } = useQuery({ queryKey: ["recent-projects"] });\n  return <Select options={recent} load={({ query, cursor, signal }) => searchProjects({ query, cursor, signal })} />;\n}`,
    },
    {
        name: "options from a literal",
        file: "src/Role.tsx",
        code: `const ROLES = [{ value: "admin", label: "Admin" }];\nexport function Role() {\n  const { data: me } = useQuery({ queryKey: ["me"] });\n  return <Select options={ROLES} />;\n}`,
    },
    {
        name: "options from a prop",
        file: "src/Field.tsx",
        code: `export function Field({ items }) {\n  return <Select options={items} />;\n}`,
    },
    {
        name: "capped by the product, marked",
        file: "src/Seat.tsx",
        code: `export function Seat() {\n  const { data: seats } = useQuery({ queryKey: ["seats"] });\n  // enigma:allow-unbounded-picker - a plan has at most five seats\n  return <Select options={seats} />;\n}`,
    },
    {
        name: "a table, not a picker, over a fetched list",
        file: "src/Orders.tsx",
        code: `export function Orders() {\n  const { data: orders } = useInfiniteQuery({ queryKey: ["orders"] });\n  return <DataTable options={orders} />;\n}`,
    },
]);

test("fe-unbounded-remote-list leaves a native select's options to the picker rule", () => {
    const code = `export function CustomerField() {\n  const { data: customers } = useQuery({ queryKey: ["customers"] });\n  return <select>{customers.map((c) => (\n    <option key={c.id}>{c.name}</option>\n  ))}</select>;\n}`;
    expect(flagged("fe-unbounded-remote-list", "src/CustomerField.tsx", code)).toBe(false);
    expect(flagged("fe-picker-without-server-search", "src/CustomerField.tsx", code)).toBe(true);
});

// --- fe-virtual-list-hand-rolled ---------------------------------------------------

matrix("fe-virtual-list-hand-rolled", true, [
    {
        name: "start index from scrollTop and a fixed row height",
        file: "src/BigList.tsx",
        code: `const ROW_HEIGHT = 40;\nexport function BigList({ rows }) {\n  const [scrollTop, setScrollTop] = useState(0);\n  const start = Math.floor(scrollTop / ROW_HEIGHT);\n  return <div onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>{rows.slice(start, start + 20).map((r) => <Row key={r.id} />)}</div>;\n}`,
    },
    {
        name: "element.scrollTop divided by itemHeight",
        file: "src/feed.ts",
        code: `export function first(el: HTMLElement, itemHeight: number) {\n  return Math.floor(el.scrollTop / itemHeight);\n}`,
    },
]);

matrix("fe-virtual-list-hand-rolled", false, [
    {
        name: "using the primitive",
        file: "src/Users.tsx",
        code: `import { VirtualList } from "@enigmax/primitives/react/virtual-list";\nconst pct = Math.floor(scrollTop / scrollHeight * 100);`,
    },
    {
        name: "TanStack Virtual",
        file: "src/Rows.tsx",
        code: `import { useVirtualizer } from "@tanstack/react-virtual";\nconst start = Math.floor(scrollTop / rowHeight);`,
    },
    {
        name: "scroll progress, not windowing",
        file: "src/Progress.tsx",
        code: "const progress = window.scrollY / (document.body.scrollHeight - innerHeight);",
    },
]);
