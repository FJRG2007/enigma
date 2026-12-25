/**
 * Updating an npm-global enigma-cli in place (src/inplace-update.ts). The bug it guards: `npm i -g`
 * removed the package for seconds and every hook of an open session died with "Cannot find module
 * .../enigma-cli/bin/enigma.mjs", so the launcher must exist at every moment of an update.
 */

import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

const HOME = mkdtempSync(join(tmpdir(), "enigma-inplace-"));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;
delete process.env.ENIGMA_OFFLINE;

const { ensureSharedBinary, isGlobalPackage, swapPackage } = await import("../src/inplace-update");
const { fetchReleaseSums } = await import("../src/release-fetch");
const { releaseTarballPath, runUpdate, runtimeInstalls, updateRuntimeInstalls } = await import("../src/update");

const WIN = process.platform === "win32";
const MODULES = WIN ? "node_modules" : join("lib", "node_modules");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));
beforeEach(() => { delete process.env.ENIGMA_ASSETS_DIR; delete process.env.ENIGMA_DOWNLOAD_BASE; });

function tarEntry(name: string, body: string): Buffer {
    const data = Buffer.from(body);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("0", 156);
    header.write("ustar\0", 257);
    return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function tarball(files: Record<string, string>): Buffer {
    return gzipSync(Buffer.concat([...Object.entries(files).map(([name, body]) => tarEntry(`package/${name}`, body)), Buffer.alloc(1024)]));
}

const packageFiles = (version: string): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "enigma-cli", version }),
    "bin/enigma.mjs": `// launcher ${version}\n`,
    "bin/checksums.json": JSON.stringify({ version }),
    "dist/post-edit.js": `// hook ${version}\n`,
});

/** An npm-global enigma-cli under a fresh prefix, with its `enigma` command. */
function globalInstall(files: Record<string, string>): { prefix: string; root: string; } {
    const prefix = mkdtempSync(join(HOME, "prefix-"));
    const root = join(prefix, MODULES, "enigma-cli");
    for (const [name, body] of Object.entries(files)) {
        mkdirSync(join(root, name, ".."), { recursive: true });
        writeFileSync(join(root, name), body);
    }
    if (!WIN) mkdirSync(join(prefix, "bin"));
    writeFileSync(WIN ? join(prefix, "enigma.cmd") : join(prefix, "bin", "enigma"), "");
    return { prefix, root };
}

const read = (root: string, file: string): string => readFileSync(join(root, file), "utf8");
const versionOf = (root: string): string => JSON.parse(read(root, "package.json")).version;
const pathDir = (prefix: string): string => (WIN ? prefix : join(prefix, "bin"));

test("the launcher is never missing while an open session keeps looking for it", async () => {
    const { root } = globalInstall(packageFiles("1.0.0"));
    const launcher = join(root, "bin", "enigma.mjs");
    const stop = join(HOME, "stop");
    const script = `
        const fs = require("node:fs"); let looks = 0, missing = 0;
        process.stdout.write("ready\\n");
        while (!fs.existsSync(process.argv[2])) { for (let i = 0; i < 200; i++) { looks++; try { fs.readFileSync(process.argv[1]); } catch (e) { if (e.code === "ENOENT") missing++; } } }
        process.stdout.write(JSON.stringify({ looks, missing }));`;
    const watcher = spawn("node", ["-e", script, launcher, stop], { windowsHide: true });
    let out = "";
    await new Promise<void>((ready) => watcher.stdout.on("data", (chunk) => { out += chunk; ready(); }));
    for (let i = 1; i <= 40; i++) expect(swapPackage(root, tarball(packageFiles(`1.0.${i}`)))).toBe(`1.0.${i}`);
    writeFileSync(stop, "");
    await new Promise((done) => watcher.on("close", done));
    const { looks, missing } = JSON.parse(out.slice(out.indexOf("{")));
    expect(looks).toBeGreaterThan(200);
    expect(missing).toBe(0);
    expect(read(root, "bin/enigma.mjs")).toContain("1.0.40");
}, 60_000);

