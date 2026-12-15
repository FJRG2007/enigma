/**
 * Daemon lifecycle commands (start/stop/restart/status/run) plus the hidden
 * `__gate-notify` push handler the post-receive hook invokes. Faithful port of
 * upstream's `internal/cli/daemon_cmd.go`, together with the slice of the
 * `internal/daemon` control surface those commands need (Start/Stop/IsRunning/
 * EnsureDaemon/ReadPID).
 *
 * Managed-service plumbing (launchd/systemd/schtasks) is a separate phase, so
 * the control functions implement only Go's detached-daemon fallback path. That
 * matches Go behavior when the service manager is bypassed: `installManaged
 * Service` reports unmanaged, `Start` re-execs a detached daemon, and `Stop`
 * shuts it down over IPC with a PID-kill fallback.
 *
 * Daemon spawn (decision): Go re-execs the bare binary with `NM_DAEMON=1`; the
 * enigma equivalent re-execs `process.execPath` with `ENIGMA_GATE_DAEMON=1`
 * (and `ENIGMA_GATE_HOME`), the rebrand of that marker. The CLI entrypoint
 * detects the marker and calls `daemon.run()`, exactly as Go's `main` detects
 * `NM_DAEMON`. The spawn is injectable so the wiring layer (or tests) can supply
 * a precise re-exec without touching this module.
 */

import * as gateDb from "../db";
import { allSteps } from "../types";
import { basename } from "node:path";
import type { Paths } from "../paths";
import { Client } from "../ipc/client";
import { captureAccountEnv } from "../account-env";
import type { StepName } from "../types";
import { spawn } from "node:child_process";
import { withoutSessionProxy } from "@/proxy";
import { out, sDim, sGreen, openDb, errMessage } from "./common";
import { openSync, closeSync, unlinkSync } from "node:fs";
import { processRunning, daemonLockHolder, readDaemonPIDFile } from "../daemon/recover";

/** Spawns a detached daemon for `paths`; returns its PID (0 when unknown). */
export type SpawnDaemon = (paths: Paths) => number | undefined;

/**
 * Default detached-daemon wait timeout.
 *
 * This is a CEILING on a poll loop, not a delay: a daemon that answers in 300 ms is waited on
 * for 300 ms, so the only thing a bigger number costs is how long a genuinely stuck start takes
 * to give up. The old Windows value of 15 s was smaller than the cold start it had to cover -
 * an antivirus rescanning the ~96 MB binary on every launch measured 3.5-11.8 s for `--version`
 * alone, before the daemon opens its database and binds - so `enigma gate axi run` failed on
 * `start daemon` and every gate run on that machine was blocked. The loop also gives up early
 * now when the child is gone, which is what keeps the larger ceiling from being felt.
 */
const DEFAULT_START_TIMEOUT_MS = process.platform === "win32" ? 180_000 : 30_000;
/** Default poll cadence while waiting for the daemon to answer health checks. */
const DEFAULT_START_POLL_MS = 100;

// --- Daemon control surface (detached path of internal/daemon) ----------------

/** Sleeps for `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Reads a positive-ms override from env, falling back to `fallbackMs`. */
function durationFromEnv(name: string, fallbackMs: number): number {
    const value = process.env[name];
    if (!value) return fallbackMs;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallbackMs;
}

/**
 * How long to wait for the daemon to answer. The supported override comes first; the `_TEST_`
 * name stays because the suite sets it, but a user whose machine is slower than any default
 * can reasonably assume needs a knob that is not named after the test suite.
 */
function startTimeout(): number {
    const supported = durationFromEnv("ENIGMA_GATE_DAEMON_START_TIMEOUT", 0);
    if (supported > 0) return supported;
    return durationFromEnv("ENIGMA_GATE_TEST_DAEMON_START_TIMEOUT", DEFAULT_START_TIMEOUT_MS);
}

function startPollInterval(): number {
    return durationFromEnv("ENIGMA_GATE_TEST_DAEMON_START_POLL_INTERVAL", DEFAULT_START_POLL_MS);
}

/** Force-terminates a process (SIGKILL on POSIX, TerminateProcess on Windows). */
function killPid(pid: number): void {
    process.kill(pid, "SIGKILL");
}

