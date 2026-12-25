/**
 * Background update notifier. Mirrors the npm `update-notifier` / Prisma pattern:
 * the running command never waits on the network. A detached child process
 * refreshes a small on-disk cache (~/.enigma-update-check.json) out of band, and
 * the NEXT invocation reads that cache synchronously to decide whether to print an
 * ASCII "update available" card. Every step is wrapped so a slow, failed, or
 * offline registry can neither block, slow down, nor break the actual command.
 */

import { tmpdir } from "node:os";
import * as p from "@clack/prompts";
import { readConfig } from "./config";
import * as release from "./release-fetch";
import { refreshSkillsFromGitHub } from "./skills";
import { basename, dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ensureSharedBinary, isGlobalPackage, runningGlobalPackage, swapPackage } from "./inplace-update";
import { isNewer, readJson, isOffline, enigmaHome, shellArgs } from "./util";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";

const REGISTRY_URL = "https://registry.npmjs.org/enigma-cli/latest";
/**
 * The manual npm command for when `enigma update` cannot run: the GitHub release tarball, never
 * `enigma-cli@latest`. npm's "latest" has been stuck on 1.72.2 since the npm account was suspended
 * (2026-11-21), so the registry command told users to DOWNGRADE (docs/bugs/update-downgrades-to-lagging-npm.md).
 */
const UPDATE_COMMAND = "npm i -g https://github.com/FJRG2007/enigma/releases/latest/download/enigma-cli.tgz";
/** What the notice tells the user to run: `enigma update` picks the newest channel on both install methods. */
const NOTICE_COMMAND = "enigma update";
// Resolved per call, never at module load (see accounts.ts registryPath): a constant froze
// to the first importer's home, which in a shared test process can be the real one.
const cacheFile = (): string => join(enigmaHome(), ".enigma-update-check.json");
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // re-check the registry at most once a day
const STALE_RECHECK_MS = 10 * 60 * 1000; // faster cadence while the cache lags the running version

interface UpdateCache {
    latest: string | null;
    checkedAt: number;
}

/**
 * Inline script for the detached child on the DEV path only (node/tsx, where
 * process.execPath is node and `-e` works): fetch the latest version and write it
 * to the cache. Self-aborts after 5s and swallows every error so it can never
 * hang or surface output. Values arrive via env vars (not string interpolation)
 * to keep the registry response out of the executed code. The packaged binary
 * cannot run this (a Bun-compiled executable has no `-e`); it re-invokes itself
 * with the hidden `__update-check` command instead (see performUpdateCheck).
 */
const CHILD_SCRIPT = [
    "const fs = require('fs');",
    "const ctrl = new AbortController();",
    "const t = setTimeout(() => ctrl.abort(), 5000);",
    "fetch(process.env.E_URL, { signal: ctrl.signal, headers: { 'user-agent': 'enigma-cli-update-check' } })",
    "  .then((r) => (r.ok ? r.json() : null))",
    "  .then((d) => { if (d && d.version) fs.writeFileSync(process.env.E_FILE, JSON.stringify({ latest: d.version, checkedAt: Date.now() })); })",
    "  .catch(() => {})",
    "  .finally(() => clearTimeout(t));",
].join("\n");

/**
 * Entrypoint of the hidden `enigma __update-check` command: the compiled binary's
 * detached child runs this to fetch the latest version and refresh the cache
 * (mirrors CHILD_SCRIPT). Bounded by the same 5s abort; errors leave the attempt
 * stamp in place, retried on the stale cadence.
 */
export async function performUpdateCheck(): Promise<void> {
    // The detached child inherits ENIGMA_OFFLINE, so an offline run that somehow reached
    // here still makes no request.
    if (isOffline()) return;
    try {
        await fetchAndCacheLatest();
    } catch {
        // Offline/blocked registry: keep the stamp, the stale cadence retries.
    }
    // Same detached child also refreshes the GitHub skill cache, so auto-sync on
    // the next launch deploys new skills without any explicit install/update.
    // Bounded by its own fetch timeouts and silent by contract.
    try { await refreshSkillsFromGitHub(); } catch { /* best-effort */ }
}

