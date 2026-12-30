#!/usr/bin/env node
/**
 * enigma launcher. This is the ONLY thing that runs under the user's Node: it locates
 * the Bun-compiled binary for this platform and execs it. The binary embeds the Bun
 * runtime plus the OpenTUI native core, so the rich TUI (with mouse) works on any npm
 * install without the user having Bun.
 *
 * Distribution (opencode-style mechanism, single npm package): the binary is NOT an
 * npm dependency. It is downloaded from the matching GitHub Release by the postinstall
 * hook, or lazily here on first run if install scripts were skipped, and verified
 * against bin/checksums.json (shipped in the tarball, covered by npm provenance).
 *
 * The app's assets (skills/memory) and the commit guard ship as REAL files in this
 * package, not inside the binary. The binary reads them from disk via the env vars set
 * here, since its own __dirname lives in Bun's virtual filesystem.
 */

import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { downloadBinary, installedBinary } from "./download.mjs";
import { ARCH, PLATFORM, packageVersion, pkgRoot, standaloneBinPath } from "./platform.mjs";

/**
 * Fast path: an agent status bar (e.g. Claude Code's statusLine) calls `enigma
 * statusline` on every refresh. Handle it here in the lightweight Node launcher so
 * it never resolves or spawns the Bun binary. The renderer is imported lazily, so
 * every other command pays nothing for it.
 */
if (process.argv[2] === "statusline") {
    try {
        const { printStatusline } = await import("./statusline.mjs");
        // Awaited: the renderer reads the piped session asynchronously and resolves
        // once its own write has drained. Exiting before that truncates the bar.
        await printStatusline();
    } catch { /* a status bar must never error */ }
    process.exit(0);
}

/**
 * Fast path: the post-edit hook, which is the most-invoked command there is.
 *
 * It fires on every Edit/Write in every session, and spawning the ~99 MB binary for it costs a
 * Bun start on top of this Node one - measured on Windows 11 with Defender real-time on at
 * 109-1658 ms for the binary alone, against 112-874 ms for `node -e 0`. Every step the hook runs
 * (auto-lint, trim, guardrails, the graph's blast radius) is Node-compatible and bundled into
 * `dist/post-edit.js`, so it is answered HERE and the binary is never started. A turn with five
 * edits stops paying five Bun starts for work whose own runtime is milliseconds.
 *
 * Bundle missing (an install from before it shipped) -> fall through untouched, stdin included,
 * and let the binary answer as it always did.
 */
const postEditBundle = join(pkgRoot, "dist", "post-edit.js");
if (process.argv[2] === "__post-edit-hook" && existsSync(postEditBundle)) {
    // Read SYNCHRONOUSLY, before any await: an await lets Node drain the pipe and the hook then
    // sees an empty payload - the same lesson cli.ts records for this command.
    let payload = "";
    try { payload = readFileSync(0, "utf8"); } catch { /* no stdin; the steps below no-op on it */ }
    try {
        const { runPostEditHook } = await import(pathToFileURL(postEditBundle).href);
        // 2 is the channel Claude Code feeds back to the model. Losing it turns a gate into a
        // silent no-op, so it is the one thing here that is never swallowed.
        process.exit(await runPostEditHook(payload));
    } catch (error) {
        // Said out loud rather than exiting 0 quietly: a post-edit hook that stops running looks
        // exactly like a clean edit, and that is the failure nobody notices.
        process.stderr.write(`enigma: the post-edit hook could not run: ${error.message}\n`);
        process.exit(0);
    }
}

/**
 * Fast path: the code graph's session hooks, for the same reason as the one above and with more
 * at stake.
 *
 * `UserPromptSubmit` runs BEFORE the message reaches the model and blocks it, so whatever this
 * costs is time the user spends staring at their own prompt - on every single turn, whether the
 * hook finds anything to say or not. Spawning the binary for it measured ~21 s here (Windows 11,
 * Defender real-time on, a ~96 MB unsigned executable rescanned on each launch) against a 25 s
 * host budget, so it alternated between a twenty-second stall and a timeout whose output was
 * discarded - the worst of both. The hook's own work is milliseconds.
 *
 * Every path in it is already Node-compatible: `dist/post-edit.js` has been calling
 * `runCodeGraphHook` under Node since the post-edit hook was merged into one process. So it is
 * answered HERE and the binary is never started.
 *
 * Bundle missing (an install from before it shipped) -> fall through untouched, stdin included,
 * and let the binary answer as it always did.
 */
