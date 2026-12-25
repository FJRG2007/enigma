/**
 * Real tool-usage observer. Unlike the compression engine (which records what enigma
 * itself compressed), this reads the coding agent's own session transcripts to report
 * the REAL token consumption, the REAL prompt-cache savings, and an estimated USD cost.
 *
 * Honesty boundary: a transcript records what WAS used, never the counterfactual. So this
 * never attributes savings to a skill or to output-style (there is no baseline of "what it
 * would have cost without them" in the log). It reports only measured facts: input/output
 * tokens consumed, cache-read tokens (a genuine saving the tool made via prompt caching),
 * and an ESTIMATED cost from a per-model price table (real spend is billed by Anthropic).
 *
 * Only Claude Code is read today: it stores per-session JSONL under
 * ~/.claude/projects/<project>/*.jsonl with a per-message `message.usage`. Codex and
 * OpenCode use undocumented/absent local session stores, so they are deliberately not
 * guessed - add a reader here when a format is verified rather than improvising one.
 *
 * Reading is consent-gated by the `usageStats` config flag (default off): these are the
 * user's own session transcripts, broader than enigma's own CCR data.
 *
 * Cost control: the corpus can be hundreds of MB, so a per-file aggregate cache keyed by
 * (mtime, size) under ~/.enigma/usage-cache.json means only changed files are re-read, and
 * reads are served stale-while-revalidate so the dashboard request is never blocked.
 */

import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { readConfig } from "./config";
import { readProxyLimits } from "./proxy";
import { maybeProbeUsage } from "./claude-usage-api";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { claudeProjectsDirs, listJsonl, outranks, projectOf } from "./claude-transcripts";

/** Per-model price in USD per MILLION tokens. `cacheWrite` is the 5-minute TTL. */
export interface ModelPrice { input: number; output: number; cacheRead: number; cacheWrite: number; /** Prices of a request whose prompt is longer than `above` tokens. */ long?: { above: number; } & Omit<ModelPrice, "long">; }

/**
 * USD per 1M tokens, by exact model id, from platform.claude.com/docs/en/about-claude/pricing
 * (read 2026-12-25). Anthropic does not expose per-message cost in the transcript, so cost is an
 * ESTIMATE from this table. An id it does not list is priced as the newest model of its family
 * (LATEST_OF_FAMILY); one of no known family costs 0.
 */