/** The latest version on the npm registry (5s bound), or null when it cannot be read. */
async function registryLatest(): Promise<string | null> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
        const res = await fetch(process.env.ENIGMA_NPM_REGISTRY ? `${process.env.ENIGMA_NPM_REGISTRY.replace(/\/$/, "")}/enigma-cli/latest` : REGISTRY_URL, { signal: ctrl.signal, headers: { "user-agent": "enigma-cli-update-check" } });
        const data = res.ok ? (await res.json()) as { version?: string; } : null;
        return typeof data?.version === "string" ? data.version : null;
    } catch {
        return null;
    } finally {
        clearTimeout(t);
    }
}

/**
 * The latest published version for THIS install: a standalone install reads the GitHub release
 * (it must not depend on npm at all); an npm install takes the NEWER of the registry and the
 * GitHub release. Both channels are fed by the same release workflow, so either one alone can lag
 * or fail (an npm outage, a blocked publish) without hiding an update that the other one has.
 */
export async function latestVersion(method: release.InstallMethod = release.installMethod()): Promise<string | null> {
    const github = release.latestReleaseVersion();
    if (method !== "npm") return github;
    return newestOf(await registryLatest(), github);
}

/** The newer of two versions, either of which may be unknown. */
export function newestOf(a: string | null, b: string | null): string | null {
    if (!a) return b;
    if (!b) return a;
    return isNewer(b, a) ? b : a;
}

/** Fetch the latest published version and write it to the cache. */
async function fetchAndCacheLatest(): Promise<void> {
    const latest = await latestVersion();
    if (latest) writeFileSync(cacheFile(), JSON.stringify({ latest, checkedAt: Date.now() }));
}

/**
 * Foreground registry check for `enigma update`: refresh the cache now and
 * return the newer published version, or null when current is already the
 * latest or the registry is unreachable.
 */
export async function checkLatestNow(current: string): Promise<string | null> {
    try {
        await fetchAndCacheLatest();
        const latest = readCache()?.latest;
        return latest && isNewer(latest, current) ? latest : null;
    } catch {
        return null;
    }
}

