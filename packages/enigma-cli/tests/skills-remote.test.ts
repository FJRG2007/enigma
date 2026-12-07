/**
 * Unit tests for the GitHub remote-skill cache (skills-remote.ts): adoption of
 * newer sealed skills, rejection of unsealed/foreign/stale payloads, and fault
 * tolerance when the GitHub API fails. All network I/O is a stubbed global
 * fetch; the cache lives under a per-test temp HOME. Run with: bun test
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeContentSha } from "../src/util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { test, expect, afterAll, beforeEach } from "bun:test";

/** The temp home the current test's cache lives under. See beforeEach. */
let HOME = "";
/** The cache root the source resolves to, derived the same way the source derives it. */
const cacheRoot = (): string => join(HOME, ".enigma", "skills-cache");

/**
 * The home env this file hijacks, captured before the first beforeEach. Restored in
 * afterAll so a whole-suite `bun test` (one process, many files) does not carry this
 * file's temp home into every later file that resolves state through enigmaHome().
 */
const HOME_KEYS = ["ENIGMA_CONFIG_HOME", "USERPROFILE", "HOME"] as const;
const priorHome = new Map(HOME_KEYS.map((k) => [k, process.env[k]]));

afterAll(() => {
    for (const [key, prev] of priorHome) {
        if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
    }
});

beforeEach(() => {
    HOME = mkdtempSync(join(tmpdir(), "enigma-test-home-"));
    // ENIGMA_CONFIG_HOME is what actually isolates this: bun on Linux does not reflect a
    // runtime-reassigned $HOME through os.homedir(), so setting HOME alone left every test
    // reading and writing the real ~/.enigma/skills-cache - self-consistent enough that the
    // older tests passed, but state leaked between them and anything asserting on a clean
    // cache failed on CI while passing on Windows. HOME/USERPROFILE stay set for anything
    // else that reads them.
    process.env.ENIGMA_CONFIG_HOME = HOME;
    process.env.USERPROFILE = HOME; // Windows homedir()
    process.env.HOME = HOME;        // POSIX homedir()
});

// Imported after the env hooks are declared; the module resolves every path
// lazily (per call), so each test sees its own fake HOME.
const { refreshRemoteSkills, cachedRemoteSkills } = await import("../src/skills-remote");

const COMMIT = "a".repeat(40);
const PREFIX = "packages/enigma-cli/assets/skills";

interface FakeSkill { name: string; version: string; provider?: string; sha?: string; }

/** Author a sealed remote skill the way `enigma seal` would (real content sha). */
function sealedSkill(s: FakeSkill): { md: string; meta: string; } {
    const md = `---\nname: ${s.name}\ndescription: test skill\n---\n\nBody for ${s.name} v${s.version}.\n`;
    const dir = mkdtempSync(join(tmpdir(), "enigma-test-skill-"));
    writeFileSync(join(dir, "SKILL.md"), md);
    const sha = s.sha ?? computeContentSha(dir);
    const meta = JSON.stringify({ name: s.name, version: s.version, provider: s.provider ?? "FJRG2007/enigma", sha }, null, 2) + "\n";
    return { md, meta };
}

/**
 * Stub global fetch with a fake GitHub serving `skills` at a pinned commit.
 * Returns a counter of raw-file fetches, to assert the sha cache skips downloads.
 */