export const PRICING: Record<string, ModelPrice> = {
    "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    "claude-mythos-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    "claude-fable-5": { input: 10, output: 50, cacheRead: 1.0, cacheWrite: 12.5 },
    "claude-mythos-5": { input: 10, output: 50, cacheRead: 1.0, cacheWrite: 12.5 },
    "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
    "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/** The newest listed model of each family, whose price an unlisted id of that family gets. */
const LATEST_OF_FAMILY: Record<string, string> = {
    fable: "claude-fable-5-2",
    mythos: "claude-mythos-5-2",
    opus: "claude-opus-5-6",
    sonnet: "claude-sonnet-5-6",
    haiku: "claude-haiku-5-5",
};

/** Fingerprint of the prices: a cached file aggregate holds costs, so new prices must recompute it. */
const PRICES_KEY = createHash("sha1").update(JSON.stringify([PRICING, LATEST_OF_FAMILY])).digest("hex").slice(0, 12);

/** Per-model price: the exact id, a dated id (`claude-haiku-4-5-20251001`), then its family, else null. */
export function priceFor(model: string): ModelPrice | null {
    const m = model.toLowerCase();
    const exact = PRICING[m] ?? PRICING[m.replace(/-\d{8}$/, "")];
    if (exact) return exact;
    const family = Object.keys(LATEST_OF_FAMILY).find((f) => m.includes(f));
    return family ? PRICING[LATEST_OF_FAMILY[family]!]! : null;
}

/**
 * Estimated USD cost of ONE message's token counts under its model's price (one message, because a
 * tiered model is priced by the size of each prompt). `cacheCreation1h` is the part of
 * `cacheCreation` written with the 1-hour TTL, which costs twice the input price on every model.
 */
export function costOf(model: string, b: { input: number; output: number; cacheRead: number; cacheCreation: number; cacheCreation1h?: number; }): number {
    const base = priceFor(model);
    if (!base) return 0;
    const p = base.long && b.input + b.cacheRead + b.cacheCreation > base.long.above ? base.long : base;
    const hour = Math.min(b.cacheCreation1h ?? 0, b.cacheCreation);
    return (b.input * p.input + b.output * p.output + b.cacheRead * p.cacheRead + (b.cacheCreation - hour) * p.cacheWrite + hour * p.input * 2) / 1e6;
}

/** Token counts (and estimated cost) for one bucket (a day, hour, model, project, or total). */
export interface UsageBucket {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    messages: number;
    /** Estimated USD cost from the per-model price table. */
    cost: number;
}

/** One recent session row (newest first) for the dashboard/TUI tables. */
export interface SessionRow {
    id: string;
    /** Which Claude account this session belongs to ("default" or a managed account name). */
    account: string;
    project: string;
    lastActive: number;
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    messages: number;
    cost: number;
}

/**
 * One usage "window" mirroring Claude Code's own UI gauges: the current session (5h),
 * the weekly all-models window, and the weekly per-model (Sonnet) window. `pct` is null
 * when no plan limit is configured (we read transcripts, not Anthropic's API, so we never
 * fabricate a percentage - the card shows tokens used instead).
 */
export interface UsageWindow {
    label: string;
    kind: "session" | "weekly";
    used: number;
    cost: number;
    /** Configured plan token limit, 0 = unset. */
    limit: number;
    /** used/limit*100 (capped 100), or null when limit is unset. */
    pct: number | null;
    /** epoch ms the window resets; 0 = no active window. */
    resetsAt: number;
    /** True when pct/reset came from Anthropic's real rate-limit headers (via the proxy). */
    live: boolean;
}

export interface UsageWindows { session: UsageWindow; weeklyAll: UsageWindow; weeklyOpus: UsageWindow; weeklySonnet: UsageWindow; }

/**
 * One account's drill-down usage: the same panel the dashboard shows for the whole report,
 * scoped to a single Claude login. The windows here are transcript ESTIMATES only - the
 * live rate-limit overlay (from the proxy) is global to whichever account ran `enigma claude`,
 * so attributing it to one specific account would be misleading.
 */
export interface AccountUsage extends UsageBucket {
    byModel: Record<string, UsageBucket>;
    byProject: Record<string, UsageBucket>;
    recentSessions: SessionRow[];
    block: UsageBlock | null;
    windows: UsageWindows;
    sessions: number;
    scannedFiles: number;
}

/** The current Claude billing-style 5-hour block, computed locally from transcript timestamps. */
export interface UsageBlock {
    /** True while now < endsAt (the window is still open). */
    active: boolean;
    /** epoch ms the block started (first message of the block). */
    startedAt: number;
    /** epoch ms the block ends (startedAt + 5h). */
    endsAt: number;
    /** Total tokens (input+output+cache) used in the block so far. */
    tokens: number;
    /** Estimated USD cost in the block so far. */
    cost: number;
    /** Tokens per minute over the block's elapsed time. */
    burnRatePerMin: number;
    /** Projected tokens by the end of the block at the current burn rate. */
    projectedTokens: number;
    /** Projected USD cost by the end of the block. */
    projectedCost: number;
}

export interface UsageReport extends UsageBucket {
    /** Per-UTC-day totals, keyed YYYY-MM-DD. */
    byDay: Record<string, UsageBucket>;
    /** Per-model totals, keyed by the model id the transcript recorded. */
    byModel: Record<string, UsageBucket>;
    /** Per-project totals, keyed by the ~/.claude/projects/<project> directory name. */
    byProject: Record<string, UsageBucket>;
    /** Per-Claude-account totals ("default" + each managed account), so multiple logins are distinguished. */
    byAccount: Record<string, UsageBucket>;
    /** Per-account drill-down sub-reports, so the dashboard can show one Claude login at a time. */
    accounts: Record<string, AccountUsage>;
    /** Which coding tools enigma can read local usage for, and the honest status of each. */
    providers: ProviderCoverage[];
    /** Per-UTC-hour-of-day totals, keyed "00".."23" (an average-day distribution). */
    byHour: Record<string, UsageBucket>;
    /** The newest sessions (top-level files), newest first, capped. */
    recentSessions: SessionRow[];
    /** The current 5-hour block, or null when there is no recent activity. */
    block: UsageBlock | null;
    /** Claude-style usage gauges: current session + weekly (all models / Sonnet only). */
    windows: UsageWindows;
    /** Number of top-level session files scanned (subagent files excluded from the count). */
    sessions: number;
    /** Total JSONL files aggregated (including subagent transcripts, which consume tokens too). */
    scannedFiles: number;
    /** epoch ms the report was built. */
    generatedAt: number;
}

/** Whether enigma can read a tool's local token usage, and why not when it cannot. */
export interface ProviderCoverage { tool: string; label: string; available: boolean; note: string; }

/** One timestamped activity sample used to reconstruct the 5-hour block locally. */
interface UsageEvent { t: number; tok: number; cost: number; }

/** Cached aggregate for one file, reused while its (mtime, size) is unchanged. */
interface FileAgg {
    mtime: number;
    size: number;
    /** PRICES_KEY the costs below were computed with. */
    prices?: string;
    byDay: Record<string, UsageBucket>;
    byModel: Record<string, UsageBucket>;
    byHour: Record<string, UsageBucket>;
    /** Per-day, per-model-family buckets (for the weekly per-model windows). */
    byDayModel: Record<string, Record<string, UsageBucket>>;
    total: UsageBucket;
    lastActive: number;
    /** Recent activity samples (capped) for the 5-hour-block reconstruction. */
    events: UsageEvent[];
    sessionFile: boolean;
}

/** Coarse model family for the per-model weekly window (opus covers fable/mythos). */
function familyOf(model: string): string {
    const m = model.toLowerCase();
    if (m.includes("opus") || m.includes("fable") || m.includes("mythos")) return "opus";
    if (m.includes("sonnet")) return "sonnet";
    if (m.includes("haiku")) return "haiku";
    return "other";
}

const USAGE_TTL_MS = 20_000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
/** Cap events per file so the cache stays small; only the most recent matter for the block. */
const EVENTS_PER_FILE = 400;
const RECENT_SESSIONS = 20;

/**
 * Which tools enigma can read local token usage for. Only Claude Code writes a local
 * per-message usage transcript; Codex, OpenCode and Kimi Code do not expose one we can read,
 * so they are reported as unavailable rather than silently omitted (never faked). A reader is
 * added here if/when their local format is verified.
 */
function providerCoverage(accountCount: number): ProviderCoverage[] {
    const opencodeStore = existsSync(join(homedir(), ".local", "share", "opencode")) || existsSync(join(homedir(), ".config", "opencode", "storage"));
    return [
        { tool: "claude", label: "Claude Code", available: true, note: `${accountCount} account${accountCount === 1 ? "" : "s"} - local transcripts` },
        { tool: "codex", label: "Codex", available: false, note: "no local token-usage store" },
        { tool: "opencode", label: "OpenCode", available: false, note: opencodeStore ? "store present; usage reader not yet wired" : "no local token-usage store" },
        // Kimi keeps a per-session wire log under ~/.kimi-code/sessions, but its record shape
        // is undocumented, so no token figures are read from it rather than guessed.
        { tool: "kimi", label: "Kimi Code", available: false, note: existsSync(join(homedir(), ".kimi-code", "sessions")) ? "sessions present; usage reader not yet wired" : "no local token-usage store" },
    ];
}

function cacheFile(): string {
    return join(homedir(), ".enigma", "usage-cache.json");
}

function emptyBucket(): UsageBucket {
    return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0, cost: 0 };
}

