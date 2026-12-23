/**
 * A Windows standalone install must answer `enigma` in Git Bash, not only in PowerShell and cmd:
 * Claude Code runs its hooks through Git Bash, which never resolves `enigma` to `enigma.cmd`. The
 * real scripts/install.ps1 is run here against a file:// release, because the defect was a file it
 * did not write (docs/bugs/windows-hooks-enigma-not-found.md).
 */

import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { afterAll, expect, test } from "bun:test";
import { delimiter, dirname, join } from "node:path";
import { bashShim, repairBashShim } from "../src/bash-shim";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

// The space, the apostrophe and the accents are the point: a Windows account name can hold them all.
const HOME = mkdtempSync(join(tmpdir(), "enigma it's Jos\u00e9 Mu\u00f1oz-"));
const WINDOWS = process.platform === "win32";
const SYSTEM = process.env.SystemRoot ?? "C:\\Windows";
const SCRIPT = join(import.meta.dir, "..", "..", "..", "scripts", "install.ps1");
// Never a bare `bash`: System32\bash.exe is WSL's, which is not the shell the hooks run in.
const GIT_BASH = [process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]
    .map((base) => join(base || "", "Git", "bin", "bash.exe")).find((path) => existsSync(path));
const NODE = Bun.which("node");
const ROOT = join(HOME, "cli");
const BIN = join(HOME, "bin");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

/** Run a hook-shaped command the way Claude Code does, with only the test's folders on PATH. */
function gitBash(bin: string, command: string, env: Record<string, string> = {}, node = true) {
    const path = [bin, ...(node && NODE ? [dirname(NODE)] : []), join(SYSTEM, "System32"), SYSTEM].join(delimiter);
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
    return spawnSync(GIT_BASH!, ["-c", command], { encoding: "utf8", input: "payload", windowsHide: true, env: { ...base, PATH: path, ...env } });
}

