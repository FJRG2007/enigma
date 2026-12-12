/**
 * Local savings dashboard: the http server serves the HTML shell, a JSON stats payload
 * reflecting recorded savings, and 404s anything else; URL formatting drops the port
 * only on :80; and a stale daemon pidfile is detected as not-running and cleaned up.
 * Temp HOME (set BEFORE import) isolates ~/.enigma, resolved lazily per call.
 */
import { join } from "node:path";
import { createServer } from "node:http";
import { tmpdir, homedir } from "node:os";
import { spawn } from "node:child_process";
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";

const HOME = mkdtempSync(join(tmpdir(), "enigma-dash-"));
process.env.USERPROFILE = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;
process.env.HOME = HOME;
// Keep the stats payload's update check from making a real npm request during the test.
process.env.ENIGMA_NO_UPDATE_CHECK = "1";
// The stats payload reports the version installed on disk, read from the manifest beside
// ENIGMA_ASSETS_DIR and falling back to ENIGMA_VERSION. Both are stamped by the launcher, so
// running the suite under an installed enigma would report that install instead of the
// version handed to startDashboardServer here.
delete process.env.ENIGMA_ASSETS_DIR;
delete process.env.ENIGMA_VERSION;
// Resolve the Helio pack from the in-repo vendored assets (no npm fetch) and isolate its
// managed dir, so the /api/packs route is exercised network-free.
process.env.ENIGMA_PACKS_DIR = join(HOME, "packs");
process.env.ENIGMA_HELIO_ASSETS = join(__dirname, "..", "..", "helio", "assets");

const { startDashboardServer, dashboardUrl, runningDaemon, removeHostsEntry, restartDashboardDaemon } = await import("../src/dashboard");
const { liveDashboard, liveDashboardHealth, stopDashboard, publishDashboard } = await import("../src/dashboard");
const { setEnigmaValue, readConfig } = await import("../src/config");
const { recordStats } = await import("../src/compress/ccr");
const lock = await import("../src/config-lock");

/** A port nothing is listening on: bind an ephemeral one, note it, hand it back to the OS. */
async function freePort(): Promise<number> {
    const { createServer } = await import("node:net");
    const probe = createServer();
    await new Promise<void>((res) => probe.listen(0, "127.0.0.1", () => res()));
    const port = (probe.address() as { port: number; }).port;
    await new Promise<void>((res) => probe.close(() => res()));
    return port;
}

/** A live process that is emphatically NOT the dashboard, standing in for a recycled pid. */
function decoy(): { pid: number; alive: () => boolean; kill: () => void; } {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { windowsHide: true, stdio: "ignore" });
    child.on("error", () => { /* the assertions fail on their own if it never started */ });
    return {
        pid: child.pid!,
        alive: () => { try { process.kill(child.pid!, 0); return true; } catch { return false; } },
        kill: () => child.kill(),
    };
}