const codeGraphBundle = join(pkgRoot, "dist", "codegraph-hook.js");
if (process.argv[2] === "__codegraph-hook" && existsSync(codeGraphBundle)) {
    // Read SYNCHRONOUSLY, before any await: an await lets Node drain the pipe and the hook then
    // sees an empty payload - the same lesson cli.ts records for this command.
    let payload = "";
    try { payload = readFileSync(0, "utf8"); } catch { /* no stdin; the hook no-ops on it */ }
    try {
        const { runCodeGraphHook } = await import(pathToFileURL(codeGraphBundle).href);
        process.exit(await runCodeGraphHook(process.argv[3] ?? "", payload));
    } catch {
        // Silent, unlike post-edit: this hook has nothing to enforce. It rides along inside
        // somebody's turn, and a session must never be interrupted by the thing decorating it.
        process.exit(0);
    }
}

/**
 * Fast path: the CI notifier's hook and its poller, for the same reason as the two above.
 *
 * The hook fires after EVERY Bash call and used to start the binary each time: a no-op run
 * measured 16-22 s here against its 20 s budget, so it was killed before it could arm a single
 * watch. Both halves are Node-compatible - the hook reads a JSON file and runs git, the poller
 * runs `gh` - and the poller lives up to half an hour, which is no reason to keep a ~99 MB
 * binary resident for it.
 *
 * Bundle missing -> fall through untouched and let the binary answer as it always did.
 */
/**
 * Fast path: the convention-checks runner, which the post-edit hook spawns detached after an
 * edit. Pure Node work (git, files, one HTTPS call per changed file), so the binary is never
 * started for it. Bundle missing -> fall through and let the binary answer.
 */
/**
 * `enigma testers`: persona testers for websites and phone apps. Playwright launches browsers from
 * Node and not from inside the binary, so this one is answered here for correctness, not speed.
 *
 * Bundle missing -> fall through and let the binary say so.
 */
const testersBundle = join(pkgRoot, "dist", "testers.js");
if (process.argv[2] === "testers" && existsSync(testersBundle)) {
    const { runTesters } = await import(pathToFileURL(testersBundle).href);
    await runTesters(process.argv.slice(3));
    process.exit(process.exitCode ?? 0);
}

const checksRunBundle = join(pkgRoot, "dist", "checks-run.js");
if (process.argv[2] === "__checks-run" && existsSync(checksRunBundle)) {
    try {
        const { runChecks } = await import(pathToFileURL(checksRunBundle).href);
        process.exit(await runChecks(process.argv[3] || ""));
    } catch {
        // Silent: a background runner has no one to report to; the turn end fails open.
        process.exit(0);
    }
}

const ciWatchBundle = join(pkgRoot, "dist", "ci-watch.js");
if ((process.argv[2] === "__ci-hook" || process.argv[2] === "__ci-watch") && existsSync(ciWatchBundle)) {
    const hook = process.argv[2] === "__ci-hook";
    // Read SYNCHRONOUSLY, before any await, as above.
    let payload = "";
    if (hook) { try { payload = readFileSync(0, "utf8"); } catch { /* no stdin; the hook no-ops on it */ } }
    try {
        const ci = await import(pathToFileURL(ciWatchBundle).href);
        // Exit 2 is how the hook hands a failed build to the model; it is never swallowed.
        process.exit(hook ? ci.runCiWatchHook(payload, process.argv[3] || "PostToolUse") : await ci.runCiWatchPoll(process.argv[3] || "", process.argv[4] || ""));
    } catch {
        // Silent: a notifier must never interrupt the session it rides in.
        process.exit(0);
    }
}

/**
 * Fast path: the browser guard, for the same reason as the hooks above. Claude Code filters it
 * with `if` patterns, but Kimi, Codex and OpenCode run it before every shell command, so a Bun
 * start there is seconds of delay on each one. The guard is pure string work over the payload.
 *
 * Bundle missing -> fall through untouched and let the binary answer as it always did.
 */
const browserGuardBundle = join(pkgRoot, "dist", "browser-guard.js");
// A command naming `push` that the browser guard let through still owes the push guard, which
// needs git and the binary: its payload is handed to `enigma __push-guard` below instead of exiting.
let pushGuardPayload = null;
if (process.argv[2] === "__browser-guard" && existsSync(browserGuardBundle)) {
    // Read SYNCHRONOUSLY, before any await, as above.
    let payload = "";
    try { payload = readFileSync(0, "utf8"); } catch { /* no stdin; the guard lets the call through */ }
    try {
        const { namesPush, runBrowserGuardHook } = await import(pathToFileURL(browserGuardBundle).href);
        // Exit 2 is the refusal; it is never swallowed.
        const code = runBrowserGuardHook(payload);
        if (code !== 0 || !namesPush(payload)) process.exit(code);
        pushGuardPayload = payload;
    } catch (error) {
        // Said out loud: a guard that stops running looks exactly like a command that was allowed.
        process.stderr.write(`enigma: the browser guard could not run: ${error.message}\n`);
        process.exit(0);
    }
}