test("files the new version dropped go away and no staging folder is left", () => {
    const { root } = globalInstall({ ...packageFiles("1.0.0"), "assets/skills/gone/SKILL.md": "old\n" });
    swapPackage(root, tarball({ ...packageFiles("1.1.0"), "assets/skills/added/SKILL.md": "new\n" }));
    expect(existsSync(join(root, "assets", "skills", "gone", "SKILL.md"))).toBe(false);
    expect(read(root, "assets/skills/added/SKILL.md")).toBe("new\n");
    expect(readdirSync(join(root, ".."))).toEqual(["enigma-cli"]);
});

test("a failure half way restores the version that was there", () => {
    const { root } = globalInstall(packageFiles("1.0.0"));
    // A folder where the new version has a file cannot be replaced.
    mkdirSync(join(root, "zz-blocked", "inner"), { recursive: true });
    expect(() => swapPackage(root, tarball({ "added.js": "x\n", ...packageFiles("1.1.0"), "zz-blocked": "file\n" }))).toThrow();
    for (const [name, body] of Object.entries(packageFiles("1.0.0"))) expect(read(root, name)).toBe(body);
    expect(existsSync(join(root, "added.js"))).toBe(false);
});

test("a tarball of another package is refused untouched", () => {
    const { root } = globalInstall(packageFiles("1.0.0"));
    expect(() => swapPackage(root, tarball({ ...packageFiles("9.0.0"), "package.json": JSON.stringify({ name: "other", version: "9.0.0" }) }))).toThrow(/not enigma-cli/);
    expect(versionOf(root)).toBe("1.0.0");
});

test("only a real global install counts: not a project dependency, not a linked checkout", () => {
    const { prefix, root } = globalInstall(packageFiles("1.0.0"));
    expect(isGlobalPackage(root)).toBe(true);
    const project = join(HOME, "project", "node_modules", "enigma-cli");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "package.json"), "{}");
    expect(isGlobalPackage(project)).toBe(false);
    const linked = globalInstall(packageFiles("1.0.0"));
    rmSync(linked.root, { recursive: true });
    symlinkSync(join(prefix, MODULES, "enigma-cli"), linked.root, "junction");
    expect(isGlobalPackage(linked.root)).toBe(false);
});

test("copies on PATH are found once, even through a second name", () => {
    const { prefix, root } = globalInstall(packageFiles("1.0.0"));
    const alias = join(HOME, "alias");
    symlinkSync(prefix, alias, "junction");
    const found = runtimeInstalls({ PATH: [pathDir(prefix), pathDir(alias), join(HOME, "none")].join(delimiter) });
    expect(found.map((i) => [i.root, i.version])).toEqual([[root, "1.0.0"]]);
});

/** A release directory with the given version's tarball and a stand-in host binary. */
function fakeRelease(version: string): string {
    const dir = mkdtempSync(join(HOME, "release-"));
    const binary = `enigma-${process.platform}-${process.arch}${WIN ? ".exe" : ""}`;
    const assets: Record<string, Buffer> = { [`enigma-cli-${version}.tgz`]: tarball(packageFiles(version)), [binary]: Buffer.from(`binary ${version}`) };
    const sums = Object.entries(assets).map(([name, body]) => {
        writeFileSync(join(dir, name), body);
        return `${createHash("sha256").update(body).digest("hex")}  ${name}`;
    });
    writeFileSync(join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);
    return `file:///${resolve(dir).replace(/\\/g, "/").replace(/^\//, "")}`;
}