function emptyWindow(label: string, kind: "session" | "weekly"): UsageWindow {
    return { label, kind, used: 0, cost: 0, limit: 0, pct: null, resetsAt: 0, live: false };
}

function emptyWindows(): UsageWindows {
    return { session: emptyWindow("Current session", "session"), weeklyAll: emptyWindow("All models", "weekly"), weeklyOpus: emptyWindow("Opus only", "weekly"), weeklySonnet: emptyWindow("Sonnet only", "weekly") };
}

function emptyReport(): UsageReport {
    return { ...emptyBucket(), byDay: {}, byModel: {}, byProject: {}, byAccount: {}, accounts: {}, providers: providerCoverage(0), byHour: {}, recentSessions: [], block: null, windows: emptyWindows(), sessions: 0, scannedFiles: 0, generatedAt: Date.now() };
}

/** Add `b` into `a` in place. */
function foldBucket(a: UsageBucket, b: UsageBucket): void {
    a.input += b.input; a.output += b.output;
    a.cacheRead += b.cacheRead; a.cacheCreation += b.cacheCreation;
    a.messages += b.messages; a.cost += b.cost;
}

/** Add `b` into the bucket at `map[key]`, creating it if absent. */
function foldInto(map: Record<string, UsageBucket>, key: string, b: UsageBucket): void {
    (map[key] ??= emptyBucket());
    foldBucket(map[key], b);
}

