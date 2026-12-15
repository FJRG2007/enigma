/**
 * A claude run that fails says why. Claude Code reports a refused connection (or an auth error)
 * in its stream-json `result` event and exits 1 with nothing on stderr, so the step log used to
 * read only "exit status 1". The fake claude here is a node script driven through the agent's
 * extra args, the same spawn path a real run takes.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "bun:test";
import { ClaudeAgent } from "../../src/gate/agent/claude";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

test("a failed claude run logs the reason from its result event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "enigma-claude-agent-"));
    try {
        const script = join(dir, "fake-claude.js");
        const result = { type: "result", subtype: "success", is_error: true, result: "API Error: Connection refused (ECONNREFUSED)" };
        writeFileSync(script, `process.stdout.write(${JSON.stringify(`${JSON.stringify(result)}\n`)}); process.exitCode = 1;\n`);
        const chunks: string[] = [];
        const agent = new ClaudeAgent(process.execPath, [script]);
        const run = agent.run({ prompt: "review", cwd: dir, onChunk: text => chunks.push(text) });
        await expect(run).rejects.toThrow("claude exited");
        expect(chunks).toContain("claude result: API Error: Connection refused (ECONNREFUSED)");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