// Close the recall DB the memory-API test opens first; on Windows its WAL files can stay
// briefly locked, so temp cleanup is best-effort (a leftover temp dir is harmless).
afterAll(async () => {
    try { (await import("../src/recall/db")).closeDb(); } catch { /* never opened */ }
    try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test("serves the HTML shell, a stats payload, and 404s the rest", async () => {
    recordStats(1000, 250); // one recorded compression before the snapshot is built
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const html = await fetch(`${base}/`);
        expect(html.status).toBe(200);
        expect(html.headers.get("content-type")).toContain("text/html");
        const page = await html.text();
        expect(page).toContain("<!doctype html>");
        // The chart library's attribution logo is suppressed in our own CSS.
        expect(page).toContain("#tv-attr-logo { display: none");

        // The vendored chart library is served from the loopback server (no CDN).
        const lib = await fetch(`${base}/lib/chart.min.js`);
        expect(lib.status).toBe(200);
        expect(lib.headers.get("content-type")).toContain("javascript");
        expect(await lib.text()).toContain("createChart");
        // So is every other script the page loads from /lib - a missing one breaks the palette.
        const scripts = [...page.matchAll(/<script src="\/lib\/([^"]+)"/g)].map((m) => m[1]);
        expect(scripts).toContain("enigma-primitives.js");
        for (const file of scripts) expect((await fetch(`${base}/lib/${file}`)).status).toBe(200);
        // Only the vendored files: nothing else under /lib resolves.
        expect((await fetch(`${base}/lib/index.html`)).status).toBe(404);

        const api = await fetch(`${base}/api/stats`);
        expect(api.status).toBe(200);
        const payload = await api.json() as { version: string; ui: string | null; stats: { calls: number; tokensSaved: number; }; };
        expect(payload.version).toBe("test-version");
        // The served UI bundle version drives the browser's auto-reload-on-update; the key is
        // always present (null when no on-demand bundle is installed, as in this test).
        expect("ui" in payload).toBe(true);
        expect(payload.stats.calls).toBeGreaterThanOrEqual(1);
        expect(payload.stats.tokensSaved).toBeGreaterThanOrEqual(750);

        expect((await fetch(`${base}/nope`)).status).toBe(404);
    } finally {
        server.close();
    }
});

test("re-reads the page when the bundle changes on disk (external enigma update)", async () => {
    // Point the server at a controlled assets dir so we can mutate index.html under it,
    // simulating `enigma update` swapping the @enigmax/dashboard bundle in another process.
    const assets = join(HOME, "dash-assets");
    mkdirSync(assets, { recursive: true });
    const page = join(assets, "index.html");
    writeFileSync(page, "<!doctype html><title>x</title>PAGE_ONE");
    process.env.ENIGMA_DASHBOARD_ASSETS = assets;
    const server = await startDashboardServer("v");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        expect(await (await fetch(`${base}/`)).text()).toContain("PAGE_ONE");
        // Different content AND size so the (mtime,size) cache key always changes, even if the
        // filesystem's mtime resolution is too coarse to differ between two fast writes.
        writeFileSync(page, "<!doctype html><title>x</title>PAGE_TWO_AFTER_UPDATE");
        expect(await (await fetch(`${base}/`)).text()).toContain("PAGE_TWO_AFTER_UPDATE");
    } finally {
        server.close();
        delete process.env.ENIGMA_DASHBOARD_ASSETS;
    }
});

test("settings API reads the registry and writes a setting; cross-origin writes are refused", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        // GET returns the same categories the TUI registry exposes.
        const get = await fetch(`${base}/api/settings`);
        expect(get.status).toBe(200);
        const data = await get.json() as { categories: { settings: { key: string; value: boolean; }[]; }[]; };
        const all = data.categories.flatMap((c) => c.settings);
        const commit = all.find((s) => s.key === "commit-emoji");
        expect(commit).toBeDefined();

        // POST toggles a boolean setting and the change is reflected back.
        const next = !commit!.value;
        const post = await fetch(`${base}/api/settings`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key: "commit-emoji", value: next }),
        });
        expect(post.status).toBe(200);
        const out = await post.json() as { ok: boolean; setting?: { value: boolean; }; };
        expect(out.ok).toBe(true);
        expect(out.setting?.value).toBe(next);

        // A cross-origin POST (CSRF / DNS-rebind) is rejected before any write.
        const evil = await fetch(`${base}/api/settings`, {
            method: "POST", headers: { "Content-Type": "application/json", "Origin": "http://evil.example" },
            body: JSON.stringify({ key: "commit-emoji", value: true }),
        });
        expect(evil.status).toBe(403);
    } finally {
        server.close();
    }
});