/** A release whose launcher echoes its arguments and stdin and exits 2, like a hook that blocks. */
function fakeRelease(): string {
    const dir = join(HOME, "release");
    const pkg = join(HOME, "src", "package");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "enigma-cli", version: "9.9.9" }));
    writeFileSync(join(pkg, "bin", "enigma.mjs"), "import { readFileSync } from \"node:fs\";\nconsole.log(JSON.stringify([process.argv.slice(2), readFileSync(0, \"utf8\")]));\nprocess.exitCode = 2;\n");
    const tgz = join(dir, "enigma-cli-9.9.9.tgz");
    const tar = spawnSync(join(SYSTEM, "System32", "tar.exe"), ["-czf", tgz, "-C", dirname(pkg), "package"], { encoding: "utf8", windowsHide: true });
    if (tar.status !== 0) throw new Error(tar.stderr);
    // Any console exe that runs without arguments and needs nothing beside it stands in for the binary.
    const exe = join(dir, `enigma-win32-${process.env.PROCESSOR_ARCHITECTURE === "ARM64" ? "arm64" : "x64"}.exe`);
    copyFileSync(join(SYSTEM, "System32", "whoami.exe"), exe);
    const sum = (file: string): string => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${file.slice(dir.length + 1)}`;
    writeFileSync(join(dir, "SHA256SUMS"), `${sum(tgz)}\n${sum(exe)}\n`);
    return pathToFileURL(dir).href;
}

test.skipIf(!WINDOWS)("install.ps1 leaves an enigma command that Git Bash can run", () => {
    // CI must never skip this silently: the runner has both.
    expect(GIT_BASH).toBeTruthy();
    expect(NODE).toBeTruthy();
    const powershell = join(SYSTEM, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["path", "psmodulepath"].includes(key.toLowerCase())));
    const run = spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT], {
        encoding: "utf8",
        windowsHide: true,
        // No npm on PATH: the installer would otherwise update this machine's real global installs.
        env: {
            ...base, PATH: [join(SYSTEM, "System32"), SYSTEM].join(delimiter), ENIGMA_PREFIX: ROOT, ENIGMA_BIN_DIR: BIN,
            ENIGMA_DOWNLOAD_BASE: fakeRelease(), ENIGMA_NO_SETUP: "1", ENIGMA_NO_PATH: "1", ENIGMA_INSTALL: "", ENIGMA_INSTALL_VERSION: "",
        },
    });
    expect(run.stdout).toContain("installed enigma-cli 9.9.9");
    // The installer and the repair must write the same launcher.
    expect(readFileSync(join(BIN, "enigma"), "utf8")).toBe(bashShim(ROOT));

    const hook = gitBash(BIN, "enigma __push-guard 'a b' '%PATH%'");
    expect(hook.stderr).toBe("");
    expect(JSON.parse(hook.stdout)).toEqual([["__push-guard", "a b", "%PATH%"], "payload"]);
    // Exit 2 is how a guard blocks a command, so it has to survive the launcher.
    expect(hook.status).toBe(2);
    // The same install from cmd and PowerShell, whose launcher cannot spell an accented folder.
    const path = [BIN, dirname(NODE!), join(SYSTEM, "System32"), SYSTEM].join(delimiter);
    const cmd = spawnSync(powershell, ["-NoProfile", "-Command", "enigma --version; exit $LASTEXITCODE"], { encoding: "utf8", input: "", windowsHide: true, env: { ...base, PATH: path } });
    expect(cmd.stderr).toBe("");
    expect(cmd.stdout).toContain("--version");
    expect(cmd.status).toBe(2);
    // Without Node the launcher runs the binary.
    const binary = gitBash(BIN, "enigma", {}, false);
    expect(binary.stderr).toBe("");
    expect(binary.status).toBe(0);
}, 90_000);

test.skipIf(!WINDOWS)("an install made before the fix gets the launcher added", () => {
    const root = join(HOME, "old", "cli");
    const bin = join(HOME, "old", "bin");
    const moved = join(HOME, "moved");
    const foreign = join(HOME, "foreign");
    for (const dir of [root, bin, moved, foreign]) mkdirSync(dir, { recursive: true });
    for (const dir of [bin, moved]) writeFileSync(join(dir, "enigma.cmd"), `@echo off\r\nset "ENIGMA_ROOT=${root}"\r\n`);
    writeFileSync(join(foreign, "enigma.cmd"), "@echo off\r\nset \"ENIGMA_ROOT=C:\\elsewhere\"\r\n");
    const env = { PATH: [moved, foreign].join(delimiter) };

    expect(repairBashShim(root, env).sort()).toEqual([join(bin, "enigma"), join(moved, "enigma")].sort());
    expect(existsSync(join(foreign, "enigma"))).toBe(false);
    expect(readFileSync(join(bin, "enigma"), "utf8")).toBe(bashShim(root));
    // Idempotent, and a launcher already there is never replaced.
    writeFileSync(join(bin, "enigma"), "mine");
    expect(repairBashShim(root, env)).toEqual([]);
    expect(readFileSync(join(bin, "enigma"), "utf8")).toBe("mine");
});

test.skipIf(!WINDOWS)("the install is recognized when enigma.cmd spells its folder another way", () => {
    const real = join(HOME, "real", "cli");
    const alias = join(HOME, "alias");
    mkdirSync(real, { recursive: true });
    mkdirSync(join(HOME, "real", "bin"));
    // A junction stands in for an 8.3 short name, which not every volume generates.
    symlinkSync(join(HOME, "real"), alias, "junction");
    writeFileSync(join(HOME, "real", "bin", "enigma.cmd"), `@echo off\r\nset "ENIGMA_ROOT=${join(alias, "cli")}"\r\n`);
    expect(repairBashShim(real, { PATH: "" })).toEqual([join(HOME, "real", "bin", "enigma")]);
});

test.skipIf(!WINDOWS)("the sync that `enigma update` runs on the new version repairs the install", () => {
    const root = join(HOME, "synced", "cli");
    const bin = join(HOME, "synced", "bin");
    const pkg = join(root, "9.9.9");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(root, "current"), "9.9.9\n");
    writeFileSync(join(pkg, "package.json"), "{}");
    writeFileSync(join(pkg, "install-method"), "standalone\n");
    writeFileSync(join(bin, "enigma.cmd"), `@echo off\r\nset "ENIGMA_ROOT=${root}"\r\n`);
    const home = join(HOME, "synced", "home");
    mkdirSync(home);
    // The install is found from the running binary's own path, so the runtime has to sit where the
    // compiled one does.
    const exe = join(pkg, "bin", "enigma-bin.exe");
    copyFileSync(process.execPath, exe);
    const sync = spawnSync(exe, [join(import.meta.dir, "..", "src", "bin", "enigma.ts"), "__sync"], {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, HOME: home, USERPROFILE: home, ENIGMA_CONFIG_HOME: home, ENIGMA_ASSETS_DIR: join(pkg, "assets") },
    });
    expect(sync.status).toBe(0);
    // The binary may report the folder by its long name when the temp folder is an 8.3 short one.
    const written = readFileSync(join(bin, "enigma"), "utf8");
    expect([bashShim(root), bashShim(realpathSync.native(root))]).toContain(written);
}, 60_000);

test("nothing is written off Windows or on an npm install", () => {
    expect(repairBashShim("/x/cli", { PATH: "/x/bin" }, "linux")).toEqual([]);
    expect(repairBashShim(null, {}, "win32")).toEqual([]);
});
