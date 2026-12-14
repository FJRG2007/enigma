/**
 * scripts/install.sh must bring an older npm-global enigma-cli on PATH to the version it just
 * installed. npm's registry is stuck on 1.72.2, and an npm install earlier on PATH kept answering
 * `enigma` right after a fresh standalone install, offering to "update" back to 1.72.2.
 */

import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SCRIPT = join(import.meta.dir, "..", "..", "..", "scripts", "install.sh");
const MARKER = `enigma-install-other-${process.pid}`;
const ROOT = join(tmpdir(), MARKER);
const SH = Bun.which("sh");
// Only the test's folders plus the one holding sh and its coreutils: scanning a full Windows PATH
// from Git Bash takes seconds per folder.
const SYSTEM_PATH = SH ? dirname(SH) : "";
// Each run spawns a dozen processes, which Git Bash on Windows makes slow.
const TIMEOUT_MS = 30_000;

/** A runner holding only the function under test, so the installer's download never runs. */
function runner(): string {
    const source = readFileSync(SCRIPT, "utf8");
    const fn = source.match(/^update_other_installs\(\) \{[\s\S]*?^\}$/m)?.[0];
    if (!fn) throw new Error("update_other_installs not found in install.sh");
    const path = join(ROOT, "run.sh");
    writeFileSync(path, `say() { echo "enigma: $*"; }\n${fn}\nupdate_other_installs "$@"\n`);
    return path;
}

function npmInstall(dir: string, version: string): string {
    const manifest = join(dir, "node_modules", "enigma-cli", "package.json");
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(join(dir, "enigma"), "");
    writeFileSync(manifest, `{\n  "name": "enigma-cli",\n  "version": "${version}"\n}\n`);
    return manifest;
}

/**
 * A fake npm that logs its arguments and, unless NPM_FAIL is set, installs the given version - only
 * into this test's folder. The folder holding sh can also hold a real global enigma (`/usr/bin`), and
 * an earlier version of this fake overwrote a real install's package.json.
 */
function fakeNpm(): string {
    const bin = join(ROOT, "fakebin");
    mkdirSync(bin, { recursive: true });
    const npm = join(bin, "npm");
    writeFileSync(npm, [
        "#!/bin/sh",
        "echo \"$*\" >> \"$NPM_LOG\"",
        "[ -n \"$NPM_FAIL\" ] && exit 1",
        "for a; do last=$a; done",
        `case "$last" in *${MARKER}*) ;; *) exit 0 ;; esac`,
        "printf '{\\n  \"version\": \"1.90.4\"\\n}\\n' > \"$last/node_modules/enigma-cli/package.json\"",
        "",
    ].join("\n"));
    chmodSync(npm, 0o755);
    return bin;
}

function run(path: string[], extra: Record<string, string> = {}) {
    const log = join(ROOT, "npm.log");
    const result = spawnSync("sh", ["-e", runner(), "/x/enigma-cli-1.90.4.tgz", "1.90.4", join(ROOT, "ours")], {
        encoding: "utf8",
        env: { ...process.env, PATH: [...path, SYSTEM_PATH].join(delimiter), NPM_LOG: log, ...extra },
    });
    let npm = "";
    try { npm = readFileSync(log, "utf8"); } catch { /* npm never ran */ }
    // Only this test's prefixes: a real global enigma beside sh is left alone by the fake, not asserted on.
    npm = npm.split("\n").filter((line) => line.includes(MARKER)).join("\n");
    return { status: result.status, out: result.stdout, npm };
}

beforeEach(() => { rmSync(ROOT, { recursive: true, force: true }); mkdirSync(join(ROOT, "ours"), { recursive: true }); });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

test.skipIf(!SH)("an older npm install on PATH is updated from the verified tarball", () => {
    const old = join(ROOT, "old");
    const manifest = npmInstall(old, "1.72.2");
    const current = join(ROOT, "current");
    npmInstall(current, "1.90.4");
    const { status, out, npm } = run([fakeNpm(), join(ROOT, "ours"), old, current]);
    expect(status).toBe(0);
    expect(out).toContain("enigma-cli 1.72.2 -> 1.90.4");
    // Git Bash on Windows reports the prefix in POSIX form, so match its tail.
    expect(npm.trim()).toMatch(/^install -g \/x\/enigma-cli-1\.90\.4\.tgz --prefix \S+[\\/]old$/);
    expect(readFileSync(manifest, "utf8")).toContain("1.90.4");
}, TIMEOUT_MS);

test.skipIf(!SH)("an install it cannot update is named with how to remove it", () => {
    const old = join(ROOT, "old");
    npmInstall(old, "1.72.2");
    const { status, out } = run([fakeNpm(), old], { NPM_FAIL: "1" });
    expect(status).toBe(0);
    expect(out).toMatch(/[\\/]old still has enigma-cli 1\.72\.2/);
    expect(out).toContain("npm uninstall -g enigma-cli");
}, TIMEOUT_MS);