/** Best-effort removal of the daemon socket and PID file. */
function cleanupDaemonArtifacts(paths: Paths): void {
    for (const path of [paths.socket(), paths.pidFile()]) {
        try {
            unlinkSync(path);
        } catch {
            // best-effort
        }
    }
}

/**
 * Reports whether the daemon answers a health check on its IPC socket. A dial
 * or call failure is reported as "not running" (Go's callers ignore the error).
 */
export async function isDaemonRunning(paths: Paths): Promise<boolean> {
    let client: Client;
    try {
        client = await Client.dial(paths.socket());
    } catch {
        return false;
    }
    try {
        return (await client.health()) === "ok";
    } catch {
        return false;
    } finally {
        client.close();
    }
}

/** Reads the daemon PID from the PID file (throws ENOENT-coded when absent). */
export function readDaemonPid(paths: Paths): number {
    return readDaemonPIDFile(paths.pidFile()).pid;
}

/** Re-execs a detached daemon process; returns its PID (0 when unknown). */
function spawnDetachedDaemon(paths: Paths): number {
    const logFd = openSync(paths.daemonLog(), "a", 0o644);
    try {
        const child = spawn(process.execPath, gateDaemonArgv(), {
            detached: true,
            windowsHide: true,
            stdio: ["ignore", logFd, logFd],
            env: { ...withoutSessionProxy(process.env), ENIGMA_GATE_HOME: paths.root(), ENIGMA_GATE_DAEMON: "1" }
        });
        child.unref();
        return child.pid ?? 0;
    } finally {
        closeSync(logFd);
    }
}

/**
 * Argv for the detached re-exec. The compiled binary needs no subcommand (the
 * entrypoint detects ENIGMA_GATE_DAEMON=1); a node/bun dev runtime re-runs the
 * current script so the same entrypoint is reached.
 */
function gateDaemonArgv(): string[] {
    const base = basename(process.execPath).toLowerCase();
    if (base.startsWith("node") || base.startsWith("bun")) {
        return process.argv.slice(1, 2);
    }
    return [];
}

/** Whether a live daemon other than `pid` holds the daemon lock. */
function lockHeldByOther(paths: Paths, pid: number): boolean {
    return daemonLockHolder(paths.daemonLock(), pid) > 0;
}

/**
 * Waits for the daemon to answer health checks. On timeout, kills the spawned
 * child (when its PID is known) so it cannot race later rollback work.
 */
async function waitForDaemonStart(paths: Paths, pid?: number): Promise<void> {
    const timeout = startTimeout();
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await isDaemonRunning(paths)) return;
        // A child that has already exited is never going to answer. Saying so immediately, with
        // the log that holds the reason, beats spending the rest of the window on a dead process
        // and then blaming the clock for it - which is what the timeout message used to do.
        // Unless it left because another daemon holds the lock and is still recovering: that one
        // is the daemon to wait for.
        if (pid !== undefined && pid > 0 && processRunning(pid) === false && !lockHeldByOther(paths, pid)) {
            throw new Error(`the gate daemon exited while starting up. Its log says why: ${paths.daemonLog()}`);
        }
        await sleep(startPollInterval());
    }
    if (pid !== undefined && pid > 0 && processRunning(pid) !== false) {
        try {
            killPid(pid);
        } catch {
            // best-effort cleanup of an unresponsive child
        }
    }
    throw new Error(`the gate daemon was still starting after ${timeout}ms, so it was stopped. On Windows an antivirus that rescans the binary on every launch is the usual cause; raise ENIGMA_GATE_DAEMON_START_TIMEOUT (ms) if this machine simply needs longer. Log: ${paths.daemonLog()}`);
}

/**
 * Starts the daemon. Errors when one is already running (matching Go's
 * service-bypassed Start); otherwise clears stale artifacts, spawns a detached
 * daemon, and waits for it to become responsive.
 */
export async function startDaemon(paths: Paths, spawnFn: SpawnDaemon = spawnDetachedDaemon): Promise<void> {
    paths.ensureDirs();
    if (await isDaemonRunning(paths)) {
        throw new Error("daemon already running");
    }
    if (lockHeldByOther(paths, 0)) {
        await waitForDaemonStart(paths);
        return;
    }
    cleanupDaemonArtifacts(paths);
    const pid = spawnFn(paths);
    await waitForDaemonStart(paths, pid);
}

