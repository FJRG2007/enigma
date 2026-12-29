#!/usr/bin/env node
// Refuse an npm publish that could get the account suspended again
// (docs/bugs/npm-account-suspended-over-helio.md).
//
// Usage: node scripts/npm-content-guard.mjs [package-dir ...]   (default: every public package)
//
// npm scans each new version and acts on the ACCOUNT, so one flagged package stops all of them.
// Two rules, both failing closed: only the packages listed here may reach npm, and none of the
// files npm would upload may hold offensive-security or reverse-engineering content. Such content
// ships as a GitHub release asset instead. Adding a name or relaxing a term is a reviewed change
// to this file, never a flag.
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED = new Set([
  "enigma-cli",
  "@enigmax/dashboard",
  "@enigmax/icons",
  "@enigmax/linter",
  "@enigmax/lyra",
  "@enigmax/orion",
  "@enigmax/primitives",
  "@enigmax/utils"
]);

const CONTENT = /metasploit|msfvenom|meterpreter|mimikatz|sqlmap|\bnuclei\b|\bffuf\b|xmrig|shellcode|reverse[ -]shell|web[ -]?shell|\/dev\/tcp\/|\/etc\/passwd|<script>alert|exploit-db|bug[ -]bounty|wordlist|\bghidra\b/gi;

// `npm pack` runs through npm's own JS entry when there is one, so no shell is needed on Windows.
function packedFiles(dir) {
  const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
  const cli = [process.env.npm_execpath, join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]
    .find((path) => path?.endsWith("npm-cli.js") && existsSync(path));
  const options = { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"], windowsHide: true };
  const out = cli ? execFileSync(process.execPath, [cli, ...args], options) : execFileSync("npm", args, options);
  const files = JSON.parse(out)[0]?.files?.map((file) => file.path) ?? [];
  if (!files.length) throw new Error("npm pack listed no files");
  return files;
}

function problems(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (manifest.private) return [`${manifest.name} is private and never goes to npm`];
  if (!ALLOWED.has(manifest.name)) return [`${manifest.name} is not on the list of packages allowed on npm`];
  return packedFiles(dir).flatMap((file) => {
    const terms = new Set((readFileSync(join(dir, file), "utf8").match(CONTENT) ?? []).map((term) => term.toLowerCase()));
    return terms.size ? [`${manifest.name}: ${file} contains ${[...terms].join(", ")}`] : [];
  });
}

const named = process.argv.slice(2).map((dir) => resolve(dir));
const dirs = named.length ? named : readdirSync(join(ROOT, "packages"))
  .map((name) => join(ROOT, "packages", name))
  .filter((dir) => existsSync(join(dir, "package.json")) && !JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).private);

let failed = false;
for (const dir of dirs) {
  let found;
  try {
    found = problems(dir);
  } catch (error) {
    found = [`${dir} could not be checked: ${error.message}`];
  }
  for (const line of found) console.error(`npm publish refused: ${line}`);
  if (found.length) failed = true;
}
if (failed) {
  console.error("See docs/bugs/npm-account-suspended-over-helio.md. Ship this content as a GitHub release asset.");
  process.exit(1);
}
console.log(`npm content guard: ${dirs.length} package(s) clean`);
