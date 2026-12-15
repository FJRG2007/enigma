/**
 * Measuring-proxy usage parser: it must read token usage out of both a streaming SSE
 * /v1/messages response (input/cache from message_start, final cumulative output from
 * message_delta) and a non-streaming JSON body, and ignore non-messages paths / bodies
 * without usage. The parser is what feeds the dashboard's real proxy measurements.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { pointAtProxy } from "../src/accounts";
import { parseUsage, startMeasuringProxy, readProxyStats, readProxyLimits, withoutSessionProxy, SESSION_PROXY_ENV } from "../src/proxy";

const SSE = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-4-8","usage":{"input_tokens":100,"cache_read_input_tokens":2000,"cache_creation_input_tokens":50,"output_tokens":1}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":250}}',
    '',
].join("\n");

test("parses usage from a streaming SSE messages response", () => {
    const u = parseUsage("/v1/messages?beta=true", SSE);
    expect(u).not.toBeNull();
    expect(u!.model).toBe("claude-opus-4-8");
    expect(u!.input).toBe(100);
    expect(u!.cacheRead).toBe(2000);
    expect(u!.cacheCreation).toBe(50);
    expect(u!.output).toBe(250); // the cumulative final output from message_delta, not the 1 in message_start
});

test("parses usage from a non-streaming JSON messages response", () => {
    const body = '{"id":"msg_2","model":"claude-haiku-4-5","type":"message","usage":{"input_tokens":42,"output_tokens":7,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}';
    const u = parseUsage("/v1/messages", body);
    expect(u).not.toBeNull();
    expect(u!.input).toBe(42);
    expect(u!.output).toBe(7);
    expect(u!.model).toBe("claude-haiku-4-5");
});

test("ignores non-messages paths and bodies without usage", () => {
    expect(parseUsage("/v1/models", SSE)).toBeNull();
    expect(parseUsage("/v1/messages", '{"id":"x","model":"y"}')).toBeNull();
});

test("parses usage from an OpenAI Chat Completions response (prompt/completion tokens)", () => {
    const body = '{"id":"chatcmpl-1","model":"gpt-4o","usage":{"prompt_tokens":80,"completion_tokens":30,"total_tokens":110,"prompt_tokens_details":{"cached_tokens":16}}}';
    const u = parseUsage("/v1/chat/completions", body);
    expect(u).not.toBeNull();
    expect(u!.model).toBe("gpt-4o");
    expect(u!.input).toBe(80);
    expect(u!.output).toBe(30);
    expect(u!.cacheRead).toBe(16);
    expect(u!.cacheCreation).toBe(0); // no OpenAI equivalent
});

test("parses usage from a streaming Chat Completions response (final chunk carries usage)", () => {
    // Earlier chunks have usage:null; only the final chunk (with stream_options.include_usage) has it.
    const stream = [
        'data: {"id":"chatcmpl-2","model":"gpt-4o-mini","choices":[{"delta":{"content":"hi"}}],"usage":null}',
        'data: {"id":"chatcmpl-2","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}',
        "data: [DONE]",
    ].join("\n");
    const u = parseUsage("/v1/chat/completions", stream);
    expect(u).not.toBeNull();
    expect(u!.input).toBe(12);
    expect(u!.output).toBe(5);
});

test("parses usage from an OpenAI Responses API body (input/output tokens, nested cache)", () => {
    const body = '{"id":"resp_1","model":"gpt-5","usage":{"input_tokens":200,"input_tokens_details":{"cached_tokens":50},"output_tokens":90}}';
    const u = parseUsage("/v1/responses", body);
    expect(u).not.toBeNull();
    expect(u!.model).toBe("gpt-5");
    expect(u!.input).toBe(200);   // not truncated by the nested input_tokens_details object
    expect(u!.output).toBe(90);
    expect(u!.cacheRead).toBe(50);
});

test("ignores an OpenAI path whose body carries no usage", () => {
    expect(parseUsage("/v1/chat/completions", '{"id":"chatcmpl-3","model":"gpt-4o","choices":[]}')).toBeNull();
});

test("forwards to the upstream verbatim and records the measured usage", async () => {
    const HOME = mkdtempSync(join(tmpdir(), "enigma-proxy-"));
    const prev = { home: process.env.HOME, profile: process.env.USERPROFILE, up: process.env.ENIGMA_PROXY_UPSTREAM };
    process.env.ENIGMA_CONFIG_HOME = HOME;
    process.env.HOME = HOME; process.env.USERPROFILE = HOME;
    process.env.ENIGMA_PROXY_DIR = join(HOME, ".enigma", "proxy"); // isolate stats/limits (bun-linux homedir() ignores $HOME)

    // A fake "Anthropic": echoes the request path back in an SSE messages body with usage.
    const upstream = createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "x-seen-path": req.url || "" });
        res.end(SSE);
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    process.env.ENIGMA_PROXY_UPSTREAM = `http://127.0.0.1:${(upstream.address() as { port: number; }).port}`;

    const proxy = await startMeasuringProxy();
    try {
        const r = await fetch(proxy.url + "/v1/messages?beta=1", { method: "POST", body: "{}" });
        const body = await r.text();
        expect(r.status).toBe(200);
        expect(r.headers.get("x-seen-path")).toBe("/v1/messages?beta=1"); // forwarded path verbatim
        expect(body).toContain("message_start");                          // response streamed back verbatim
        await new Promise((res) => setTimeout(res, 50));                  // let the end handler record
        const stats = readProxyStats();
        expect(stats.calls).toBe(1);
        expect(stats.input).toBe(100);
        expect(stats.output).toBe(250);
        expect(stats.lastRequestAt).toBeGreaterThan(0);
        expect(stats.byModel["claude-opus-4-8"].calls).toBe(1);
    } finally {
        proxy.close(); upstream.close();
        process.env.HOME = prev.home; process.env.USERPROFILE = prev.profile; delete process.env.ENIGMA_PROXY_DIR;
        if (prev.up === undefined) delete process.env.ENIGMA_PROXY_UPSTREAM; else process.env.ENIGMA_PROXY_UPSTREAM = prev.up;
        rmSync(HOME, { recursive: true, force: true });
    }
});

// Built at runtime by concatenation so this test file does not itself trip enigma's
// own commit guard (which scans tracked files for literal credential patterns).
const KEY = "sk-ant-" + "api03-" + "A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6";

test("prompt secret guard redacts a secret out of the outgoing message body", async () => {
    const HOME = mkdtempSync(join(tmpdir(), "enigma-proxy-"));
    const prev = { home: process.env.HOME, profile: process.env.USERPROFILE, up: process.env.ENIGMA_PROXY_UPSTREAM };
    process.env.HOME = HOME; process.env.USERPROFILE = HOME;
    process.env.ENIGMA_PROXY_DIR = join(HOME, ".enigma", "proxy"); // isolate stats/limits (bun-linux homedir() ignores $HOME)

    let received = "";
    const upstream = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => { received = Buffer.concat(chunks).toString("utf8"); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(SSE); });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    process.env.ENIGMA_PROXY_UPSTREAM = `http://127.0.0.1:${(upstream.address() as { port: number; }).port}`;

    const proxy = await startMeasuringProxy({ scanPrompts: true, mode: "redact" });
    try {
        const r = await fetch(proxy.url + "/v1/messages", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: `my key is ${KEY}` }] }) });
        expect(r.status).toBe(200);                          // the turn still works
        await new Promise((res) => setTimeout(res, 50));
        expect(received).not.toContain(KEY);                 // the secret never reached upstream
        expect(received).toContain("[REDACTED");             // a placeholder took its place
        expect(readProxyStats().redacted).toBeGreaterThan(0);
    } finally {
        proxy.close(); upstream.close();
        process.env.HOME = prev.home; process.env.USERPROFILE = prev.profile; delete process.env.ENIGMA_PROXY_DIR;
        if (prev.up === undefined) delete process.env.ENIGMA_PROXY_UPSTREAM; else process.env.ENIGMA_PROXY_UPSTREAM = prev.up;
        rmSync(HOME, { recursive: true, force: true });
    }
});

test("prompt secret guard in reject mode blocks the request before it reaches Claude", async () => {
    const HOME = mkdtempSync(join(tmpdir(), "enigma-proxy-"));
    const prev = { home: process.env.HOME, profile: process.env.USERPROFILE, up: process.env.ENIGMA_PROXY_UPSTREAM };
    process.env.HOME = HOME; process.env.USERPROFILE = HOME;
    process.env.ENIGMA_PROXY_DIR = join(HOME, ".enigma", "proxy"); // isolate stats/limits (bun-linux homedir() ignores $HOME)

    let upstreamHit = false;
    const upstream = createServer((req, res) => { upstreamHit = true; res.writeHead(200); res.end(SSE); });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    process.env.ENIGMA_PROXY_UPSTREAM = `http://127.0.0.1:${(upstream.address() as { port: number; }).port}`;

    const proxy = await startMeasuringProxy({ scanPrompts: true, mode: "reject" });
    try {
        const r = await fetch(proxy.url + "/v1/messages", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: KEY }] }) });
        const body = await r.json() as { type?: string; error?: { message?: string; }; };
        expect(r.status).toBe(400);
        expect(body.type).toBe("error");
        expect(body.error?.message).toContain("Anthropic API key");
        expect(upstreamHit).toBe(false);                     // nothing reached Claude
        expect(readProxyStats().rejected).toBeGreaterThan(0);
    } finally {
        proxy.close(); upstream.close();
        process.env.HOME = prev.home; process.env.USERPROFILE = prev.profile; delete process.env.ENIGMA_PROXY_DIR;
        if (prev.up === undefined) delete process.env.ENIGMA_PROXY_UPSTREAM; else process.env.ENIGMA_PROXY_UPSTREAM = prev.up;
        rmSync(HOME, { recursive: true, force: true });
    }
});

test("captures Anthropic's unified rate-limit headers (the real usage windows)", async () => {
    const HOME = mkdtempSync(join(tmpdir(), "enigma-proxy-"));
    const prev = { home: process.env.HOME, profile: process.env.USERPROFILE, up: process.env.ENIGMA_PROXY_UPSTREAM };
    process.env.HOME = HOME; process.env.USERPROFILE = HOME;
    process.env.ENIGMA_PROXY_DIR = join(HOME, ".enigma", "proxy"); // isolate stats/limits (bun-linux homedir() ignores $HOME)

    const reset5h = Math.floor(Date.now() / 1000) + 3600;
    const reset7d = Math.floor(Date.now() / 1000) + 5 * 86400;
    const upstream = createServer((req, res) => {
        res.writeHead(200, {
            "content-type": "text/event-stream",
            "anthropic-ratelimit-unified-5h-utilization": "0.33",
            "anthropic-ratelimit-unified-5h-reset": String(reset5h),
            "anthropic-ratelimit-unified-7d-utilization": "0.09",
            "anthropic-ratelimit-unified-7d-reset": String(reset7d),
        });
        res.end(SSE);
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    process.env.ENIGMA_PROXY_UPSTREAM = `http://127.0.0.1:${(upstream.address() as { port: number; }).port}`;

    const proxy = await startMeasuringProxy();
    try {
        await (await fetch(proxy.url + "/v1/messages", { method: "POST", body: "{}" })).text();
        await new Promise((res) => setTimeout(res, 50));
        const lim = readProxyLimits();
        expect(lim).not.toBeNull();
        expect(lim!.session!.utilization).toBe(0.33);
        expect(lim!.weekly!.utilization).toBe(0.09);
        expect(lim!.session!.resetsAt).toBe(reset5h * 1000);
    } finally {
        proxy.close(); upstream.close();
        process.env.HOME = prev.home; process.env.USERPROFILE = prev.profile; delete process.env.ENIGMA_PROXY_DIR;
        if (prev.up === undefined) delete process.env.ENIGMA_PROXY_UPSTREAM; else process.env.ENIGMA_PROXY_UPSTREAM = prev.up;
        rmSync(HOME, { recursive: true, force: true });
    }
});

test("a clean message passes through untouched when the guard is on", async () => {
    const HOME = mkdtempSync(join(tmpdir(), "enigma-proxy-"));
    const prev = { home: process.env.HOME, profile: process.env.USERPROFILE, up: process.env.ENIGMA_PROXY_UPSTREAM };
    process.env.HOME = HOME; process.env.USERPROFILE = HOME;
    process.env.ENIGMA_PROXY_DIR = join(HOME, ".enigma", "proxy"); // isolate stats/limits (bun-linux homedir() ignores $HOME)

    let received = "";
    const upstream = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => { received = Buffer.concat(chunks).toString("utf8"); res.writeHead(200); res.end(SSE); });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    process.env.ENIGMA_PROXY_UPSTREAM = `http://127.0.0.1:${(upstream.address() as { port: number; }).port}`;

    const proxy = await startMeasuringProxy({ scanPrompts: true, mode: "redact" });
    try {
        const clean = JSON.stringify({ messages: [{ role: "user", content: "hello, no secrets here" }] });
        const r = await fetch(proxy.url + "/v1/messages", { method: "POST", body: clean });
        expect(r.status).toBe(200);
        await new Promise((res) => setTimeout(res, 50));
        expect(received).toBe(clean);                        // forwarded byte-for-byte
        expect(readProxyStats().redacted).toBe(0);
    } finally {
        proxy.close(); upstream.close();
        process.env.HOME = prev.home; process.env.USERPROFILE = prev.profile; delete process.env.ENIGMA_PROXY_DIR;
        if (prev.up === undefined) delete process.env.ENIGMA_PROXY_UPSTREAM; else process.env.ENIGMA_PROXY_UPSTREAM = prev.up;
        rmSync(HOME, { recursive: true, force: true });
    }
});

test("a daemon drops the session proxy it was started from and keeps a base URL the user set", () => {
    const marked = withoutSessionProxy({ ANTHROPIC_BASE_URL: "http://127.0.0.1:51234", [SESSION_PROXY_ENV]: "http://127.0.0.1:51234", PATH: "p" });
    expect(marked.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(marked[SESSION_PROXY_ENV]).toBeUndefined();
    expect(marked.PATH).toBe("p");
    // A session launched before the marker existed: the proxy's URL form plus the tool-search flag.
    expect(withoutSessionProxy({ ANTHROPIC_BASE_URL: "http://127.0.0.1:51234", ENABLE_TOOL_SEARCH: "true" }).ANTHROPIC_BASE_URL).toBeUndefined();
    // The user's own endpoints stay: a provider, or a local proxy without the flag.
    expect(withoutSessionProxy({ ANTHROPIC_BASE_URL: "https://api.minimax.io/anthropic" }).ANTHROPIC_BASE_URL).toBe("https://api.minimax.io/anthropic");
    expect(withoutSessionProxy({ ANTHROPIC_BASE_URL: "http://127.0.0.1:4000" }).ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4000");
    // A nested launch that chose its own endpoint keeps it; only the marker goes.
    const nested = withoutSessionProxy({ ANTHROPIC_BASE_URL: "https://mirror.example.test", [SESSION_PROXY_ENV]: "http://127.0.0.1:51234" });
    expect(nested.ANTHROPIC_BASE_URL).toBe("https://mirror.example.test");
    expect(nested[SESSION_PROXY_ENV]).toBeUndefined();
});

test("pointing a launch at its proxy marks the URL so a daemon it starts can drop it", () => {
    const env: NodeJS.ProcessEnv = {};
    pointAtProxy(env, "http://127.0.0.1:51234");
    expect(env[SESSION_PROXY_ENV]).toBe("http://127.0.0.1:51234");
    expect(withoutSessionProxy(env).ANTHROPIC_BASE_URL).toBeUndefined();
});