/**
 * Raised when the running daemon predates per-run accounts and cannot be replaced
 * because it still owns active runs. Using it would run agents under whichever
 * account started it, so callers must stop rather than fall back to it.
 */
export class OutdatedDaemonError extends Error {
    constructor(runIDs: string[]) {
        super(`the running gate daemon predates per-run accounts, so its agents would use whichever account started it; it still has ${runIDs.length} active run(s) (${runIDs.join(", ")}). Run "enigma gate daemon restart" once they finish.`);
        this.name = "OutdatedDaemonError";
    }
}

/**
 * The running daemon's health, or null when it does not answer. One call decides both whether
 * it runs and whether it applies each run's account snapshot: asking twice let a busy daemon
 * answer the first and time out on the second, and the timeout read as "predates per-run
 * accounts", refusing every new run of a current daemon.
 */
async function daemonHealth(paths: Paths): Promise<{ status: string; accountEnv: boolean; } | null> {
    let client: Client;
    try {
        client = await Client.dial(paths.socket());
    } catch {
        return null;
    }
    try {
        const health = await client.healthInfo();
        return health.status === "ok" ? health : null;
    } catch {
        return null;
    } finally {
        client.close();
    }
}

/**
 * Starts the daemon when it is not already running, and replaces one that predates
 * per-run accounts (an upgrade leaves the old binary's daemon serving). Replacing
 * cancels whatever it is running, so a daemon with active runs is refused instead.
 */
export async function ensureDaemon(paths: Paths, spawnFn: SpawnDaemon = spawnDetachedDaemon): Promise<void> {
    const health = await daemonHealth(paths);
    if (health === null) {
        await startDaemon(paths, spawnFn);
        return;
    }
    if (health.accountEnv) return;
    const d = openDb(paths);
    let active: gateDb.Run[];
    try {
        active = gateDb.getActiveRuns(d);
    } finally {
        d.close();
    }
    if (active.length > 0) throw new OutdatedDaemonError(active.map(run => run.id));
    await stopDaemon(paths);
    await startDaemon(paths, spawnFn);
}

/**
 * Stops the daemon over IPC and waits for it to exit, falling back to a PID
 * kill when the socket cannot be dialed.
 */
export async function stopDaemon(paths: Paths): Promise<void> {
    let client: Client;
    try {
        client = await Client.dial(paths.socket());
    } catch {
        await stopDaemonByPid(paths);
        return;
    }
    try {
        await client.shutdown();
    } catch (err) {
        throw new Error(`shutdown request: ${errMessage(err)}`);
    } finally {
        client.close();
    }
    await waitForDaemonStop(paths);
}

/** Polls until the daemon stops, killing it by PID as a last resort. */
async function waitForDaemonStop(paths: Paths): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        if (!(await isDaemonRunning(paths))) {
            cleanupDaemonArtifacts(paths);
            return;
        }
        await sleep(100);
    }
    let pid: number;
    try {
        pid = readDaemonPid(paths);
    } catch {
        throw new Error("daemon did not stop within timeout");
    }
    await killAndConfirm(paths, pid);
}

/** Stops the daemon by killing the PID recorded in the PID file. */
async function stopDaemonByPid(paths: Paths): Promise<void> {
    let pid: number;
    try {
        pid = readDaemonPid(paths);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            cleanupDaemonArtifacts(paths);
            return;
        }
        throw err;
    }
    if (pid <= 0) {
        throw new Error(`invalid daemon pid ${pid}`);
    }
    if (processRunning(pid) === false) {
        cleanupDaemonArtifacts(paths);
        return;
    }
    await killAndConfirm(paths, pid);
}

/** Kills `pid` and waits up to 2s for it to exit, then clears artifacts. */
async function killAndConfirm(paths: Paths, pid: number): Promise<void> {
    try {
        killPid(pid);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
            throw new Error(`kill daemon pid ${pid}: ${errMessage(err)}`);
        }
    }
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
        if (processRunning(pid) === false) {
            cleanupDaemonArtifacts(paths);
            return;
        }
        await sleep(100);
    }
    throw new Error(`daemon pid ${pid} still running after kill`);
}

// --- Push-option parsing (verbatim from daemon_cmd.go) ------------------------