test("enigma update on an npm install, and on every other copy, works with no npm on PATH", async () => {
    const main = globalInstall(packageFiles("1.0.0"));
    const other = globalInstall(packageFiles("0.9.0"));
    process.env.ENIGMA_ASSETS_DIR = join(main.root, "assets");
    process.env.ENIGMA_DOWNLOAD_BASE = fakeRelease("2.0.0");
    // A registry that lags must not win, and one that is down must not matter.
    process.env.ENIGMA_NPM_REGISTRY = "http://127.0.0.1:9";
    const path = process.env.PATH;
    const curl = Bun.which("curl")!;
    process.env.PATH = join(curl, "..");
    try {
        expect(await runUpdate("1.0.0")).toBe(true);
        expect(versionOf(main.root)).toBe("2.0.0");
        const binary = join(HOME, ".enigma", "bin", "2.0.0", WIN ? "enigma-bin.exe" : "enigma-bin");
        expect(readFileSync(binary, "utf8")).toBe("binary 2.0.0");
        expect(readFileSync(`${binary}.sha256`, "utf8")).toBe(createHash("sha256").update("binary 2.0.0").digest("hex"));
        expect(existsSync(releaseTarballPath("2.0.0"))).toBe(true);
        const copies = runtimeInstalls({ PATH: pathDir(other.prefix) });
        expect(updateRuntimeInstalls("2.0.0", copies)).toEqual([`${other.prefix}: enigma-cli 0.9.0 -> 2.0.0`]);
        expect(versionOf(other.root)).toBe("2.0.0");
    } finally {
        process.env.PATH = path;
        delete process.env.ENIGMA_NPM_REGISTRY;
    }
});

test("a corrupt shared binary is replaced and a good one is not downloaded again", () => {
    process.env.ENIGMA_DOWNLOAD_BASE = fakeRelease("3.0.0");
    const sums = fetchReleaseSums();
    ensureSharedBinary(sums);
    const binary = join(HOME, ".enigma", "bin", "3.0.0", WIN ? "enigma-bin.exe" : "enigma-bin");
    writeFileSync(binary, "truncated");
    ensureSharedBinary(sums);
    expect(readFileSync(binary, "utf8")).toBe("binary 3.0.0");
    ensureSharedBinary({ ...sums, base: "file:///nowhere" });
    expect(readFileSync(binary, "utf8")).toBe("binary 3.0.0");
});

test("a launch between the two version files waits for the second instead of downloading", async () => {
    const { root } = globalInstall({});
    for (const file of ["enigma.mjs", "download.mjs", "platform.mjs"]) {
        mkdirSync(join(root, "bin"), { recursive: true });
        copyFileSync(join(import.meta.dir, "..", "bin", file), join(root, "bin", file));
    }
    // The new version's binary (node itself, so it can be run) and checksums are in; package.json is not.
    const binary = join(HOME, ".enigma", "bin", "5.0.0", WIN ? "enigma-bin.exe" : "enigma-bin");
    mkdirSync(join(binary, ".."), { recursive: true });
    copyFileSync(Bun.which("node")!, binary);
    writeFileSync(`${binary}.sha256`, "f".repeat(64));
    writeFileSync(join(root, "bin", "checksums.json"), JSON.stringify({ [`enigma-${process.platform}-${process.arch}${WIN ? ".exe" : ""}`]: "f".repeat(64) }));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "enigma-cli", version: "4.0.0", type: "module" }));
    // The first look must happen before the switch: preload a hook that switches once it has read 4.0.0.
    const preload = join(HOME, "switch.cjs");
    writeFileSync(preload, `
        const fs = require("node:fs"), manifest = ${JSON.stringify(join(root, "package.json"))};
        setTimeout(() => fs.writeFileSync(manifest, JSON.stringify({ name: "enigma-cli", version: "5.0.0", type: "module" })), 0).unref();
        const real = globalThis.setTimeout; let waited = false;
        globalThis.setTimeout = (fn, ms, ...rest) => { waited ||= ms === 300; return real(fn, ms, ...rest); };
        process.on("exit", () => process.stderr.write("waited=" + waited));`);
    const child = spawn("node", ["-r", preload, join(root, "bin", "enigma.mjs"), "--version"], { windowsHide: true, env: { ...process.env, ENIGMA_DOWNLOAD_BASE: "https://127.0.0.1:9" } });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    const code = await new Promise((done) => child.on("close", done));
    expect({ code, err }).toEqual({ code: 0, err: "waited=true" });
    expect(out.trim()).toMatch(/^v\d+/);
}, 30_000);