test("settings expose the dashboard port; the port API validates and persists it", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        // The settings payload carries the numeric port knobs (outside the bool/choice registry).
        const data = await (await fetch(`${base}/api/settings`)).json() as {
            dashboardPort: number; runningPort: number;
            categories: { settings: { key: string; choices: string[] | null; offChoice: string; }[]; }[];
        };
        expect(typeof data.dashboardPort).toBe("number");
        expect(data.runningPort).toBe(server.port); // the live bound port is surfaced

        // prompt-secret-mode is a two-value SELECT (redact/reject), not a switch: its offChoice
        // must NOT be one of the choices, or the UI renders it as a toggle.
        const mode = data.categories.flatMap((c) => c.settings).find((s) => s.key === "prompt-secret-mode");
        expect(mode?.choices).toEqual(["redact", "reject"]);
        expect(mode!.choices!.indexOf(mode!.offChoice)).toBe(-1);

        // A valid port persists; the next GET reflects it.
        const ok = await fetch(`${base}/api/dashboard-port`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: 8137 }),
        });
        expect(ok.status).toBe(200);
        expect((await (await fetch(`${base}/api/settings`)).json() as { dashboardPort: number; }).dashboardPort).toBe(8137);

        // Out-of-range is rejected, and a cross-origin write is refused before any change.
        expect((await fetch(`${base}/api/dashboard-port`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: 99999 }) })).status).toBe(400);
        expect((await fetch(`${base}/api/dashboard-port`, { method: "POST", headers: { "Content-Type": "application/json", "Origin": "http://evil.example" }, body: JSON.stringify({ value: 3000 }) })).status).toBe(403);
    } finally {
        server.close();
    }
});

test("a PIN-locked setting refuses a write made through the live dashboard API", async () => {
    rmSync(lock.lockFilePath(), { force: true });
    lock.createPin("fixture-pin-1234");
    lock.lockFields({ dashboardPort: 8137 });
    lock.unlockWithPin("not-the-pin"); // drop the unlock: an agent's request handler never has it

    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const res = await fetch(`${base}/api/dashboard-port`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: 9999 }),
        });
        expect(res.status).toBe(409);
        const body = await res.json() as { ok: boolean; error: string; };
        expect(body.ok).toBe(false);
        expect(body.error).toMatch(/locked with a PIN/);
        // The refused write never reached disk: the pinned value still reads back.
        expect(readConfig().config.dashboardPort).toBe(8137);
    } finally {
        server.close();
        rmSync(lock.lockFilePath(), { force: true });
    }
});

test("status API reports the configured state of each system", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const res = await fetch(`${base}/api/status`);
        expect(res.status).toBe(200);
        const data = await res.json() as { systems: { compress: boolean; outputStyle: string; minimalCode: string; proxy: boolean; proxyStats: { calls: number; }; security: { guardProtects: string[]; }; skills: { enigma: number; }; }; };
        const s = data.systems;
        expect(typeof s.compress).toBe("boolean");
        expect(typeof s.outputStyle).toBe("string");
        expect(typeof s.minimalCode).toBe("string");
        expect(typeof s.proxy).toBe("boolean");
        expect(typeof s.proxyStats.calls).toBe("number");
        expect(Array.isArray(s.security.guardProtects)).toBe(true);
        // The 17 bundled enigma skills are always known, even with no agents installed.
        expect(s.skills.enigma).toBeGreaterThanOrEqual(1);
    } finally {
        server.close();
    }
});

test("recall API deletes one memory and a multi-selection of them", async () => {
    setEnigmaValue("recall", true, "global");
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    const post = (body: unknown): Promise<Response> => fetch(`${base}/api/recall`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const list = async (): Promise<{ id: number; title: string; }[]> => (
        await (await fetch(`${base}/api/recall?project=del-test`)).json() as { items: { id: number; title: string; }[]; }
    ).items;
    try {
        for (const title of ["one", "two", "three"]) {
            expect((await post({ op: "create", title, project: "del-test" })).status).toBe(200);
        }
        const ids = (await list()).map((i) => i.id);
        expect(ids.length).toBe(3);

        // Single delete: the row's trash button posts { id }.
        expect((await (await post({ op: "delete", id: ids[0] })).json() as { ok: boolean; }).ok).toBe(true);
        expect((await list()).map((i) => i.id)).toEqual(ids.slice(1));

        // Bulk delete: the multi-select posts { ids }. The array has to survive the POST
        // boundary, or the whole selection reads downstream as no id at all.
        expect((await (await post({ op: "delete", ids: ids.slice(1) })).json() as { ok: boolean; }).ok).toBe(true);
        expect(await list()).toEqual([]);

        // No id in either shape is still an error, not a silent no-op.
        expect((await post({ op: "delete" })).status).toBe(400);
    } finally {
        server.close();
    }
});

test("provider-status proxy rejects a provider with no statuspage", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        // opencode has no public statuspage -> deterministic, no network involved.
        const res = await fetch(`${base}/api/provider-status?provider=opencode`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ error: "unsupported" });
    } finally {
        server.close();
    }
});

