/**
 * Startup recovery fails every active run and deletes every worktree, so only one daemon may run
 * it. The real case: a second daemon started while the first was still recovering wiped the
 * first one's runs and worktrees, then failed to listen with EADDRINUSE.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gateDb from "@/gate/db";
import { Paths } from "@/gate/paths";
import { spawn } from "node:child_process";
import { test, expect, afterAll } from "bun:test";
import { acquireDaemonLock, runWithOptions } from "@/gate/daemon/daemon";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

const ROOT = mkdtempSync(join(tmpdir(), "enigma-gate-daemon-lock-"));
const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });

afterAll(() => {
    holder.kill();
    rmSync(ROOT, { recursive: true, force: true });
});

test("the daemon lock is taken when free or stale, and refused while another daemon holds it", () => {
    const lock = join(ROOT, "daemon.pid.lock");
    expect(acquireDaemonLock(lock, { pid: process.pid, startedAt: null })).toBe(true);
    expect(acquireDaemonLock(lock, { pid: holder.pid! + 1, startedAt: null })).toBe(false);

    writeFileSync(lock, JSON.stringify({ pid: holder.pid }));
    expect(acquireDaemonLock(lock, { pid: process.pid, startedAt: null })).toBe(false);

    const gone = Bun.spawnSync([process.execPath, "-e", "0"]).pid;
    writeFileSync(lock, JSON.stringify({ pid: gone }));
    expect(acquireDaemonLock(lock, { pid: process.pid, startedAt: null })).toBe(true);
});

test("a daemon that finds the lock held exits without failing runs or deleting worktrees", async () => {
    const paths = Paths.withRoot(join(ROOT, "second"));
    paths.ensureDirs();
    const db = new gateDb.Database(paths.db());
    try {
        const repo = gateDb.insertRepo(db, join(ROOT, "repo"), "", "main");
        const run = gateDb.insertRun(db, repo.id, "feature", "a".repeat(40), "b".repeat(40));
        gateDb.updateRunStatus(db, run.id, "running");
        const worktree = join(paths.worktreesDir(), "repokey", run.id);
        mkdirSync(worktree, { recursive: true });
        writeFileSync(paths.daemonLock(), JSON.stringify({ pid: holder.pid }));

        await runWithOptions(paths, db);

        expect(existsSync(worktree)).toBe(true);
        expect(gateDb.getRun(db, run.id)?.status).toBe("running");
        expect(existsSync(paths.pidFile())).toBe(false);
    } finally {
        db.close();
    }
}, 60_000);

test("starting while a live daemon holds the lock leaves its socket and pid file alone and spawns nothing", async () => {
    const { startDaemon } = await import("@/gate/cli/daemonCmd");
    const paths = Paths.withRoot(join(ROOT, "busy"));
    paths.ensureDirs();
    writeFileSync(paths.daemonLock(), JSON.stringify({ pid: holder.pid }));
    writeFileSync(paths.pidFile(), JSON.stringify({ pid: holder.pid }));
    writeFileSync(paths.socket(), "");
    let spawned = false;
    process.env.ENIGMA_GATE_DAEMON_START_TIMEOUT = "300";
    try {
        await expect(startDaemon(paths, () => { spawned = true; return 0; })).rejects.toThrow(/still starting/);
    } finally {
        delete process.env.ENIGMA_GATE_DAEMON_START_TIMEOUT;
    }
    expect(spawned).toBe(false);
    expect(existsSync(paths.pidFile())).toBe(true);
    expect(existsSync(paths.socket())).toBe(true);
});