/** Resolve the binary, downloading it on first run if the postinstall was skipped. */
async function resolveBinary() {
    if (process.env.ENIGMA_BIN_PATH && existsSync(process.env.ENIGMA_BIN_PATH)) return process.env.ENIGMA_BIN_PATH;
    const standalone = standaloneBinPath();
    if (standalone) return standalone;
    const existing = installedBinary();
    if (existing) return existing;
    // An update replaces checksums.json and package.json one right after the other. A launch between
    // the two sees a version that does not match its checksum, so look again before downloading.
    await new Promise((done) => setTimeout(done, 300));
    const settled = installedBinary();
    if (settled) return settled;
    // Lazy path (e.g. `npm i --ignore-scripts`): fetch + verify before first use.
    return downloadBinary({ log: (message) => process.stderr.write(`enigma: ${message}\n`) });
};

let binary;
try {
    binary = await resolveBinary();
} catch (error) {
    const platform = PLATFORM && ARCH ? `${PLATFORM}-${ARCH}` : `${os.platform()}-${os.arch()}`;
    const help = "Check your network/proxy, or set ENIGMA_BIN_PATH to a compatible binary.";
    process.stderr.write(`Could not obtain the enigma binary for ${platform}: ${error.message}\n${help}\n`);
    process.exit(1);
}

// Tell the binary where the on-disk assets, guard, and version live (its own
// __dirname points into Bun's virtual fs and cannot see these). Always set them
// from THIS launcher's package root: shells or tools spawned by an older enigma
// (e.g. `enigma claude`) inherit the old values, and honoring them would make a
// nested `enigma` report a stale version (and stale paths) after an update.
const env = { ...process.env };
env.ENIGMA_ASSETS_DIR = join(pkgRoot, "assets");
env.ENIGMA_GUARD_PATH = join(pkgRoot, "dist", "guard.js");
env.ENIGMA_GUARDRAILS_PATH = join(pkgRoot, "dist", "guardrails.js");
env.ENIGMA_TRIM_PATH = join(pkgRoot, "dist", "trim.js");
try {
    env.ENIGMA_VERSION = packageVersion();
} catch { /* version is best-effort */ }

/**
 * Whether spawning the binary could allocate a console window of its own.
 *
 * The launcher is reached two ways. From a terminal it HAS a console, `stdio: "inherit"`
 * hands it to the binary, and nothing new appears - and the binary must keep that console,
 * because the TUI reads raw keys and mouse from it. From a hook, an MCP client, or any
 * other windowless parent there is no console to inherit, and Windows then allocates a
 * fresh one for a console-subsystem executable: a terminal that flashes on screen at the
 * end of every turn, on every MCP call, on every command a tool runs in the background.
 * `windowsHide` sets CREATE_NO_WINDOW, which suppresses exactly that allocation and
 * nothing else - the inherited handles are still written to either way.
 *
 * Hence the condition rather than a constant: a TTY on any of the three streams proves a
 * console is already there to inherit, and a hook has all three piped.
 */
const windowless = !process.stdin.isTTY && !process.stdout.isTTY && !process.stderr.isTTY;

const child = pushGuardPayload === null
    ? spawn(binary, process.argv.slice(2), { stdio: "inherit", env, windowsHide: windowless })
    : spawn(binary, ["__push-guard"], { stdio: ["pipe", "inherit", "inherit"], env, windowsHide: windowless });
if (pushGuardPayload !== null) child.stdin.end(pushGuardPayload);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => { try { child.kill(signal); } catch { /* already gone */ } });
}
child.on("error", (err) => {
    process.stderr.write(`Failed to launch enigma binary: ${err.message}\n`);
    process.exit(1);
});
child.on("exit", (code) => {
    // Do NOT re-raise the child's exit signal on this process: re-raising SIGHUP/SIGTERM
    // can hang up (close) the controlling terminal. A signal exit from the interactive
    // binary - e.g. quitting the TUI - is treated as a clean exit.
    process.exit(code ?? 0);
});