/** Wrap text in an ANSI color, but only on a real terminal that allows color. */
function paint(text: string, code: string): string {
    return process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/** Build the ASCII update card (Prisma-style), padded to the widest line. */
function renderUpdateBox(current: string, latest: string): string {
    const lines = [
        { text: `Update available  ${current} -> ${latest}`, color: "1;33" },
        { text: `Run ${NOTICE_COMMAND} to update`, color: "36" },
    ];
    const width = Math.max(...lines.map((l) => l.text.length));
    const border = `+${"-".repeat(width + 4)}+`;
    const blank = `|${" ".repeat(width + 4)}|`;
    const rows = lines.map((l) => `|${paint(`  ${l.text}${" ".repeat(width - l.text.length)}  `, l.color)}|`);
    return [border, blank, ...rows, blank, border].join("\n");
}

/** Read the cached registry result, or null if missing/corrupt. */
function readCache(): UpdateCache | null {
    return readJson<UpdateCache>(cacheFile());
}

/**
 * Kick off a detached, fire-and-forget registry check if the cache is stale.
 * Stamps the cache with the attempt time up front so repeated commands (or an
 * unreachable registry) don't spawn a checker on every run. A cache with no
 * `latest` (a previous check failed) or whose `latest` is already older than the
 * running version (the user updated past it, or a release just shipped) is stale
 * by definition, so it re-checks on a much shorter cadence - but not on every
 * run, or a dev build running ahead of npm would hit the registry per command.
 *
 * The child process depends on the runtime: the compiled Bun binary cannot run
 * `node -e` scripts (its execPath is the binary itself, which parses `-e` as a
 * CLI flag), so it re-invokes itself with the hidden `__update-check` command;
 * Bun running the source entry re-runs that entry with the same command; dev
 * runs under node/tsx keep the classic update-notifier `-e` child.
 */
function scheduleUpdateCheck(current: string): void {
    try {
        const cache = readCache();
        const cacheStale = !cache?.latest || isNewer(current, cache.latest);
        const interval = cacheStale ? STALE_RECHECK_MS : CHECK_INTERVAL_MS;
        if (cache && Date.now() - cache.checkedAt < interval) return;
        writeFileSync(cacheFile(), JSON.stringify({ latest: cache?.latest ?? null, checkedAt: Date.now() }));
        const exe = basename(process.execPath).toLowerCase();
        const spawnOpts = { detached: true, stdio: "ignore", windowsHide: true } as const;
        let child;
        if (exe === "node" || exe === "node.exe") {
            // Dev under node/tsx: the classic update-notifier `node -e` child.
            child = spawn(process.execPath, ["-e", CHILD_SCRIPT], {
                ...spawnOpts,
                env: { ...process.env, E_URL: REGISTRY_URL, E_FILE: cacheFile() },
            });
        } else if (exe === "bun" || exe === "bun.exe") {
            // Bun running the source entry (npm run dev): re-run it with the command.
            child = spawn(process.execPath, [process.argv[1]!, "__update-check"], spawnOpts);
        } else {
            // Compiled binary (any asset name): every arg goes straight to the
            // embedded CLI, so it re-invokes itself with the hidden command.
            child = spawn(process.execPath, ["__update-check"], spawnOpts);
        }
        child.unref();
    } catch {
        // Best-effort only: a failed schedule must never affect the command.
    }
}

/**
 * Windows-only pre-update step: updating from INSIDE enigma means the running
 * `enigma-bin.exe` is this very process, and Windows refuses to unlink a running
 * executable - npm then spams "npm warn cleanup EPERM" and leaves an orphaned
 * `.enigma-cli-*` staging dir behind. A running exe CAN be renamed/moved though,
 * so park it in a temp dir first: npm's cleanup finds nothing locked, the fresh
 * install ships its own binary (postinstall or lazy download), and parked copies
 * plus stale staging dirs are swept on the next update. Entirely best-effort -
 * any failure just leaves npm's warning as before.
 */
function parkRunningBinary(): void {
    if (process.platform !== "win32") return;
    const exe = process.execPath;
    // Strict guard: only ever move our own compiled binary, never node/bun (the
    // dev/tsx path runs under node.exe and must stay untouched).
    if (!basename(exe).toLowerCase().startsWith("enigma-bin")) return;
    // Only a binary npm would have to replace. Since 1.46.4 it lives in ~/.enigma/bin, where moving
    // it away left every install still on that version downloading it again.
    if (basename(dirname(dirname(exe))) !== "enigma-cli") return;
    try {
        const park = join(tmpdir(), "enigma-old-binaries");
        mkdirSync(park, { recursive: true });
        // Sweep previously parked binaries (skip any still running/locked) and
        // stale npm staging dirs from updates made before this fix existed.
        for (const f of readdirSync(park)) {
            try { rmSync(join(park, f), { force: true }); } catch { /* still locked */ }
        }
        const modulesDir = dirname(dirname(dirname(exe))); // bin -> enigma-cli -> node_modules
        for (const entry of readdirSync(modulesDir)) {
            if (!entry.startsWith(".enigma-cli-")) continue;
            try { rmSync(join(modulesDir, entry), { recursive: true, force: true }); } catch { /* still locked */ }
        }
        renameSync(exe, join(park, `enigma-bin-${process.pid}-${Date.now()}.exe`));
    } catch {
        // Parking is an optimization; the update itself proceeds either way.
    }
}

/** Where the verified release tarball of one version is kept, so every Node runtime installs the same file. */
export function releaseTarballPath(version: string): string {
    // enigmaHome() is the user's home itself; enigma's own files live under its `.enigma` folder.
    return join(enigmaHome(), ".enigma", "releases", `enigma-cli-${version}.tgz`);
}

/**
 * Download the enigma-cli tarball of a GitHub release, verify it against that release's SHA256SUMS
 * and keep it at releaseTarballPath. Older kept tarballs are removed. Throws on any failure.
 */
export function fetchReleaseTarball(sums: release.ReleaseSums = release.fetchReleaseSums()): string {
    const asset = release.packageAsset(sums.sums, "enigma-cli");
    if (!asset) throw new Error("the release lists no enigma-cli tarball");
    const buffer = release.fetchVerified(sums, asset.asset);
    const path = releaseTarballPath(asset.version);
    mkdirSync(dirname(path), { recursive: true });
    for (const old of readdirSync(dirname(path))) {
        if (old !== basename(path)) { try { rmSync(join(dirname(path), old), { force: true }); } catch { /* still in use */ } }
    }
    writeFileSync(path, buffer);
    return path;
}

/** How npm is started: npm.cmd needs the shell on Windows; never a visible console window. */
function npm(args: string[]): boolean {
    return spawnSync("npm", shellArgs(args), { stdio: "inherit", shell: process.platform === "win32", windowsHide: true }).status === 0;
}

/**
 * Install the verified tarball of a GitHub release: in place when this enigma is an npm-global
 * package (no npm, and no moment without a launcher for the hooks of open sessions), and through
 * npm otherwise or when that fails.
 */
function installFromRelease(sums: release.ReleaseSums): boolean {
    let tarball: string;
    try { tarball = fetchReleaseTarball(sums); } catch (error) {
        console.log(`Could not download the GitHub release: ${(error as Error).message}`);
        return false;
    }
    const root = runningGlobalPackage();
    if (root) {
        try {
            ensureSharedBinary(sums);
            swapPackage(root, readFileSync(tarball));
            return true;
        } catch (error) {
            console.log(`Could not update ${root} in place (${(error as Error).message}); trying npm.`);
        }
    }
    parkRunningBinary();
    return npm(["i", "-g", tarball]);
}

/** Install enigma-cli@latest from the npm registry, with a clean cache so no stale tarball is reused. */
function installFromRegistry(): boolean {
    parkRunningBinary();
    // Best-effort cache clean; its exit status does not block the install.
    npm(["cache", "clean", "--force"]);
    return npm(["i", "-g", "enigma-cli@latest"]);
}

/**
 * Which channels an npm-installed update may use, in the order to try them: the newer one first,
 * and the GitHub release on a tie, because it installs without npm.
 *
 * A channel behind the running version is never offered. npm's "latest" stayed on 1.72.2 for weeks
 * while the GitHub releases shipped, and a release read before its assets are up is unreadable, so
 * without this an update run right after a publish DOWNGRADED the machine and redeployed old skills
 * and memory. Once the running version is known, an unreadable registry counts as behind too.
 */
export function updateChannels(current: string | undefined, registry: string | null, releaseVersion: string | null): Array<"release" | "registry"> {
    const notOlder = (v: string | null): boolean => !current || (v !== null && !isNewer(current, v));
    const releaseFirst = releaseVersion !== null && (!registry || !isNewer(registry, releaseVersion));
    const viaRelease = releaseVersion !== null && notOlder(releaseVersion) ? ["release" as const] : [];
    const viaRegistry = notOlder(registry) ? ["registry" as const] : [];
    return releaseFirst ? [...viaRelease, ...viaRegistry] : [...viaRegistry, ...viaRelease];
}

/**
 * Run the global update in place, reporting the outcome without ever throwing.
 *
 * Two channels, newest first, each the other's fallback: the npm registry and the GitHub release
 * (its tarball verified against the release's SHA256SUMS before it is installed). The release
 * goes first unless the registry is newer - a publish that reached GitHub but not npm (seen: an
 * npm account suspension blocked every publish while the releases kept shipping) - or when the
 * registry install fails; the registry is used when the release cannot be read or installed.
 *
 * Returns whether the install succeeded, so the caller can run the NEW version's asset sync in the
 * same command instead of leaving it to the next run.
 */
export async function runUpdate(current?: string): Promise<boolean> {
    if (release.installMethod() === "standalone") return runStandaloneUpdate();
    try {
        const registry = await registryLatest();
        let sums: release.ReleaseSums | null = null;
        try { sums = release.fetchReleaseSums(); } catch { /* GitHub unreachable: the registry alone */ }
        const order = updateChannels(current, registry, sums?.version ?? null)
            .map((channel) => (channel === "release" ? () => installFromRelease(sums!) : installFromRegistry));
        if (!order.length) {
            console.log(`enigma-cli ${current} is already newer than every channel this machine can read (npm ${registry ?? "unreadable"}, GitHub release ${sums?.version ?? "unreadable"}); nothing installed.`);
            return false;
        }
        for (const [i, install] of order.entries()) {
            if (i > 0) console.log("That did not work; trying the other release channel.");
            if (!install()) continue;
            // Drop the cached check so the freshly installed version re-reads the channels on its
            // next run instead of trusting a pre-update snapshot.
            try { rmSync(cacheFile(), { force: true }); } catch { /* best-effort */ }
            console.log("Updated to the latest enigma-cli.");
            return true;
        }
        console.log(`Update did not complete. Run '${UPDATE_COMMAND}' manually.`);
    } catch {
        console.log(`Could not run the update. Run '${UPDATE_COMMAND}' manually.`);
    }
    return false;
}

/**
 * Update a standalone (GitHub-release) install: download the latest enigma-cli tarball and this
 * host's binary, verify both against the release's SHA256SUMS, extract them into a new version
 * directory and switch `current` to it. No npm involved. Returns whether it succeeded, with the
 * same contract as runUpdate so the caller runs the new version's `__sync` through the shim.
 */
export function runStandaloneUpdate(root: string | null = standaloneRoot()): boolean {
    if (!root) {
        console.log("Could not locate this standalone install. Re-run the installer to update.");
        return false;
    }
    try {
        // The version comes straight from the release's SHA256SUMS, with no registry cache that
        // could be stale, so an install already on it is current: skip re-downloading the binary.
        const latest = release.fetchReleaseSums();
        if (release.currentStandaloneVersion(root) === latest.version) {
            console.log(`enigma-cli ${latest.version} is already the latest release (standalone, ${root}).`);
            return false;
        }
        const version = release.installStandalone(root, undefined, latest);
        try { rmSync(cacheFile(), { force: true }); } catch { /* best-effort */ }
        console.log(`Updated to enigma-cli ${version} (standalone, ${root}).`);
        return true;
    } catch (error) {
        console.log(`Update did not complete: ${(error as Error).message}`);
    }
    return false;
}

/** The standalone root (the directory holding the version dirs and `current`), or null. */
export function standaloneRoot(): string | null {
    const pkg = release.cliPackageRoot();
    if (!pkg || release.installMethod(pkg) !== "standalone") return null;
    const root = dirname(pkg);
    return release.currentStandaloneVersion(root) ? root : null;
}

/**
 * How to run the freshly installed version's `__sync`. A standalone install names its new binary
 * directly with the env the shim would set, so the sync does not depend on the shim being first
 * on PATH (a container may call enigma by absolute path only); an npm install keeps `enigma`
 * through the shell, as before.
 */
export function newVersionSync(): { command: string; args: string[]; env: NodeJS.ProcessEnv; shell: boolean; } {
    const root = standaloneRoot();
    const version = root ? release.currentStandaloneVersion(root) : null;
    if (!root || !version) return { command: "enigma", args: ["__sync"], env: process.env, shell: process.platform === "win32" };
    const pkg = join(root, version);
    return {
        command: join(pkg, "bin", process.platform === "win32" ? "enigma-bin.exe" : "enigma-bin"),
        args: ["__sync"],
        env: {
            ...process.env,
            ENIGMA_ASSETS_DIR: join(pkg, "assets"),
            ENIGMA_GUARD_PATH: join(pkg, "dist", "guard.js"),
            ENIGMA_GUARDRAILS_PATH: join(pkg, "dist", "guardrails.js"),
            ENIGMA_TRIM_PATH: join(pkg, "dist", "trim.js"),
            ENIGMA_VERSION: version,
        },
        shell: false,
    };
}

/** An npm-global enigma-cli, with the node and npm of its prefix (either may be missing). */
export interface RuntimeInstall {
    /** The npm global prefix it lives in. */
    prefix: string;
    /** Its package directory. */
    root: string;
    node: string;
    npmCli: string;
    version: string;
}

/**
 * Every npm-global enigma-cli on this machine: one per Node version, plus those on PATH.
 *
 * WHY: nvm keeps a separate global prefix per Node version, so `npm i -g` updates only the
 * version active in this shell. A terminal or IDE that puts another version first on PATH then
 * runs that version's old enigma - and an old enigma is not inert: every hook it runs (sync,
 * guard, relay) rewrites the agents' config with its own older defaults. Measured 2026-10: a
 * leftover 1.56.1 under nvm v20 kept dropping `--headless` from the browser MCP entry (so agents
 * opened visible Chrome windows) and answered `enigma handoff` with "Unknown command".
 *
 * Covers nvm-windows (NVM_HOME, `<home>/v<x>/node_modules`) and nvm (NVM_DIR or ~/.nvm,
 * `<dir>/versions/node/v<x>/lib/node_modules`). Every npm
 * prefix on PATH is added, for the copies no version manager knows about (a system Node, `%APPDATA%/npm`).
 */
export function runtimeInstalls(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): RuntimeInstall[] {
    const win = platform === "win32";
    const versionsDir = win ? env.NVM_HOME ?? "" : join(env.NVM_DIR || join(env.HOME ?? "", ".nvm"), "versions", "node");
    let versions: string[] = [];
    try { if (versionsDir) versions = readdirSync(versionsDir).filter((name) => /^v\d+\.\d+\.\d+$/.test(name)); } catch { /* no version manager */ }
    const onPath = (env.PATH ?? env.Path ?? "").split(win ? ";" : ":")
        .filter((dir) => dir && (win || basename(dir) === "bin")).map((dir) => (win ? dir : dirname(dir)));
    const found: RuntimeInstall[] = [];
    // nvm-windows puts a link to the active version on PATH: the same install by another name.
    const seen = new Set<string>();
    for (const prefix of [...versions.map((name) => join(versionsDir, name)), ...onPath]) {
        const modules = join(prefix, win ? "node_modules" : join("lib", "node_modules"));
        const root = join(modules, "enigma-cli");
        if (!isGlobalPackage(root, platform)) continue;
        const real = realpathSync(root);
        const version = readJson<{ version?: unknown; }>(join(root, "package.json"))?.version;
        if (seen.has(real) || typeof version !== "string") continue;
        seen.add(real);
        found.push({ prefix, root, node: join(prefix, win ? "node.exe" : join("bin", "node")), npmCli: join(modules, "npm", "bin", "npm-cli.js"), version });
    }
    return found;
}

/**
 * Bring every other Node version's enigma-cli to `version`, so no runtime on this machine keeps
 * running an older enigma than the one just installed. Each is updated in place from the verified
 * release tarball; without one, or when that fails, by its own node and npm (argument array, no
 * shell), pinned to the exact version so all land on the same build. Returns one line per install.
 */
export function updateRuntimeInstalls(version: string, installs: RuntimeInstall[] = runtimeInstalls()): string[] {
    const lines: string[] = [];
    for (const install of installs) {
        if (!isNewer(version, install.version)) continue;
        // The verified release tarball when this version came from GitHub: it may not be on npm.
        const tarball = releaseTarballPath(version);
        let inPlaceError = "";
        if (existsSync(tarball)) {
            try {
                swapPackage(install.root, readFileSync(tarball));
                lines.push(`${install.prefix}: enigma-cli ${install.version} -> ${version}`);
                continue;
            } catch (error) { inPlaceError = (error as Error).message; }
        }
        const spec = existsSync(tarball) ? tarball : `enigma-cli@${version}`;
        const result = spawnSync(install.node, [install.npmCli, "i", "-g", spec, "--prefix", install.prefix], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", windowsHide: true });
        if (result.status === 0) { lines.push(`${install.prefix}: enigma-cli ${install.version} -> ${version}`); continue; }
        const stderr = String(result.stderr || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const reason = inPlaceError || (result.error?.message ?? stderr.find((l) => /^npm (error|ERR!)/.test(l)) ?? stderr.find((l) => /Error\b/.test(l)) ?? stderr[0]);
        lines.push(`${install.prefix}: still enigma-cli ${install.version}${reason ? ` (${reason})` : ""}; update it with that Node version active: ${UPDATE_COMMAND}`);
    }
    return lines;
}

/**
 * The enigma-cli version now installed where this process came from, read from its package.json
 * after an update, or null when it cannot be read. npm is asked for its global prefix only when
 * this process does not come from a global package.
 */
export function installedGlobalVersion(): string | null {
    const root = standaloneRoot();
    if (root) return release.currentStandaloneVersion(root);
    const own = runningGlobalPackage();
    if (own) {
        const version = readJson<{ version?: unknown; }>(join(own, "package.json"))?.version;
        return typeof version === "string" ? version : null;
    }
    try {
        const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8", shell: process.platform === "win32", windowsHide: true });
        if (root.status !== 0) return null;
        const version = readJson<{ version?: unknown; }>(join(String(root.stdout).trim(), "enigma-cli", "package.json"))?.version;
        return typeof version === "string" ? version : null;
    } catch {
        return null;
    }
}

/**
 * Non-prompting update check for the hub: returns the current/latest pair when a
 * newer release is cached, else null. Schedules a background refresh for next time,
 * and stays silent for non-TTY/CI or when the notifier is disabled.
 */
export function getAvailableUpdate(current: string): { current: string; latest: string; } | null {
    try {
        if (!process.stdout.isTTY || process.env.CI) return null;
        if (!readConfig().config.updateNotifier) return null;
        scheduleUpdateCheck(current);
        const cache = readCache();
        const latest = cache?.latest ? String(cache.latest).replace(/[^\w.+-]/g, "") : "";
        if (!latest || !isNewer(latest, current)) return null;
        return { current, latest };
    } catch {
        return null;
    }
}

/**
 * Surface an update notice after a command finishes. Displays the cached result
 * (instant, no network), schedules a background refresh for next time, and - only
 * on an interactive terminal - offers to update now. Silent for non-TTY/CI output
 * so it never pollutes machine-readable results, and fully error-isolated.
 */
export async function notifyUpdate(current: string, interactive: boolean): Promise<void> {
    if (!process.stdout.isTTY || process.env.CI || isOffline()) return;
    try {
        if (!readConfig().config.updateNotifier) return;
        scheduleUpdateCheck(current);
        const cache = readCache();
        const latest = cache?.latest ? String(cache.latest).replace(/[^\w.+-]/g, "") : "";
        if (!latest || !isNewer(latest, current)) return;
        process.stdout.write(`\n${renderUpdateBox(current, latest)}\n`);
        if (!interactive) return;
        const ok = await p.confirm({ message: `Update now with ${NOTICE_COMMAND}?`, initialValue: true });
        if (p.isCancel(ok) || !ok) return;
        await runUpdate(current);
    } catch {
        // An update notice is purely informational; never let it break the command.
    }
}
