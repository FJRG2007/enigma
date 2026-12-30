/**
 * The app testers on a real emulator or simulator: a scripted persona goes through the fixture app
 * with the commands an agent uses, and each answer is checked. No model.
 *
 *   node tests/testers/device-check.mjs android|ios <app.apk | App.app>
 */

import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const [platform, build] = process.argv.slice(2);
const app = resolve(build);
const ENIGMA = fileURLToPath(new URL("../../bin/enigma.mjs", import.meta.url));
const ID = "com.example.testertasks";
const persona = platform === "ios" ? "yuki" : "grace";
const SECRET = "Plum-tea-42";
let failures = 0;

function testers(args, wanted = 0) {
    const done = spawnSync(process.execPath, [ENIGMA, "testers", "app", ...args], { encoding: "utf8", env: { ...process.env, APP_PASSWORD: SECRET }, timeout: 900_000, windowsHide: true });
    const out = `${done.stdout}${done.stderr}`;
    console.log(`$ app ${args.join(" ")}  (exit ${done.status})\n${out.trim().replace(/^/gm, "    ")}`);
    if (done.status !== wanted) { failures++; console.log(`FAILED: exit ${done.status}, wanted ${wanted}`); }
    return out;
}

function check(what, good) {
    console.log(`${good ? "ok" : "FAILED"}: ${what}`);
    if (!good) failures++;
}

/** The number of the element of a kind with this name on the last screen. */
function number(screen, kind, name) {
    const found = screen.split("\n").map((l) => /^\[(\d+)\] (\w+) "([^"]*)"/.exec(l)).find((m) => m && m[2] === kind && m[3] === name);
    if (!found) { failures++; console.log(`FAILED: no ${kind} "${name}" on the screen`); }
    return found?.[1] ?? "1";
}

const act = (...args) => testers([...args, "--as", persona]);

testers(["devices"]);
let screen = testers(["start", app, "--as", persona]);
check("the welcome screen is listed", screen.includes("Welcome"));
screen = act("tap", number(screen, "button", "Continue"), "--why", "skips the form");
check("the form answers with its error", screen.includes("Error: name and password required"));
act("expect", "visible", "Error: name and password required");
testers(["expect", "visible", "Not there", "--as", persona], 1);
screen = act("fill", number(screen, "field", "Name"), "Ana Maria");
screen = act("fill", number(screen, "field", "Password"), "--secret", "APP_PASSWORD");
check("the secret does not show", !screen.includes(SECRET));
screen = act("hide-keyboard");
screen = act("tap", number(screen, "button", "Continue"));
check("the tasks open", screen.includes("Hello Ana Maria"));
act("expect", "visible", "Hello Ana Maria");
screen = act("fill", number(screen, "field", "New task"), "Buy tea");
screen = act("hide-keyboard");
screen = act("tap", number(screen, "button", "Add"));
check("the task is added", screen.includes("Task: Buy tea"));
act("bug", "visible", "1 task");
testers(["bug", "visible", "Task: Buy tea", "--as", persona], 1);
if (platform === "android") check("the control with no name and the small one are flagged", /control\(s\) with no name/.test(screen) && /under 48 dp/.test(screen));
screen = act("save", "first-task");
check("the app is fresh again", screen.includes("Welcome"));
const trace = readFileSync(join("enigma-testers", "app", "traces", `${persona}-first-task.trace.json`), "utf8");
check("the trace names the secret and never holds it", trace.includes("APP_PASSWORD") && !trace.includes(SECRET));
act("swipe", "down");
testers(["stop", "--as", persona]);

let replay = testers(["replay", `${persona}-first-task`, "--times", "2"]);
check("the path replays twice and the known bug is said", /passed .*2 of 2/.test(replay) && replay.includes("known bug"));
const file = join("enigma-testers", "app", "traces", `${persona}-first-task.trace.json`);
writeFileSync(file, trace.replace("Task: Buy tea", "Task: Buy tea").replace("Hello Ana Maria", "Hello Nobody"));
replay = testers(["replay", `${persona}-first-task`], 1);
check("a path that no longer holds fails", replay.includes("Hello Nobody") && !replay.includes(SECRET));
writeFileSync(file, trace);

const map = testers(["map", ID, "--platform", platform, "--taps", "30", "--minutes", "10"]);
const report = readFileSync(join("enigma-testers", "app", "maps", `${ID}.md`), "utf8");
console.log(report);
check("the robot passes the form and finds the settings", /\d+ screens/.test(map) && report.includes("Settings"));
check("the robot finds the crash of Export", /crashed/.test(report));
check("the robot never deletes", !report.includes("the robot must never tap this"));
check("the robot saved paths", readdirSync(join("enigma-testers", "app", "traces")).some((f) => f.startsWith("map-")));
testers(["report"]);
check("the report is written", existsSync(join("enigma-testers", "app", "report", "index.html")));

console.log(failures ? `${failures} check(s) failed` : "every check passed");
process.exit(failures ? 1 : 0);
