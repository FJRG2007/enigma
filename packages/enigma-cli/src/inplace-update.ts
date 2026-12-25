/**
 * Updating an npm-global enigma-cli without npm.
 *
 * `npm i -g` moves the installed package directory away and writes a new one, along with the
 * `enigma` command next to it. For those seconds the launcher does not exist, and every agent hook
 * that starts then dies with "Cannot find module .../enigma-cli/bin/enigma.mjs"
 * (docs/bugs/hooks-fail-while-npm-updates.md). Here the verified release tarball is unpacked beside
 * the package and each file is renamed over the one it replaces, so every path exists at every
 * moment, the install stays where PATH and the agents' configs point, and no npm is needed.
 *
 * Node builtins only.
 */

import { createHash } from "node:crypto";
import * as release from "./release-fetch";
import { enigmaHome, readJson } from "./util";
import { basename, dirname, join } from "node:path";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

const PACKAGE = "enigma-cli";
const RENAME_ATTEMPTS = 6;
/** Switched last and together: the launcher picks its binary from these two files. */
const VERSION_FILES = ["bin/checksums.json", "package.json"];

/**
 * Whether `root` is an enigma-cli that npm installed globally: a real directory (never the link
 * `npm link` leaves to a source checkout) with its `enigma` command in the global prefix. A
 * project dependency or an npx cache copy has no such command and is not ours to change.
 */
export function isGlobalPackage(root: string, platform: NodeJS.Platform = process.platform): boolean {
    const modules = dirname(root);
    if (basename(root) !== PACKAGE || basename(modules) !== "node_modules") return false;
    try { if (!lstatSync(root).isDirectory()) return false; } catch { return false; }
    if (!existsSync(join(root, "package.json"))) return false;
    return platform === "win32"
        ? existsSync(join(dirname(modules), "enigma.cmd"))
        : basename(dirname(modules)) === "lib" && existsSync(join(dirname(dirname(modules)), "bin", "enigma"));
}

/** The npm-global package this process was launched from, or null. */
export function runningGlobalPackage(): string | null {
    const root = release.cliPackageRoot();
    return root && release.installMethod(root) === "npm" && isGlobalPackage(root) ? root : null;
}

/** Block for `ms`: the updater is synchronous. */
function sleep(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Rename over `to`, retrying: on Windows a virus scanner can hold a file it is reading for a moment. */
function replaceFile(from: string, to: string): void {
    for (let attempt = 1; ; attempt++) {
        try { renameSync(from, to); return; } catch (error) {
            if (attempt === RENAME_ATTEMPTS) throw error;
            sleep(50 * attempt);
        }
    }
}

/** Every file below `dir`, as `/`-separated relative paths. */
function listFiles(dir: string, prefix = ""): string[] {
    return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        return entry.isDirectory() ? listFiles(dir, path) : [path];
    });
}

/** Contents of a file, or null when it does not exist. */
function readOrNull(path: string): Buffer | null {
    try { return readFileSync(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

/**
 * Turn the package at `root` into the one in `tarball` without any of its files ever being absent.
 * Files the new version no longer has are removed at the end. A failure puts back what was already
 * replaced and throws. Returns the version now installed.
 */
export function swapPackage(root: string, tarball: Buffer): string {
    const staging = mkdtempSync(join(dirname(root), `.${PACKAGE}-new-`));
    const undo: { path: string; before: Buffer | null; }[] = [];
    try {
        release.extractTgz(tarball, staging);
        const manifest = readJson<{ name?: unknown; version?: unknown; }>(join(staging, "package.json"));
        if (manifest?.name !== PACKAGE || typeof manifest.version !== "string") throw new Error(`the tarball is not ${PACKAGE}`);
        if (!existsSync(join(staging, "bin", "enigma.mjs"))) throw new Error("the tarball has no launcher");
        const files = listFiles(staging);
        const rank = (file: string): number => VERSION_FILES.indexOf(file);
        for (const file of [...files].sort((a, b) => rank(a) - rank(b))) {
            const from = join(staging, file);
            const to = join(root, file);
            const before = readOrNull(to);
            if (before?.equals(readFileSync(from))) continue;
            // npm sets the executable bits at install time, so the mode on disk wins over the tarball's.
            if (before && process.platform !== "win32") chmodSync(from, statSync(to).mode & 0o777);
            mkdirSync(dirname(to), { recursive: true });
            replaceFile(from, to);
            undo.push({ path: to, before });
        }
        const kept = new Set(files);
        for (const file of listFiles(root)) {
            if (kept.has(file)) continue;
            try { rmSync(join(root, file), { force: true }); } catch { /* in use: harmless, the next update retries */ }
        }
        return manifest.version;
    } catch (error) {
        for (const { path, before } of undo.reverse()) {
            try {
                if (!before) { rmSync(path, { force: true }); continue; }
                const back = join(staging, "undo");
                writeFileSync(back, before);
                if (process.platform !== "win32") chmodSync(back, statSync(path).mode & 0o777);
                replaceFile(back, path);
            } catch { /* the caller reports the failure and falls back to npm */ }
        }
        throw error;
    } finally {
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* a leftover dot-folder, ignored by node */ }
    }
}

/**
 * Put a release's binary where the launcher of that version looks for it (bin/platform.mjs
 * `binTargetPath`, with the checksum file bin/download.mjs checks), so the first hook after the
 * switch finds it instead of downloading ~99 MB.
 */
export function ensureSharedBinary(sums: release.ReleaseSums): void {
    const asset = release.hostBinaryAsset(sums.sums);
    if (!asset) throw new Error(`release v${sums.version} has no binary for ${process.platform}-${process.arch}`);
    const sha = sums.sums.get(asset)!;
    const target = join(enigmaHome(), ".enigma", "bin", sums.version, process.platform === "win32" ? "enigma-bin.exe" : "enigma-bin");
    const current = readOrNull(target);
    if (!current || createHash("sha256").update(current).digest("hex") !== sha) {
        const binary = release.fetchVerified(sums, asset);
        mkdirSync(dirname(target), { recursive: true });
        const next = `${target}.download-${process.pid}`;
        writeFileSync(next, binary);
        if (process.platform !== "win32") chmodSync(next, 0o755);
        // Windows refuses to overwrite a running .exe but lets it be renamed.
        if (current) renameSync(target, `${target}.old-${Date.now()}`);
        renameSync(next, target);
    }
    writeFileSync(`${target}.sha256`, sha);
}