test("skills API lists enigma skills and disable/enable round-trips", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const get = await fetch(`${base}/api/skills`);
        expect(get.status).toBe(200);
        const data = await get.json() as { skills: { name: string; source: string; discarded: boolean; update: string | null; }[]; };
        const git = data.skills.find((s) => s.name === "git-policy");
        expect(git).toBeDefined();
        expect(git!.source).toBe("enigma");

        // "read" returns the skill's SKILL.md content for the inline editor.
        const read = await fetch(`${base}/api/skills`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "git-policy", action: "read" }),
        });
        const rout = await read.json() as { ok: boolean; content?: string; };
        expect(rout.ok).toBe(true);
        expect(rout.content).toContain("name: git-policy");

        // Disable then re-read: the skill comes back flagged discarded.
        const post = await fetch(`${base}/api/skills`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "git-policy", action: "disable" }),
        });
        expect(post.status).toBe(200);
        const out = await post.json() as { ok: boolean; skills?: { name: string; discarded: boolean; }[]; };
        expect(out.ok).toBe(true);
        expect(out.skills?.find((s) => s.name === "git-policy")?.discarded).toBe(true);

        // A cross-origin request to the skills write surface is refused.
        const evil = await fetch(`${base}/api/skills`, {
            method: "POST", headers: { "Content-Type": "application/json", "Origin": "http://evil.example" },
            body: JSON.stringify({ name: "git-policy", action: "enable" }),
        });
        expect(evil.status).toBe(403);
    } finally {
        server.close();
    }
});

test("packs API lists the Helio pack and a cross-origin write is refused", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const get = await fetch(`${base}/api/packs`);
        expect(get.status).toBe(200);
        const data = await get.json() as { packs: { id: string; installed: boolean; resolvedAccount?: string; accounts?: unknown[]; }[]; };
        const helio = data.packs.find((p) => p.id === "helio");
        expect(helio).toBeDefined();
        expect(helio!.installed).toBe(true); // resolved from the vendored assets
        // The seeding account is surfaced for the picker.
        expect(helio!.resolvedAccount).toBe("default");
        expect(Array.isArray(helio!.accounts)).toBe(true);

        // set-account with "" clears the pin (always valid); the pack follows the active account.
        const setAcct = await fetch(`${base}/api/packs`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: "helio", action: "set-account", value: "" }),
        });
        expect((await setAcct.json() as { ok: boolean; }).ok).toBe(true);

        // "launch" returns the command to run (the browser cannot spawn an agent).
        const launch = await fetch(`${base}/api/packs`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: "helio", action: "launch" }),
        });
        const lout = await launch.json() as { ok: boolean; command?: string; };
        expect(lout.ok).toBe(true);
        expect(lout.command).toBe("enigma helio");

        // A cross-origin request to the packs write surface is refused.
        const evil = await fetch(`${base}/api/packs`, {
            method: "POST", headers: { "Content-Type": "application/json", "Origin": "http://evil.example" },
            body: JSON.stringify({ id: "helio", action: "remove" }),
        });
        expect(evil.status).toBe(403);
    } finally {
        server.close();
    }
});

