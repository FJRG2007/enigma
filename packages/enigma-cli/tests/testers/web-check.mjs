/**
 * The web testers in real browsers: scripted personas go through a small site with the commands an
 * agent uses, one per engine and at the same time, and each answer is checked. No model.
 *
 *   node tests/testers/web-check.mjs   (after `enigma testers setup`)
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";

const ENIGMA = fileURLToPath(new URL("../../bin/enigma.mjs", import.meta.url));
const SECRET = "Plum tea/42";
const work = mkdtempSync(join(tmpdir(), "enigma-web-check-"));
let fixed = false;
let failures = 0;

/** A shop whose cart count never changes until `fixed`, with a sign-in and a field with no label. */
const page = () => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Tea</title><meta name="viewport" content="width=device-width">
<h1>Tea</h1><p id="cart">Cart (0)</p><button id="add">Add Assam</button><p id="said"></p>
<input placeholder="Search"><form><label>Password <input type="password" id="pw"></label><button>Sign in</button></form><p id="who"></p>
<script>add.onclick=()=>{said.textContent="Assam is in your cart";if(${fixed})cart.textContent="Cart (1)"};
document.forms[0].onsubmit=(e)=>{e.preventDefault();who.textContent=pw.value==="${SECRET}"?"Signed in with "+pw.value:"Wrong password"}</script></html>`;
const server = createServer((_, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(page()));
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/`;

function testers(args, wanted = 0) {
    return new Promise((ok) => {
        const child = spawn(process.execPath, [ENIGMA, "testers", ...args], { cwd: work, env: { ...process.env, SHOP_PASSWORD: SECRET }, windowsHide: true });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.stderr.on("data", (d) => { out += d; });
        child.on("exit", (code) => {
            if (code !== wanted) { failures++; console.log(`FAILED: testers ${args.join(" ")}: exit ${code}, wanted ${wanted}\n${out}`); }
            ok(out);
        });
    });
}

function check(what, good) {
    console.log(`${good ? "ok" : "FAILED"}: ${what}`);
    if (!good) failures++;
}

const number = (screen, role, name) => new RegExp(`^\\[(\\d+)\\] ${role} "${name}"`, "m").exec(screen)?.[1] ?? "0";

async function persona(id) {
    const act = (...args) => testers([...args, "--as", id]);
    let screen = await testers(["start", url, "--as", id]);
    screen = await act("click", number(screen, "button", "Add Assam"), "--why", "wants tea");
    check(`${id}: the click shows`, screen.includes("Assam is in your cart"));
    await act("expect", "visible", "Assam is in your cart");
    await testers(["expect", "visible", "Cart (1)", "--as", id], 1);
    await act("bug", "visible", "Cart (1)");
    screen = await act("fill", number(screen, "(?:textbox|field)", "Password"), "--secret", "SHOP_PASSWORD");
    screen = await act("press", "Enter");
    check(`${id}: the secret is hidden where the page shows it`, screen.includes("Signed in with [secret SHOP_PASSWORD]") && !screen.includes(SECRET));
    await act("save", "buy");
    await act("stop");
}

try {
    await Promise.all(["nadia", "tom", "ines"].map(persona));
    const files = readdirSync(work, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    check("no file holds the secret", files.every((f) => !readFileSync(join(f.parentPath ?? f.path, f.name)).includes(SECRET)));
    let replay = await testers(["replay", "--url", url]);
    check("the three paths replay with the known bug", (replay.match(/^passed/gm) ?? []).length === 3 && replay.includes("known bug"));
    fixed = true;
    replay = await testers(["replay", "nadia-buy", "--url", url]);
    check("a fixed bug is said", replay.includes("bug fixed"));
    await testers(["compile", "--check"]);
    const closed = createServer();
    await new Promise((ok) => closed.listen(0, "127.0.0.1", ok));
    const nobody = `http://127.0.0.1:${closed.address().port}/`;
    await new Promise((ok) => closed.close(ok));
    const dead = await Promise.all(["nadia", "tom", "ines"].map((id) => testers(["start", nobody, "--as", id], 1)));
    check("a site that is not running is said as such in each engine", dead.every((out) => out.includes("Is the site running") && !out.includes("    at ")));
    check("the report is written", (await testers(["report"])).includes("index.html"));
} finally {
    await testers(["stop", "--all"]);
    server.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures ? `${failures} check(s) failed` : "every check passed");
process.exit(failures ? 1 : 0);
