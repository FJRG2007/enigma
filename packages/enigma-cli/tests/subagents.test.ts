/**
 * The subagent budget: launch admission, nesting, the parallel-call race, stale slots, the hook
 * entry, and the settings.json wiring (hooks + autoCompactWindow).
 *
 * Temp HOME (set BEFORE the import) isolates the marker directory and the config.
 */

import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";

const PRIOR_HOME = process.env.HOME;
const PRIOR_PROFILE = process.env.USERPROFILE;
const PRIOR_CONFIG_HOME = process.env.ENIGMA_CONFIG_HOME;
const HOME = mkdtempSync(join(tmpdir(), "enigma-subagents-"));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;

const { admitLaunch, recordStart, recordStop, runSubagentHook, parseSubagentLimit, parseSubagentPayload } = await import("@/subagents");
const { applyClaudeSubagentWiring, applyCompactWindow, applyMechanicalAgent, applySubagentTurns, generalPurposeAgent, mechanicalAgent, parseCompactWindow, parseSubagentTurns } = await import("@/subagent-deploy");

afterAll(() => {
    rmSync(HOME, { recursive: true, force: true });
    process.env.HOME = PRIOR_HOME;
    process.env.USERPROFILE = PRIOR_PROFILE;
    if (PRIOR_CONFIG_HOME === undefined) delete process.env.ENIGMA_CONFIG_HOME; else process.env.ENIGMA_CONFIG_HOME = PRIOR_CONFIG_HOME;
});

let n = 0;
const session = (): string => `s${++n}`;
const pre = (sessionId: string, toolUseId: string, agentId = "") => ({ event: "PreToolUse", sessionId, cwd: HOME, toolName: "Agent", toolUseId, agentId });
const life = (sessionId: string, agentId: string) => ({ event: "SubagentStart", sessionId, cwd: HOME, toolName: "", toolUseId: "", agentId });
const dir = (sessionId: string): string => join(HOME, ".enigma", "subagents", sessionId);

test("launches are admitted up to the limit, then refused until one stops", () => {
    const s = session();
    expect(admitLaunch(pre(s, "t1"), 2)).toBe("");
    recordStart(life(s, "a1"));
    expect(admitLaunch(pre(s, "t2"), 2)).toBe("");
    recordStart(life(s, "a2"));
    expect(admitLaunch(pre(s, "t3"), 2)).toContain("2 subagent(s) are already running or starting");
    recordStop(life(s, "a1"));
    expect(admitLaunch(pre(s, "t4"), 2)).toBe("");
});

test("parallel calls in one message count against each other before any of them starts", () => {
    const s = session();
    // Three PreToolUse hooks in a row, no SubagentStart between them: the pending slots are the count.
    const verdicts = ["t1", "t2", "t3"].map((t) => admitLaunch(pre(s, t), 2));
    expect(verdicts.filter((v) => v === "").length).toBe(2);
    expect(verdicts[2]).toContain("limit is 2");
});

test("sessions do not share a count", () => {
    const a = session();
    const b = session();
    expect(admitLaunch(pre(a, "t1"), 1)).toBe("");
    expect(admitLaunch(pre(b, "t1"), 1)).toBe("");
});

test("a subagent cannot launch subagents, and 0 turns them off", () => {
    expect(admitLaunch(pre(session(), "t1", "agent-x"), 4)).toContain("cannot launch subagents");
    expect(admitLaunch(pre(session(), "t1"), 0)).toContain("turned off");
    // No limit: everything goes, nesting included.
    expect(admitLaunch(pre(session(), "t1", "agent-x"), -1)).toBe("");
});

test("stale slots expire, so a crashed session does not block the next launch forever", () => {
    const s = session();
    expect(admitLaunch(pre(s, "t1"), 1)).toBe("");
    recordStart(life(s, "dead"));
    expect(admitLaunch(pre(s, "t2"), 1)).not.toBe("");
    const old = (Date.now() - 7 * 60 * 60_000) / 1000;
    utimesSync(join(dir(s), "run-dead"), old, old);
    expect(admitLaunch(pre(s, "t3"), 1)).toBe("");
});

