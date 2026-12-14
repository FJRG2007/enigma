#!/usr/bin/env node

// src/guard.ts
import { homedir as homedir3 } from "os";
import { readFileSync as readFileSync3, statSync } from "fs";
import { execFileSync } from "child_process";
import { basename, extname, dirname as dirname2, join as join3 } from "path";
import { fileURLToPath } from "url";

// src/private-terms.ts
import { join } from "path";
import { homedir } from "os";
import { readFileSync } from "fs";
function readPrivateTerms() {
  try {
    const raw = JSON.parse(readFileSync(join(process.env.ENIGMA_CONFIG_HOME || homedir(), ".enigma-guard.json"), "utf8"));
    if (!Array.isArray(raw.privateTerms)) return [];
    return raw.privateTerms.filter((t) => typeof t === "string" && t.trim().length >= 3);
  } catch {
    return [];
  }
}
function privateTermMatcher(terms) {
  const anyCase = (ch) => {
    const lo = ch.toLowerCase(), up = ch.toUpperCase();
    return lo === up ? ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") : `[${lo}${up}]`;
  };
  const parts = terms.map((t) => t.trim().split(/[\s_-]+/).filter(Boolean).map((w) => [...w].map(anyCase).join("")).join("[\\s_-]*")).filter(Boolean);
  if (!parts.length) return null;
  return new RegExp(`(?:(?<![\\p{L}\\p{N}])|(?<=\\p{Ll})(?=\\p{Lu}))(?:${parts.join("|")})(?!\\p{Ll})`, "u");
}
function hasPrivateTerm(line, re) {
  return re.test(line.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " "));
}
function privateTermLines(text, re) {
  const out = [];
  text.split("\n").forEach((line, i) => {
    if (hasPrivateTerm(line, re)) out.push(i + 1);
  });
  return out;
}

