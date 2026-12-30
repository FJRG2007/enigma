/** `enigma testers` without a browser: what a replay report says, the workflow, the briefs. The browsers are web-check.mjs. */

import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { workflow } from "../../src/testers/ci";
import { asTyped } from "../../src/testers/main";
import { afterAll, expect, test } from "bun:test";
import { findPlaywright } from "../../src/testers/web/browser";
import { bugCheck, readResults } from "../../src/testers/web/replay";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";

const work = mkdtempSync(join(tmpdir(), "enigma-testers-web-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const SOURCE = "await page.getByLabel(\"Password\").fill(param(\"SHOP_PW\"));\n  await knownBug(\"s2-visible-1\", async () => {\n    await expect(page.getByText(\"Cart (1)\")).toBeVisible();\n  });";

test("repeats of a path are one line, with the known bug's check and no typed value", () => {
    process.env.SHOP_PW = "Plum tea/42";
    const run = (status: string, extra: object = {}) => ({ projectName: "", results: [{ status, annotations: [{ type: "known bug", description: "s2-visible-1 is still there" }], ...extra }] });
    const report = { suites: [{ specs: [{ title: "t", file: "nadia-buy.spec.ts", tests: [run("passed"), run("failed", { errors: [{ message: "\u001b[31mError: got Plum tea/42\u001b[39m" }], steps: [{ title: "s3", error: {} }] })] }] }] };
    const [path] = readResults(report, () => SOURCE);
    delete process.env.SHOP_PW;
    expect(path).toMatchObject({ name: "nadia-buy", passed: 1, runs: 2 });
    expect(path!.notes[0]).toContain("Cart (1)");
    expect(path!.notes[1]).toBe("s3: Error: got [secret SHOP_PW]");
    expect(bugCheck(SOURCE, "nope")).toBe("");
});

test("the workflow is valid YAML, pins every action by commit and keeps values out of its syntax", () => {
    const text = workflow({ version: "9.9.9", url: "http://localhost:3000", start: "npm start: \"x\" # y", apk: "a b.apk", iosApp: "My.app", build: "make\nall" });
    const parsed = Bun.YAML.parse(text) as { permissions: object; jobs: Record<string, { steps: { name?: string; run?: string; with?: { script?: string; }; }[]; }>; };
    expect(Object.keys(parsed.jobs)).toEqual(["web", "android", "ios"]);
    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(parsed.jobs.web!.steps.find((s) => s.name === "Start the site")!.run).toBe("npm start: \"x\" # y > site.log 2>&1 &");
    expect(parsed.jobs.android!.steps.find((s) => s.with?.script)!.with!.script).toContain("--app 'a b.apk'");
    for (const [, action] of text.matchAll(/uses: (\S+)/g)) expect(action).toMatch(/@[0-9a-f]{40}$/);
});

const MAIN = join(import.meta.dir, "..", "..", "src", "testers", "main.ts");
const testers = (...args: string[]) => {
    const done = spawnSync("node", ["--import", import.meta.resolve("tsx"), MAIN, ...args], { cwd: work, encoding: "utf8", windowsHide: true });
    return { code: done.status, out: `${done.stdout}${done.stderr}` };
};

test("a brief fills in the persona, the target and the mode", () => {
    writeFileSync(join(work, "bug.md"), "the cart");
    const { code, out } = testers("brief", "nadia", "--site", "http://localhost:3000", "--ask", "the {{ID}} cart", "--mode", "reproduce", "--bug", "bug.md");
    expect(out).toContain("the {{ID}} cart");
    expect(code).toBe(0);
    expect(out).toContain("--as nadia");
    expect(out).toContain("Reproduced: yes");
    expect(out.replace("the {{ID}} cart", "")).not.toContain("{{");
    expect(testers("brief", "nobody", "--app", "com.a.b").code).not.toBe(0);
}, 60_000);

test("a path that Git Bash rewrote is read as it was typed", () => {
    const env = { MSYSTEM: "MINGW64", EXEPATH: "C:\\Program Files\\Git\\bin" };
    expect(asTyped("C:/Program Files/Git/cart?a=1", env)).toBe("/cart?a=1");
    expect(asTyped("C:/work/app.apk", env)).toBe("C:/work/app.apk");
    expect(asTyped("C:/Program Files/Git/cart", {})).toBe("C:/Program Files/Git/cart");
});

test("the Playwright that setup installed wins over the project's own, whose browsers may be missing", () => {
    const home = join(work, "home");
    mkdirSync(join(home, "node_modules", "playwright"), { recursive: true });
    writeFileSync(join(home, "package.json"), "{}");
    writeFileSync(join(home, "node_modules", "playwright", "index.js"), "");
    // This repository has a Playwright of its own, and the tests run inside it.
    expect(realpathSync(findPlaywright(home))).toBe(realpathSync(join(home, "node_modules", "playwright", "index.js")));
    expect(findPlaywright(join(work, "none"))).not.toContain(work);
});