/** The dominant model in a per-model map (most messages), or "unknown". */
function topModel(byModel: Record<string, UsageBucket>): string {
    let best = "unknown", bestN = -1;
    for (const [model, b] of Object.entries(byModel)) if (b.messages > bestN) { best = model; bestN = b.messages; }
    return best;
}

/**
 * Aggregate one Claude Code session file into per-day/model/hour buckets, a file total,
 * the last-active time and a capped recent-event list. Counts only assistant messages
 * carrying `message.usage`, de-duplicated by `message.id` within the file so a
 * streamed-then-final or retried message is not double-counted.
 */
function aggregateFile(path: string): Omit<FileAgg, "mtime" | "size" | "sessionFile"> {
    const byDay: Record<string, UsageBucket> = {};
    const byModel: Record<string, UsageBucket> = {};
    const byHour: Record<string, UsageBucket> = {};
    const byDayModel: Record<string, Record<string, UsageBucket>> = {};
    const total = emptyBucket();
    const events: UsageEvent[] = [];
    let lastActive = 0;
    let raw: string;
    try { raw = readFileSync(path, "utf8"); } catch { return { byDay, byModel, byHour, byDayModel, total, lastActive, events }; }
    const seen = new Set<string>();
    for (const line of raw.split("\n")) {
        // Cheap pre-filter: only assistant lines carry usage; skip the rest before parsing.
        if (!line || !line.includes('"usage"')) continue;
        let rec: Record<string, unknown>;
        try { rec = JSON.parse(line); } catch { continue; }
        const msg = rec.message as Record<string, unknown> | undefined;
        const usage = msg?.usage as Record<string, number> | undefined;
        if (!msg || !usage || typeof usage.output_tokens !== "number") continue;
        const id = typeof msg.id === "string" ? msg.id : "";
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";
        const day = ts.slice(0, 10) || "unknown";
        const hour = ts.slice(11, 13) || "??";
        const model = typeof msg.model === "string" ? msg.model : "unknown";
        const b: UsageBucket = {
            input: usage.input_tokens || 0,
            output: usage.output_tokens || 0,
            cacheRead: usage.cache_read_input_tokens || 0,
            cacheCreation: usage.cache_creation_input_tokens || 0,
            messages: 1,
            cost: 0,
        };
        const ttl = (msg.usage as { cache_creation?: { ephemeral_1h_input_tokens?: number; }; }).cache_creation;
        b.cost = costOf(model, { ...b, cacheCreation1h: ttl?.ephemeral_1h_input_tokens || 0 });
        foldInto(byDay, day, b);
        foldInto(byModel, model, b);
        if (hour !== "??") foldInto(byHour, hour, b);
        foldInto((byDayModel[day] ??= {}), familyOf(model), b);
        foldBucket(total, b);
        const tms = ts ? Date.parse(ts) : NaN;
        if (!Number.isNaN(tms)) {
            lastActive = Math.max(lastActive, tms);
            events.push({ t: tms, tok: b.input + b.output + b.cacheRead + b.cacheCreation, cost: b.cost });
        }
    }
    // Keep only the most recent events (the block reconstruction only needs the tail).
    if (events.length > EVENTS_PER_FILE) { events.sort((a, c) => a.t - c.t); events.splice(0, events.length - EVENTS_PER_FILE); }
    return { byDay, byModel, byHour, byDayModel, total, lastActive, events };
}

function readCache(): Record<string, FileAgg> {
    try { return JSON.parse(readFileSync(cacheFile(), "utf8")) as Record<string, FileAgg>; } catch { return {}; }
}

function writeCache(cache: Record<string, FileAgg>): void {
    const dir = join(homedir(), ".enigma");
    try {
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(cacheFile(), JSON.stringify(cache));
    } catch { /* cache is best-effort */ }
}

/**
 * Reconstruct the current 5-hour block from recent activity. Events are grouped into
 * 5h windows that reset on a >5h inactivity gap or once 5h elapse from the block start
 * (the same shape Claude bills on); the LAST window is the current block. Burn rate is
 * tokens/min over the elapsed time, and the projection extends it to the window end.
 */