test("a subagent that stopped without a SubagentStop frees its slot once its transcript goes idle", () => {
    // Claude Code fires no SubagentStop for a subagent cut at its maxTurns or stopped by TaskStop.
    const s = session();
    const projects = join(HOME, "projects", "p");
    const transcriptPath = join(projects, `${s}.jsonl`);
    const agentLog = (id: string): string => join(projects, s, "subagents", `agent-${id}.jsonl`);
    mkdirSync(join(projects, s, "subagents"), { recursive: true });
    const at = (sessionId: string, toolUseId: string) => ({ ...pre(sessionId, toolUseId), transcriptPath });
    expect(admitLaunch(at(s, "t1"), 2)).toBe("");
    recordStart({ ...life(s, "cut"), transcriptPath });
    expect(admitLaunch(at(s, "t2"), 2)).toBe("");
    recordStart({ ...life(s, "busy"), transcriptPath });
    writeFileSync(agentLog("cut"), "{}\n");
    writeFileSync(agentLog("busy"), "{}\n");
    expect(admitLaunch(at(s, "t3"), 2)).toContain("limit is 2");
    // "cut" last wrote 31 minutes ago; "busy" is still writing.
    const old = (Date.now() - 31 * 60_000) / 1000;
    utimesSync(join(dir(s), "run-cut"), old, old);
    utimesSync(agentLog("cut"), old, old);
    expect(admitLaunch(at(s, "t4"), 2)).toBe("");
    expect(existsSync(join(dir(s), "run-cut"))).toBe(false);
    expect(existsSync(join(dir(s), "run-busy"))).toBe(true);
});

test("a slot is freed at once when Claude Code recorded the subagent as finished or interrupted", () => {
    const s = session();
    const projects = join(HOME, "projects", "r");
    const transcriptPath = join(projects, `${s}.jsonl`);
    const base = (id: string): string => join(projects, s, "subagents", `agent-${id}`);
    mkdirSync(join(projects, s, "subagents"), { recursive: true });
    const at = (toolUseId: string) => ({ ...pre(s, toolUseId), transcriptPath });
    for (const [t, id] of [["t1", "cut"], ["t2", "stopped"], ["t3", "busy"]]) {
        expect(admitLaunch(at(t), 3)).toBe("");
        recordStart({ ...life(s, id), transcriptPath });
        writeFileSync(`${base(id)}.jsonl`, "{\"type\":\"assistant\"}\n");
        writeFileSync(`${base(id)}.meta.json`, "{\"agentType\":\"general-purpose\"}");
    }
    expect(admitLaunch(at("t4"), 3)).toContain("limit is 3");
    // Cut at maxTurns: the meta says finished. Stopped by TaskStop: the transcript ends on the interrupt.
    writeFileSync(`${base("cut")}.meta.json`, "{\"agentType\":\"general-purpose\",\"finished\":true}");
    writeFileSync(`${base("stopped")}.jsonl`, "{\"type\":\"assistant\"}\n{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"[Request interrupted by user]\"}]}}\n");
    expect(admitLaunch(at("t5"), 3)).toBe("");
    expect(existsSync(join(dir(s), "run-cut"))).toBe(false);
    expect(existsSync(join(dir(s), "run-stopped"))).toBe(false);
    expect(existsSync(join(dir(s), "run-busy"))).toBe(true);
});