// enigma: these duplicate steps.ts's SKIP_PUSH_PREFIX/INTENT_PUSH_PREFIX (parallel
// ports). Kept in sync by value here; the final review pass folds both onto the
// steps.ts constants as the single source.
/** Carries an agent-supplied intent through a push, base64-encoded for transport. */
const INTENT_PUSH_OPTION_PREFIX = "enigma.intent=";
/** Prefix carrying the comma-separated list of pipeline steps to skip. */
const SKIP_PUSH_OPTION_PREFIX = "enigma.skip=";

/** Reports whether `step` is a known pipeline step. */
function validStep(step: StepName): boolean {
    return allSteps().includes(step);
}

/** Removes duplicate steps, preserving first-seen order. */
export function dedupeSteps(steps: StepName[]): StepName[] {
    const seen = new Set<StepName>();
    const out: StepName[] = [];
    for (const step of steps) {
        if (seen.has(step)) continue;
        seen.add(step);
        out.push(step);
    }
    return out;
}

/** Parses a comma-separated skip-steps value, rejecting unknown step names. */
export function parseSkipSteps(value: string): StepName[] {
    if (value.trim() === "") return [];
    const steps: StepName[] = [];
    for (const part of value.split(",")) {
        const step = part.trim() as StepName;
        if (!validStep(step)) {
            throw new Error(`unknown step "${step}"`);
        }
        steps.push(step);
    }
    return dedupeSteps(steps);
}

/** Collects skip steps from all `enigma.skip=` push options. */
export function parseSkipPushOptions(options: string[]): StepName[] {
    const steps: StepName[] = [];
    for (const option of options) {
        if (!option.startsWith(SKIP_PUSH_OPTION_PREFIX)) continue;
        steps.push(...parseSkipSteps(option.slice(SKIP_PUSH_OPTION_PREFIX.length)));
    }
    return dedupeSteps(steps);
}

/** Encodes skip steps as a push option, or null when there is nothing to skip. */
export function formatSkipPushOptions(steps: StepName[]): string[] {
    if (steps.length === 0) return [];
    return [SKIP_PUSH_OPTION_PREFIX + dedupeSteps(steps).join(",")];
}

/** Encodes intent as a single push option, or "" when there is no intent. */
export function formatIntentPushOption(intent: string): string {
    if (intent.trim() === "") return "";
    return INTENT_PUSH_OPTION_PREFIX + Buffer.from(intent, "utf8").toString("base64");
}

/** Reports whether `value` is a well-formed standard base64 string. */
function isStdBase64(value: string): boolean {
    return /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0;
}

/** Extracts and decodes the last `enigma.intent=` push option, if any. */
export function parseIntentPushOptions(options: string[]): string {
    let intent = "";
    for (const option of options) {
        if (!option.startsWith(INTENT_PUSH_OPTION_PREFIX)) continue;
        const encoded = option.slice(INTENT_PUSH_OPTION_PREFIX.length);
        if (!isStdBase64(encoded)) {
            throw new Error("decode intent push option: invalid base64");
        }
        intent = Buffer.from(encoded, "base64").toString("utf8");
    }
    return intent;
}

// --- notify-push (`__gate-notify`) --------------------------------------------

interface NotifyArgs {
    gate: string;
    ref: string;
    old: string;
    new: string;
    pushOptions: string[];
}

/** Parses the `__gate-notify` flag argv (supports `--flag value` and `--flag=value`). */
function parseNotifyArgs(argv: string[]): NotifyArgs {
    const args: NotifyArgs = { gate: "", ref: "", old: "", new: "", pushOptions: [] };
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith("--")) continue;
        const eq = token.indexOf("=");
        let name: string;
        let value: string;
        if (eq > 0) {
            name = token.slice(0, eq);
            value = token.slice(eq + 1);
        } else {
            name = token;
            value = argv[i + 1] ?? "";
            i++;
        }
        switch (name) {
            case "--gate":
                args.gate = value;
                break;
            case "--ref":
                args.ref = value;
                break;
            case "--old":
                args.old = value;
                break;
            case "--new":
                args.new = value;
                break;
            case "--push-option":
                args.pushOptions.push(value);
                break;
        }
    }
    for (const [name, value] of [["gate", args.gate], ["ref", args.ref], ["old", args.old], ["new", args.new]] as const) {
        if (value === "") throw new Error(`required flag "--${name}" not set`);
    }
    return args;
}