function computeBlock(events: UsageEvent[], now: number): UsageBlock | null {
    if (!events.length) return null;
    events.sort((a, b) => a.t - b.t);
    let start = events[0]!.t, last = events[0]!.t, tokens = 0, cost = 0;
    for (const e of events) {
        if (e.t - start >= FIVE_HOURS_MS || e.t - last >= FIVE_HOURS_MS) { start = e.t; tokens = 0; cost = 0; }
        tokens += e.tok; cost += e.cost; last = e.t;
    }
    const endsAt = start + FIVE_HOURS_MS;
    const active = now < endsAt;
    const elapsedMin = Math.max(1, (Math.min(now, last) - start) / 60000);
    const burn = tokens / elapsedMin;
    const remainMin = active ? (endsAt - now) / 60000 : 0;
    const projectedTokens = Math.round(tokens + burn * remainMin);
    const costPerTok = tokens > 0 ? cost / tokens : 0;
    return { active, startedAt: start, endsAt, tokens, cost, burnRatePerMin: burn, projectedTokens, projectedCost: cost + costPerTok * burn * remainMin };
}

const WEEKDAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/**
 * The current weekly window from a "<weekday> HH:MM" local-time spec (e.g. "mon 11:00"):
 * the most recent past occurrence of that weekday/time, plus the next one (the reset). The
 * start date string is local, compared against the UTC day keys of byDay - a sub-day skew
 * at the boundary is acceptable for a weekly gauge.
 */
function weeklyAnchor(spec: string, now: number): { startDay: string; nextMs: number; } {
    const m = /^([a-z]{3})\s+(\d{1,2}):(\d{2})$/.exec((spec || "").trim().toLowerCase());
    const wd = m && m[1]! in WEEKDAYS ? WEEKDAYS[m[1]!]! : 1;
    const hh = m ? Math.min(23, Number(m[2])) : 0;
    const mm = m ? Math.min(59, Number(m[3])) : 0;
    const start = new Date(now);
    start.setHours(hh, mm, 0, 0);
    start.setDate(start.getDate() - ((start.getDay() - wd + 7) % 7));
    if (start.getTime() > now) start.setDate(start.getDate() - 7);
    const next = new Date(start.getTime());
    next.setDate(next.getDate() + 7);
    const pad = (n: number): string => String(n).padStart(2, "0");
    const startDay = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
    return { startDay, nextMs: next.getTime() };
}

/**
 * Build the Claude-style usage gauges from the per-day-family map, the block and the config.
 * `live` overlays Anthropic's real rate-limit windows (proxy-captured) for the whole-report
 * gauges; per-account gauges pass live=false (the captured limits are not account-specific).
 */
function computeWindows(byDayModel: Record<string, Record<string, UsageBucket>>, block: UsageBlock | null, now: number, live = true): UsageWindows {
    const cfg = readConfig().config;
    const pctOf = (used: number, limit: number): number | null => limit > 0 ? Math.min(100, used / limit * 100) : null;
    const session: UsageWindow = {
        label: "Current session", kind: "session",
        used: block ? block.tokens : 0,
        cost: block ? block.cost : 0,
        limit: cfg.planSessionLimit || 0,
        pct: pctOf(block ? block.tokens : 0, cfg.planSessionLimit || 0),
        resetsAt: block && block.active ? block.endsAt : 0,
        live: false,
    };
    const { startDay, nextMs } = weeklyAnchor(cfg.planWeeklyReset, now);
    let allTok = 0, allCost = 0, opusTok = 0, opusCost = 0, sonTok = 0, sonCost = 0;
    for (const [day, fams] of Object.entries(byDayModel)) {
        if (day < startDay) continue; // only days within the current weekly window
        for (const [fam, b] of Object.entries(fams)) {
            const t = b.input + b.output + b.cacheRead + b.cacheCreation;
            allTok += t; allCost += b.cost;
            if (fam === "opus") { opusTok += t; opusCost += b.cost; }
            if (fam === "sonnet") { sonTok += t; sonCost += b.cost; }
        }
    }
    const windows: UsageWindows = {
        session,
        weeklyAll: { label: "All models", kind: "weekly", used: allTok, cost: allCost, limit: cfg.planWeeklyLimit || 0, pct: pctOf(allTok, cfg.planWeeklyLimit || 0), resetsAt: nextMs, live: false },
        weeklyOpus: { label: "Opus only", kind: "weekly", used: opusTok, cost: opusCost, limit: cfg.planWeeklyOpusLimit || 0, pct: pctOf(opusTok, cfg.planWeeklyOpusLimit || 0), resetsAt: nextMs, live: false },
        weeklySonnet: { label: "Sonnet only", kind: "weekly", used: sonTok, cost: sonCost, limit: cfg.planWeeklySonnetLimit || 0, pct: pctOf(sonTok, cfg.planWeeklySonnetLimit || 0), resetsAt: nextMs, live: false },
    };

    // Overlay Anthropic's REAL rate-limit windows when the proxy has captured them - the
    // exact %/reset Claude's own UI shows, so the bars appear without a manual plan limit.
    // utilization is a 0..1 fraction; a passed reset means the window has rolled over (0%).
    const lim = live ? readProxyLimits() : null;
    if (lim) {
        const apply = (w: UsageWindow, src: { utilization: number; resetsAt: number; } | null): void => {
            if (!src) return;
            const expired = src.resetsAt > 0 && src.resetsAt < now;
            w.pct = expired ? 0 : Math.min(100, src.utilization <= 1 ? src.utilization * 100 : src.utilization);
            if (src.resetsAt > 0) w.resetsAt = src.resetsAt;
            w.live = true;
        };
        apply(windows.session, lim.session);
        apply(windows.weeklyAll, lim.weekly);
        apply(windows.weeklyOpus, lim.weeklyOpus);
        apply(windows.weeklySonnet, lim.weeklySonnet);
    }
    return windows;
}