// src/private-values.ts
import { homedir as homedir2 } from "os";
import { dirname, join as join2, resolve } from "path";
import { existsSync, mkdirSync, readFileSync as readFileSync2, renameSync, writeFileSync } from "fs";
var TTL_MS = 120 * 24 * 60 * 60 * 1e3;
function privateValuesPath() {
  return join2(process.env.ENIGMA_CONFIG_HOME || homedir2(), ".enigma", "private-values.json");
}
var TLDS = /* @__PURE__ */ new Set([
  "com",
  "net",
  "org",
  "io",
  "dev",
  "app",
  "co",
  "ai",
  "me",
  "info",
  "biz",
  "xyz",
  "tech",
  "cloud",
  "sh",
  "so",
  "gg",
  "tv",
  "site",
  "online",
  "store",
  "shop",
  "page",
  "link",
  "live",
  "space",
  "website",
  "digital",
  "agency",
  "studio",
  "network",
  "es",
  "eu",
  "us",
  "uk",
  "de",
  "fr",
  "it",
  "pt",
  "nl",
  "be",
  "ch",
  "at",
  "se",
  "no",
  "dk",
  "fi",
  "pl",
  "cz",
  "ie",
  "ru",
  "mx",
  "ar",
  "br",
  "cl",
  "pe",
  "uy",
  "ve",
  "ec",
  "bo",
  "py",
  "cr",
  "ca",
  "au",
  "nz",
  "in",
  "jp",
  "cn",
  "kr",
  "tw",
  "sg",
  "hk",
  "za",
  "cat",
  "gal",
  "eus",
  "lat",
  "pro",
  "work",
  "run",
  "host",
  "systems",
  "solutions",
  "services",
  "email",
  "one"
]);
var PUBLIC_HOSTS = [
  "github.com",
  "githubusercontent.com",
  "github.io",
  "gitlab.com",
  "bitbucket.org",
  "npmjs.com",
  "npmjs.org",
  "yarnpkg.com",
  "pypi.org",
  "crates.io",
  "rubygems.org",
  "nuget.org",
  "golang.org",
  "go.dev",
  "nodejs.org",
  "deno.land",
  "bun.sh",
  "jsr.io",
  "google.com",
  "googleapis.com",
  "gstatic.com",
  "youtube.com",
  "microsoft.com",
  "windows.com",
  "live.com",
  "office.com",
  "apple.com",
  "icloud.com",
  "amazon.com",
  "amazonaws.com",
  "cloudflare.com",
  "vercel.com",
  "netlify.com",
  "heroku.com",
  "anthropic.com",
  "claude.ai",
  "claude.com",
  "openai.com",
  "mozilla.org",
  "w3.org",
  "whatwg.org",
  "ietf.org",
  "wikipedia.org",
  "stackoverflow.com",
  "stackexchange.com",
  "reddit.com",
  "x.com",
  "twitter.com",
  "linkedin.com",
  "facebook.com",
  "instagram.com",
  "discord.com",
  "discord.gg",
  "slack.com",
  "medium.com",
  "dev.to",
  "react.dev",
  "reactjs.org",
  "nextjs.org",
  "vuejs.org",
  "svelte.dev",
  "angular.dev",
  "astro.build",
  "tailwindcss.com",
  "typescriptlang.org",
  "prisma.io",
  "docker.com",
  "jsdelivr.net",
  "unpkg.com",
  "cdnjs.cloudflare.com",
  "fonts.googleapis.com",
  "shields.io",
  "example.com",
  "example.org",
  "example.net",
  "localhost.com",
  "gmail.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "proton.me",
  "protonmail.com"
];
function isUnremarkableIp(ip) {
  const [a, b, c] = ip.split(".").map(Number);
  if (a === 127 || a === 0 || a === 255 || a >= 224) return true;
  if (a === 192 && b === 0 && c === 2 || a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113) return true;
  return ["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "9.9.9.9", "208.67.222.222", "208.67.220.220"].includes(ip);
}
function isPublicHost(host) {
  return PUBLIC_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}
var FILE_EXTENSION_TLDS = /* @__PURE__ */ new Set(["sh", "py"]);
var IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d]|\.\d)/g;
var HOST = /(?<![\w@.$-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})(?![\w-]|\.[a-z0-9])/gi;
var VERSION_BEFORE = /(?<![a-z])(?:version|ver|current|target|latest|java|node|python|sdk|build|release|v)\s*[:=]?\s*$/i;
var EMAIL = /(?<![\w.+-])[a-z0-9._%+-]{1,64}@((?:[a-z0-9-]+\.)+[a-z]{2,24})(?![\w-])/gi;
function extractValues(text, kinds = ["host", "ip", "email"]) {
  const out = /* @__PURE__ */ new Map();
  const linked = /* @__PURE__ */ new Set();
  if (kinds.includes("email")) {
    for (const m of text.matchAll(EMAIL)) {
      const value = m[0].toLowerCase();
      const domain = m[1].toLowerCase();
      if (!TLDS.has(domain.split(".").pop()) || /(^|\.)example\.(com|org|net)$|\.(test|invalid|local)$/.test(domain)) continue;
      if (/noreply|no-reply/.test(value)) continue;
      out.set(value, "email");
    }
  }
  if (kinds.includes("ip")) {
    for (const m of text.matchAll(IPV4)) {
      if (isUnremarkableIp(m[0]) || VERSION_BEFORE.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
      out.set(m[0], "ip");
    }
  }
  if (kinds.includes("host")) {
    const withoutEmails = text.replace(EMAIL, " ");
    for (const m of withoutEmails.matchAll(HOST)) {
      const host = m[0].toLowerCase().replace(/^www\./, "");
      if (!TLDS.has(m[1].toLowerCase()) || isPublicHost(host)) continue;
      const labels = host.split(".");
      if (/^\d+$/.test(labels[labels.length - 2] ?? "")) continue;
      const before = withoutEmails.slice(Math.max(0, m.index - 2), m.index);
      const slashes = /\\+$/.exec(withoutEmails.slice(Math.max(0, m.index - 16), m.index))?.[0].length ?? 0;
      const uncStart = m.index - slashes - 1;
      const isUnc = slashes >= 2 && (uncStart < 0 || /[\s"'`(<]/.test(withoutEmails[uncStart]));
      const isLink = before === "//" || isUnc || withoutEmails.slice(Math.max(0, m.index - 4), m.index) === "\\/\\/";
      if (!isLink && /[\\/]$/.test(before)) continue;
      if (labels.length === 2 && FILE_EXTENSION_TLDS.has(labels[1])) {
        if (!isLink) continue;
        linked.add(host);
      }
      out.set(host, "host");
    }
  }
  return [...out].map(([value, kind]) => linked.has(value) ? { value, kind, link: true } : { value, kind });
}
function readPrivateValues(now = Date.now()) {
  try {
    const raw = JSON.parse(readFileSync2(privateValuesPath(), "utf8"));
    if (!Array.isArray(raw.values)) return [];
    return raw.values.filter((v) => !!v && typeof v === "object" && typeof v.value === "string" && v.value.length >= 4 && ["host", "ip", "email"].includes(v.kind) && typeof v.at === "number" && Array.isArray(v.publicIn) && now - v.at < TTL_MS && (v.kind !== "host" || extractValues(`${v.link === true ? "//" : ""}${v.value}`, ["host"]).length > 0));
  } catch {
    return [];
  }
}
function normalizeRoot(root) {
  return resolve(root).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
function repoRootOf(path) {
  let dir = resolve(path);
  for (let i = 0; i < 64; i++) {
    if (existsSync(join2(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}
function privateValueMatcher(values, repoRoot) {
  const root = repoRoot ? normalizeRoot(repoRoot) : "";
  const parts = values.filter((v) => !root || !v.publicIn.includes(root)).map((v) => {
    const lit = v.value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    if (v.kind === "ip") return `(?<![\\d.])${lit}(?![\\d]|\\.\\d)`;
    if (v.kind === "host") return `(?<![\\w-])${lit}(?![\\w-]|\\.[a-z0-9])`;
    return `(?<![\\w.+-])${lit}(?![\\w-])`;
  });
  return parts.length ? new RegExp(parts.join("|"), "i") : null;
}
var ALLOW_PRIVATE_VALUE = /enigma:allow-private-value/;
function privateValueLines(text, re) {
  const out = [];
  text.split("\n").forEach((line, i) => {
    if (re.test(line) && !ALLOW_PRIVATE_VALUE.test(line)) out.push(i + 1);
  });
  return out;
}
function hasPrivateValue(line, re) {
  return re.test(line) && !ALLOW_PRIVATE_VALUE.test(line);
}
function privateReposPath() {
  return join2(process.env.ENIGMA_CONFIG_HOME || homedir2(), ".enigma", "private-repos.json");
}
function readPrivateRepos() {
  try {
    const raw = JSON.parse(readFileSync2(privateReposPath(), "utf8"));
    return {
      names: Array.isArray(raw.names) ? raw.names.filter((n) => typeof n === "string") : [],
      syncedAt: typeof raw.syncedAt === "number" ? raw.syncedAt : 0,
      attemptAt: typeof raw.attemptAt === "number" ? raw.attemptAt : 0,
      visibility: raw.visibility && typeof raw.visibility === "object" ? raw.visibility : {}
    };
  } catch {
    return { names: [], syncedAt: 0, visibility: {} };
  }
}
var GENERIC_NAMES = /* @__PURE__ */ new Set([
  "backend",
  "frontend",
  "planner",
  "experiments",
  "website",
  "landing",
  "scripts",
  "dotfiles",
  "playground",
  "template",
  "templates",
  "examples",
  "archive",
  "assets",
  "testing",
  "sandbox",
  "monorepo",
  "workspace",
  "internal",
  "private",
  "project",
  "projects",
  "mobile",
  "desktop",
  "server",
  "client",
  "worker",
  "gateway",
  "dashboard",
  "analytics",
  "payments",
  "billing",
  "storage",
  "scraper",
  "crawler",
  "library",
  "toolkit",
  "utilities",
  "infrastructure",
  "terraform",
  "database"
]);
function distinctiveRepoName(name) {
  const n = name.trim().toLowerCase();
  if (n.length < 5 || GENERIC_NAMES.has(n)) return false;
  return /[-_\d]/.test(n) || n.length >= 7;
}
function repoIsPublic(root, repos = readPrivateRepos()) {
  if (!root) return null;
  const entry = repos.visibility[normalizeRoot(root)];
  return entry ? entry.public : null;
}
function privateNameMatcher(root, repos = readPrivateRepos()) {
  if (repoIsPublic(root, repos) !== true) return null;
  const names = repos.names.filter(distinctiveRepoName).map((n) => n.replace(/[.*+?^${}()|[\]\/]/g, "$&"));
  const quote = `["'\\x60]`;
  return names.length ? new RegExp(`(?<![\\w-])(?<!(?:from|import|require\\(|import\\()\\s*${quote})(?:${names.join("|")})(?![\\w-])(?!${quote}\\s*:)`, "i") : null;
}
function privateMatcherFor(root) {
  const parts = [privateValueMatcher(readPrivateValues(), root), privateNameMatcher(root)].filter((r) => r !== null);
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : new RegExp(parts.map((r) => `(?:${r.source})`).join("|"), "i");
}

// src/guard.ts
var LARGE_FILE_BYTES = 5 * 1024 * 1024;
var ENV_ALLOWED = /(example|sample|template)/i;
var isForbiddenEnv = (base) => /^\.env(\..+)?$/.test(base) && !ENV_ALLOWED.test(base);
var BLOCK_DIRS = [
  /(^|\/)node_modules\//,
  /(^|\/)bower_components\//,
  /(^|\/)\.pnp(\/|$)/,
  /(^|\/)__pycache__\//,
  /(^|\/)\.venv\//,
  /(^|\/)venv\//,
  /(^|\/)\.mypy_cache\//,
  /(^|\/)\.pytest_cache\//,
  /(^|\/)\.gradle\//
];
var WARN_DIRS = [
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)out\//,
  /(^|\/)\.next\//,
  /(^|\/)\.nuxt\//,
  /(^|\/)\.svelte-kit\//,
  /(^|\/)\.turbo\//,
  /(^|\/)coverage\//
];
var WARN_FILES = [/\.log$/i, /(^|\/)\.DS_Store$/, /(^|\/)Thumbs\.db$/i];
var KEY_FILES = /(?:^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$|\.(?:pem|key|p12|pfx|pkcs12|keystore|jks|ppk)$/i;
var SECRET_SKIP_EXT = /* @__PURE__ */ new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp4",
  ".mov",
  ".lock"
]);
var SECRET_PATTERNS = [
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["OpenAI API key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/],
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Stripe secret key", /\bsk_live_[0-9A-Za-z]{24,}\b/],
  ["Private key block", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ["Generic bearer secret", /\b(?:secret|token|api[_-]?key|passwd|password)\s*[:=]\s*["'][A-Za-z0-9_\-./+]{16,}["']/i]
];
var SECRET_SKIP_PATH = [/(^|\/)node_modules\//, /(^|\/)\.git\//, /package-lock\.json$/, /guard\.[mc]?js$/];
function buildSecretMatchers(extra = []) {
  const out = SECRET_PATTERNS.map(([label, re]) => ({
    label,
    re: new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  }));
  for (const src of extra) {
    if (!src) continue;
    try {
      out.push({ label: "custom secret", re: new RegExp(src, "g") });
    } catch {
    }
  }
  return out;
}
function findSecrets(text, matchers) {
  const hits = /* @__PURE__ */ new Set();
  for (const m of matchers) {
    m.re.lastIndex = 0;
    if (m.re.test(text)) hits.add(m.label);
  }
  return [...hits];
}
function redactSecrets(text, matchers) {
  const hits = [];
  let out = text;
  for (const m of matchers) {
    m.re.lastIndex = 0;
    out = out.replace(m.re, () => {
      hits.push(m.label);
      return `[REDACTED: ${m.label}]`;
    });
  }
  return { text: out, hits };
}
function globToRegExp(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = esc.replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/ /g, ".*").replace(/\?/g, "[^/]");
  return new RegExp(glob.includes("/") ? `^${body}$` : `(^|/)${body}$`);
}
var SELF_DIR = dirname2(fileURLToPath(import.meta.url));
function loadConfig() {
  const defaults = { secrets: true, envFiles: true, depDirs: true, generatedDirs: true, junkFiles: true, largeFiles: true, blockPaths: [], allowPaths: [], secretPatterns: [] };
  const layer = (path) => {
    try {
      return JSON.parse(readFileSync3(path, "utf8"));
    } catch {
      return {};
    }
  };
  const cfg = { ...defaults, ...layer(join3(homedir3(), ".enigma-guard.json")), ...layer(join3(SELF_DIR, "enigma-guard.json")) };
  for (const k of ["blockPaths", "allowPaths", "secretPatterns"]) if (!Array.isArray(cfg[k])) cfg[k] = [];
  return cfg;
}
var git = (...args) => execFileSync("git", args, { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
var gitBatch = (mode, revPaths) => execFileSync("git", ["cat-file", mode], {
  input: `${revPaths.join("\n")}
`,
  windowsHide: true,
  maxBuffer: 256 * 1024 * 1024,
  stdio: ["pipe", "pipe", "pipe"]
});
function parseRange(value) {
  const ref = "[A-Za-z0-9_/^~@{}][A-Za-z0-9._/^~@{}-]*";
  const spec = value.trim();
  if (!spec) return null;
  const both = new RegExp(`^(${ref})(\\.{2,3})(${ref})?$`).exec(spec);
  if (both) {
    const head = both[3] || "HEAD";
    return { range: `${both[1]}${both[2]}${head}`, head };
  }
  if (!new RegExp(`^${ref}$`).test(spec)) return null;
  return { range: `${spec}..HEAD`, head: "HEAD" };
}
function gitFiles(mode, range) {
  const args = mode === "all" ? ["ls-files"] : mode === "range" ? ["diff", "--name-only", "--diff-filter=ACM", range] : ["diff", "--cached", "--name-only", "--diff-filter=ACM"];
  return git(...args).split("\n").map((s) => unquoteGitPath(s.trim())).filter(Boolean);
}
function blobSizes(rev, files) {
  const sizes = /* @__PURE__ */ new Map();
  if (!files.length) return sizes;
  let lines;
  try {
    lines = gitBatch("--batch-check", files.map((f) => `${rev}:${f}`)).toString("utf8").split("\n");
  } catch {
    return sizes;
  }
  files.forEach((file, i) => {
    const m = /^\S+ blob (\d+)$/.exec((lines[i] ?? "").trim());
    if (m) sizes.set(file, Number(m[1]));
  });
  return sizes;
}
function blobContents(rev, files) {
  const out = /* @__PURE__ */ new Map();
  if (!files.length) return out;
  let buf;
  try {
    buf = gitBatch("--batch", files.map((f) => `${rev}:${f}`));
  } catch {
    return out;
  }
  let at = 0;
  for (const file of files) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const header = buf.subarray(at, nl).toString("utf8");
    at = nl + 1;
    const m = /^\S+ (\S+) (\d+)$/.exec(header);
    if (!m) continue;
    const size = Number(m[2]);
    out.set(file, m[1] === "blob" ? buf.subarray(at, at + size).toString("utf8") : null);
    at += size + 1;
  }
  return out;
}
function formatFinding(f) {
  return `${f.file}${f.line === void 0 ? "" : `:${f.line}`}  [${f.detail}]`;
}
function isContentScanned(file) {
  if (KEY_FILES.test(file)) return false;
  if (SECRET_SKIP_PATH.some((re) => re.test(file))) return false;
  return !SECRET_SKIP_EXT.has(extname(file).toLowerCase());
}
function scanSecrets(file, read, add, extra) {
  if (SECRET_SKIP_PATH.some((re) => re.test(file))) return;
  if (SECRET_SKIP_EXT.has(extname(file).toLowerCase())) return;
  const text = read();
  if (text === null || text.includes("\0")) return;
  text.split("\n").forEach((line, i) => {
    for (const [label, re] of SECRET_PATTERNS) {
      if (re.test(line)) add({ severity: "block", rule: "secret", file, line: i + 1, detail: `secret: ${label}` });
    }
    for (const m of extra) {
      m.re.lastIndex = 0;
      if (m.re.test(line)) add({ severity: "block", rule: "secret", file, line: i + 1, detail: `secret: ${m.label}` });
    }
  });
}
function unquoteGitPath(raw) {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  const bytes = [];
  const body = raw.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      bytes.push(...Buffer.from(body[i], "utf8"));
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
      continue;
    }
    const next = body[++i] ?? "";
    bytes.push(esc[next] ?? next.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}
function addedLines(mode, range) {
  let diff;
  try {
    const base = ["diff", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=ACM", "--src-prefix=a/", "--dst-prefix=b/"];
    diff = git(...mode === "range" ? [...base, range] : [...base, "--cached"]);
  } catch {
    return null;
  }
  const out = /* @__PURE__ */ new Map();
  const lines = diff.split("\n");
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      current = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = unquoteGitPath(line.slice(4).replace(/\t$/, ""));
      current = path.startsWith("b/") ? /* @__PURE__ */ new Map() : null;
      if (current) out.set(path.slice(2), current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !current) continue;
    let removed = hunk[1] === void 0 ? 1 : Number(hunk[1]);
    let added = hunk[3] === void 0 ? 1 : Number(hunk[3]);
    let at = Number(hunk[2]);
    while ((removed > 0 || added > 0) && i + 1 < lines.length) {
      const body = lines[++i];
      if (body.startsWith("\\")) continue;
      if (body.startsWith("-")) removed--;
      else if (body.startsWith("+")) {
        current.set(at++, body.slice(1).replace(/\r$/, ""));
        added--;
      } else {
        i--;
        break;
      }
    }
  }
  return out;
}
function scanPrivateTerms(file, read, added, add, re) {
  if (!isContentScanned(file)) return;
  let hits;
  if (added) hits = [...added].filter(([, text]) => !text.includes("\0") && hasPrivateTerm(text, re)).map(([line]) => line);
  else {
    const text = read();
    if (text === null || text.includes("\0")) return;
    hits = privateTermLines(text, re);
  }
  for (const line of hits) add({ severity: "block", rule: "private-term", file, line, detail: "one of your private terms (real name, handle or server) - use anonymous data" });
}
function scanPrivateValues(file, read, added, add, re) {
  if (!isContentScanned(file)) return;
  let hits;
  if (added) hits = [...added].filter(([, text]) => !text.includes("\0") && hasPrivateValue(text, re)).map(([line]) => line);
  else {
    const text = read();
    if (text === null || text.includes("\0")) return;
    hits = privateValueLines(text, re);
  }
  for (const line of hits) add({ severity: "block", rule: "private-term", file, line, detail: "a domain, IP or email from your conversation, or the name of a private repository - leave it out unless the user asked to publish it" });
}
function runGuard({ all = false, range = "" } = {}) {
  const cfg = loadConfig();
  const mode = range ? "range" : all ? "all" : "staged";
  const empty = { ok: true, findings: [], blocks: [], warns: [], mode };
  try {
    git("rev-parse", "--git-dir");
  } catch {
    return { ...empty, notRepo: true };
  }
  const parsed = range ? parseRange(range) : null;
  if (range && parsed === null) return { ...empty, ok: false, error: `not a commit range: "${range}" (expected <base>..<head>)` };
  let files;
  try {
    files = gitFiles(mode, parsed?.range ?? "");
  } catch (err) {
    const detail = (err.stderr?.toString() || err.message).trim().split("\n")[0];
    return { ...empty, ok: false, range: parsed?.range, error: `git could not resolve ${mode === "range" ? `the range ${parsed.range}` : "the file list"}: ${detail}` };
  }
  const findings = [];
  const add = (f) => {
    findings.push(f);
  };
  const allow = cfg.allowPaths.map(globToRegExp);
  const block = cfg.blockPaths.map(globToRegExp);
  const customSecrets = cfg.secretPatterns.map((src) => {
    try {
      return { label: "custom secret", re: new RegExp(src, "g") };
    } catch {
      return null;
    }
  }).filter((m) => m !== null);
  const scanned = files.filter((f) => !allow.some((re) => re.test(f)) && !block.some((re) => re.test(f)));
  const sizes = parsed ? blobSizes(parsed.head, cfg.largeFiles ? scanned : []) : null;
  const privateRe = privateTermMatcher(readPrivateTerms());
  const valueRe = mode === "all" ? null : privateMatcherFor(repoRootOf(process.cwd()));
  const added = (privateRe || valueRe) && mode !== "all" ? addedLines(mode, parsed?.range ?? "") : null;
  const contents = parsed && (cfg.secrets || (privateRe || valueRe) && !added) ? blobContents(parsed.head, scanned.filter(isContentScanned)) : null;
  const readFile = (file) => {
    if (!parsed) {
      try {
        return readFileSync3(file, "utf8");
      } catch {
        return null;
      }
    }
    const batched = contents?.get(file);
    if (batched !== void 0) return batched;
    try {
      return git("show", `${parsed.head}:${file}`);
    } catch {
      return null;
    }
  };
  const sizeOf = (file) => {
    const committed = sizes?.get(file);
    if (committed !== void 0) return committed;
    try {
      return statSync(file).size;
    } catch {
      return null;
    }
  };
  for (const file of files) {
    if (allow.some((re) => re.test(file))) continue;
    if (block.some((re) => re.test(file))) {
      add({ severity: "block", rule: "blocked-path", file, detail: "blocked by your guard config" });
      continue;
    }
    const base = basename(file);
    if (cfg.envFiles && isForbiddenEnv(base)) {
      add({ severity: "block", rule: "env-file", file, detail: "env file with secrets - commit .env.example/.template instead" });
    }
    if (cfg.depDirs && BLOCK_DIRS.some((re) => re.test(file))) {
      add({ severity: "block", rule: "dep-dir", file, detail: "dependency/cache dir - must not be committed" });
    } else if (cfg.generatedDirs && WARN_DIRS.some((re) => re.test(file))) {
      add({ severity: "warn", rule: "generated-dir", file, detail: "looks generated - confirm you really want it tracked" });
    }
    if (cfg.junkFiles && WARN_FILES.some((re) => re.test(file))) add({ severity: "warn", rule: "junk-file", file, detail: "log / OS junk file" });
    if (cfg.largeFiles) {
      const size = sizeOf(file);
      if (size !== null && size > LARGE_FILE_BYTES) add({ severity: "warn", rule: "large-file", file, detail: "larger than 5 MB" });
    }
    if (cfg.secrets) {
      if (KEY_FILES.test(file)) add({ severity: "block", rule: "key-file", file, detail: "private key / keystore file - must not be committed" });
      else scanSecrets(file, () => readFile(file), add, customSecrets);
    }
    if (privateRe) scanPrivateTerms(file, () => readFile(file), added ? added.get(file) ?? /* @__PURE__ */ new Map() : void 0, add, privateRe);
    if (valueRe) scanPrivateValues(file, () => readFile(file), added ? added.get(file) ?? /* @__PURE__ */ new Map() : void 0, add, valueRe);
  }
  const blocks = findings.filter((f) => f.severity === "block").map(formatFinding);
  const warns = findings.filter((f) => f.severity === "warn").map(formatFinding);
  return { ok: blocks.length === 0, findings, blocks, warns, count: files.length, all, mode, range: parsed?.range };
}
function runGuardCli(opts = {}) {
  const { all = false, range = "", json = false, usageError = "" } = typeof opts === "boolean" ? { all: opts } : opts;
  if (usageError) {
    if (json) console.log(JSON.stringify({ tool: "enigma-guard", ok: false, exit: 2, mode: "staged", range: null, files: 0, error: usageError, findings: [] }, null, 2));
    else console.error(`enigma-guard: ${usageError}`);
    return 2;
  }
  const r = runGuard({ all, range });
  const scope = r.mode === "all" ? "tracked" : r.mode === "range" ? `changed in ${r.range}` : "staged";
  if (json) {
    const failure = r.notRepo ? "not a git repository" : r.error;
    console.log(JSON.stringify({
      tool: "enigma-guard",
      ok: r.ok && !failure,
      exit: failure ? 2 : r.blocks.length ? 1 : 0,
      mode: r.mode,
      range: r.range ?? null,
      files: r.count ?? 0,
      error: failure ?? null,
      findings: r.findings
    }, null, 2));
    return failure ? 2 : r.blocks.length ? 1 : 0;
  }
  if (r.notRepo) {
    console.error("enigma-guard: not a git repository, so nothing was checked.");
    return 2;
  }
  if (r.error) {
    console.error(`enigma-guard: ${r.error}`);
    return 2;
  }
  if (r.warns.length) {
    console.error(`enigma-guard: ${r.warns.length} warning(s):`);
    for (const w of r.warns) console.error(`  ! ${w}`);
  }
  if (r.blocks.length) {
    console.error(`
enigma-guard: BLOCKED - ${r.blocks.length} problem(s) must be fixed before committing:`);
    for (const b of r.blocks) console.error(`  x ${b}`);
    console.error("\nFix the above (move secrets to env/secret manager, gitignore generated paths).");
    console.error("To bypass intentionally for one commit: git commit --no-verify");
    return 1;
  }
  console.log(`enigma-guard: ${r.count} file(s) ${scope} checked, no blocking problems.`);
  return 0;
}
function parseGuardArgv(argv) {
  const opts = { all: argv.includes("--all"), json: argv.includes("--json") };
  const inline = argv.find((a) => a.startsWith("--range="));
  const i = argv.indexOf("--range");
  if (inline !== void 0) opts.range = inline.slice("--range=".length).trim();
  else if (i >= 0) opts.range = (argv[i + 1] ?? "").startsWith("-") ? "" : (argv[i + 1] ?? "").trim();
  const valueAt = inline === void 0 && i >= 0 && opts.range ? i + 1 : -1;
  const unknown = argv.find((a, at) => at !== valueAt && a.startsWith("-") && a !== "--all" && a !== "--json" && a !== "--range" && !a.startsWith("--range="));
  if (unknown !== void 0) opts.usageError = `unknown option '${unknown}' (known: --all, --range <base>..<head>, --json)`;
  else if ((inline !== void 0 || i >= 0) && !opts.range) opts.usageError = "--range needs a value: --range <base>..<head>";
  return opts;
}
var guardEntry = process.argv[1] ?? "";
var isGuardEntry = /(^|[\\/])guard\.[mc]?[jt]s$/.test(guardEntry);
if (isGuardEntry && fileURLToPath(import.meta.url) === guardEntry) {
  process.exit(runGuardCli(parseGuardArgv(process.argv.slice(2))));
}
export {
  SECRET_PATTERNS,
  buildSecretMatchers,
  findSecrets,
  formatFinding,
  globToRegExp,
  parseGuardArgv,
  parseRange,
  redactSecrets,
  runGuard,
  runGuardCli
};