test("ssh API adds a connection, builds the connect command, and refuses cross-origin writes", async () => {
    const server = await startDashboardServer("test-version");
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const add = await fetch(`${base}/api/ssh`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "add", alias: "server1", serverName: "web-prod", host: "203.0.113.10", user: "root", password: "hunter2" }),
        });
        const aout = await add.json() as { ok: boolean; connections?: { alias: string; name?: string; hasPassword: boolean; }[]; };
        expect(aout.ok).toBe(true);
        const conn = aout.connections!.find((c) => c.alias === "server1")!;
        expect(conn.name).toBe("web-prod"); // the second connect key round-trips
        expect(conn.hasPassword).toBe(true); // stored, never echoed back
        expect((conn as Record<string, unknown>).password).toBeUndefined();

        const list = await fetch(`${base}/api/ssh`);
        expect(list.status).toBe(200);
        expect((await list.json() as { connections: unknown[]; }).connections.length).toBe(1);

        const connect = await fetch(`${base}/api/ssh`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "connect", alias: "server1" }),
        });
        expect((await connect.json() as { command?: string; }).command).toBe("enigma ssh server1");

        // A named tunnel is saved on the connection so it can be run by name.
        const fwd = await fetch(`${base}/api/ssh`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "forward-add", alias: "server1", spec: "9090:5432", name: "pg" }),
        });
        const fout = await fwd.json() as { ok: boolean; connections?: { alias: string; forwards?: { name?: string; }[]; }[]; };
        expect(fout.ok).toBe(true);
        expect(fout.connections!.find((c) => c.alias === "server1")!.forwards![0]!.name).toBe("pg");

        // A standalone tunnel is created and listed with its live status (separate from a server).
        const tadd = await fetch(`${base}/api/ssh`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "tunnel-add", tunnelName: "redis", tunnelServer: "server1", tunnelSpec: "6380:6379" }),
        });
        const tout = await tadd.json() as { ok: boolean; tunnels?: { name: string; server: string; active: boolean; spec: string; }[]; };
        expect(tout.ok).toBe(true);
        const rt = tout.tunnels!.find((t) => t.name === "redis")!;
        expect(rt.server).toBe("server1");
        expect(rt.active).toBe(false);
        expect(rt.spec).toBe("6380:localhost:6379");

        const evil = await fetch(`${base}/api/ssh`, {
            method: "POST", headers: { "Content-Type": "application/json", "Origin": "http://evil.example" },
            body: JSON.stringify({ action: "remove", alias: "server1" }),
        });
        expect(evil.status).toBe(403);
    } finally {
        server.close();
    }
});

test("restartDashboardDaemon is a no-op (never spawns) when no daemon is running", () => {
    // No pidfile at all: nothing to restart.
    expect(restartDashboardDaemon()).toBe(false);
    // A pidfile pointing at a dead pid is treated as not-running and cleaned up, still no spawn.
    const daemonPath = join(homedir(), ".enigma", "dashboard.json");
    mkdirSync(join(homedir(), ".enigma"), { recursive: true });
    writeFileSync(daemonPath, JSON.stringify({ pid: 2147483646, port: 80, url: "http://localhost", startedAt: 1 }));
    expect(restartDashboardDaemon()).toBe(false);
    expect(runningDaemon()).toBeNull(); // the stale pidfile was cleared
});

test("restartDashboardDaemon leaves a FOREGROUND dashboard alone", () => {
    // The daemon and a foreground `enigma dashboard` publish the same pidfile. Restarting the
    // foreground one (as `enigma update` does) kills the process the user's terminal is blocked
    // on and respawns it detached: the terminal comes back and the dashboard keeps serving with
    // no Ctrl+C left to reach it. A live pid is needed here - the guard has to reject the record
    // before anything is killed.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { windowsHide: true, stdio: "ignore" });
    child.on("error", () => { /* the assertions below fail on their own if it never started */ });
    const pidfile = join(homedir(), ".enigma", "dashboard.json");
    mkdirSync(join(homedir(), ".enigma"), { recursive: true });
    try {
        writeFileSync(pidfile, JSON.stringify({ pid: child.pid, port: 80, url: "http://enigma", startedAt: 1, kind: "foreground" }));
        expect(restartDashboardDaemon()).toBe(false);
        // Untouched: a restart would have killed it and cleared the record.
        expect(existsSync(pidfile)).toBe(true);
        expect(runningDaemon()?.pid).toBe(child.pid);
    } finally {
        child.kill();
    }
});

