import { describe, expect, test } from "claude-code/testing";

const CWD = "/work/repo/pkg";
const turn = { answer: "", text: "", durationMs: 1, isAborted: false, turnId: "t", reason: "answer" as const, category: null, explanation: null };

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
const typed = { text: "one more thing", wait: false, origin: { kind: "composer" as const } };

/** Wires the engine's side of every call the relay makes, recording what it asked for. */
function engine(on: Parameters<Parameters<typeof test>[1] & ((...a: never[]) => unknown)>[1], opts: { tokens: number; latest: () => string | null; status?: () => string; draft?: () => string; }) {
    const seen = { prompts: [] as string[], commands: [] as string[], toasts: [] as string[] };
    const waits: { ms: number; fire: () => void; }[] = [];
    /** Lets the newest quiet period run out. */
    const rest = async (): Promise<void> => { await tick(); waits.pop()?.fire(); await tick(); };
    on("clock.after", ($, e) => new Promise((r) => { waits.push({ ms: (e as { ms: number; }).ms, fire: () => r({ value: undefined } as never) }); }) as never);
    on("session.info", () => ({ value: { state: { status: opts.status?.() ?? "idle" } } }) as never);
    on("prompt.read", () => ({ value: { text: opts.draft?.() ?? "", cursor: 0 } }) as never);
    on("classic.Stop", () => ({}) as never);
    on("turn.complete", () => ({ text: "" }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: opts.tokens, window: 1_000_000, percent: Math.round(opts.tokens / 10_000) }, rateLimits: {}, cost: { totalUsd: 0 } } }) as never);
    on("session.cwd", () => ({ value: CWD }) as never);
    on("fs.read", ($, e) => {
        const path = (e as { path: string; }).path;
        if (path.endsWith("latest.json")) { const v = opts.latest(); return (v === null ? { deny: "ENOENT" } : { value: v }) as never; }
        if (path.endsWith(".json")) return { value: JSON.stringify({ consumedAt: null }) } as never;
        return { value: "# goal\n\n## Next\n1. finish" } as never;
    });
    on("prompt.submit", ($, e) => { if ((e as { origin: { kind: string; }; }).origin.kind === "plugin") seen.prompts.push((e as { text: string; }).text); return { text: (e as { text: string; }).text } as never; });
    on("command.run", ($, e) => { seen.commands.push((e as { command: string; }).command); return { value: { text: "" } } as never; });
    on("ui.toast", ($, e) => { seen.toasts.push(String((e as { text?: string; }).text ?? e)); return { value: undefined } as never; });
    return { seen, waits, rest };
}

describe("enigma relay", () => {
    test("stays quiet under the threshold", async ($, on) => {
        const { seen } = engine(on, { tokens: 10_000, latest: () => null });
        await $.turn.complete(turn);
        expect(seen.prompts.length).toBe(0);
    });

    test("asks for a handoff past the threshold, then clears and continues once it is saved", async ($, on) => {
        let saved: string | null = null;
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => saved });
        await $.turn.complete(turn);
        await rest();
        expect(seen.prompts[0]).toContain("/handoff");
        saved = JSON.stringify({ root: "/work/repo", savedAt: Date.now() + 1000, done: false, text: "/h/x.md", meta: "/h/x.json", consumedAt: null });
        await $.turn.complete(turn);
        for (let i = 0; i < 50 && seen.prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
        expect(seen.commands).toEqual(["clear"]);
        expect(seen.prompts[1]).toContain("Continue the work from the handoff");
        expect(seen.prompts[1]).toContain("## Next");
    });

    test("never clears without a saved handoff", async ($, on) => {
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => null });
        await $.turn.complete(turn);
        await rest();
        await $.turn.complete(turn);
        expect(seen.commands).toEqual([]);
    });

    test("does not ask again at the same size after a turn that saved nothing", async ($, on) => {
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => null });
        await $.turn.complete(turn);
        await rest();
        await $.turn.complete(turn);
        await $.turn.complete(turn);
        await new Promise((r) => setTimeout(r, 20));
        expect(seen.prompts.length).toBe(1);
        expect(seen.commands).toEqual([]);
    });

    test("a turn that ends asks for nothing until the session has been quiet for ten minutes", async ($, on) => {
        const { seen, waits, rest } = engine(on, { tokens: 400_000, latest: () => null });
        await $.turn.complete(turn);
        await tick();
        expect(seen.prompts).toEqual([]);
        expect(waits[0]!.ms).toBe(600_000);
        await rest();
        expect(seen.prompts.length).toBe(1);
    });

    test("a prompt from the user restarts the quiet period", async ($, on) => {
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => null });
        await $.turn.complete(turn);
        await tick();
        await $.prompt.submit(typed);
        await rest();
        expect(seen.prompts).toEqual([]);
        await $.turn.complete(turn);
        await rest();
        expect(seen.prompts.length).toBe(1);
    });

    test("waits while work is in flight, a question is open or a draft is being typed", async ($, on) => {
        let status = "busy";
        let draft = "";
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => null, status: () => status, draft: () => draft });
        await $.turn.complete(turn);
        await rest();
        status = "waiting";
        await rest();
        status = "idle";
        draft = "half a sent";
        await rest();
        draft = "";
        await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: "b1", type: "shell", status: "running", description: "build" }], session_crons: [] });
        await rest();
        expect(seen.prompts).toEqual([]);
        await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [] });
        await rest();
        expect(seen.prompts.length).toBe(1);
    });

    test("an interrupted turn drops the quiet period that was already running", async ($, on) => {
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => null });
        await $.turn.complete(turn);
        await tick();
        await $.turn.complete({ ...turn, isAborted: true, reason: "aborted" as const });
        await rest();
        expect(seen.prompts).toEqual([]);
    });

    test("waits while a scheduled wake-up is pending", async ($, on) => {
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => null });
        await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [{ id: "c1", schedule: "*/5 * * * *", recurring: true, prompt: "check" }] });
        await $.turn.complete(turn);
        await rest();
        expect(seen.prompts).toEqual([]);
    });

    test("a prompt sent while the handoff is written keeps the context", async ($, on) => {
        let saved: string | null = null;
        const { seen, rest } = engine(on, { tokens: 400_000, latest: () => saved });
        await $.turn.complete(turn);
        await rest();
        await $.prompt.submit(typed);
        saved = JSON.stringify({ root: "/work/repo", savedAt: Date.now() + 1000, done: false, text: "/h/x.md", meta: "/h/x.json", consumedAt: null });
        await $.turn.complete(turn);
        await tick();
        expect(seen.commands).toEqual([]);
        expect(seen.prompts.length).toBe(1);
    });
});