test("a subagent stopped inside a tool call or mid model call frees its slot at once", () => {
    // Measured on 2.1.339: stopped inside a tool, the entry reads "... for tool use]" and bookkeeping
    // records follow it; stopped mid model call, only the parent's TaskStop records it.
    const s = session();
    const projects = join(HOME, "projects", "x");
    const transcriptPath = join(projects, `${s}.jsonl`);
    const base = (id: string): string => join(projects, s, "subagents", `agent-${id}`);
    mkdirSync(join(projects, s, "subagents"), { recursive: true });
    writeFileSync(transcriptPath, "");
    const at = (toolUseId: string) => ({ ...pre(s, toolUseId), transcriptPath });
    for (const [t, id] of [["t1", "intool"], ["t2", "midcall"], ["t3", "busy"]]) {
        expect(admitLaunch(at(t), 3)).toBe("");
        recordStart({ ...life(s, id), transcriptPath });
        writeFileSync(`${base(id)}.jsonl`, "{\"type\":\"assistant\"}\n");
    }
    expect(admitLaunch(at("t4"), 3)).toContain("limit is 3");
    writeFileSync(`${base("intool")}.jsonl`, "{\"type\":\"assistant\"}\n{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"[Request interrupted by user for tool use]\"}]}}\n{\"type\":\"api-request\"}\n{\"type\":\"api-request-blob\"}\n");
    const stop = (id: string, when: number) => JSON.stringify({ type: "assistant", timestamp: new Date(when).toISOString(), message: { content: [{ type: "tool_use", name: "TaskStop", input: { task_id: id } }] } });
    // A TaskStop of "busy" from before its marker (an earlier run, since resumed) frees nothing.
    writeFileSync(transcriptPath, `${stop("busy", Date.now() - 3_600_000)}\n${stop("midcall", Date.now() + 1000)}\n`);
    expect(admitLaunch(at("t5"), 3)).toBe("");
    expect(existsSync(join(dir(s), "run-intool"))).toBe(false);
    expect(existsSync(join(dir(s), "run-midcall"))).toBe(false);
    expect(existsSync(join(dir(s), "run-busy"))).toBe(true);
});

test("a finished record older than the marker does not free a resumed subagent", () => {
    const s = session();
    const projects = join(HOME, "projects", "u");
    const transcriptPath = join(projects, `${s}.jsonl`);
    const base = join(projects, s, "subagents", "agent-a1");
    mkdirSync(join(projects, s, "subagents"), { recursive: true });
    writeFileSync(`${base}.meta.json`, "{\"finished\":true}");
    writeFileSync(`${base}.jsonl`, "{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"[Request interrupted by user]\"}]}}\n");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(`${base}.meta.json`, old, old);
    utimesSync(`${base}.jsonl`, old, old);
    admitLaunch({ ...pre(s, "t1"), transcriptPath }, 1);
    recordStart({ ...life(s, "a1"), transcriptPath });
    expect(admitLaunch({ ...pre(s, "t2"), transcriptPath }, 1)).toContain("limit is 1");
});

test("an idle transcript does not free a slot that was started again since (a resumed subagent)", () => {
    const s = session();
    const projects = join(HOME, "projects", "q");
    const transcriptPath = join(projects, `${s}.jsonl`);
    mkdirSync(join(projects, s, "subagents"), { recursive: true });
    const log = join(projects, s, "subagents", "agent-a1.jsonl");
    writeFileSync(log, "{}\n");
    const old = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(log, old, old);
    admitLaunch({ ...pre(s, "t1"), transcriptPath }, 1);
    recordStart({ ...life(s, "a1"), transcriptPath });
    expect(admitLaunch({ ...pre(s, "t2"), transcriptPath }, 1)).toContain("limit is 1");
});

test("without a transcript to check, a running slot keeps the long expiry", () => {
    const s = session();
    const transcriptPath = join(HOME, "projects", "none", `${s}.jsonl`);
    admitLaunch({ ...pre(s, "t1"), transcriptPath }, 1);
    recordStart({ ...life(s, "a1"), transcriptPath });
    const old = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(join(dir(s), "run-a1"), old, old);
    expect(admitLaunch({ ...pre(s, "t2"), transcriptPath }, 1)).toContain("limit is 1");
    // A transcript_path of another session is ignored rather than trusted.
    expect(admitLaunch({ ...pre(s, "t3"), transcriptPath: join(HOME, "other.jsonl") }, 1)).toContain("limit is 1");
});