/**
 * Handles the hidden `__gate-notify` command the post-receive hook invokes:
 * parses the push, ensures the daemon is running, and sends `push_received`.
 * Non-blocking by design - the hook ignores the exit code and never rejects the
 * push - so a failure here only surfaces in the hook's notify-push.log.
 */
export async function notifyPush(argv: string[], paths: Paths): Promise<void> {
    const args = parseNotifyArgs(argv);
    const skipSteps = parseSkipPushOptions(args.pushOptions);
    const intent = parseIntentPushOptions(args.pushOptions);

    // Best-effort: a start failure still lets the dial below report a clear error. An
    // outdated daemon is the exception - dialing it would run under the wrong account.
    try {
        await ensureDaemon(paths);
    } catch (err) {
        if (err instanceof OutdatedDaemonError) throw err;
    }

    let client: Client;
    try {
        client = await Client.dial(paths.socket());
    } catch (err) {
        throw new Error(`connect to daemon: ${errMessage(err)}`);
    }
    try {
        await client.pushReceived({
            gate: args.gate,
            ref: args.ref,
            old: args.old,
            new: args.new,
            skipSteps,
            intent,
            // The hook inherits the pushing session's environment through git, so
            // this is that session's account, not the daemon's.
            accountEnv: captureAccountEnv()
        });
    } finally {
        client.close();
    }
}

// --- Daemon subcommands -------------------------------------------------------

/** `gate daemon start`: install/refresh and start the daemon. */
export async function runDaemonStartCli(paths: Paths): Promise<void> {
    paths.ensureDirs();
    await startDaemon(paths);
    out(`  ${sGreen("✓")} daemon started\n`);
}

/** `gate daemon stop`: stop the running daemon. */
export async function runDaemonStopCli(paths: Paths): Promise<void> {
    await stopDaemon(paths);
    out(`  ${sGreen("✓")} daemon stopped\n`);
}

/** `gate daemon restart`: stop if running, then start. */
export async function runDaemonRestartCli(paths: Paths): Promise<void> {
    paths.ensureDirs();
    try {
        await stopDaemon(paths);
    } catch (err) {
        throw new Error(`stop daemon: ${errMessage(err)}`);
    }
    try {
        await startDaemon(paths);
    } catch (err) {
        throw new Error(`start daemon: ${errMessage(err)}`);
    }
    out(`  ${sGreen("✓")} daemon restarted\n`);
}

/** `gate daemon status`: report whether the daemon is running. */
export async function runDaemonStatusCli(paths: Paths): Promise<void> {
    const alive = await isDaemonRunning(paths);
    if (!alive) {
        out(`  ${sDim("○")} daemon not running\n`);
        return;
    }
    let pid = 0;
    try {
        pid = readDaemonPid(paths);
    } catch {
        // PID file may be absent; report running without a PID
    }
    if (pid > 0) {
        out(`  ${sGreen("●")} daemon running ${sDim(`(pid ${pid})`)}\n`);
    } else {
        out(`  ${sGreen("●")} daemon running\n`);
    }
}

/** Hidden `gate daemon run`: run the daemon in the foreground. */
export async function runDaemonRunCli(opts: { root?: string; }, _paths: Paths): Promise<void> {
    if (opts.root !== undefined && opts.root !== "") {
        process.env.ENIGMA_GATE_HOME = opts.root;
    }
    const { run } = await import("../daemon/daemon");
    await run();
}

/** Dispatches a `gate daemon <sub>` subcommand. */
export async function runDaemonCli(argv: string[], paths: Paths): Promise<void> {
    const sub = argv[0] ?? "";
    switch (sub) {
        case "start":
            return runDaemonStartCli(paths);
        case "stop":
            return runDaemonStopCli(paths);
        case "restart":
            return runDaemonRestartCli(paths);
        case "status":
            return runDaemonStatusCli(paths);
        case "run":
            return runDaemonRunCli(parseRootFlag(argv.slice(1)), paths);
        default:
            throw new Error(`unknown daemon subcommand "${sub}"`);
    }
}

/** Extracts the `--root <dir>` / `--root=<dir>` flag for `daemon run`. */
function parseRootFlag(argv: string[]): { root?: string; } {
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === "--root") return { root: argv[i + 1] ?? "" };
        if (token.startsWith("--root=")) return { root: token.slice("--root=".length) };
    }
    return {};
}