/**
 * Mutable accumulator for one scope (the whole report, or a single account). Holds the raw
 * folds; computeBlock/computeWindows/recentSessions are derived from it at finalize time.
 */
interface Accum {
    total: UsageBucket;
    byDay: Record<string, UsageBucket>;
    byModel: Record<string, UsageBucket>;
    byProject: Record<string, UsageBucket>;
    byHour: Record<string, UsageBucket>;
    byDayModel: Record<string, Record<string, UsageBucket>>;
    blockEvents: UsageEvent[];
    sessionRows: SessionRow[];
    sessions: number;
    scannedFiles: number;
}

function newAccum(): Accum {
    return { total: emptyBucket(), byDay: {}, byModel: {}, byProject: {}, byHour: {}, byDayModel: {}, blockEvents: [], sessionRows: [], sessions: 0, scannedFiles: 0 };
}

/** Fold one already-aggregated file into a scope accumulator (global or per-account). */
function foldFile(acc: Accum, agg: FileAgg, path: string, root: string, account: string, now: number): void {
    for (const [day, b] of Object.entries(agg.byDay)) { foldInto(acc.byDay, day, b); foldBucket(acc.total, b); }
    for (const [model, b] of Object.entries(agg.byModel)) foldInto(acc.byModel, model, b);
    for (const [hour, b] of Object.entries(agg.byHour)) foldInto(acc.byHour, hour, b);
    for (const [day, fams] of Object.entries(agg.byDayModel)) for (const [fam, b] of Object.entries(fams)) foldInto((acc.byDayModel[day] ??= {}), fam, b);
    foldInto(acc.byProject, projectOf(path, root), agg.total);
    acc.scannedFiles++;
    if (agg.sessionFile) {
        acc.sessions++;
        if (agg.total.messages > 0) acc.sessionRows.push({
            id: path.split(/[\\/]/).pop()!.replace(/\.jsonl$/, ""),
            account,
            project: projectOf(path, root),
            lastActive: agg.lastActive,
            model: topModel(agg.byModel),
            ...agg.total,
        });
    }
    // Only recently-modified files can hold events inside the current 5h window.
    if (agg.mtime > now - FIVE_HOURS_MS - 60 * 60 * 1000) acc.blockEvents.push(...agg.events);
}

/** One account's copy of a transcript, with the stamps that decide which copy is counted. */
interface Candidate { path: string; root: string; account: string; size: number; mtimeMs: number; birthtimeMs: number; }

/** The newest session rows for a scope (does not mutate the accumulator). */
function recentOf(acc: Accum): SessionRow[] {
    return acc.sessionRows.slice().sort((a, b) => b.lastActive - a.lastActive).slice(0, RECENT_SESSIONS);
}

/**
 * Build the usage report from scratch (re-reading only files whose mtime/size changed
 * since the last build). Synchronous and potentially heavy on a cold cache; callers run
 * it off the request path via readUsageCached.
 */