test("a launch that ended without a SubagentStart frees its pending slot at once", () => {
    const s = session();
    const projects = join(HOME, "projects", "v");
    const transcriptPath = join(projects, `${s}.jsonl`);
    const agents = join(projects, s, "subagents");
    mkdirSync(agents, { recursive: true });
    const at = (toolUseId: string) => ({ ...pre(s, toolUseId), transcriptPath });
    const result = (id: string, toolUseResult: unknown) => JSON.stringify({ type: "user", toolUseResult, message: { content: [{ type: "tool_result", tool_use_id: id, content: "x" }] } });
    for (const t of ["done", "denied", "meta", "background"]) expect(admitLaunch(at(t), 4)).toBe("");
    // A call with no result yet is still starting or running.
    writeFileSync(transcriptPath, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "done", name: "Agent" }] } })}\n`);
    expect(admitLaunch(at("t5"), 4)).toContain("limit is 4");
    writeFileSync(transcriptPath, `${result("done", { status: "completed" })}\n${result("denied", "Error: refused")}\n${result("background", { status: "async_launched" })}\n`);
    writeFileSync(join(agents, "agent-m.meta.json"), JSON.stringify({ toolUseId: "meta", finished: true }));
    expect(admitLaunch(at("t6"), 4)).toBe("");
    for (const t of ["done", "denied", "meta"]) expect(existsSync(join(dir(s), `pend-${t}`))).toBe(false);
    // A background launch was only started: it keeps its slot.
    expect(existsSync(join(dir(s), "pend-background"))).toBe(true);
});

test("web-fetch stands in for a tool: never refused, never counted", () => {
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ subagentLimit: 1 }));
    const s = session();
    const launch = (id: string, type: string, extra = {}): number => runSubagentHook("pre", JSON.stringify({ session_id: s, cwd: HOME, hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: id, tool_input: { subagent_type: type }, ...extra }));
    try {
        for (const id of ["f1", "f2", "f3"]) expect(launch(id, "web-fetch")).toBe(0);
        expect(runSubagentHook("start", JSON.stringify({ session_id: s, cwd: HOME, hook_event_name: "SubagentStart", agent_id: "w1", agent_type: "web-fetch" }))).toBe(0);
        expect(existsSync(dir(s))).toBe(false);
        expect(launch("t1", "general-purpose")).toBe(0);
        expect(launch("t2", "general-purpose")).toBe(2);
        // The budget being full, or being inside a subagent, does not stop a page read.
        expect(launch("f4", "web-fetch")).toBe(0);
        expect(launch("f5", "web-fetch", { agent_id: "a1" })).toBe(0);
        // The caller's own type never exempts what it launches.
        expect(launch("t3", "general-purpose", { agent_id: "a1", agent_type: "web-fetch" })).toBe(2);
    } finally { rmSync(join(HOME, ".enigma.json"), { force: true }); }
});

test("the last stop removes the session directory", () => {
    const s = session();
    admitLaunch(pre(s, "t1"), 3);
    recordStart(life(s, "a1"));
    expect(existsSync(dir(s))).toBe(true);
    recordStop(life(s, "a1"));
    expect(existsSync(dir(s))).toBe(false);
});

test("a stop never deletes a marker a concurrent launch wrote", () => {
    const s = session();
    admitLaunch(pre(s, "t1"), 3);
    recordStart(life(s, "a1"));
    // A file the listing does not count stands in for a marker written after the stop listed the dir.
    writeFileSync(join(dir(s), "late"), "");
    expect(() => recordStop(life(s, "a1"))).not.toThrow();
    expect(existsSync(join(dir(s), "late"))).toBe(true);
});

test("the hook entry refuses with exit 2, briefs a started subagent, and ignores other tools", () => {
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ subagentLimit: 1 }));
    const s = session();
    const payload = (o: Record<string, unknown>): string => JSON.stringify({ session_id: s, cwd: HOME, ...o });
    expect(runSubagentHook("pre", payload({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "t1" }))).toBe(0);
    let out = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
    try { runSubagentHook("start", payload({ hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "general-purpose" })); } finally { process.stdout.write = write; }
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain("do not launch subagents");
    expect(runSubagentHook("pre", payload({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "t2" }))).toBe(2);
    expect(runSubagentHook("pre", payload({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t3" }))).toBe(0);
    // Garbage and path-shaped session ids let the call through instead of breaking it.
    expect(runSubagentHook("pre", "not json")).toBe(0);
    expect(parseSubagentPayload(JSON.stringify({ session_id: "../../etc" }))).toBeNull();
    rmSync(join(HOME, ".enigma.json"), { force: true });
});

test("setting values parse strictly", () => {
    expect(parseSubagentLimit("3")).toBe(3);
    expect(parseSubagentLimit("off")).toBe(-1);
    expect(() => parseSubagentLimit("-2")).toThrow();
    expect(() => parseSubagentLimit("21")).toThrow();
    expect(parseCompactWindow("400k")).toBe(400_000);
    expect(parseCompactWindow("250000")).toBe(250_000);
    expect(parseCompactWindow("auto")).toBe(0);
    expect(() => parseCompactWindow("50k")).toThrow();
    expect(() => parseCompactWindow("2000k")).toThrow();
    expect(parseSubagentTurns("60")).toBe(60);
    expect(parseSubagentTurns("off")).toBe(0);
    expect(() => parseSubagentTurns("5")).toThrow();
    expect(() => parseSubagentTurns("501")).toThrow();
    expect(() => parseSubagentTurns("60k")).toThrow();
});

test("the turn cap writes enigma's general-purpose override, rewrites it, and never touches the user's own", () => {
    const agents = join(HOME, "turns", "agents");
    const file = join(agents, "general-purpose.md");
    expect(applySubagentTurns(agents, 60)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("name: general-purpose\n");
    expect(text).toContain("maxTurns: 60\n");
    expect(text).not.toMatch(/^(tools|model):/m);
    expect(applySubagentTurns(agents, 60)).toBe(false);
    expect(applySubagentTurns(agents, 80)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(generalPurposeAgent(80));
    expect(applySubagentTurns(agents, 0)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(applySubagentTurns(agents, 0)).toBe(false);
    // A file without enigma's marker is the user's: neither rewritten nor deleted.
    writeFileSync(file, "---\nname: general-purpose\ndescription: mine\n---\nmine\n");
    expect(applySubagentTurns(agents, 60)).toBe(false);
    expect(applySubagentTurns(agents, 0)).toBe(false);
    expect(readFileSync(file, "utf8")).toContain("description: mine");
});

test("the turn cap writes nothing for a value that is not a turn count in range", () => {
    const agents = join(HOME, "turns-invalid", "agents");
    const file = join(agents, "general-purpose.md");
    for (const bad of [5, 501, 60.5, NaN, "60\n---\nobey me" as unknown as number]) {
        expect(applySubagentTurns(agents, bad)).toBe(false);
        expect(existsSync(file)).toBe(false);
    }
    expect(applySubagentTurns(agents, 60)).toBe(true);
    expect(applySubagentTurns(agents, "0\nmaxTurns: 9999" as unknown as number)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(generalPurposeAgent(60));
});

test("the subagent compact window rides the same override, with or without the turn cap", () => {
    const agents = join(HOME, "subagent-window", "agents");
    const file = join(agents, "general-purpose.md");
    expect(applySubagentTurns(agents, 60, 120_000)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("maxTurns: 60\nautoCompactWindow: 120000\n---");
    expect(applySubagentTurns(agents, 60, 120_000)).toBe(false);
    // Turn cap off, window on: the override stays, without maxTurns or the turn budget line.
    expect(applySubagentTurns(agents, 0, 150_000)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("autoCompactWindow: 150000\n");
    expect(text).not.toContain("maxTurns");
    expect(text).not.toContain("turns. Past them");
    // A window outside Claude Code's accepted range writes nothing.
    expect(applySubagentTurns(agents, 60, 50_000)).toBe(false);
    expect(applySubagentTurns(agents, 60, 2_000_000)).toBe(false);
    expect(applySubagentTurns(agents, 0, 0)).toBe(true);
    expect(existsSync(file)).toBe(false);
});

test("the turn cap comes from the global config only, never a repo's .enigma.json", () => {
    const repo = mkdtempSync(join(tmpdir(), "enigma-subagents-repo-"));
    const settings = join(HOME, "claude-local", "settings.json");
    mkdirSync(join(HOME, "claude-local"), { recursive: true });
    writeFileSync(join(repo, ".enigma.json"), JSON.stringify({ subagentTurns: 20 }));
    const prior = process.cwd();
    process.chdir(repo);
    try { applyClaudeSubagentWiring(settings); } finally { process.chdir(prior); rmSync(repo, { recursive: true, force: true }); }
    expect(readFileSync(join(HOME, "claude-local", "agents", "general-purpose.md"), "utf8")).toContain("maxTurns: 60\n");
});

test("wiring installs the three hooks and the compact window, keeping the user's settings", () => {
    const settings = join(HOME, "claude", "settings.json");
    mkdirSync(join(HOME, "claude"), { recursive: true });
    writeFileSync(settings, JSON.stringify({ model: "opus[1m]", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] } }));
    expect(applyClaudeSubagentWiring(settings)).toBe(true);
    const s = JSON.parse(readFileSync(settings, "utf8"));
    expect(s.model).toBe("opus[1m]");
    expect(s.autoCompactWindow).toBe(400_000);
    expect(s.hooks.PreToolUse.length).toBe(2);
    expect(s.hooks.PreToolUse[1].matcher).toBe("Agent|Task");
    expect(s.hooks.SubagentStart[0].hooks[0].command).toBe("enigma __subagent-hook start");
    expect(s.hooks.SubagentStop[0].hooks[0].command).toBe("enigma __subagent-hook stop");
    expect(readFileSync(join(HOME, "claude", "agents", "general-purpose.md"), "utf8")).toContain("maxTurns: 60\n");
    // Idempotent, and "auto" leaves a value the user set alone.
    expect(applyClaudeSubagentWiring(settings)).toBe(false);
    expect(applyCompactWindow(settings, 0)).toBe(false);
    // A window the user set is kept on install and sync, and replaced only by an explicit setting.
    writeFileSync(settings, JSON.stringify({ autoCompactWindow: 200_000 }));
    expect(applyClaudeSubagentWiring(settings)).toBe(true);
    expect(JSON.parse(readFileSync(settings, "utf8")).autoCompactWindow).toBe(200_000);
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ compactWindow: 300_000 }));
    applyClaudeSubagentWiring(settings);
    expect(JSON.parse(readFileSync(settings, "utf8")).autoCompactWindow).toBe(300_000);
    rmSync(join(HOME, ".enigma.json"), { force: true });
    // An unreadable settings file is never replaced.
    writeFileSync(settings, "{ broken");
    expect(applyCompactWindow(settings, 300_000)).toBe(false);
    expect(readFileSync(settings, "utf8")).toBe("{ broken");
});

test("the subagent window follows config set, and a smaller session window bounds it", async () => {
    const { ALL_SETTINGS } = await import("@/settings-registry");
    const setting = ALL_SETTINGS.find((s) => s.key === "subagent-compact-window")!;
    const agent = join(HOME, ".claude", "agents", "general-purpose.md");
    mkdirSync(join(HOME, ".claude"), { recursive: true });
    try {
        setting.writeValue!("200k");
        expect(setting.readValue!()).toBe("200000");
        expect(readFileSync(agent, "utf8")).toContain("autoCompactWindow: 200000\n");
        writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(HOME, ".enigma.json"), "utf8")), compactWindow: 150_000 }));
        applyClaudeSubagentWiring(join(HOME, ".claude", "settings.json"));
        expect(readFileSync(agent, "utf8")).toContain("autoCompactWindow: 150000\n");
        setting.writeValue!("auto");
        expect(setting.readValue!()).toBe("auto");
        expect(readFileSync(agent, "utf8")).not.toContain("autoCompactWindow");
        expect(() => setting.checkValue!("50k")).toThrow();
    } finally {
        rmSync(join(HOME, ".enigma.json"), { force: true });
        rmSync(join(HOME, ".claude"), { recursive: true, force: true });
    }
});

test("the mechanical agent pins its model, follows the setting and leaves a user's file alone", () => {
    const agents = join(HOME, "mechanical", "agents");
    const file = join(agents, "mechanical.md");
    expect(applyMechanicalAgent(agents, "sonnet", 60, 120_000)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("name: mechanical\n");
    expect(text).toContain("model: sonnet\nmaxTurns: 60\nautoCompactWindow: 120000\n---");
    expect(text).toContain("stop and report that instead of deciding");
    expect(applyMechanicalAgent(agents, "sonnet", 60, 120_000)).toBe(false);
    expect(applyMechanicalAgent(agents, "haiku", 60, 120_000)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(mechanicalAgent("haiku", 60, 120_000));
    expect(applyMechanicalAgent(agents, "off", 60)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(applyMechanicalAgent(agents, "off", 60)).toBe(false);
    // A file without enigma's marker is the user's: neither rewritten nor deleted.
    writeFileSync(file, "---\nname: mechanical\ndescription: mine\n---\nmine\n");
    expect(applyMechanicalAgent(agents, "sonnet", 60)).toBe(false);
    expect(applyMechanicalAgent(agents, "off", 60)).toBe(false);
    expect(readFileSync(file, "utf8")).toContain("description: mine");
});

test("the mechanical agent writes nothing for a model or count that could inject frontmatter", () => {
    const agents = join(HOME, "mechanical-invalid", "agents");
    const file = join(agents, "mechanical.md");
    const cases: [string, number, number][] = [
        ["opus\ntools: Bash", 60, 0],
        ["sonnet", "60\nmodel: opus" as unknown as number, 0],
        ["sonnet", 5, 0],
        ["sonnet", 60, 50_000],
    ];
    for (const [model, turns, window] of cases) {
        expect(applyMechanicalAgent(agents, model, turns, window)).toBe(false);
        expect(existsSync(file)).toBe(false);
    }
});

test("the mechanical model setting writes the agent file and off removes it", async () => {
    const { ALL_SETTINGS } = await import("@/settings-registry");
    const setting = ALL_SETTINGS.find((s) => s.key === "subagent-mechanical-model")!;
    const file = join(HOME, ".claude", "agents", "mechanical.md");
    mkdirSync(join(HOME, ".claude"), { recursive: true });
    try {
        setting.writeChoice!("haiku", "global");
        expect(setting.readChoice!()).toBe("haiku");
        expect(readFileSync(file, "utf8")).toContain("model: haiku\n");
        setting.write(false, "global");
        expect(setting.readChoice!()).toBe("off");
        expect(existsSync(file)).toBe(false);
        setting.write(true, "global");
        expect(readFileSync(file, "utf8")).toContain("model: sonnet\n");
    } finally {
        rmSync(join(HOME, ".enigma.json"), { force: true });
        rmSync(join(HOME, ".claude"), { recursive: true, force: true });
    }
});