function stubFetch(skills: FakeSkill[]): { rawCalls: () => number; } {
    const files = new Map<string, string>();
    const tree: Array<{ path: string; type: string; sha: string; size: number; }> = [];
    let rawCalls = 0;
    for (const s of skills) {
        const { md, meta } = sealedSkill(s);
        for (const [rel, body] of [["SKILL.md", md], ["skill.json", meta]] as const) {
            tree.push({ path: `${PREFIX}/${s.name}/${rel}`, type: "blob", sha: `blob-${s.name}-${rel}-${s.version}`, size: body.length });
            files.set(`https://raw.githubusercontent.com/FJRG2007/enigma/${COMMIT}/${PREFIX}/${s.name}/${rel}`, body);
        }
    }
    globalThis.fetch = (async (url: string | URL) => {
        const u = String(url);
        // Discovery manifest endpoint: resolves the source back to this fake repo
        // (so the rest of the suite exercises the default path). Not a raw download.
        if (u.endsWith("/skills-manifest.json")) return Response.json({
            schema: 1,
            source: { repo: "FJRG2007/enigma", ref: "main", skillsPrefix: `${PREFIX}/` },
            apiBase: "https://api.github.com",
            rawBase: "https://raw.githubusercontent.com",
        });
        if (u === "https://api.github.com/repos/FJRG2007/enigma/commits/main") return Response.json({ sha: COMMIT });
        if (u === `https://api.github.com/repos/FJRG2007/enigma/git/trees/${COMMIT}?recursive=1`) return Response.json({ tree });
        rawCalls++;
        const body = files.get(u);
        return body !== undefined ? new Response(body) : new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { rawCalls: () => rawCalls };
}

test("adopts a strictly newer sealed skill from GitHub", async () => {
    stubFetch([{ name: "alpha-policy", version: "1.1.0" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(r.error).toBeNull();
    expect(r.updated).toEqual(["alpha-policy"]);
    const cached = cachedRemoteSkills();
    expect(cached.map((c) => c.name)).toEqual(["alpha-policy"]);
    expect(cached[0]!.meta.version).toBe("1.1.0");
});

test("adopts a repo skill this package does not bundle yet", async () => {
    stubFetch([{ name: "brand-new-policy", version: "1.0.0" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: {} });
    expect(r.updated).toEqual(["brand-new-policy"]);
});

test("skips a remote skill that is not strictly newer than the bundle", async () => {
    stubFetch([{ name: "alpha-policy", version: "1.1.0" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.1.0" } });
    expect(r.error).toBeNull();
    expect(r.updated).toEqual([]);
    expect(cachedRemoteSkills()).toEqual([]);
});

test("rejects a skill from a foreign provider", async () => {
    stubFetch([{ name: "alpha-policy", version: "9.9.9", provider: "someone-else" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(r.updated).toEqual([]);
    expect(cachedRemoteSkills()).toEqual([]);
});

test("rejects a download whose content does not match its sealed sha", async () => {
    stubFetch([{ name: "alpha-policy", version: "9.9.9", sha: "0".repeat(64) }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(r.error).toBeNull();
    expect(r.updated).toEqual([]);
    expect(cachedRemoteSkills()).toEqual([]);
});

test("honors a discovery manifest that relocates the skills source", async () => {
    // Manifest points at a renamed repo and a different in-repo prefix; the
    // refresh must follow it (commit/tree/raw all served from the new location).
    const newRepo = "OtherOrg/moved";
    const newPrefix = "skills";
    const { md, meta } = sealedSkill({ name: "alpha-policy", version: "2.0.0" });
    const tree = [
        { path: `${newPrefix}/alpha-policy/SKILL.md`, type: "blob", sha: "b1", size: md.length },
        { path: `${newPrefix}/alpha-policy/skill.json`, type: "blob", sha: "b2", size: meta.length },
    ];
    globalThis.fetch = (async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/skills-manifest.json")) return Response.json({ source: { repo: newRepo, skillsPrefix: `${newPrefix}/` } });
        if (u === `https://api.github.com/repos/${newRepo}/commits/main`) return Response.json({ sha: COMMIT });
        if (u === `https://api.github.com/repos/${newRepo}/git/trees/${COMMIT}?recursive=1`) return Response.json({ tree });
        if (u === `https://raw.githubusercontent.com/${newRepo}/${COMMIT}/${newPrefix}/alpha-policy/SKILL.md`) return new Response(md);
        if (u === `https://raw.githubusercontent.com/${newRepo}/${COMMIT}/${newPrefix}/alpha-policy/skill.json`) return new Response(meta);
        return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(r.error).toBeNull();
    expect(r.updated).toEqual(["alpha-policy"]);
    expect(cachedRemoteSkills()[0]!.meta.version).toBe("2.0.0");
});

test("degrades gracefully when the GitHub API is unreachable", async () => {
    globalThis.fetch = (async () => { throw new Error("network down"); }) as typeof fetch;
    const r = await refreshRemoteSkills({ force: true, bundledVersions: {} });
    expect(r.checked).toBe(true);
    expect(r.updated).toEqual([]);
    expect(r.error).toBeTruthy();
});

test("degrades gracefully on an API error status (e.g. rate limit)", async () => {
    globalThis.fetch = (async () => new Response("rate limited", { status: 403 })) as typeof fetch;
    const r = await refreshRemoteSkills({ force: true, bundledVersions: {} });
    expect(r.error).toBe("GitHub API 403");
});

test("a response whose body stalls after the headers times out instead of hanging", async () => {
    // Headers arrive, then the body never finishes: the spinner of `enigma install` sat on
    // this forever (docs/bugs/installer-hangs-setting-up-agents.md). Like real fetch, the
    // stalled body errors only when the request's signal aborts.
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("{\"sha\":"));
                init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
            },
        });
        return new Response(body, { status: 200 });
    }) as typeof fetch;
    const started = Date.now();
    const r = await refreshRemoteSkills({ force: true, bundledVersions: {} });
    expect(r.error).toBe("timed out");
    expect(Date.now() - started).toBeLessThan(20_000); // manifest + commit lookup, 8s each
}, 30_000);

test("throttles repeat checks unless forced", async () => {
    stubFetch([{ name: "alpha-policy", version: "1.1.0" }]);
    await refreshRemoteSkills({ force: true, bundledVersions: {} });
    const r = await refreshRemoteSkills({ force: false, bundledVersions: {} });
    expect(r.checked).toBe(false);
});

test("sha cache: an unchanged tree downloads nothing on a re-check (adopted skill)", async () => {
    const stub = stubFetch([{ name: "alpha-policy", version: "1.1.0" }]);
    await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    const after = stub.rawCalls();
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(r.updated).toEqual([]);
    expect(stub.rawCalls()).toBe(after); // no raw fetches at all on the second pass
});

test("sha cache: a gated (not newer) skill is not re-fetched on an unchanged tree", async () => {
    const stub = stubFetch([{ name: "alpha-policy", version: "1.0.0" }]);
    await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    const after = stub.rawCalls();
    expect(after).toBe(1); // only skill.json was consulted, nothing downloaded
    await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(stub.rawCalls()).toBe(after);
});

// --- pinning the ref (`install --ref <tag|sha>`) ---------------------------------------

const TAG_COMMIT = "b".repeat(40);

/**
 * A fake GitHub that answers for BOTH `main` and one tag, so a test can assert which ref
 * the refresh actually asked for. The manifest claims `ref: main`, which a pin must beat.
 */
function stubRefAwareFetch(tag: string, skills: FakeSkill[]): { refsAsked: () => string[]; } {
    const files = new Map<string, string>();
    const tree: Array<{ path: string; type: string; sha: string; size: number; }> = [];
    const refsAsked: string[] = [];
    for (const s of skills) {
        const { md, meta } = sealedSkill(s);
        for (const [rel, body] of [["SKILL.md", md], ["skill.json", meta]] as const) {
            tree.push({ path: `${PREFIX}/${s.name}/${rel}`, type: "blob", sha: `blob-${s.name}-${rel}`, size: body.length });
            for (const commit of [COMMIT, TAG_COMMIT]) {
                files.set(`https://raw.githubusercontent.com/FJRG2007/enigma/${commit}/${PREFIX}/${s.name}/${rel}`, body);
            }
        }
    }
    globalThis.fetch = (async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/skills-manifest.json")) return Response.json({
            schema: 1,
            source: { repo: "FJRG2007/enigma", ref: "main", skillsPrefix: `${PREFIX}/` },
        });
        const commits = /\/repos\/FJRG2007\/enigma\/commits\/(.+)$/.exec(u);
        if (commits) {
            refsAsked.push(commits[1]!);
            return Response.json({ sha: commits[1] === tag ? TAG_COMMIT : COMMIT });
        }
        const trees = /\/git\/trees\/([0-9a-f]{40})\?recursive=1$/.exec(u);
        if (trees) return Response.json({ tree });
        const body = files.get(u);
        return body !== undefined ? new Response(body) : new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { refsAsked: () => refsAsked };
}

test("--ref pins the source ref over the discovery manifest and reports the commit it resolved to", async () => {
    const { skillsOrigin } = await import("../src/skills-remote");
    const stub = stubRefAwareFetch("v9.9.9", [{ name: "alpha-policy", version: "1.1.0" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" }, ref: "v9.9.9" });
    expect(r.error).toBeNull();
    expect(stub.refsAsked()).toEqual(["v9.9.9"]);  // the manifest's `main` must not win over a pin
    expect(r.ref).toBe("v9.9.9");
    expect(r.commit).toBe(TAG_COMMIT);             // the value a run records to be reproducible
    expect(r.updated).toEqual(["alpha-policy"]);

    // The recorded origin is readable afterwards with no network...
    expect(skillsOrigin("v9.9.9")).toEqual({ repo: "FJRG2007/enigma", ref: "v9.9.9", commit: TAG_COMMIT });
    // ...and never claims a commit for a ref that was not the one fetched.
    expect(skillsOrigin("v1.2.3").commit).toBeNull();
    expect(skillsOrigin().commit).toBeNull();
});

test("without a pin the manifest's ref is still honoured", async () => {
    const { skillsOrigin } = await import("../src/skills-remote");
    const stub = stubRefAwareFetch("v9.9.9", [{ name: "alpha-policy", version: "1.1.0" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(stub.refsAsked()).toEqual(["main"]);
    expect(r.ref).toBe("main");
    expect(skillsOrigin().commit).toBe(COMMIT);
});

test("a pinned ref adopts ITS skills even when the bundle ships a newer version", async () => {
    // The reproducibility case: pinning to an older tag on a CLI that bundles newer skills.
    // The strictly-newer gate answered that with "fetched nothing" while install still printed
    // the ref as the provenance - a run reporting skills it never installed.
    stubRefAwareFetch("v1.0.0", [{ name: "alpha-policy", version: "1.0.0" }]);
    const r = await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "2.0.0" }, ref: "v1.0.0" });
    expect(r.error).toBeNull();
    expect(r.updated).toEqual(["alpha-policy"]);
    const pinnedCache = cachedRemoteSkills("v1.0.0");
    expect(pinnedCache.map((c) => c.meta.version)).toEqual(["1.0.0"]);
});

test("a pinned install leaves nothing in the cache a later unpinned run would adopt", async () => {
    stubRefAwareFetch("v1.0.0", [{ name: "alpha-policy", version: "1.0.0" }]);
    await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "2.0.0" }, ref: "v1.0.0" });
    // The pin's (older) skills live in their own cache, so the shared one stays empty.
    expect(cachedRemoteSkills("v1.0.0")).toHaveLength(1);
    expect(cachedRemoteSkills()).toEqual([]);
});

test("the per-ref cache is capped, oldest pin first, and never evicts the default ref", async () => {
    const { readdirSync, utimesSync } = await import("node:fs");
    // The default branch first, so it is the least recently stamped of everything on disk.
    stubFetch([{ name: "alpha-policy", version: "1.1.0" }]);
    await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(cachedRemoteSkills()).toHaveLength(1);

    // A harness pinning per commit is the case this bounds: one full tree per build, forever.
    const tags = ["v1", "v2", "v3", "v4", "v5", "v6", "v7"];
    // The directory name carries a hash of the raw ref (two refs must never share a tree),
    // so the tag is matched by its readable prefix rather than by a literal directory name.
    const treeOf = (tag: string): string =>
        readdirSync(cacheRoot()).find((e) => e.startsWith(`skills@${tag}-`)) ?? "";
    for (const [i, tag] of tags.entries()) {
        stubRefAwareFetch(tag, [{ name: "alpha-policy", version: "1.0.0" }]);
        await refreshRemoteSkills({ force: true, bundledVersions: {}, ref: tag });
        expect(cachedRemoteSkills(tag)).toHaveLength(1);
        // Spread the stamps so "least recently used" is the ordering under test rather than
        // whichever of seven same-millisecond writes the sort happened to put first.
        const at = new Date(Date.now() - (tags.length - i) * 60_000);
        utimesSync(join(cacheRoot(), `remote${treeOf(tag).slice("skills".length)}.json`), at, at);
    }
    const refTrees = readdirSync(cacheRoot()).filter((e) => e.startsWith("skills@")).sort();
    expect(refTrees).toEqual(["v3", "v4", "v5", "v6", "v7"].map(treeOf).sort());
    // Each evicted tree takes its stamp with it, so a later run cannot read a commit for it.
    expect(readdirSync(cacheRoot()).filter((e) => e.startsWith("remote@")).sort())
        .toEqual(["v3", "v4", "v5", "v6", "v7"].map((t) => `remote${treeOf(t).slice("skills".length)}.json`).sort());
    // Ordinary unpinned use must never pay for a pinned run by re-downloading.
    expect(cachedRemoteSkills()).toHaveLength(1);
});

test("a ref that cannot be honoured is rejected, never resolved to the default branch", async () => {
    const { pinnedRef, skillsOrigin } = await import("../src/skills-remote");
    expect(pinnedRef("v1.35.1")).toBe("v1.35.1");
    expect(pinnedRef()).toBe("main");
    // A ref reaches a GitHub API URL and a cache directory name; `.` and `/` are both legal
    // in a ref, so the character class alone lets `../` walk the request off the endpoint.
    for (const bad of ["../../evil", "main?x=1", "main#frag", "a//b", "."]) {
        expect(() => pinnedRef(bad)).toThrow(/Invalid skills ref in --ref/);
    }
    const prev = process.env.ENIGMA_SKILLS_REF;
    try {
        // A bad ref exported in a shell profile must not break the local reads. They report
        // and scope; they do not build requests, and a status bar that errors is worse than
        // a pin that fails where it is used.
        process.env.ENIGMA_SKILLS_REF = "../../evil";
        expect(() => skillsOrigin()).not.toThrow();
        expect(skillsOrigin().commit).toBeNull();
        expect(() => cachedRemoteSkills()).not.toThrow();
        // The refresh is where it reaches a URL, and it reports the failure instead of
        // throwing - `refreshRemoteSkills` is documented as never throwing.
        const r = await refreshRemoteSkills({ force: true, bundledVersions: {} });
        expect(r.error).toMatch(/Invalid skills ref in ENIGMA_SKILLS_REF/);
        expect(() => pinnedRef()).toThrow(/Invalid skills ref in ENIGMA_SKILLS_REF/);
    } finally {
        if (prev === undefined) delete process.env.ENIGMA_SKILLS_REF; else process.env.ENIGMA_SKILLS_REF = prev;
    }
});

test("two refs that sanitize alike get different cache trees", async () => {
    const { readdirSync } = await import("node:fs");
    // `/` is legal in a ref, so a lossy character replacement maps these onto one tree - and
    // under a pin the cache wins outright, so the run would adopt the other ref's skills.
    for (const ref of ["release/1.0", "release-1.0"]) {
        stubRefAwareFetch(ref, [{ name: "alpha-policy", version: "1.0.0" }]);
        await refreshRemoteSkills({ force: true, bundledVersions: {}, ref });
        expect(cachedRemoteSkills(ref)).toHaveLength(1);
    }
    const trees = readdirSync(cacheRoot()).filter((e) => e.startsWith("skills@"));
    expect(trees).toHaveLength(2);
    expect(trees.every((t) => !t.includes("/"))).toBe(true); // a ref separator never becomes a path one
});

test("an offline run still reads the cache it already has, and makes no request", async () => {
    stubFetch([{ name: "alpha-policy", version: "1.1.0" }]);
    await refreshRemoteSkills({ force: true, bundledVersions: { "alpha-policy": "1.0.0" } });
    expect(cachedRemoteSkills()).toHaveLength(1);
    const { shouldCheckRemote } = await import("../src/skills-remote");
    const prev = process.env.ENIGMA_OFFLINE;
    try {
        // Offline means "make no request", not "pretend the cache is empty": the same cache
        // feeds the auto-sync, so hiding it would downgrade and prune already-deployed skills.
        process.env.ENIGMA_OFFLINE = "1";
        expect(cachedRemoteSkills()).toHaveLength(1);
        expect(shouldCheckRemote(true)).toBe(false);
        const r = await refreshRemoteSkills({ force: true, bundledVersions: {} });
        expect(r.checked).toBe(false);
    } finally {
        if (prev === undefined) delete process.env.ENIGMA_OFFLINE; else process.env.ENIGMA_OFFLINE = prev;
    }
});