export function buildUsage(): UsageReport {
    // Fire a throttled background probe (when usageApi is on) so the next build's windows
    // carry Anthropic's real %/reset even without the proxy. Non-blocking, best-effort.
    maybeProbeUsage();
    const sources = claudeProjectsDirs();
    const prev = readCache();
    const next: Record<string, FileAgg> = {};
    const now = Date.now();
    const global = newAccum();
    const perAccount = new Map<string, Accum>();
    // Cross-account session sharing (session-share.ts) puts the SAME conversation in several
    // accounts' trees, and the per-file `message.id` dedupe cannot see across files, so exactly
    // one copy of each transcript is folded in - keyed by the path relative to the tree root,
    // which a mirrored copy preserves exactly, and resolved by `outranks` rather than by which
    // directory was walked first. Counting them all would multiply the tokens, the cost, the 5h
    // block and the weekly windows by the number of accounts holding a copy.
    const counted = new Map<string, Candidate>();
    for (const src of sources) {
        const root = src.dir + sep;
        if (!perAccount.has(src.account)) perAccount.set(src.account, newAccum());
        for (const path of listJsonl(src.dir)) {
            let st: import("node:fs").Stats;
            try { st = statSync(path); } catch { continue; }
            const rel = path.startsWith(root) ? path.slice(root.length) : path;
            const best = counted.get(rel);
            const cand: Candidate = { path, root, account: src.account, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs };
            if (!best || outranks(cand, best)) counted.set(rel, cand);
        }
    }
    for (const file of counted.values()) {
        const sessionFile = !file.path.replace(/\\/g, "/").includes("/subagents/");
        const hit = prev[file.path];
        const agg: FileAgg = (hit && hit.prices === PRICES_KEY && hit.mtime === file.mtimeMs && hit.size === file.size && Array.isArray(hit.events) && hit.byDayModel)
            ? hit
            : { mtime: file.mtimeMs, size: file.size, prices: PRICES_KEY, sessionFile, ...aggregateFile(file.path) };
        next[file.path] = agg;
        foldFile(global, agg, file.path, file.root, file.account, now);
        foldFile(perAccount.get(file.account)!, agg, file.path, file.root, file.account, now);
    }
    writeCache(next);

    const report = emptyReport();
    foldBucket(report, global.total);
    report.byDay = global.byDay;
    report.byModel = global.byModel;
    report.byProject = global.byProject;
    report.byHour = global.byHour;
    report.sessions = global.sessions;
    report.scannedFiles = global.scannedFiles;
    report.block = computeBlock(global.blockEvents, now);
    report.windows = computeWindows(global.byDayModel, report.block, now, true);
    report.recentSessions = recentOf(global);

    // Per-account drill-down: totals (byAccount, kept for the existing table/tests) plus a
    // self-contained sub-report so the dashboard can scope the panel to one login.
    for (const [name, acc] of perAccount) {
        report.byAccount[name] = { ...acc.total };
        const block = computeBlock(acc.blockEvents, now);
        report.accounts[name] = {
            ...acc.total,
            byModel: acc.byModel,
            byProject: acc.byProject,
            recentSessions: recentOf(acc),
            block,
            windows: computeWindows(acc.byDayModel, block, now, false),
            sessions: acc.sessions,
            scannedFiles: acc.scannedFiles,
        };
    }
    report.providers = providerCoverage(perAccount.size);
    report.generatedAt = now;
    return report;
}

let memo: { report: UsageReport; expires: number; } | null = null;
let building = false;

/**
 * The latest usage report, served stale-while-revalidate: returns the cached report
 * instantly and schedules a background rebuild when it is older than the TTL. The first
 * ever call (cold) returns an empty report with pending=true while the build runs.
 */
export function readUsageCached(): UsageReport & { pending: boolean; } {
    const now = Date.now();
    if (memo && now < memo.expires) return { ...memo.report, pending: false };
    if (!building) {
        building = true;
        // Defer off the request path: a cold build re-reads the whole corpus once.
        setTimeout(() => {
            try { memo = { report: buildUsage(), expires: Date.now() + USAGE_TTL_MS }; }
            catch { /* leave the previous memo in place */ }
            finally { building = false; }
        }, 0);
    }
    if (memo) return { ...memo.report, pending: true };
    return { ...emptyReport(), pending: true };
}