test("removeHostsEntry strips only the enigma mapping and leaves other hosts intact", () => {
    const hostsPath = join(homedir(), "hosts-test");
    process.env.ENIGMA_HOSTS_FILE = hostsPath;
    try {
        writeFileSync(hostsPath, [
            "127.0.0.1 localhost",
            "# enigma-dashboard (managed by enigma; remove to disable http://enigma)",
            "127.0.0.1 enigma",
            "10.0.0.5 internal.example",
            "",
        ].join("\n"));
        const r = removeHostsEntry();
        expect(r.ok).toBe(true);
        const after = readFileSync(hostsPath, "utf8");
        expect(after).not.toContain("enigma");
        expect(after).toContain("127.0.0.1 localhost");
        expect(after).toContain("10.0.0.5 internal.example");
        // Idempotent: a second removal is a no-op.
        expect(removeHostsEntry().ok).toBe(true);
    } finally {
        delete process.env.ENIGMA_HOSTS_FILE;
    }
});

test("dashboardUrl omits the port only on :80", () => {
    expect(dashboardUrl(80)).not.toContain(":80");
    expect(dashboardUrl(24282)).toContain(":24282");
    expect(dashboardUrl(24282)).toMatch(/^http:\/\//);
});

test("a record whose port answers nothing is a phantom, not a running dashboard", async () => {
    // The bug this guards: a pid is only a number, and once the dashboard dies the OS hands that
    // number to the next process. The record then names a LIVE pid, so the old liveness probe
    // said "already running" and `enigma dashboard` printed a URL that answered nothing - which
    // is what made opening the dashboard work only sometimes.
    const d = decoy();
    try {
        publishDashboard({ pid: d.pid, port: await freePort(), url: "http://localhost:1", startedAt: Date.now(), kind: "daemon" });
        expect(runningDaemon()).not.toBeNull();       // the pid IS alive - that was never the question
        expect(await liveDashboard()).toBeNull();     // but nothing serves there
        expect(existsSync(join(homedir(), ".enigma", "dashboard.json"))).toBe(false);
    } finally {
        d.kill();
    }
});

test("stopDashboard refuses to kill a process that only inherited the pid", async () => {
    const d = decoy();
    try {
        publishDashboard({ pid: d.pid, port: await freePort(), url: "http://localhost:1", startedAt: Date.now(), kind: "daemon" });
        expect(await stopDashboard()).toBeNull();
        expect(d.alive()).toBe(true);
    } finally {
        d.kill();
    }
});

test("liveDashboard confirms a server that really is serving", async () => {
    const server = await startDashboardServer("probe-version");
    const stop = publishDashboard({ pid: process.pid, port: server.port, url: server.url, startedAt: Date.now(), kind: "foreground" });
    try {
        const live = await liveDashboard();
        expect(live?.port).toBe(server.port);
        // /health names the service so a foreign listener on the port cannot pass for it.
        const health = await (await fetch(`http://127.0.0.1:${server.port}/health`)).json() as { service: string; pid: number; };
        expect(health.service).toBe("enigma-dashboard");
        expect(health.pid).toBe(process.pid);
        // The version the server reports is what it is SERVING, not what the CLI is - that gap is
        // how an updated CLI opens an old dashboard, so the caller gets it back to say so.
        const withHealth = await liveDashboardHealth();
        expect(withHealth?.rec.port).toBe(server.port);
        expect(withHealth?.version).toBe("probe-version");
    } finally {
        stop();
        server.close();
    }
});

test("a dashboard older than the service marker stays recognizable", async () => {
    // The bug this guards: /health gained `service` in the same era the record gained `beat`,
    // so a daemon predating both writes a beatless record that runningDaemon deliberately
    // passes through for this probe to settle - and the probe then rejected it for missing the
    // very field its version never sent. Clearing the record settled nothing: it left a server
    // still listening on the port, which `stop` then reported as absent and `restart` could not
    // replace. Seen in the field as a 1.26.0 daemon whose newer routes all answered 404.
    const file = join(homedir(), ".enigma", "dashboard.json");
    // The probe leaves a keep-alive socket behind, and `close()` alone waits on it - so drop the
    // idle connections and await the callback, or the handle outlives the test and stalls teardown.
    const serve = async (body: unknown): Promise<{ port: number; close: () => Promise<void>; }> => {
        const port = await freePort();
        const server = createServer((req, res) => {
            if (req.url !== "/health") { res.writeHead(404).end(); return; }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(body));
        });
        await new Promise<void>((ready) => server.listen(port, "127.0.0.1", ready));
        return {
            port,
            close: () => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
        };
    };
    const record = (port: number): void => {
        mkdirSync(join(homedir(), ".enigma"), { recursive: true });
        writeFileSync(file, JSON.stringify({ pid: process.pid, port, url: `http://localhost:${port}`, startedAt: 1 }));
    };

    const old = await serve({ status: "ok", version: "1.26.0" });
    try {
        record(old.port);
        expect((await liveDashboard())?.port).toBe(old.port);
        expect(existsSync(file)).toBe(true);
    } finally {
        await old.close();
    }

    // The weaker evidence is still evidence: something else holding the port does not pass,
    // so the record is cleared and no unrelated process can be signalled in its name. A version
    // that is present but empty is no evidence either.
    for (const body of [{ status: "ok" }, { status: "ok", version: "" }]) {
        const foreign = await serve(body);
        try {
            record(foreign.port);
            expect(await liveDashboard()).toBeNull();
            expect(existsSync(file)).toBe(false);
        } finally {
            await foreign.close();
        }
    }

    // And the accommodation is scoped to the records that need it. A record WITH a beat was
    // written by a server that names the service, so a body missing it is a foreign listener on a
    // port the record no longer owns - one carrying no `pid` for the cross-check to contradict.
    // Accepting it is how `stop` came to signal whatever process inherited the number.
    const modern = await serve({ status: "ok", version: "1.26.0" });
    const stop = publishDashboard({ pid: process.pid, port: modern.port, url: `http://localhost:${modern.port}`, startedAt: 1, kind: "daemon" });
    try {
        expect(await liveDashboard()).toBeNull();
        expect(existsSync(file)).toBe(false);
    } finally {
        stop();
        await modern.close();
    }
});

test("a record whose heartbeat stopped reads as not running", () => {
    const d = decoy();
    try {
        // Same live pid, but the beat is older than the window: the process that wrote it is gone.
        writeFileSync(
            join(homedir(), ".enigma", "dashboard.json"),
            JSON.stringify({ pid: d.pid, port: 80, url: "http://enigma", startedAt: 1, kind: "daemon", beat: Date.now() - 600_000 }),
        );
        expect(runningDaemon()).toBeNull();
    } finally {
        d.kill();
    }
});

test("restartDashboardDaemon does not resurrect a daemon under on-demand", () => {
    // `enigma update` restarts the daemon so it picks up the new binary. Only `always` has one:
    // doing it under on-demand turns a leftover record into a permanent background server on a
    // fresh port, which is how one machine ends up with several dashboards fighting for 24282.
    const previous = readConfig().config.dashboard;
    const d = decoy();
    try {
        setEnigmaValue("dashboard", "on-demand", "global");
        publishDashboard({ pid: d.pid, port: 80, url: "http://enigma", startedAt: Date.now(), kind: "daemon" });
        expect(restartDashboardDaemon()).toBe(false);
        expect(d.alive()).toBe(true);
    } finally {
        setEnigmaValue("dashboard", previous, "global");
        d.kill();
    }
});

test("a stale daemon pidfile reads as not running and is cleaned up", () => {
    const dir = join(homedir(), ".enigma");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const pidfile = join(dir, "dashboard.json");
    // A pid that cannot exist: signal-0 probe yields ESRCH (dead), not EPERM (alive).
    writeFileSync(pidfile, JSON.stringify({ pid: 2147483646, port: 80, url: "http://enigma", startedAt: 0 }));
    expect(runningDaemon()).toBeNull();
    expect(existsSync(pidfile)).toBe(false);
});
