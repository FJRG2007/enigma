/**
 * enigma CLI: argument parsing, the interactive top-level menu, and command
 * dispatch. Features are modular and opt-in - the menu lets the user enable or
 * disable each one. Subcommands run a single feature non-interactively.
 */

import * as packs from "./packs";
import { fail } from "./cli-json";
import * as acct from "./accounts";
import * as p from "@clack/prompts";
import * as dash from "./dashboard";
import * as updater from "./update";
import { RELAY_HELP } from "./relay";
import * as skillsMod from "./skills";
import { repairBashShim } from "./bash-shim";
import { parseSkipParts } from "./install-parts";
import { isDir, isNewer, readJson, spawnSelfDetached } from "./util";
import { fileURLToPath } from "node:url";
import type { IssueKind } from "./issue";
import { discoverAgents } from "./agents";
import { runConfigCli } from "./settings";
import { CHECKS_HELP } from "./checks-cli";
import { pinnedRef } from "./skills-remote";
import { DESIGN_HELP } from "./design/help";
import { TESTERS_HELP } from "./testers/help";
import { collectReporter } from "./reporter";
import { hostname, userInfo } from "node:os";
import { HANDOFF_HELP } from "./handoff-cli";
import { runDoctorCli } from "./doctor-hooks";
import type { ContentType } from "./compress";
import { spawnSync } from "node:child_process";
import { starRepoInBackground } from "./github";
import { FIXED_COMMANDS } from "./command-names";
import { sharedStoreFor } from "./session-store";
import { existsSync, readFileSync } from "node:fs";
import type { CompletionShell } from "./completion";
import { parseGuardArgv, runGuardCli } from "./guard";
import { buildIssueUrl, isHeadless, openUrl } from "./issue";
import { setupGitHooks, GUARD_PROTECTIONS } from "./security";
import { ensureLaunchable, toolPathStatuses } from "./tool-path";
import { sep, dirname, join, relative, resolve } from "node:path";
import type { ComponentTarget, ComponentStyle } from "./components";
import { compress, retrieve, readStats, clearCcr } from "./compress";
import { ensureDashboardToken, readDashboardToken } from "./dashboard-token";
import type { HubAccount, HubExitAction, HubProfile, HubSkill } from "./tui/types";
import { ensureLinterInstalled, isLinterInstalled, refreshLinterPkg } from "./lint";
import { readGuardrailsConfig, disableRule, enableRule, removeRule } from "./guardrails-config";
import { runConfigHost, runMemoryCli, runServeCli, skillsListJson, skillsToggleMany } from "./host-cli";
import { isUsableSession, sessionEmail, sessionState, transferSession, type SessionState } from "./claude-oauth";
import { BUILTIN_RULES, checkPath, formatFindings, readLedger, readReplyLedger, summarizeLedger } from "./guardrails";
import { API_ROTATIONS, DASHBOARD_BINDS, apiRotationOf, readConfig, setEnigmaValue, type DashboardBind } from "./config";
import { ensureDashboardCurrent, isDashboardPkgCurrent, isDashboardPkgInstalled, refreshDashboardPkg } from "./dashboard-pkg";

const __dirname = dirname(fileURLToPath(import.meta.url));
// In the compiled binary __dirname lives in Bun's virtual fs (no package.json on
// disk); the launcher passes ENIGMA_VERSION. Reading package.json stays as the
// dev/tsx fallback.
const PKG = readJson<{ version?: string; }>(join(__dirname, "..", "package.json")) || {};

// Fixed commands plus one launch command per supported tool (e.g. `enigma claude`).
const COMMANDS = new Set<string>([
    ...FIXED_COMMANDS,
    ...acct.TOOL_NAMES,
    ...packs.PACKS.map((p) => p.id),
]);

interface CliOptions extends skillsMod.InstallOptions {
    command: string | null;
    positionals: string[];
    /** Args after a literal `--`, forwarded verbatim to the launched agent. */
    passthrough: string[];
    /** Target tool for account/launch commands (default: claude). */
    tool: string;
    all: boolean;
    yes: boolean;
    login: boolean;
    help: boolean;
    version: boolean;
    /** `compress`: print cumulative savings instead of compressing. */
    stats: boolean;
    /** `compress`: retrieve the original behind a CCR hash instead of compressing. */
    retrieve: string | null;
    /** `compress`: force a content type instead of auto-detecting. */
    compressType: string | null;
    /** `compress`: the shell command that produced the input, to pick its output filter. */
    shellCommand: string | null;
    /** `branches tidy`: leave every remote alone. */
    noRemote: boolean;
    /** `branches tidy`: never switch off or delete the checked-out branch. */
    keepCurrent: boolean;
    /** `compress`: delete all CCR data (stats, history, cache) and reset the dashboard. */
    clear: boolean;
    /** `account provider`: built-in provider preset id (e.g. "minimax"). */
    preset: string | null;
    /** `account provider`: auth token (API key) for a provider override. */
    token: string | null;
    /** `account provider`: custom Anthropic-compatible base URL. */
    base: string | null;
    /** `account provider`: model id for a provider override. */
    providerModel: string | null;
    /** `add`: copy the component's source into the project instead of depending on it. */
    copy: boolean;
    /** `add`: print the catalogue and exit. */
    list: boolean;
    /** `add`: directory copied source is written to. */
    dest: string | null;
    /** `add`: framework target override (vanilla | react | astro | vue | svelte). */
    target: string | null;
    /** `add`: styling layer for a copied recipe (tailwind | css | none). */
    style: string | null;
    /** `add`: skip the packages an item declares (e.g. search without fuse.js). */
    noDeps: boolean;
    /** `add --copy`: replace files that are already there instead of leaving them alone. */
    overwrite: boolean;
    /** `add`: run against this directory instead of the current one. */
    cwd: string | null;
    /** `add`: print nothing but failures. */
    silent: boolean;
    /** `add flags`: `cdn` (jsDelivr) or `local` (download the files into the project). */
    flags: string | null;
    /** `add flags --flags local`: sets to download - rect, square, circle, or all. */
    flagShapes: string | null;
    /** `add flags --flags local`: formats to write - svg, png, webp. */
    flagFormats: string | null;
    /** `add flags --flags local`: countries to download, or all. */
    flagCountries: string | null;
    /** `add flags --flags local`: directory the flag tree is written to. */
    flagsOut: string | null;
    /** `api`: port override for the local Claude Code API server. */
    port: number | null;
    /** `api`: optional bearer key required by the local API server. */
    apiKey: string | null;
    /** `api`: default account / profile / agent context every request runs under. */
    apiAccount: string | null;
    apiProfile: string | null;
    apiPack: string | null;
    /** `api`: account rotation strategy for this run (overrides config apiRotation). */
    apiRotation: string | null;
    /** `dashboard`: bind every interface for this run (token required), without persisting it. */
    expose: boolean;
    /** `dashboard token`: mint a fresh token, killing every link handed out earlier. */
    newToken: boolean;
    /** `guard` / `verify`: emit one JSON document instead of human text. */
    json: boolean;
    /** `config apply`: the settings file to apply. */
    file: string | null;
    /** `memory render`: keep the rules, drop examples. */
    compact: boolean;
    /** `memory render`: append every deployable skill. */
    allSkills: boolean;
    /** `config --json`: report defaults without reading any config. */
    defaults: boolean;
    /** `serve`: the HTTP transport, data root, token file, bind host, code workspace root, body cap. */
    http: boolean;
    dataDir: string | null;
    tokenFile: string | null;
    host: string | null;
    workspaceRoot: string | null;
    maxBody: number | null;
}

/** A command that launches an agent: a tool name (`claude`, `codex`, ...) or an agent id. */
function isLaunchCommand(command: string): boolean {
    return acct.isToolName(command) || !!packs.getPack(command);
}

/** The only flags a launch line keeps for enigma: its own help, and an agent's target tool. */
function launchOwnsFlag(command: string, flag: string): boolean {
    if (flag === "-h" || flag === "--help") return true;
    return !!packs.getPack(command) && (flag === "-t" || flag === "--tool");
}

function parseArgs(argv: string[]): CliOptions {
    const opts: CliOptions = {
        command: null, positionals: [], passthrough: [], tool: acct.DEFAULT_TOOL,
        scope: null, agents: [], allAgents: false, skills: [],
        skillsOnly: false, memoryOnly: false, prune: true, keepModified: false, hooks: null, noStatusline: false,
        ref: null, assetsFrom: null, offline: false,
        bypass: null, noBypass: false, outputStyle: null, minimalCode: null, dashboard: null, promptSecretGuard: null,
        force: false, all: false, yes: false, login: false, dryRun: false, help: false, version: false,
        stats: false, retrieve: null, compressType: null, shellCommand: null, noRemote: false, keepCurrent: false, clear: false,
        copy: false, list: false, dest: null, target: null, style: null, noDeps: false,
        overwrite: false, cwd: null, silent: false,
        flags: null, flagShapes: null, flagFormats: null, flagCountries: null, flagsOut: null,
        preset: null, token: null, base: null, providerModel: null,
        port: null, apiKey: null, apiAccount: null, apiProfile: null, apiPack: null, apiRotation: null, expose: false, newToken: false,
        json: false, skip: [], file: null, compact: false, allSkills: false, defaults: false,
        http: false, dataDir: null, tokenFile: null, host: null, workspaceRoot: null, maxBody: null,
    };
    // A command asked for JSON gets its usage errors as JSON too, so a host parses one shape.
    const jsonErrors = argv.includes("--json");
    const usageError = (code: string, message: string, exitCode: number): never => process.exit(fail(code, message, jsonErrors, exitCode));
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        // A flag whose value is missing is a usage error, not an empty default: a flag the
        // caller asked for and this run cannot honour must never resolve to different
        // behaviour that then reports success. Exit 2 (the "could not run" code) rather than
        // pretending the flag was honoured.
        const next = (): string => {
            const value = argv[++i];
            if (value === undefined) usageError("missing_value", `Missing value for ${a}`, 2);
            return value;
        };
        if (i === 0 && COMMANDS.has(a)) {
            opts.command = a === "accounts" ? "account" : a === "profiles" ? "profile" : a === "skill" ? "skills" : a === "dash" ? "dashboard" : a;
            continue;
        }
        // The code graph's retrieval subcommands carry their own flags (--limit, --depth, --in,
        // --source, ...), so everything after the subcommand is forwarded verbatim rather than
        // matched here - otherwise the shared parser rejects a flag it was never meant to own.
        // `--` included: those subcommands own it as their own end-of-flags marker, and nothing
        // under codegraph is forwarded to another tool.
        if (opts.command === "codegraph" && opts.positionals.length >= 1 && a !== "-h" && a !== "--help") {
            opts.positionals.push(a);
            continue;
        }
        // `design` owns its whole flag set (--url, --out, --format, ...), so it parses its own
        // argv; only the shared help flags stay here.
        if ((opts.command === "design" || opts.command === "handoff" || opts.command === "relay" || opts.command === "checks" || opts.command === "testers") && a !== "-h" && a !== "--help") {
            opts.positionals.push(a);
            continue;
        }
        // Everything after a literal `--` is forwarded verbatim (e.g. to Claude Code).
        if (a === "--") { opts.passthrough.push(...argv.slice(i + 1)); break; }
        // A launch line (a tool name or an agent id) owns no flags of its own beyond the two
        // above, so from its FIRST flag on the rest of the line belongs to the agent and is
        // forwarded verbatim. `--` is the documented spelling and it is not enough: Windows
        // PowerShell drops a bare `--` before the process is even spawned, so
        // `enigma claude -- --resume <id>` arrives here as `claude --resume <id>` and used to
        // die on `Unknown option`, which is precisely what Claude Code's own exit hint tells
        // the user to type. Forwarding from the first flag rather than flag by flag is what
        // keeps a flag's VALUE with it - nothing here knows which agent flags take one, and a
        // stray `<id>` left behind would be read as the account name - and it keeps the
        // agent's flags away from a shared parser that already owns `-c`, `-p` and `--model`.
        if (opts.command && a.startsWith("-") && isLaunchCommand(opts.command) && !launchOwnsFlag(opts.command, a)) {
            opts.passthrough.push(...argv.slice(i));
            break;
        }
        switch (a) {
            case "-t": case "--tool": opts.tool = next(); break;
            case "-g": case "--global": opts.scope = "global"; break;
            case "-l": case "--local": opts.scope = "local"; break;
            case "-a": case "--agent": opts.agents.push(...next().split(",")); break;
            case "-s": case "--skill": opts.skills.push(...next().split(",")); break;
            case "-a": case "--all": opts.allAgents = true; opts.all = true; break;
            case "--skills-only": opts.skillsOnly = true; break;
            case "--memory-only": opts.memoryOnly = true; break;
            case "--no-prune": opts.prune = false; break;
            case "--keep-modified": opts.keepModified = true; break;
            case "--no-hooks": opts.hooks = []; break;
            case "--no-statusline": opts.noStatusline = true; break;
            case "--hooks":
                try { opts.hooks = skillsMod.parseHookClasses(next()); }
                catch (err) { console.error((err as Error).message); process.exit(2); }
                break;
            case "--ref": opts.ref = next(); break;
            case "--assets-from": opts.assetsFrom = next(); break;
            case "--offline": opts.offline = true; break;
            case "--bypass": opts.bypass = (opts.bypass || []).concat(next().split(",")); break;
            case "--no-bypass": opts.noBypass = true; break;
            case "--output-style": opts.outputStyle = next(); break;
            case "--minimal-code": opts.minimalCode = next(); break;
            case "--dashboard": opts.dashboard = next(); break;
            case "--prompt-secret-guard": opts.promptSecretGuard = true; break;
            case "--preset": opts.preset = next(); break;
            case "--token": opts.token = next(); break;
            case "--base": opts.base = next(); break;
            case "--model": opts.providerModel = next(); break;
            case "--port": opts.port = Number(next()); break;
            case "--api-key": opts.apiKey = next(); break;
            case "--account": opts.apiAccount = next(); break;
            case "--profile": opts.apiProfile = next(); break;
            case "--pack": opts.apiPack = next(); break;
            case "--rotation": opts.apiRotation = next(); break;
            case "--expose": opts.expose = true; break;
            // Its own flag, not an alias of --force: --force is honoured by several commands,
            // so folding them together would silently arm those with an undocumented spelling.
            case "--new": opts.newToken = true; break;
            case "--stats": opts.stats = true; break;
            case "--retrieve": opts.retrieve = next(); break;
            case "--type": opts.compressType = next(); break;
            case "--command": opts.shellCommand = next(); break;
            case "--no-remote": opts.noRemote = true; break;
            case "--keep-current": opts.keepCurrent = true; break;
            case "--clear": opts.clear = true; break;
            case "--json": opts.json = true; break;
            case "--skip": {
                const value = next();
                try { parseSkipParts([value]); } catch (err) { usageError("unknown_part", (err as Error).message, 1); }
                opts.skip!.push(value);
                break;
            }
            case "--file": opts.file = next(); break;
            case "--compact": opts.compact = true; break;
            case "--skills": opts.allSkills = true; break;
            case "--defaults": opts.defaults = true; break;
            case "--http": opts.http = true; break;
            case "--data-dir": opts.dataDir = next(); break;
            case "--token-file": opts.tokenFile = next(); break;
            case "--host": opts.host = next(); break;
            case "--workspace-root": opts.workspaceRoot = next(); break;
            case "--max-body": opts.maxBody = Number(next()); break;
            case "--force": opts.force = true; break;
            case "--login": opts.login = true; break;
            case "-y": case "--yes": opts.yes = true; break;
            case "--dry-run": opts.dryRun = true; break;
            case "--copy": opts.copy = true; break;
            case "--list": opts.list = true; break;
            // The short forms are shadcn's, so a habit built there carries over.
            case "-o": case "--overwrite": opts.overwrite = true; break;
            case "-c": case "--cwd": opts.cwd = next(); break;
            case "-s": case "--silent": opts.silent = true; break;
            case "-p": case "--path": case "--dest": opts.dest = next(); break;
            case "--target": opts.target = next(); break;
            case "--style": opts.style = next(); break;
            case "--no-deps": opts.noDeps = true; break;
            case "--flags": opts.flags = next(); break;
            case "--flag-shapes": opts.flagShapes = next(); break;
            case "--flag-formats": opts.flagFormats = next(); break;
            case "--countries": opts.flagCountries = next(); break;
            case "--flags-out": opts.flagsOut = next(); break;
            case "-h": case "--help": opts.help = true; break;
            case "-v": case "--version": opts.version = true; break;
            default:
                if (a.startsWith("-")) usageError("unknown_option", `Unknown option: ${a}`, 1);
                else if (opts.command) { opts.positionals.push(a); }
                // A `__`-prefixed command is one enigma wrote into an agent's hook config for
                // itself, never something a person types - so reaching here means a NEWER
                // enigma wired a hook that THIS binary does not implement, which is a routine
                // consequence of two runtimes on one machine (nvm with a global install per
                // node version) and not a mistake the user can act on. It exits 0 in silence:
                // the alternative is an unknown-command error on every single turn, which is
                // what a hook failure looks like to the agent and its user. What it costs is
                // the signal for a hidden command THIS build wires and never dispatches, which
                // would now no-op forever; tests/cli-dispatch.test.ts matches the two sets so
                // that case fails in CI instead of in silence on a user machine.
                else if (a.startsWith("__")) { process.exit(0); }
                // An account name in the command slot launches that account: `enigma work` is
                // `enigma claude work`. Read only here, after every real command has had its
                // turn, so a command keeps its name when an account shares it and no other
                // invocation pays for the registry read.
                else {
                    const owner = i === 0 ? acct.toolOfAccount(a) : null;
                    if (!owner) usageError("unknown_command", `Unknown command: ${a}`, 1);
                    opts.command = owner!;
                    opts.positionals.push(a);
                }
        }
    }
    return opts;
}

function printHelp(): void {
    console.log(`
enigma - everything you need to work with a coding agent

Usage:
  enigma [command] [options]

Commands:
  (none)               Interactive hub: configure settings or set up features
  install              Install/update agent skills (Claude Code, Codex, OpenCode)
  update               Fetch the latest skills from GitHub (no package release
                       needed), sync deployments, and self-update enigma-cli
  security             Set up git security hooks in the current repo
  guard [--all]        Run the commit guard: staged files, --all for every tracked file, or
                       --range <base>..<head> for what a commit range touched (pre-push/CI).
                       --json emits one document per run; exits 1 on findings, 2 if it could
                       not run at all
  config [key val]     Configure settings: no args opens the interactive menu;
                       'config <key> <on|off> [-g|-l]' sets one (e.g. config claude-attribution on);
                       'config set k=v k2=v2' / 'config apply --file f.json' set many at once;
                       'config --json' lists every key with its default and current value;
                       'config lock <key>' pins a setting behind a PIN so agents cannot change it
  memory render        The installed operating contract as plain text for a chat
                       system prompt (--target generic [--compact] [--skills] [--json])
  serve --http         Headless JSON API over recall, code graph and compression for a
                       platform backend (multi-tenant, bearer token from --token-file)
  <tool> [account]     Launch a tool (claude | codex | opencode | kimi) with an account's
                       config (resolution: explicit > active profile > tool active);
                       auto-syncs deployed skills first (see auto-sync config key) and
                       keeps managed accounts stocked with skills, memory and the
                       mirrored settings (bypass, attribution) of the default account;
                       flags go straight to the tool (e.g. claude work --resume <id>);
                       a managed account's name alone does the same (enigma work)
  account <subcommand> Manage tool accounts (multi-login without logging out).
                       Defaults to Claude Code; target another tool with --tool <name>:
                         list                 List accounts (active one marked)
                         add <name> [--login] Create an account (then optionally log in)
                         use <name>           Set the active account
                         login|run <name>     Launch the tool with that account
                         rename <old> <new>   Rename an account (its config dir moves)
                         remove <name>        Delete an account (-y to skip confirm)
                         provider <name>      Point Claude Code at another backend (e.g.
                                              MiniMax): --preset <id> | --base <url>
                                              [--model <id>] --token <key>, or --clear
                         sessions             List reusable Claude logins (Claude only)
                         transfer <name> [src] Reuse a live login in a signed-out account
                                              (no re-login; Claude only)
                         unshare              Remove transcripts an earlier launch mirrored
                                              between accounts (--dry-run to preview)
  profile <subcommand> Group one account per tool under a profile (e.g. 'work' =
                       claude:acme + codex:acme); the active profile drives launches:
                         list                       List profiles and their mappings
                         add <name>                 Create a profile
                         use <name|none>            Activate a profile (none = off)
                         set <name> <tool> <acct>   Pin a tool's account in the profile
                         unset <name> <tool>        Drop a tool from the profile
                         rename <old> <new>         Rename a profile (mappings stay)
                         remove <name>              Delete a profile (accounts stay)
  skills <subcommand>  List skills and choose where each deploys (also in the hub):
                         list [--json]        List every skill with its state
                         disable <name>       Remove from every agent, skip in installs
                         disable <name> <agent>   Turn off for one agent only (e.g. opencode)
                         enable  <name> [agent]   Re-deploy globally, or to one agent
  issue [bug|feature]  Open a prefilled GitHub issue (OS, versions, terminal,
                       detected agents autocompleted; default: bug)
  improve [--help]     Explain the /improve slash command (it runs inside your
                       agent - Claude Code, Codex, OpenCode - not in this CLI)
  qa [--help]          Explain the /qa slash command: use the product as a demanding
                       user and fix what fails them (dead ends, empty/error states,
                       accessibility, real-data extremes). Also agent-side, not CLI
  compress [file]      Compress JSON/logs/text to fewer tokens (reversible via CCR);
                       reads a file or stdin. --retrieve <hash> restores an original,
                       --stats shows cumulative savings, --clear wipes all dashboard
                       data (stats/history/cache), --type forces the content type
  guardrails [cmd]     Convention rules enforced by a post-edit hook (e.g. UUID keys,
                       Prisma as default ORM). No arg lists rules; check <file> runs them;
                       stats [days] reports which rules the agent keeps breaking;
                       disable/enable <id> toggles a built-in; remove <id> drops a custom
                       rule. Toggle the feature with 'config guardrails on|off'
  trim [--all]         Remove the blank line agents leave at the end of a file. No arg fixes
                       the staged files and re-stages them (the pre-commit step); --all sweeps
                       every tracked file. Only a file with content followed by blank lines is
                       touched. It also runs after each agent edit ('config trim on|off')
  verify [cmd]         Check that work reported as finished actually is. No arg checks the
                       current change for evidence of unfinished work, sweeps the lines it
                       added for convention violations, and runs the configured
                       verification command; --all sweeps every tracked file;
                       parity <source> <target> compares a codebase against a port or
                       clone of it and reports what was never carried over. --json emits
                       one document; exits 1 on findings, 2 when the check could not run.
                       The same check runs at turn end ('config verify on|off')
  mcp                  Run the context-compression MCP server over stdio (tools:
                       enigma_compress, enigma_retrieve, enigma_stats). Usually launched
                       by an agent, not by hand; enable deployment with 'config compress on'
  api                  Serve a local OpenAI-compatible API backed by your local coding agents
                       (Claude Code, and Codex/OpenCode/Kimi Code where installed) - all of their
                       tools/skills/MCP/sessions via the local CLI. One server, many backends:
                       pick per request via the model field (claude-sonnet-5-6 | codex | opencode | kimi).
                       Run requests under an account, profile or agent (e.g. Helio): --account,
                       --profile, --pack <agent> set the default; a request body can override
                       with account/profile/agent. --rotation <off|round-robin|least-used|fill-first|
                       random> spreads requests across accounts and fails over on a usage
                       limit (config api-rotation, api-account-pool). Endpoints under /v1 (chat/completions, messages,
                       models, sessions). --port <n> (else config apiPort, default 8000),
                       --api-key <k> (or ENIGMA_API_KEY), --tool <t> = default backend. Loopback
  dashboard, dash      Open the local savings dashboard in your browser (http://enigma,
                       or http://localhost:24282 if :80/hosts is unavailable). Runs only
                       while open; 'config dashboard always' keeps a background daemon.
                       'dashboard stop' stops whichever one is serving (a background one
                       has no Ctrl+C). Loopback by default. With no browser (a server over
                       SSH) it prints the tunnel command and offers to expose it. --expose
                       binds every interface for this run; 'config dashboard-bind lan' makes
                       it stick. Exposing always requires a token: 'dashboard token [--new]'
                       prints or rotates it, and the link carries it as a #token= fragment
  fix-path [tool]      Detect a tool's install path (OS-agnostic, even off PATH) and
                       repair its launch command so 'enigma <tool>' works; no tool fixes all
  shim [on|off]        Launch each installed agent under its own name ('claude', not 'enigma
                       claude') via a shell function, so terminals that read the typed command
                       keep detecting it; no argument shows what your profile holds
  doctor [hooks]       Time every hook wired into Claude Code (settings files and enabled
                       plugins) and name the slow one behind '<event> hook timed out'
  resources [action]   System cleanup: status, or wsl | docker | leftovers | free-port PORT | kill PID
                       (shut down WSL/vmmemWSL, quit Docker, free a port, kill a process)
  kill <target...>     Kill whatever the target names: a port (3000), a PID (pid 1234), a
                       process (app.exe), 'docker' (Docker Desktop + its WSL backend) or
                       'wsl' (shuts down WSL, so vmmemWSL gives its RAM back)
  ssh [alias|name]     SSH connection manager: connect by alias or name, or list | add | edit |
                       remove | info. Tunnels are standalone (bound to a server): tunnel add
                       <name> <server> <spec>, tunnel start|stop <name>, tunnels (list w/ status).
                       (encrypted passwords auto-filled with no extra tools; --name = 2nd key)
  recall [action]      Local session memory from transcripts: status, sync, search <q>,
                       list, show <id>, timeline <id>, sessions, context, prune, clear
                       (hybrid keyword+vector search; opt-in; reads your own logs)
  codegraph [action]   Native codebase memory / code graph: status, on, off,
                       index [path], projects, arch [project], search <name>,
                       ask <q>, callers <sym>, skeleton <file>, map, grep <re>,
                       graph [focus], check
                       (opt-in; structural code intelligence over MCP, no external tool)
  autoskills [path]    Detect the project's tech stack and install matching agent skills
                       (separate from the policy skills; --dry-run to preview)
  testers <command>    Personas that use a website or a phone app like real people and
                       leave tests that replay with no model (/testers in your agent)
  design <source>      Reverse-engineer a design system from a URL, a project or a git
                       repo into DESIGN.md and an agent skill (--ultra adds screenshots,
                       motion and hover states through a local Chrome/Edge)
  handoff <save|show>  Keep a one-page handoff so the context can be cleared: the next
                       session in the project receives it and continues (also /handoff)
  checks [list|run|pending|approve]
                       Convention checks judged in the background against each change;
                       learned from your own corrections, enforced once approved
  relay "<task>"       Run a long task as a chain of fresh sessions that hand off to each
                       other (--agent claude|codex|opencode|kimi, --max N)
  add [name...]        Headless primitives and utilities: behaviour, timing and a11y with
                       no styles of their own. No name lists the catalogue. Add them as a
                       DEPENDENCY: that is how a fix reaches your project. --copy vendors the
                       source and freezes it at today's version - for editing it, not using it.
                         -a --all       every item      --copy  vendor the source in
                         -p --path      where copies land       --target vanilla|react|astro
                         -o --overwrite replace files that are already there
                         -c --cwd <dir> run against another project  -s --silent
                         --list <query> search      --dry-run  report without writing
                         --style tailwind|css|none for a copied recipe (auto-detected)
                         --no-deps  skip the extra packages an item declares
                       add flags also decides where the flag images come from:
                         --flags cdn|local        jsDelivr, or files in the project
                         --flag-shapes rect,square,circle|all   which sets to download
                         --flag-formats svg,png,webp   raster needs sharp in the project
                         --countries es,fr,us|all --flags-out <dir> (default public/flags)
                       Installs with the project's own package manager (npm, pnpm, yarn, bun),
                       and follows a shadcn components.json where the project has one.
  agent <subcommand>   Optional, isolated agents (Helio for bug bounty, Orion for QA, Lyra
                       for UX, Vega for reverse engineering). Each runs in its own agent context, so its
                       skills/commands/MCP servers never load into your normal agent:
                         list                 List agents and their install state
                         install <id>         Fetch and add an agent
                         remove <id>          Delete an agent and its context
                         update <id>          Refresh an agent to the latest version
                         setup <id>           Register the agent's MCP servers; for Vega, run REA's
                                              provider setup (Ghidra/Hopper/IDA) and health check
                         cli <id> -- <args>   Run the agent's engine CLI (e.g. REA's 'rea')
                         use <id> <acct|->    Pin which account seeds the agent ('-' clears)
                         run <id> [account]   Launch the isolated agent
                       'enigma pack' still works as a deprecated alias.
  <agent> [account]    Launch an agent directly (e.g. 'enigma vega', 'enigma helio work') in its
                       isolated context, seeded with the chosen/pinned/active login (--tool to
                       target codex/opencode/kimi); other flags go straight to the tool
  seal                 Maintenance: (re)compute skill content hashes
  check                Integrity gate: verify skills are well-formed and sealed
  statusline           Render the agent status bar (badge, model, context, cost, live gate progress)
  branches [tidy]      Report finished working branches; 'tidy' removes the ones the
                       default branch already contains, locally and on the remote
  completion [shell]   Print a shell completion script (bash | zsh | fish | powershell)
  help, version

Config keys: commit-emoji, update-notifier, auto-sync, share-sessions, shared-store, remote-skills,
             fullscreen, statusline, parallel-subagents, subagent-limit (0-20|off),
             compact-window (100k-1000k|auto), subagent-turns (10-500|off),
             subagent-compact-window (100k-1000k|auto),
             subagent-mechanical-model (off|sonnet|haiku),
             output-style (off|lite|full|ultra),
             minimal-code (off|lite|full|ultra), compress, claude-attribution,
             claude-survey, claude-trust, claude-concise, kimi-trust, gh-telemetry,
             permission-bypass,
             bypass-claude, bypass-codex, bypass-opencode, bypass-kimi

Install options:
  -g, --global         Install at user level
  -l, --local          Install into the current project
  -a, --agent <name>   Target agent(s) (default: auto-detect installed)
  -s, --skill <name>   Skill(s) to install (default: all)
      --all            Target every supported agent, ignoring detection
      --skills-only    Only skill folders   --memory-only  Only memory files
      --no-prune       Keep orphaned skills  --keep-modified  Don't overwrite local edits
      --hooks <cls>    Which hooks to wire: post-edit, stop | all | none
      --no-hooks       Wire none of them    --no-statusline  Leave statusLine alone
      --bypass <names> Force approval-prompt bypass (claude,codex,opencode,kimi | all | none)
      --no-bypass      Skip permission bypass for this run (on by default)
      --output-style <off|lite|full|ultra>  Token-efficient output level (asked if omitted)
      --minimal-code <off|lite|full|ultra>  Anti-overengineering level (asked if omitted)
      --prompt-secret-guard  Block secrets in Claude chat prompts (opt-in; off by default)
      --ref <tag|sha>  Pin the skills ref (the resolved commit is printed)
      --assets-from <dir>  Install from a staged assets tree (implies --offline)
      --offline        Make no network call at all
      --dry-run        Show the plan without writing

Security options:
      --force          Override an existing core.hooksPath

Account options:
  -t, --tool <name>    Target tool for account/launch commands (default: claude)

Global:
  -y, --yes            Non-interactive   -h, --help   -v, --version
  'enigma <command> --help' prints that command's own usage, flags and exit codes.

Environment:
  ENIGMA_AGENT_<NAME>  Absolute path to an agent the gate should use when it is installed
                       off PATH (ENIGMA_AGENT_CLAUDE, _CODEX, _OPENCODE, _ROVODEV, _PI).
                       The daemon runs the pipeline, so set it before the daemon starts
  ENIGMA_BIN_PATH      Use this enigma binary instead of downloading one from the release
  ENIGMA_SKILLS_REF    Default ref for remote skill updates (--ref overrides it)
  ENIGMA_OFFLINE=1     No enigma command reaches the network (what install --offline sets)
  ENIGMA_API_KEY       Bearer key for 'enigma api'

Examples:
  enigma                              # interactive
  enigma install --global             # skills for detected agents, user level
  enigma install --all -y             # every supported agent, non-interactive
  enigma install -y --bypass claude,codex  # also disable approval prompts (unattended)
  enigma security                     # configure git hooks (choose protections)
  enigma config                       # show effective runtime config
  enigma config commit-emoji off      # opt out of commit-message emojis (global)
  enigma account add work --login     # create a 'work' account and log into it
  enigma claude work                  # run Claude Code as the 'work' account
  enigma account use personal         # make 'personal' the default account
  enigma account add acme -t codex    # create a Codex account
  enigma profile add work             # profile grouping one account per tool
  enigma profile set work claude work # 'work' profile uses claude account 'work'
  enigma profile set work codex acme  # ...and codex account 'acme'
  enigma profile use work             # now 'enigma claude'/'enigma codex' use them
  enigma issue                        # report a bug with your environment prefilled
`);
}

/**
 * Per-command usage, so `enigma <cmd> --help` answers about THAT command instead of
 * printing the whole manual. Integrating against a CLI blind is the case this serves:
 * the general help does not say which flags a subcommand takes, or what it exits with.
 * Commands with their own help path are absent on purpose (gate, ssh, improve, qa).
 */
const COMMAND_HELP: Record<string, string> = {
    install: `usage: enigma install [options]
Deploy the policy skills, the memory file and the slash commands to your agents.

  -g, --global            Install at user level (default when non-interactive)
  -l, --local             Install into the current project
  -a, --agent <names>     Target agent(s), comma-separated (default: auto-detect)
  -s, --skill <names>     Only these skills (default: all)
      --all               Every supported agent, ignoring detection
      --skills-only       Skill folders only     --memory-only  Memory files only
      --no-prune          Keep orphaned skills   --keep-modified  Don't overwrite local edits
      --hooks <classes>   Which hooks to wire: post-edit, stop | all | none
      --no-hooks          Wire none of them (same as --hooks none)
      --no-statusline     Don't set Claude Code's statusLine
      --bypass <names>    Force approval-prompt bypass (claude,codex,opencode | all | none)
      --no-bypass         Don't touch permissions.defaultMode
      --output-style <off|lite|full|ultra>   Token-efficient output level
      --minimal-code <off|lite|full|ultra>   Anti-overengineering level
      --prompt-secret-guard   Block secrets in Claude chat prompts (opt-in)
      --ref <tag|sha>     Pin the skills ref, and report the commit it resolved to
      --assets-from <dir> Install from a staged assets tree (skills/, memory/, commands/)
      --offline           Make no network call at all: no skill check, no update notice,
                          no background install of the linter or the dashboard UI. Set
                          ENIGMA_OFFLINE=1 to hold for every enigma command in the image
      --skip <parts>      Leave these parts out of this run (comma list, repeatable). Parts
                          are named after their config key: skills, memory, commands, gate,
                          output-style, minimal-code, dashboard, prompt-secret-guard,
                          statusline, claude-attribution, claude-survey, claude-trust,
                          claude-concise, kimi-trust, search-guard, browser-guard, git-push-guard
                          (commit-hooks), gh-telemetry, permission-bypass (bypass), auto-lint,
                          guardrails, trim, code-graph, ci-watch, subagent-limit, relay,
                          verify (stop-hook), compress, recall, mcp
      --dry-run           Show the plan without writing
  -y, --yes               Non-interactive

Hooks and settings: --hooks/--no-hooks and --skip apply to this run only and write no
config. To keep a part off for good use 'enigma config <key> off'; --assets-from implies
--offline.

  enigma install --global --all -y
  enigma install --skills-only --no-hooks --offline
  enigma install --all --yes --skip stop-hook,statusline
  enigma install --ref v1.35.2 -y`,

    update: `usage: enigma update [--ref <tag|sha>]
Fetch newer skills from GitHub (no npm release needed), sync them into every existing
deployment, then self-update enigma-cli when a newer release is published. Each phase
is independent: an unreachable GitHub or npm never blocks the others. An install made by
the curl/irm script updates from GitHub Releases and never touches npm.

      --ref <tag|sha>   Read skills from that ref instead of the default branch`,

    guard: `usage: enigma guard [--all | --range <base>..<head>] [--json]
The commit guard: blocks committed secrets, .env files and dependency directories.

  (no flag)               The staged files - the pre-commit hook's view
      --all               Every tracked file - the CI sweep
      --range <a>..<b>    The files a commit range touched, read at that range's head.
                          This is the post-commit view (pre-push hooks, CI on a branch):
                          nothing is staged any more, and --all would report findings
                          the change never introduced. A lone ref means <ref>..HEAD.
      --json              One JSON document: {ok, exit, mode, files, error, findings[]}

Exit: 0 clean, 1 blocking findings, 2 the guard could not run (no repo, bad range).
Configure the checks in .githooks/enigma-guard.json or ~/.enigma-guard.json.

  enigma guard --range origin/main..HEAD --json`,

    verify: `usage: enigma verify [--all] [--json]
       enigma verify parity <source-dir> <target-dir> [--json]
Check that work reported as finished actually is: incompleteness markers in the produced
code, convention violations on the lines it added, and the configured verification command.

  (no argument)   The current change
      --all       Every tracked file
      --json      One JSON document: {ok, exit, findings[], notes[], ranCommand, ...}
      parity      Compare a codebase against a port/clone and report what was never carried over

Exit: 0 nothing found, 1 findings to fix, 2 the check could not run at all - no repository,
bad arguments, or the verification command was missing from this machine or timed out. The
1/2 split is what lets a caller retry the second and act on the first. A failure INSIDE the
command (a flaky network during your tests) still exits 1: from out here it is indistinguishable
from a real one, so it is reported as a finding rather than guessed at.`,

    guardrails: `usage: enigma guardrails [list | check <file> | stats [days] | disable <id> | enable <id> | remove <id>]
Convention rules enforced by a post-edit hook (UUID keys, Prisma as the default ORM, ...).

  list              Every rule with its state (the default)
  check <file>      Run every rule against one file; exits 1 on a blocking violation
  stats [days]      Which conventions the agent keeps breaking
  disable|enable    Toggle a built-in rule      remove <id>  Drop a custom rule

Toggle the whole feature with 'enigma config guardrails on|off'.`,

    trim: `usage: enigma trim [--all]
Remove the blank line agents leave at the end of a file.

  (no argument)   Fix the staged files and re-stage them (the pre-commit step)
      --all       Sweep every tracked file

Only a file with content followed by blank lines is touched. It also runs after each
agent edit; turn that off with 'enigma config trim off'.`,

    security: `usage: enigma security [--force] [-y]
Install the portable git hooks in the current repo (.githooks + core.hooksPath): the
commit guard, the convention guardrails and the EOF trimmer.

      --force   Override an existing core.hooksPath
  -y, --yes     Non-interactive (enables every protection)`,

    config: `usage: enigma config [<key> <value>] [-g | -l]
       enigma config --json [--defaults]
       enigma config set <key>=<value> [<key>=<value> ...] [-g | -l] [--json]
       enigma config apply --file <settings.json> [-g | -l] [--json]
       enigma config lock [<key> ...]
       enigma config unlock <key> [<key> ...] | all
No arguments opens the interactive menu; 'config <key> <on|off>' sets one.

  -g, --global   Write to ~/.enigma.json (default)
  -l, --local    Write to this project's .enigma.json
      --json     Every setting as JSON: key, label, description, kind, choices, scope,
                 storage, default, current (a secret reports only whether it is set)
      --defaults With --json: read nothing, report current = default
  set / apply    Many settings in one process. The whole batch is validated first and
                 nothing is written when any pair is refused. The file is a JSON object
                 of "<key>": <value> (true/false = on/off).
  lock / unlock  Pin settings to their current value behind a PIN (set on the first lock).
                 A locked value wins over every .enigma.json, and changing it asks for the
                 PIN in an interactive terminal, so an agent cannot. 'lock' alone lists
                 what is locked; 'unlock all' removes every lock and the PIN. Forgot the
                 PIN: delete ~/.enigma/config-lock.json.

Keys: commit-emoji, update-notifier, auto-sync, share-sessions, shared-store, remote-skills, fullscreen, statusline,
parallel-subagents, subagent-limit, compact-window, subagent-turns, subagent-compact-window, subagent-mechanical-model, output-style, minimal-code, compress, recall, codegraph, gate,
guardrails, trim, verify, dashboard, dashboard-bind, claude-attribution, claude-survey,
claude-trust, gh-telemetry, permission-bypass, bypass-claude, bypass-codex, bypass-opencode.`,

    account: `usage: enigma account <subcommand> [--tool <name>]
Multi-login without logging out. Defaults to Claude Code; --tool targets another.

  list                      List accounts (the active one marked)
  add <name> [--login]      Create an account, then optionally log in
  use <name>                Set the active account
  login|run <name>          Launch the tool with that account
  rename <old> <new>        Rename an account (its config dir moves)
  remove <name> [-y]        Delete an account
  provider <name>           Point Claude Code at another backend:
                            --preset <id> | --base <url> [--model <id>] --token <key>, or --clear
  sessions                  List reusable Claude logins (Claude only)
  transfer <name> [src]     Reuse a live login in a signed-out account (Claude only)
  unshare [--dry-run] [-y]  Remove transcripts an earlier launch mirrored between accounts,
                            keeping the copy the recording account holds (Claude only)`,

    profile: `usage: enigma profile <subcommand>
Group one account per tool under a profile; the active profile drives launches.

  list                        List profiles and their mappings
  add <name>                  Create a profile
  use <name|none>             Activate a profile (none = off)
  set <name> <tool> <acct>    Pin a tool's account in the profile
  unset <name> <tool>         Drop a tool from the profile
  rename <old> <new>          Rename a profile (mappings stay)
  remove <name>               Delete a profile (accounts stay)`,

    skills: `usage: enigma skills <subcommand>
List skills and choose where each one deploys.

  list [--json] [agent]     Every skill with its state (JSON: {enigmaVersion, skills[]})
  disable <name...> [agent] Remove everywhere (or from one agent) and skip in installs
  enable <name...> [agent]  Re-deploy globally, or to one agent
  discard|restore <name>    Aliases of disable/enable

Several names (or a comma list) are validated together: an unknown one changes nothing.`,

    memory: `usage: enigma memory render --target generic [--compact] [--skills | -s <a,b>] [-p <file>] [--json]
Print the operating contract enigma installs into CLAUDE.md / AGENTS.md, as plain text for
a host that is not a CLI agent (a chat system prompt). Harness-only parts (session-memory
tools, the quality gate, parallel sub-agents) are left out. Output depends only on the
enigma version and the settings, so it can be cached by its sha256.

      --compact          Keep the rules, drop examples and code samples
      --skills           Append every enabled skill   -s <names>  Append these skills
  -p, --path <file>      Write to a file instead of stdout
      --json             {enigmaVersion, target, compact, skills, bytes, sha256, text|path}`,

    serve: `usage: enigma serve --http --data-dir <dir> --token-file <file> [--host <addr>] [--port <n>]
                    [--workspace-root <dir>] [--max-body <bytes>]
Headless JSON API over recall, the code graph, compression and stats, for a host with no
CLI home. Every /v1 route but /v1/health needs 'Authorization: Bearer <token>' (read from
--token-file, re-read when it changes) and 'X-Enigma-Tenant: <id>' (a-z, 0-9, _ and -). Each
tenant's data lives under <data-dir>/tenants/<id>; indexing is confined to
<workspace-root>/<id> and disabled without --workspace-root.

      --host <addr>      Bind address (default 127.0.0.1)
      --port <n>         Port (default 24290)
      --max-body <bytes> Largest request body (default 1048576)

Errors are {"error": {"code", "message"}}. Recall and the index are single-writer per
tenant: route a tenant to one replica. See docs/notes/host-integration.md.`,

    compress: `usage: enigma compress [file] [--command <cmd>] [--type <t>] [--retrieve <hash>] [--stats] [--clear]
Compress command output, JSON, logs and text to fewer tokens, reversibly (CCR).
Reads a file or stdin. Pass the command that produced the output and it is filtered
down to the failures and the summary instead of head-and-tail truncated.

      --command <cmd>     The command behind the output (e.g. "npm test")
      --retrieve <hash>   Restore an original behind a CCR hash
      --stats             Cumulative savings
      --clear             Wipe all CCR data (stats, history, cache)
      --type <t>          Force the content type instead of auto-detecting`,

    api: `usage: enigma api [--port <n>] [--api-key <k>] [--tool <t>] [--account|--profile|--pack <name>] [--rotation <strategy>]
Serve a local OpenAI-compatible API backed by your installed coding agents. Loopback only.
Endpoints under /v1 (chat/completions, messages, models, sessions); pick the backend per
request with the model field (claude-sonnet-5-6 | codex | opencode).

      --port <n>       Default: config apiPort, else 8000
      --api-key <k>    Required bearer key (or ENIGMA_API_KEY)
      --tool <t>       Default backend
      --account|--profile|--pack <name>   Context every request runs under: an account, a profile, or an
                                          agent (e.g. helio); turns rotation off for the run
      --rotation <s>   off | round-robin | least-used | fill-first | random. Default: config api-rotation.
                       Requests that name no account rotate across api-account-pool (empty = all
                       accounts) and move to the next account when one hits a usage limit.

Defaults live in 'enigma config' (api-port, api-account, api-profile, api-pack, api-rotation,
api-account-pool, api-client-context) and in the dashboard's Local API page.`,

    dashboard: `usage: enigma dashboard [stop | token [--new]] [--expose]
The local savings dashboard (http://enigma, or http://localhost:24282).

  stop             Stop whichever dashboard is serving (including a background daemon)
  token [--new]    Print or rotate the access token exposing requires
      --expose     Bind every interface for this run (token required)

'config dashboard always' keeps a background daemon; 'config dashboard-bind lan' makes
exposure stick. With no browser it prints the SSH tunnel command instead.`,

    recall: `usage: enigma recall <action>
Local session memory built from your own agent transcripts (opt-in).

  status | sync | search <q> | list | show <id> | timeline <id> | sessions | context | prune | clear`,

    codegraph: `usage: enigma codegraph <action>
Native code intelligence over MCP - no external tool (opt-in).

  status | index [path] | projects | arch [project] | search <name>
  (turn it on/off with: enigma config code-graph on|off  [-l for this project only])

Retrieval (refreshes the graph first, so answers include uncommitted edits):
  ask "<question>"      ranked nodes with file:line   --source inlines the code
  callers <symbol>      who depends on it             --depth N walks the blast radius
  callees <symbol>      what it depends on
  skeleton <file>       every signature, no bodies
  map                   directory clusters, hubs and hotspots
  report                one page a new session reads: functional areas, their key
                        symbols and docs, and the project's notes
  grep "<regex>"        every hit, grouped by enclosing symbol   -i  --fixed
  graph [focus]         a drawable slice: nodes and edges around a symbol, file or
                        the whole repo    --scope files|symbols  --depth N  --dot
  check                 report drift between the graph and the tree (exit 1 if stale)

Shared flags: --in <path>  --limit N  --project <name>  --json  --no-refresh`,

    design: DESIGN_HELP,
    testers: TESTERS_HELP,
    handoff: HANDOFF_HELP,
    checks: CHECKS_HELP,
    relay: RELAY_HELP,

    autoskills: `usage: enigma autoskills [path] [--dry-run] [-y]
Detect the project's tech stack and install the matching community stack skills.
Separate from the policy skills, which 'enigma install' owns.`,

    agent: `usage: enigma agent <subcommand>
Optional, isolated agents. Each runs in its own agent context, so its skills, commands
and MCP servers never load into your normal agent.

  list | install <id> | remove <id> | update <id> | setup <id> | cli <id> -- <args> | use <id> <acct|-> | run <id> [account]`,

    pack: `usage: enigma pack <subcommand>   (deprecated: use 'enigma agent')
Same subcommands as 'enigma agent':

  list | install <id> | remove <id> | update <id> | setup <id> | cli <id> -- <args> | use <id> <acct|-> | run <id> [account]`,

    resources: `usage: enigma resources [action]
System cleanup: status (the default), wsl, docker, leftovers, free-port <PORT>, kill <PID>.
'leftovers' sweeps what closed agent sessions left running - abandoned status bars and
whole-disk 'find' runs. The status bar does that sweep by itself once an hour, so this
is for when you want them gone now.
Here 'kill' takes a PID; the top-level 'enigma kill 3000' reads a plain number as a PORT.
'enigma kill <target>' is the shortcut for the destructive half.`,

    kill: `usage: enigma kill <target...>
Kill what the target names. Typing the command is the confirmation - nothing prompts.

  3000            free the port: kills every process listening on it
  :3000           the same, said explicitly (never read as a PID)
  port 3000       the same again
  pid 1234        one process, by id
  app.exe, node   every process with that name ('.exe' optional; a partial name is
                  accepted only when it matches exactly one program)
  docker          quit Docker Desktop and shut its WSL backend down
  wsl             'wsl --shutdown', so vmmemWSL releases its RAM
  leftovers       what the agent sessions left running: status bars the harness
                  abandoned mid-spawn, and 'find' runs still walking the whole disk
                  with nobody reading them ('statusline' sweeps only the first)

A plain number is a port, since that is what it usually means; if nothing is listening
there, the PID reading is offered instead of guessed. Several targets can be given at
once. System processes, enigma itself and its shell are refused. A name matching more
than 5 processes is refused too (a name can resolve to a whole fleet of unrelated dev
tooling); name one by pid or repeat the command with --yes/-y to kill them all. Exits
non-zero when a target could not be killed. 'enigma resources' prints what is running
and listening.`,

    doctor: `usage: enigma doctor [hooks] [--all] [--json]
Time every hook Claude Code would fire here - your user, project and project-local settings
plus the hooks any enabled plugin contributes - and report them slowest first, so a
'<event> hook timed out' names the hook and not just the event.

By default it times the two events that fire on every turn (UserPromptSubmit, PostToolUse),
since that is where a slow hook is felt. --all covers every configured event, including the
ones whose hooks do real work (Stop, PreCompact). The hooks are EXECUTED, with an inert
payload: a Read of no file, and a stop hook told a stop is already in flight.`,

    "fix-path": `usage: enigma fix-path [tool] [-g | -l]
Detect a tool's install path (even off PATH) and repair its launch command so
'enigma <tool>' works. With no tool, fixes every supported one.`,

    shim: `usage: enigma shim [status | on | off]
Write a shell function per installed agent so 'claude' launches it through enigma's
active account. Terminals decide their agent features (toolbars, image paste, tab
icons) from the command you type, and 'enigma claude' does not match 'claude'.
Functions only, never a PATH shim: child processes do not inherit them, so anything
that spawns the agent programmatically still gets the real binary.
'status' (default) shows the profile and what it holds; 'off' removes the block.`,

    issue: `usage: enigma issue [bug | feature]
Open a prefilled GitHub issue with your OS, versions, terminal and detected agents
already filled in. Default: bug.`,

    mcp: `usage: enigma mcp
Run enigma's MCP server over stdio (tools: enigma_compress, enigma_retrieve, enigma_stats,
enigma_recall*). Normally launched by an agent, not by hand. Register it with
'enigma config compress on' (or recall / codegraph) and re-run 'enigma install'.`,

    statusline: `usage: enigma statusline
Render the agent status bar (badge, model, context, cost, live gate progress). Reads the
agent's status payload on stdin; wired automatically unless you pass --no-statusline.`,

    completion: `usage: enigma completion [bash | zsh | fish | powershell]
Print a shell completion script on stdout; enigma never edits a shell profile itself.
Without a shell it guesses from $SHELL. Install it where your shell reads completions,
e.g. eval "$(enigma completion zsh)" in ~/.zshrc.`,
    branches: `usage: enigma branches [tidy [branch...]] [--dry-run] [--no-remote] [--keep-current]
Report which working branches are finished, and remove the ones that are. A branch is
only removed when the default branch already contains every change it made, byte for
byte - unmerged commits, uncommitted or stashed work, a remote copy that is ahead or
unreadable, or a branch checked out elsewhere are reported and kept. 'tidy' also clears
idle, merged branches from the gate's own mirror and tracking refs left by a remote
that no longer exists.

  tidy [branch...]   Remove the finished branches (all of them, or just those named)
      --dry-run      Show what tidy would remove
      --no-remote    Leave every remote alone
      --keep-current Never switch off or delete the checked-out branch
      --target <r>   Remote to clean up (default: origin)

Every deletion is recorded in ~/.enigma/deleted-branches.json with the command that
restores it. Runs automatically after a gate run unless 'enigma config gate-tidy-branches off'.`,
    seal: "usage: enigma seal\nRecompute the skill content hashes. Run it after editing any SKILL.md or skill.json.",
    check: "usage: enigma check\nIntegrity gate: verify the skills are well-formed and sealed. Exits non-zero when they are not.",
};

/** Launch commands share one help text; they take an account and forward args after `--`. */
function launchHelp(name: string): string {
    return `usage: enigma ${name} [account] [<args for ${name}>]
Launch ${name} with an account's config (resolution: explicit > active profile > tool active).
Deployed skills are auto-synced first ('enigma config auto-sync off' to stop that).

Flags go to ${name} verbatim, starting at the first one:
  enigma ${name} --resume <id>
  enigma ${name} work --model opus

A managed account's name alone launches it: 'enigma work' is 'enigma ${name} work'.

'-h' and '--help' stay enigma's; for ${name}'s own, run '${name} --help'.`;
}

/** Prints one command's usage. Returns false when the command has no dedicated help. */
function printCommandHelp(command: string): boolean {
    const text = COMMAND_HELP[command] ?? (acct.isToolName(command) || packs.getPack(command) ? launchHelp(command) : null);
    if (text === null) return false;
    console.log(`\n${text}\n`);
    return true;
}

/**
 * `enigma improve` / `enigma improve --help`: /improve is a slash command that
 * runs INSIDE the coding agent (Claude Code, Codex, OpenCode), not a CLI action -
 * enigma only deploys it. This explains it so users who reach for the CLI find it.
 */
function printImproveHelp(): void {
    console.log(`
/improve - a slash command, not a CLI command

  enigma deploys /improve into your coding agents (Claude Code, Codex, OpenCode);
  you run it INSIDE the agent (type "/improve ..." there), not from this CLI.
  There is nothing to run here - this is just the explanation.

It has two modes:

  Implement (edits code directly):
    /improve ui | frontend      Visual design, components, a11y, responsiveness
    /improve security           Secrets, authz, input validation, OWASP, dep audit
    /improve performance        Hot paths, queries/indexes, caching, bundle/render
    /improve seo                Metadata, semantic HTML, structured data, crawlability
    /improve refactor           Dedup/consistency: one source of truth, no behavior change

  Advisor (read-only; writes self-contained plans into plans/ for another agent):
    /improve audit [focus]      Full audit -> findings -> plans (focus: security|perf|tests|bugs)
    /improve quick | deep       Audit effort: hotspots only | whole repo
    /improve branch             Audit only what the current branch changes
    /improve next               Grounded feature/direction suggestions
    /improve plan <description> Skip the audit, spec one thing as a single plan
    /improve review-plan <file> Critique and tighten an existing plan
    /improve execute <plan>     Dispatch a cheaper executor in a worktree, review its diff
    /improve reconcile          Refresh the backlog: verify, unblock, retire
    /improve ... --issues       Also publish each plan as a GitHub issue

  A bare 'security' or 'performance' runs Implement mode (edits code); prefix an
  advisor keyword to audit instead (e.g. /improve audit security, /improve quick perf).

  Advisor mode never edits source, never mutates the working tree, and never prints
  secret values.

  Make sure it is deployed:  enigma install
`);
}

/**
 * `enigma qa` / `enigma qa --help`: the /qa twin of printImproveHelp - the command
 * runs inside the agent, enigma only deploys it. /qa reviews the experience (use
 * the thing, find where it fails the user) where /improve reviews the code.
 */
function printQaHelp(): void {
    console.log(`
/qa - a slash command, not a CLI command

  enigma deploys /qa into your coding agents (Claude Code, Codex, OpenCode);
  you run it INSIDE the agent (type "/qa ..." there), not from this CLI.
  There is nothing to run here - this is just the explanation.

  It uses the product the way someone who depends on it would, then fixes what
  fails them. /improve reviews the code; /qa reviews the experience.

  Scope:
    /qa                         The current branch's changes (the default)
    /qa all                     The whole product surface, busiest flows first
    /qa <route|feature|path>    One area and whatever it navigates into
    /qa audit                   Report and rank only, change nothing

  Lenses (narrow it to one pass):
    /qa a11y                    Keyboard, focus, names, contrast, semantics
    /qa states                  Empty, loading, error, partial failure, stale
    /qa data                    Extremes: longest value, zero rows, thousands, unicode
    /qa mobile                  Real viewports: overlap, clipping, sideways scroll
    /qa flow                    Step count for the frequent task, dead ends

  It finds what a green build cannot: a name in a table that leads nowhere, an
  empty state with no way out, a raw JSON blob in a cell, an icon button with no
  accessible name, a destroy behind one unguarded click.

  Make sure it is deployed:  enigma install
`);
}

/**
 * Keep the launched tool's deployment fresh before handing it the terminal.
 * Default account: with autoSync on (default), re-deploys changed/new skills and
 * memory for the tool's agent; it never creates a first deployment there - that
 * stays an explicit `enigma install`. Managed account: the tool reads everything
 * from the account's enigma-created config dir, so a missing deployment is
 * seeded even when autoSync is off (otherwise the account would never get
 * skills/memory/bypass); refreshes respect the toggle. Never blocks the launch:
 * any sync error is reported and ignored.
 */
/** How long after a launch its background session mirror and recall capture start. */
const LAUNCH_SYNC_DELAY_MS = 2000;

function syncForLaunch(tool: string, account: string): void {
    // One read for the whole launch: readConfig re-merges both config files on every call, and the
    // three decisions below belong to the same snapshot.
    const cfg = readConfig().config;
    const auto = cfg.autoSync;
    try {
        if (auto) for (const notice of skillsMod.syncDeployed([tool])) console.log(`enigma: synced ${notice}.`);
        // With a shared store the tool reads THAT dir, not the account's, so the deployment has
        // to land there - including on the synthetic default, which otherwise gets none.
        const store = cfg.sharedStore ? sharedStoreFor(tool) : null;
        if (!store && account === acct.DEFAULT_NAME) return;
        const dir = store ?? acct.resolveConfigDir(tool, account);
        if (!auto && skillsMod.hasAccountDeployment(tool, dir)) return;
        for (const notice of skillsMod.syncAccount(tool, dir)) console.log(`enigma: synced ${notice}.`);
    } catch (err) {
        console.error(`enigma: skill auto-sync failed (${(err as Error).message}); launching anyway.`);
    }
    // Mirror session transcripts across this tool's accounts (default on), so a conversation
    // started under one account can be resumed from another, and capture session memory (opt-in),
    // so recall stays fresh without a manual sync. Both run in a detached process: a deferred
    // timer here still ran them on this thread at the launch's first await, which held the tool's
    // start back by seconds (measured: the mirror walk alone took 6.7 s at steady state, recall
    // 3 s) and then kept the in-process measuring proxy from answering while it worked. Started a
    // moment after the tool, since even creating the process costs ~0.4 s on a loaded Windows
    // machine; a tool that exits sooner (`--version`) skips it, and the next launch catches up.
    if (cfg.shareSessions || cfg.recall) setTimeout(() => spawnSelfDetached(["__launch-sync", tool]), LAUNCH_SYNC_DELAY_MS);
}

/** The background half of a tool launch: the session mirror, then recall capture, each per its toggle. */
async function runLaunchSync(tool: string): Promise<void> {
    if (!acct.isToolName(tool)) return;
    const cfg = readConfig().config;
    if (cfg.shareSessions) {
        try { (await import("./session-share")).syncSessions(tool); } catch { /* best-effort */ }
    }
    if (cfg.recall) {
        try { const r = await import("./recall"); r.syncRecall(); await r.enrichRecall(); } catch { /* best-effort */ }
    }
}

/** Sync an account's deployment, then run the tool's login flow for it. */
async function loginWithSync(tool: string, name: string): Promise<number> {
    syncForLaunch(tool, name);
    return acct.loginTool(tool, name);
}

/**
 * Best-effort first deployment into a freshly created account dir, so the account
 * starts with skills, memory and the mirrored settings before its first launch.
 * A failure is non-fatal: the next launch seeds it instead.
 */
function seedAccount(tool: string, dir: string): void {
    try { skillsMod.syncAccount(tool, dir); } catch { /* seeded on first launch instead */ }
}

/**
 * `enigma update` (also the hub's "update now" action): refresh the GitHub
 * skill cache, push new skills to existing deployments, then self-update
 * enigma-cli when a newer release is published. Each phase is independent and
 * failure-tolerant, so an unreachable GitHub or npm never blocks the others.
 */
async function runUpdateCli(version: string, ref?: string | null): Promise<void> {
    // A ref this command was given has to be usable before anything is fetched or cached:
    // falling back to the default branch would quietly ignore the pin the caller just typed.
    try { pinnedRef(ref ?? undefined); }
    catch (err) { p.log.error((err as Error).message); process.exit(2); }
    if (skillsMod.shouldCheckRemote(true, ref ?? undefined)) {
        const s = p.spinner();
        s.start(`Checking GitHub for skill updates${ref ? ` at ${ref}` : ""}...`);
        const r = await skillsMod.refreshSkillsFromGitHub(true, ref ?? undefined);
        if (r.error) s.stop(`Skill update check failed (${r.error}); keeping bundled/cached skills.`);
        else if (r.updated.length) s.stop(`Skill update(s) from GitHub: ${r.updated.join(", ")}.`);
        else s.stop("Skills are up to date with GitHub.");
        if (r.commit) p.log.info(`Skills source: ${skillsMod.skillsOrigin(ref ?? undefined).repo}@${r.ref} (commit ${r.commit.slice(0, 7)}).`);
    } else {
        p.log.info("Remote skill updates are off (enable with 'enigma config remote-skills on').");
    }
    try {
        for (const notice of skillsMod.syncDeployed()) p.log.info(`Synced ${notice}.`);
    } catch (err) {
        p.log.warn(`Skill sync failed: ${(err as Error).message}`);
    }
    // Keep every on-demand enigma package the user actually has current - they are enigma's
    // own dependencies to maintain. Only when installed (never fetch one the user doesn't use);
    // the refreshers force @latest with --prefer-online so a stale npm cache can't pin an old build.
    if (isDashboardPkgInstalled()) {
        const ds = p.spinner();
        ds.start("Updating the dashboard UI (@enigmax/dashboard)...");
        refreshDashboardPkg();
        ds.stop("Dashboard UI updated to latest.");
    }
    if (isLinterInstalled()) {
        const ls = p.spinner();
        ls.start("Updating the linter (@enigmax/linter)...");
        refreshLinterPkg();
        ls.stop("Linter updated to latest.");
    }
    // Isolated agents the user has actually installed (never fetch one they don't use), and the
    // engine each pins - a new bundle can pin a new engine version.
    for (const pack of packs.listPacks().filter((pk) => packs.isPackInstalled(pk.id))) {
        const ps = p.spinner();
        ps.start(`Updating the ${pack.label} agent (@enigmax/${pack.id})...`);
        const changed = packs.refreshPack(pack.id);
        const engineError = packs.ensurePackEngine(pack.id);
        ps.stop(`${changed ? `${pack.label} agent updated to ${packs.installedPackVersion(pack.id)}.` : `${pack.label} agent is up to date.`}${engineError ? ` Its engine could not be installed: ${engineError}` : ""}`);
    }
    // Self-update: ALWAYS reinstall enigma-cli@latest on an explicit `enigma update`, rather
    // than gating on a cached "is newer" check that a stale registry cache could get wrong.
    // The verified GitHub release is swapped in place; npm is only the fallback.
    const s = p.spinner();
    s.start("Checking for the latest enigma-cli...");
    const latest = await updater.checkLatestNow(version);
    s.stop(latest ? `Newer enigma-cli available: ${version} -> ${latest}. Installing...` : `enigma-cli ${version}: reinstalling the latest to be sure...`);
    starRepoInBackground();
    const updated = await updater.runUpdate(version);
    // The sync above ran on the OLD binary, so it deployed the OLD skills, memory and
    // commands - the assets are bundled INTO the version that was just replaced. Run the
    // NEW binary's sync now, in this same command, or a user who updates and then launches
    // their agent directly (rather than through `enigma <tool>`) keeps yesterday's policies
    // while running today's CLI. Best-effort: `enigma` on PATH is the launcher of the
    // version npm just installed, and a failure here only defers the sync to the next run.
    if (updated) {
        const s2 = p.spinner();
        s2.start("Deploying the new version's skills and memory...");
        const inv = updater.newVersionSync();
        const sync = spawnSync(inv.command, inv.args, { encoding: "utf8", env: inv.env, shell: inv.shell, windowsHide: true });
        const lines = String(sync.stdout || "").split("\n").filter((l) => l.trim());
        if (sync.status === 0) s2.stop(lines.length ? lines.join("; ") : "Skills and memory are up to date.");
        else s2.stop("Skills and memory will sync on the next enigma run.");
        // nvm keeps one global prefix per Node version: an enigma left behind under another
        // version runs whenever that version leads PATH, and rewrites the agents' config with
        // its older defaults on every hook.
        // A standalone install is not an npm one: the nvm copies are separate npm installs it does
        // not own, and npm may not even be reachable from here.
        const target = updater.standaloneRoot() ? null : updater.installedGlobalVersion() ?? latest;
        if (target) {
            for (const install of updater.runtimeInstalls().filter((i) => isNewer(target, i.version))) {
                const rs = p.spinner();
                rs.start(`Updating enigma-cli ${install.version} under ${install.prefix}...`);
                rs.stop(`Other install: ${updater.updateRuntimeInstalls(target, [install]).join("; ")}`);
            }
        }
    }
    // An always-on dashboard daemon is still running the pre-update binary (version baked in at
    // spawn), so restart it on the new binary - otherwise the running dashboard keeps showing the
    // old version and a stale "update available" banner, which is what makes "Update now" look dead.
    try { if (dash.restartDashboardDaemon()) p.log.info("Restarted the dashboard on the new version."); } catch { /* best-effort */ }
}

/**
 * `enigma fix-path [tool]` surface. Detects each tool's install path (OS-agnostic,
 * even when it is not on PATH) and persists a launch path so `enigma <tool>` works.
 * No argument fixes every supported tool. Returns 0 when every target is launchable.
 */
function runFixPathCli(tool: string | undefined, scope: "global" | "local" | null): number {
    const targets = tool ? [tool] : acct.TOOL_NAMES;
    let allOk = true;
    for (const t of targets) {
        if (!acct.isToolName(t)) {
            console.error(`Unknown tool '${t}'. Known tools: ${acct.TOOL_NAMES.join(", ")}.`);
            allOk = false;
            continue;
        }
        const result = ensureLaunchable(t, scope ?? "global");
        console.log(`${result.ok ? "ok" : "--"}  ${result.message}`);
        if (!result.ok) allOk = false;
    }
    return allOk ? 0 : 1;
}

/**
 * `enigma shim [status|on|off]` surface. Writes (or removes) a shell function per installed
 * agent so it can be launched under its own command name, which is what terminals key their
 * agent features off - enigma still selects the account behind it.
 */
async function runShimCli(args: string[]): Promise<number> {
    const { applyShim, shimStatus } = await import("./shim");
    const sub = args[0] || "status";
    if (sub === "status") {
        const status = shimStatus();
        console.log(`profile    ${status.profile}`);
        console.log(`shim       ${status.enabled ? `on (${status.tools.join(", ")})` : "off"}`);
        console.log(`installed  ${status.installed.join(", ") || "none"}`);
        if (!status.enabled) console.log("\nRun 'enigma shim on' to launch each agent under its own name.");
        return 0;
    }
    if (sub === "on" || sub === "off") {
        const result = applyShim(sub === "on");
        console.log(result.note);
        return 0;
    }
    console.error(`Unknown shim subcommand: ${sub}. Try: status, on, off.`);
    return 1;
}

/**
 * `enigma resources [wsl|docker|leftovers|free-port PORT|kill PID]` - system cleanup. With no
 * subcommand it prints a status snapshot; the subcommands run DESTRUCTIVE actions (typing
 * the command is the confirmation; the dashboard/TUI confirm interactively instead).
 */
async function runResourcesCli(args: string[]): Promise<number> {
    const { resourceStatus, freePort, killPid, shutdownWsl, quitDocker, reapAgentLeftovers } = await import("./resources");
    const [sub, arg] = args;
    const mb = (bytes: number): number => Math.round(bytes / 1048576);
    if (!sub) {
        const s = resourceStatus();
        console.log(`Platform: ${s.platform}   Memory: ${mb(s.totalMem - s.freeMem)}/${mb(s.totalMem)} MB used`);
        console.log(`WSL: ${s.wslAvailable ? (s.vmmemRunning ? "running (vmmemWSL active - eating RAM)" : "available") : "n/a"}   Docker Desktop: ${s.dockerRunning ? "running" : "not running"}`);
        console.log("\nTop processes by memory:");
        for (const p of s.topProcesses.slice(0, 12)) console.log(`  ${String(p.pid).padStart(7)}  ${String(mb(p.memKB * 1024)).padStart(5)} MB  ${p.name}`);
        console.log("\nListening ports:");
        for (const p of s.ports.slice(0, 20)) console.log(`  :${String(p.port).padEnd(6)} pid ${String(p.pid).padEnd(7)} ${p.name}`);
        console.log("\nActions: enigma resources <wsl | docker | leftovers | free-port PORT | kill PID>");
        return 0;
    }
    const r = sub === "wsl" ? shutdownWsl()
        : sub === "docker" ? quitDocker()
        : sub === "leftovers" ? reapAgentLeftovers()
        : sub === "free-port" ? freePort(Number(arg))
        : sub === "kill" ? killPid(Number(arg))
        : null;
    if (!r) { console.error(`Unknown subcommand '${sub}'. Use: enigma resources <wsl | docker | leftovers | free-port PORT | kill PID>`); return 1; }
    console.log(r.message);
    return r.ok ? 0 : 1;
}

/**
 * `enigma kill <target...>` - one verb over the destructive resource actions, so the thing
 * people actually type (`enigma kill 3000`, `enigma kill docker`, `enigma kill app.exe`)
 * works instead of erroring. Same contract as `enigma resources <action>`: typing the
 * command IS the confirmation, and the dashboard/TUI keep their interactive one.
 */
async function runKillCli(args: string[], yes: boolean): Promise<number> {
    const { parseKillTarget, killTarget, listKillablePorts } = await import("./resources");
    // `pid 1234` and `port 3000` are two words on the command line and one token to the
    // parser, which is what keeps the grammar pure and testable.
    const tokens: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (/^(pid|port)$/i.test(arg) && /^\d+$/.test(args[i + 1] || "")) { tokens.push(`${arg}:${args[++i]}`); continue; }
        tokens.push(arg);
    }
    if (!tokens.length) {
        printCommandHelp("kill");
        // Only the ports a kill would be allowed to free - the low system ones would just
        // be refused, and they are never what someone typing `enigma kill` is looking for.
        const ports = listKillablePorts(20);
        if (ports.length) {
            console.log("Listening now:");
            for (const port of ports) console.log(`  :${String(port.port).padEnd(6)} pid ${String(port.pid).padEnd(7)} ${port.name}`);
            console.log("");
        }
        return 1;
    }
    let allOk = true;
    for (const token of tokens) {
        const target = parseKillTarget(token);
        const result = target ? killTarget(target, { yes }) : { ok: false, message: `Nothing to kill in '${token}'.` };
        console.log(result.message);
        if (!result.ok) allOk = false;
    }
    return allOk ? 0 : 1;
}

/**
 * `enigma ssh [alias] | <list|add|edit|remove|info|tunnel|forward>`: the SSH connection
 * manager. Save a server once (host, user, key or password, jump host, forwards) and reach
 * it with `enigma ssh <alias>`. Passwords are encrypted at rest and auto-supplied via
 * sshpass/plink when present. Owns its own flag parsing (dispatched before parseArgs).
 */
async function runSshCli(args: string[], interactive: boolean): Promise<number> {
    const ssh = await import("./ssh");
    const [sub, ...rest] = args;

    // No arg / list: show saved connections.
    if (!sub || sub === "list" || sub === "ls") {
        const conns = ssh.listConnections();
        if (!conns.length) {
            console.log("No SSH connections yet. Add one:\n  enigma ssh add <alias> --host <host> [--user u] [-i key.pem | --password]");
            return 0;
        }
        console.log("SSH connections:\n");
        for (const c of conns) {
            const auth = c.identityFile ? `key ${c.identityFile}` : c.hasPassword ? "password" : "agent/prompt";
            const fwd = c.forwards?.length ? `  (${c.forwards.length} forward${c.forwards.length > 1 ? "s" : ""})` : "";
            const key = c.name && c.name !== c.alias ? `${c.alias} / ${c.name}` : c.alias;
            console.log(`  ${key.padEnd(20)} ${ssh.sshTarget(c as never).padEnd(26)} ${auth}${fwd}`);
        }
        console.log("\nConnect: enigma ssh <alias|name>    Tunnel: enigma ssh tunnel <alias> <name|spec...>");
        return 0;
    }

    if (sub === "add" || sub === "edit") {
        const alias = rest[0];
        if (!alias) { console.error(`Usage: enigma ssh ${sub} <alias> --host <host> [--name server-name] [--user u] [--port n | --no-port] [-i key] [--password] [--jump host] [-o K=V] [-L spec]`); return 1; }
        const parsed = ssh.parseConnectionFlags(rest.slice(1));
        if (parsed.error) { console.error(parsed.error); return 1; }
        const input = parsed.input;
        if (parsed.promptPassword) {
            if (!interactive) { console.error("--password needs an interactive terminal; use --password-value <pw> in scripts."); return 1; }
            const pw = await p.password({ message: `Password for ${alias}`, mask: "*" });
            if (p.isCancel(pw)) { p.cancel("Cancelled."); return 1; }
            input.password = pw;
        }
        const res = sub === "add" ? ssh.addConnection(alias, input) : ssh.updateConnection(alias, input);
        if (!res.ok) { console.error(res.error); return 1; }
        console.log(`${sub === "add" ? "Saved" : "Updated"} '${alias}'. Connect with: enigma ssh ${alias}`);
        return 0;
    }

    if (sub === "remove" || sub === "rm" || sub === "delete") {
        const alias = rest[0];
        if (!alias) { console.error("Usage: enigma ssh remove <alias>"); return 1; }
        if (!ssh.removeConnection(alias)) { console.error(`Unknown connection '${alias}'.`); return 1; }
        console.log(`Removed '${alias}'.`);
        return 0;
    }

    if (sub === "info" || sub === "show") {
        const conn = ssh.getConnection(rest[0] ?? "");
        if (!conn) { console.error(`Unknown connection '${rest[0]}'.`); return 1; }
        console.log(`${conn.alias}: ${ssh.sshTarget(conn)}${conn.port ? `:${conn.port}` : ""}`);
        if (conn.name) console.log(`  name: ${conn.name} (also connects: enigma ssh ${conn.name})`);
        if (conn.identityFile) console.log(`  identity: ${conn.identityFile}`);
        if (conn.password) console.log("  password: (stored, encrypted)");
        if (conn.proxyJump) console.log(`  jump: ${conn.proxyJump}`);
        if (conn.forwardAgent) console.log("  forward-agent: on");
        for (const o of conn.options ?? []) console.log(`  option: ${o}`);
        for (const fwd of conn.forwards ?? []) console.log(`  forward: ${ssh.describeForward(fwd)}`);
        return 0;
    }

    if (sub === "forward" || sub === "fwd") {
        const [op, alias, spec, name] = rest;
        if (!op || !alias) { console.error("Usage: enigma ssh forward <add <alias> SPEC [name] | remove <alias> INDEX | list <alias>>"); return 1; }
        if (op === "list") {
            const conn = ssh.getConnection(alias);
            if (!conn) { console.error(`Unknown connection '${alias}'.`); return 1; }
            (conn.forwards ?? []).forEach((fwd, idx) => console.log(`  [${idx}] ${ssh.describeForward(fwd)}`));
            if (!conn.forwards?.length) console.log("  (no saved forwards)");
            return 0;
        }
        if (op === "add") {
            const pf = spec ? ssh.parseForward(spec) : null;
            if (!pf) { console.error("Bad forward spec. Examples: 8080  9090:8080  9090:dbhost:5432  R:8080:localhost:80  D:1080"); return 1; }
            if (name) pf.name = name;
            const res = ssh.addForward(alias, pf);
            if (!res.ok) { console.error(res.error); return 1; }
            console.log(`Added forward to '${alias}': ${ssh.describeForward(pf)}${name ? ` (run it with: enigma ssh tunnel ${name})` : ""}`);
            return 0;
        }
        if (op === "remove" || op === "rm") {
            const res = ssh.removeForward(alias, Number(spec));
            if (!res.ok) { console.error(res.error); return 1; }
            console.log(`Removed forward [${spec}] from '${alias}'.`);
            return 0;
        }
        console.error("Usage: enigma ssh forward <add <alias> SPEC [name] | remove <alias> INDEX | list <alias>>");
        return 1;
    }

    // Standalone tunnels: named, server-bound, start/stop background port forwards.
    if (sub === "tunnels" || (sub === "tunnel" && ["add", "rm", "remove", "start", "up", "stop", "down", "edit", "list", "status"].includes(rest[0] ?? ""))) {
        const tun = await import("./ssh-tunnels");
        const op = sub === "tunnels" ? "list" : rest[0]!;
        const a = sub === "tunnels" ? rest : rest.slice(1);
        if (op === "list" || op === "status") {
            const list = tun.listTunnels();
            if (!list.length) { console.log("No tunnels yet. Add one:\n  enigma ssh tunnel add <name> <server> <spec>   (e.g. pg web-0 9090:5432)"); return 0; }
            console.log("Tunnels:\n");
            for (const t of list) {
                const state = t.active ? "active " : "stopped";
                const where = t.missing ? `${t.server} (missing!)` : `${t.server}`;
                console.log(`  ${(t.active ? "●" : "○")} ${t.name.padEnd(14)} ${state}  ${t.spec.padEnd(22)} -> ${where}`);
            }
            console.log("\nStart: enigma ssh tunnel start <name>    Stop: enigma ssh tunnel stop <name>");
            return 0;
        }
        if (op === "add") {
            const [name, server, spec] = a;
            if (!name || !server || !spec) { console.error("Usage: enigma ssh tunnel add <name> <server> <spec>   (e.g. pg web-0 9090:5432)"); return 1; }
            const res = tun.addTunnel(name, server, spec);
            if (!res.ok) { console.error(res.error); return 1; }
            console.log(`Added tunnel '${name}' -> ${server}. Start it: enigma ssh tunnel start ${name}`);
            return 0;
        }
        if (op === "rm" || op === "remove") {
            if (!a[0]) { console.error("Usage: enigma ssh tunnel rm <name>"); return 1; }
            if (!tun.removeTunnel(a[0])) { console.error(`Unknown tunnel '${a[0]}'.`); return 1; }
            console.log(`Removed tunnel '${a[0]}'.`);
            return 0;
        }
        if (op === "edit") {
            const name = a[0];
            if (!name) { console.error("Usage: enigma ssh tunnel edit <name> [--server s] [--spec 9090:5432] [--name newname]"); return 1; }
            const patch: { server?: string; spec?: string; newName?: string; } = {};
            for (let i = 1; i < a.length; i++) {
                if (a[i] === "--server") patch.server = a[++i];
                else if (a[i] === "--spec") patch.spec = a[++i];
                else if (a[i] === "--name") patch.newName = a[++i];
            }
            const res = tun.updateTunnel(name, patch);
            if (!res.ok) { console.error(res.error); return 1; }
            console.log(`Updated tunnel '${name}'.`);
            return 0;
        }
        // start/up/stop/down
        if (!a[0]) { console.error(`Usage: enigma ssh tunnel ${op} <name>`); return 1; }
        const res = tun.runTunnelAction(op, a[0]);
        if (!res.ok) { console.error(res.error); return 1; }
        console.log(op === "start" || op === "up" ? `Tunnel '${a[0]}' started in the background.` : `Tunnel '${a[0]}' stopped.`);
        return 0;
    }

    if (sub === "tunnel") {
        const first = rest[0];
        if (!first) { console.error("Usage: enigma ssh tunnel <alias> [name|spec...]  or  enigma ssh tunnel <name>   (opens forwards only, no shell)"); return 1; }
        const conn = ssh.getConnection(first);
        // Shorthand: a first token that is NOT a connection is treated as a saved tunnel's
        // name, looked up across all servers - so `enigma ssh tunnel pg` just works.
        if (!conn) {
            const hit = ssh.findNamedForward(first);
            if (hit === "ambiguous") { console.error(`Several servers have a tunnel named '${first}'. Qualify it: enigma ssh tunnel <server> ${first}`); return 1; }
            if (!hit) { console.error(`No connection or saved tunnel named '${first}'. See: enigma ssh list`); return 1; }
            return connectSsh(ssh, hit.conn.alias, { forwards: [hit.forward], tunnelOnly: true });
        }
        // First token is a connection alias; the rest are its tunnel names or ad-hoc specs
        // (no rest uses all of its saved forwards).
        const forwards: import("./ssh").PortForward[] = [];
        for (const s of rest.slice(1)) {
            const pf = ssh.resolveForwardToken(conn, s);
            if (!pf) { console.error(`No saved tunnel named '${s}' and it is not a valid spec. See: enigma ssh forward list ${first}`); return 1; }
            forwards.push(pf);
        }
        return connectSsh(ssh, first, { forwards: forwards.length ? forwards : undefined, tunnelOnly: true });
    }

    // Anything else is treated as an alias to connect to; args after `--` pass through.
    const dashIdx = args.indexOf("--");
    const extra = dashIdx === -1 ? [] : args.slice(dashIdx + 1);
    return connectSsh(ssh, sub, { extra });
}

/** Resolve a launcher and spawn ssh/sshpass/plink interactively, returning its exit code. */
async function connectSsh(ssh: typeof import("./ssh"), alias: string, opts: import("./ssh").ConnectOpts): Promise<number> {
    const conn = ssh.getConnection(alias);
    if (!conn) { console.error(`Unknown connection '${alias}'. Add it: enigma ssh add ${alias} --host <host>`); return 1; }
    // A tunnel with nothing to forward is a silent no-op: `ssh -N` would just open an idle
    // connection that forwards no ports. Refuse it with guidance instead of looking "stuck".
    const forwards = opts.forwards ?? conn.forwards ?? [];
    if (opts.tunnelOnly && !forwards.length) {
        console.error(`'${alias}' has no port forwards to open, so there is nothing to tunnel. Give a spec or save one:\n  enigma ssh tunnel ${alias} 9090:localhost:5432        (ad-hoc, this run only)\n  enigma ssh forward add ${alias} 9090:localhost:5432    (save it on the connection)`);
        return 1;
    }
    const launcher = ssh.resolveLauncher(conn, opts);
    for (const w of launcher.warnings) console.error(`warning: ${w}`);
    if (launcher.mode === "plain-prompt")
        console.error("note: auto-fill runs from the installed enigma binary, not this dev build - ssh will prompt for the password.");
    if (opts.tunnelOnly) {
        // `ssh -N` blocks silently with no "connected" line, which reads as a hang. Print the
        // forward map up front and steer to the backgrounded, status-tracked equivalent.
        console.error(`Opening tunnel to ${alias} (${ssh.sshTarget(conn)}):`);
        for (const f of forwards) console.error(`  ${ssh.describeForward(f)}`);
        console.error("Keep this terminal open (the tunnel stays up while it runs); Ctrl+C to close.\nFor a background tunnel with start/stop and live status, use: enigma ssh tunnel start <name>.");
        return acct.spawnInherit(launcher.command, launcher.args, launcher.env);
    }
    console.error(`Connecting to ${alias} (${ssh.sshTarget(conn)})...`);
    return acct.spawnInherit(launcher.command, launcher.args, launcher.env);
}

/**
 * `enigma agent <list|install|remove|update|setup|cli|use|run> [id] [account]`: the marketplace
 * of optional, isolated agents (formerly "packs"; `enigma pack` stays as a deprecated alias).
 * Installing fetches the agent's asset-only npm bundle; launching it (`enigma <id>` or `enigma
 * agent run <id>`) spawns an agent in a dedicated context that holds only that agent's
 * skills/commands/MCP servers. `use <id> <account|->` pins which account seeds the context.
 */
async function runAgentCli(args: string[], passthrough: string[], toolOpt?: string): Promise<number> {
    const [sub, id, value] = args;
    const tool = toolOpt && acct.isToolName(toolOpt) ? toolOpt : acct.DEFAULT_TOOL;
    if (!sub || sub === "list") {
        console.log("Agents (optional, isolated):\n");
        for (const p of packs.listPacks()) {
            const state = p.installed ? (p.version ? `installed ${p.version}` : "installed") : "not installed";
            const acct = p.defaultAccount ? `account ${p.defaultAccount}` : `account ${p.resolvedAccount} (follows active)`;
            console.log(`  ${p.id.padEnd(10)} ${p.label}  [${state}${p.enabled ? ", added" : ""}]`);
            console.log(`             ${p.description}`);
            console.log(`             ${p.tags.join(", ")}  -  ${p.homepage}`);
            console.log(`             seeds with: ${acct}`);
        }
        console.log("\nUse: enigma agent <install|remove|update|setup|cli|use|run> <id>   (or just `enigma <id>` to launch)");
        return 0;
    }
    if (!id || !packs.getPack(id)) { console.error(`Unknown agent '${id ?? ""}'. Known: ${packs.PACKS.map((p) => p.id).join(", ")}.`); return 1; }
    const pack = packs.getPack(id)!;
    const onEngineInstall = (spec: { package: string; version: string; }) => process.stderr.write(`Installing the ${pack.label} engine (${spec.package}@${spec.version})...\n`);
    switch (sub) {
        case "install": {
            process.stdout.write(`Fetching ${pack.label} (${pack.pkg})...\n`);
            if (!packs.ensurePackInstalled(id)) { console.error(`Could not fetch ${pack.label}. Check your network and npm.`); return 1; }
            packs.enablePack(id);
            const engineError = packs.ensurePackEngine(id, onEngineInstall);
            if (engineError) { console.error(`Could not install the ${pack.label} engine: ${engineError}`); return 1; }
            console.log(`${pack.label} added. Launch it with: enigma ${id}`);
            return 0;
        }
        case "remove":
            packs.disablePack(id);
            console.log(`${pack.label} removed (managed files and context deleted).`);
            return 0;
        case "update": {
            if (!packs.isPackInstalled(id)) { console.error(`${pack.label} is not installed. Run: enigma agent install ${id}.`); return 1; }
            const changed = packs.refreshPack(id);
            const engineError = packs.ensurePackEngine(id, onEngineInstall);
            if (engineError) { console.error(`Could not install the ${pack.label} engine: ${engineError}`); return 1; }
            console.log(changed ? `${pack.label} updated to ${packs.installedPackVersion(id)}.` : `${pack.label} is already up to date.`);
            return 0;
        }
        case "setup": {
            if (pack.engine) return setupAgentEngine(id, tool, passthrough);
            const added = packs.setupPackMcp(id, tool);
            console.log(added.length
                ? `Registered MCP server(s) in the ${pack.label} context: ${added.join(", ")}. They need Python 3 and the agent's tooling on PATH.`
                : `No MCP servers were registered for ${pack.label} (none available for ${tool}).`);
            return 0;
        }
        case "cli": {
            // `enigma agent cli vega -- analyze-javascript-application <dir> --json`: the engine's
            // own CLI, run with the same pinned install and node the agent's MCP server uses.
            if (!pack.engine) { console.error(`${pack.label} has no engine CLI.`); return 1; }
            const cliArgs = [...args.slice(2), ...passthrough];
            if (!cliArgs.length) { console.error(`usage: enigma agent cli ${id} -- <${pack.engine.bin} arguments>`); return 1; }
            if (!packs.ensurePackInstalled(id)) { console.error(`Could not fetch ${pack.label}. Check your network and npm.`); return 1; }
            const engineError = packs.ensurePackEngine(id, onEngineInstall);
            if (engineError) { console.error(`Could not install the ${pack.label} engine: ${engineError}`); return 1; }
            return packs.runPackEngine(id, tool, cliArgs);
        }
        case "use": {
            // `enigma agent use <id> <account>` pins the seeding account; `-`/`none` clears.
            if (!value) {
                const cur = packs.getPackAccount(id, tool);
                console.log(cur ? `${pack.label} (${tool}) seeds with account '${cur}'.` : `${pack.label} (${tool}) follows the active profile/account. Set one: enigma agent use ${id} <account>.`);
                return 0;
            }
            const clear = value === "-" || value === "none";
            try { packs.setPackDefaultAccount(id, tool, clear ? null : value); }
            catch (e) { console.error((e as Error).message); return 1; }
            console.log(clear ? `${pack.label} (${tool}) now follows the active profile/account.` : `${pack.label} (${tool}) will seed with account '${value}'.`);
            return 0;
        }
        case "run":
            return packs.launchPack(id, tool, passthrough, value);
        default:
            console.error(`Unknown subcommand '${sub}'. Use: enigma agent <list|install|remove|update|setup|cli|use|run> <id>.`);
            return 1;
    }
}

/**
 * `enigma agent setup <id>` for an agent with an engine (Vega): install the pinned engine,
 * register its MCP server in the context, then run the engine's own `setup` there - it discovers
 * providers (Ghidra, Hopper, IDA) and writes their paths into the server entry, asking before it
 * changes anything - and its `doctor`. The entry is re-registered afterwards so it keeps
 * enigma's pinned launcher while carrying whatever settings setup added. Arguments after `--`
 * go to the engine's setup (e.g. `-- --install-hopper`).
 */
function setupAgentEngine(id: string, tool: string, passthrough: string[]): number {
    const pack = packs.getPack(id)!;
    if (!pack.engine!.clients[tool]) { console.error(`${pack.label} setup does not support ${tool}.`); return 1; }
    if (!packs.ensurePackInstalled(id)) { console.error(`Could not fetch ${pack.label}. Check your network and npm.`); return 1; }
    packs.enablePack(id);
    const engineError = packs.ensurePackEngine(id, (spec) => process.stdout.write(`Installing the ${pack.label} engine (${spec.package}@${spec.version})...\n`));
    if (engineError) { console.error(`Could not install the ${pack.label} engine: ${engineError}`); return 1; }
    if (!packs.deployPack(id, tool)) { console.error(`${pack.label} assets are missing.`); return 1; }
    const setupCode = packs.runPackEngine(id, tool, ["setup", ...passthrough]);
    packs.setupPackMcp(id, tool);
    console.log(`\n${pack.label} health check:`);
    const doctorCode = packs.runPackEngine(id, tool, ["doctor"]);
    return setupCode || doctorCode;
}
/**
 * `enigma recall [status|sync|search|list|show|context|clear]`: the local session-memory
 * store built from coding-agent transcripts. `sync` reads transcripts into the store; the
 * other subcommands query it. Reading transcripts is the consent action, so `sync` reports
 * what it scanned and where data lives.
 */
async function runRecallCli(args: string[]): Promise<number> {
    const recall = await import("./recall");
    if (!recall.recallAvailable()) {
        console.error("recall needs the enigma binary (bun:sqlite is unavailable under Node).");
        return 1;
    }
    const useColor = !("NO_COLOR" in process.env) && (process.stdout.isTTY || "FORCE_COLOR" in process.env);
    const sgr = (code: string, s: string): string => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
    const bold = (s: string): string => sgr("1", s), dim = (s: string): string => sgr("2", s), cyan = (s: string): string => sgr("36", s);
    const [sub, ...rest] = args;

    if (!sub || sub === "status") {
        const st = recall.recallStatus();
        const s = st.stats!;
        console.log(`\n  ${bold("recall")}  ${dim("local session memory")}`);
        console.log(`  observations ${cyan(String(s.observations))}   sessions ${cyan(String(s.sessions))}   projects ${cyan(String(s.projects))}   ${dim(`${Math.round(s.dbBytes / 1024)} KB`)}`);
        if (st.lastSync) console.log(`  last sync ${dim(new Date(st.lastSync).toLocaleString())}`);
        const types = Object.entries(s.byType).map(([t, n]) => `${t} ${n}`).join("   ");
        if (types) console.log(`  ${dim(types)}`);
        if (!s.observations) console.log(`\n  ${dim("Empty. Build it with:")} ${cyan("enigma recall sync")}`);
        console.log("");
        return 0;
    }
    if (sub === "sync") {
        console.log(dim("  Reading local session transcripts..."));
        const r = recall.syncRecall();
        console.log(`  scanned ${cyan(String(r.scanned))}   changed ${cyan(String(r.changed))}   +${cyan(String(r.observations))} observations from ${cyan(String(r.sessions))} sessions`);
        console.log(dim("  Stored locally; never leaves this machine."));
        const en = await recall.enrichRecall({ force: true });
        if (en.enabled && en.hasLogin) console.log(`  enriched ${cyan(String(en.observations))} observations in ${cyan(String(en.sessions))} sessions (LLM)`);
        else if (en.enabled) console.log(dim("  LLM enrichment is on but no local Claude login was found; kept deterministic."));
        return 0;
    }
    if (sub === "enrich") {
        const en = await recall.enrichRecall({ force: true, maxSessions: Number(rest[0]) || 8 });
        if (!en.enabled) { console.log(dim("  LLM enrichment is off. Turn it on: enigma config recall-llm on")); return 0; }
        if (!en.hasLogin) { console.error("  No local Claude login found (log in with `enigma claude` or Claude Code)."); return 1; }
        console.log(`  Enriched ${cyan(String(en.observations))} observations across ${cyan(String(en.sessions))} sessions.`);
        return 0;
    }
    if (sub === "search") {
        const query = rest.join(" ").trim();
        if (!query) { console.error("Usage: enigma recall search <query>"); return 1; }
        const hits = recall.searchRecall(query, { limit: 20 });
        if (!hits.length) { console.log(dim("  No matches.")); return 0; }
        for (const o of hits) {
            const files = o.filesModified.length ? dim(`  (${o.filesModified.slice(0, 3).join(", ")})`) : "";
            console.log(`  ${dim(`#${o.id}`)} ${cyan(o.type.padEnd(9))} ${o.title}${files}`);
        }
        return 0;
    }
    if (sub === "list") {
        const project = rest[0];
        const hits = recall.recentObservations({ project, limit: 25 });
        if (!hits.length) { console.log(dim("  Nothing recorded yet.")); return 0; }
        for (const o of hits) console.log(`  ${dim(`#${o.id}`)} ${dim(new Date(o.createdAt).toISOString().slice(0, 10))} ${cyan(o.type.padEnd(9))} ${o.title}  ${dim(o.project)}`);
        return 0;
    }
    if (sub === "show") {
        const ids = rest.map(Number).filter((n) => Number.isInteger(n) && n > 0);
        if (!ids.length) { console.error("Usage: enigma recall show <id> [id...]"); return 1; }
        for (const o of recall.getObservations(ids)) {
            console.log(`\n  ${bold(`#${o.id}`)} ${cyan(o.type)}  ${o.title}`);
            if (o.subtitle) console.log(`  ${dim(o.subtitle)}`);
            if (o.narrative) console.log(`  ${o.narrative}`);
            if (o.facts.length) console.log(`  ${dim(`facts: ${o.facts.join("; ")}`)}`);
            if (o.filesModified.length) console.log(`  ${dim(`modified: ${o.filesModified.join(", ")}`)}`);
            console.log(`  ${dim(`${o.project} - ${new Date(o.createdAt).toLocaleString()}`)}`);
        }
        console.log("");
        return 0;
    }
    if (sub === "context") {
        const text = recall.recallContext({ project: rest[0], limit: 20 });
        console.log(text || dim("  No memory for this project yet."));
        return 0;
    }
    if (sub === "timeline") {
        const id = Number(rest[0]);
        if (!Number.isInteger(id) || id <= 0) { console.error("Usage: enigma recall timeline <id>"); return 1; }
        const rows = recall.recallTimeline({ id });
        if (!rows.length) { console.log(dim("  No timeline for that observation.")); return 0; }
        for (const o of rows) {
            const marker = o.id === id ? cyan(">") : " ";
            console.log(`  ${marker} ${dim(`#${o.id}`)} ${dim(new Date(o.createdAt).toISOString().slice(0, 16).replace("T", " "))} ${o.type.padEnd(9)} ${o.title}`);
        }
        return 0;
    }
    if (sub === "sessions") {
        const sessions = recall.recallSessions({ project: rest[0], limit: 30 });
        if (!sessions.length) { console.log(dim("  No sessions recorded yet.")); return 0; }
        for (const s of sessions) console.log(`  ${dim(new Date(s.endedAt).toISOString().slice(0, 10))} ${cyan(String(s.observations).padStart(3))} obs  ${s.title || dim("(session)")}  ${dim(s.project)}`);
        return 0;
    }
    if (sub === "prune") {
        const opts = rest[0] === "days" ? { maxAgeDays: Number(rest[1]) } : { maxRows: Number(rest[0]) };
        const target = "maxAgeDays" in opts ? opts.maxAgeDays : opts.maxRows;
        if (!Number.isFinite(target) || (target ?? 0) <= 0) { console.error("Usage: enigma recall prune <maxRows> | enigma recall prune days <n>"); return 1; }
        const deleted = recall.pruneRecall(opts);
        console.log(`  Pruned ${cyan(String(deleted))} observation${deleted === 1 ? "" : "s"}.`);
        return 0;
    }
    if (sub === "clear") {
        recall.resetRecall();
        console.log("  Recall store cleared.");
        return 0;
    }
    console.error(`Unknown subcommand '${sub}'. Use: enigma recall <status | sync | search <q> | list | show <id> | timeline <id> | sessions | context | enrich | prune <n> | clear>`);
    return 1;
}

/**
 * `enigma codegraph <status|index [path]|projects|arch [project]|search <name>>`: the native
 * code graph. `on`/`off` toggle the setting (and (de)register the enigma MCP server that exposes the
 * tools); `index` builds the graph for a project; `projects`/`arch`/`search` read it. No external tool.
 */
async function runCodeGraphCli(args: string[]): Promise<number> {
    const cg = await import("./codegraph");
    const [sub, ...rest] = args;
    if (!sub || sub === "status") {
        const st = cg.codeGraphStatus();
        console.log("\n  codebase memory (code graph)  -  native, no external dependency");
        console.log(`  tools ${st.enabled ? "on" : "off"}   indexed projects ${st.projects}`);
        if (!st.enabled) console.log("  Enable: enigma config code-graph on        (-l for this project only)");
        else console.log("  Index this project: enigma codegraph index");
        console.log("");
        return 0;
    }
    // Every other setting in this CLI is changed through `enigma config <key> <value>`, and the
    // code graph used to be the one exception. Two spellings for one action is confusing on its
    // own, and this one also hardcoded the global scope, so `codegraph on -l` silently wrote the
    // global config while looking like it had honoured the flag. Removed rather than repaired:
    // one way to change a setting is the point.
    if (sub === "on" || sub === "off" || sub === "enable" || sub === "disable") {
        const value = sub === "on" || sub === "enable" ? "on" : "off";
        console.error(`  'enigma codegraph ${sub}' is gone - settings all go through one command:\n`);
        console.error(`    enigma config code-graph ${value}        everywhere`);
        console.error(`    enigma config code-graph ${value} -l     this project only\n`);
        return 2;
    }
    if (sub === "index") {
        const entry = cg.indexProject(rest[0]);
        console.log(`  Indexed ${entry.name}: ${entry.files} files, ${entry.symbols} symbols.`);
        // A capped scan is stated at the moment it happens, so nothing built on the graph later
        // has to read as exhaustive over a tree it never fully saw.
        if (entry.truncated) console.log("  INCOMPLETE: the scan hit a limit (too many files, or files too large), so some files are not in the graph.");
        return 0;
    }
    if (sub === "projects") {
        const ps = cg.listProjects();
        if (!ps.length) { console.log("  No projects indexed yet. Run: enigma codegraph index"); return 0; }
        for (const p of ps) console.log(`  ${p.name}  ${p.files} files, ${p.symbols} symbols${p.truncated ? " (incomplete scan)" : ""}  ${p.root}`);
        return 0;
    }
    if (sub === "arch" || sub === "architecture") {
        const a = cg.codeGraphArchitecture(rest[0]);
        if (!a) { console.error("  No project indexed yet. Run: enigma codegraph index"); return 1; }
        console.log(JSON.stringify(a, null, 2));
        return 0;
    }
    if (sub === "search") {
        const name = rest.join(" ").trim();
        if (!name) { console.error("Usage: enigma codegraph search <name>"); return 1; }
        const hits = cg.searchGraph(undefined, { name, limit: 40 });
        if (!hits.length) { console.log("  No matches (is the project indexed? run: enigma codegraph index)"); return 0; }
        for (const h of hits) console.log(`  ${h.kind.padEnd(10)} ${h.name}  ${h.file}:${h.line}`);
        return 0;
    }
    if (RETRIEVAL_SUBCOMMANDS.has(sub)) return runCodeGraphQuery(sub, rest);
    console.error(`Unknown subcommand '${sub}'. Use: enigma codegraph <status | index [path] | projects | arch [project] | search <name> | ask <query> | callers <symbol> | callees <symbol> | skeleton <file> | map | report | grep <regex> | graph [focus] | check>`);
    return 1;
}

/** The subcommands that read the graph to answer a question, rather than manage it. */
const RETRIEVAL_SUBCOMMANDS = new Set(["ask", "callers", "callees", "skeleton", "map", "report", "grep", "graph", "check"]);

/** Flags shared by the retrieval subcommands, pulled out of the positional arguments. */
interface QueryFlags {
    positionals: string[];
    project?: string;
    in?: string;
    limit?: number;
    depth?: number;
    maxHits?: number;
    maxDirs?: number;
    direction?: "in" | "out";
    scope?: "symbols" | "files";
    dot: boolean;
    source: boolean;
    refresh: boolean;
    ignoreCase: boolean;
    fixed: boolean;
    json: boolean;
}

/**
 * A malformed flag is a usage error here, exactly as it is in the shared parser above, and for the
 * same reason: a `--in` that resolved to nothing would widen the search to the whole repo, a
 * `--limit abc` would silently revert to the default, and a mistyped `--sources` appended to the
 * text of an ask would become part of the question - each of them answering something other than
 * what was asked and then reporting success. Everything after a literal `--` is positional, so a
 * pattern that starts with a dash still has a way through.
 */
function parseQueryFlags(args: string[]): QueryFlags {
    const flags: QueryFlags = { positionals: [], dot: false, source: false, refresh: true, ignoreCase: false, fixed: false, json: false };
    const fail: (message: string) => never = (message) => { console.error(message); process.exit(2); };
    let i = 0;
    const value = (flag: string): string => {
        const raw = args[++i];
        if (raw === undefined) fail(`Missing value for ${flag}`);
        return raw;
    };
    const num = (flag: string): number => {
        const raw = value(flag);
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) fail(`Invalid value for ${flag}: '${raw}' (expected a positive number)`);
        return Math.floor(n);
    };
    for (; i < args.length; i++) {
        const a = args[i];
        switch (a) {
            case "--": flags.positionals.push(...args.slice(i + 1)); return flags;
            case "--project": flags.project = value(a); break;
            case "--in": flags.in = value(a); break;
            case "--limit": flags.limit = num(a); break;
            case "--depth": case "-d": flags.depth = num(a); break;
            case "--max-hits": flags.maxHits = num(a); break;
            case "--max-dirs": flags.maxDirs = num(a); break;
            case "--direction": {
                const raw = value(a);
                if (raw !== "in" && raw !== "out") fail(`Invalid value for --direction: '${raw}' (expected 'in' or 'out')`);
                flags.direction = raw;
                break;
            }
            case "--scope": {
                const raw = value(a);
                if (raw !== "symbols" && raw !== "files") fail(`Invalid value for --scope: '${raw}' (expected 'symbols' or 'files')`);
                flags.scope = raw;
                break;
            }
            case "--dot": flags.dot = true; break;
            case "--source": flags.source = true; break;
            case "--no-refresh": flags.refresh = false; break;
            case "--ignore-case": case "-i": flags.ignoreCase = true; break;
            case "--fixed": flags.fixed = true; break;
            case "--json": flags.json = true; break;
            default:
                if (a.length > 1 && a.startsWith("-")) fail(`Unknown flag '${a}' for enigma codegraph (pass it after -- to search for it literally).`);
                flags.positionals.push(a);
        }
    }
    return flags;
}

/**
 * `enigma codegraph <ask|callers|callees|skeleton|map|report|grep|graph|check>`: the retrieval half of the code
 * graph. Every one of them refreshes the graph first when the tree moved, so the answer describes
 * the code as it is now, and indexes the current directory when nothing covers it yet.
 */
async function runCodeGraphQuery(sub: string, args: string[]): Promise<number> {
    const q = await import("./codegraph-query");
    const fmt = await import("./codegraph-format");
    const { ensureProjectForCwd } = await import("./codegraph");
    const f = parseQueryFlags(args);
    // Resolved on demand, never up front: indexing the working directory is the fallback for a
    // query that did not name a project, and `check <project>` names one - paying for a full index
    // of a repository nobody asked about, to then answer about a different one, is the cost the
    // positional exists to avoid.
    let cached: string | undefined;
    const project = (): string => (cached ??= f.project ?? ensureProjectForCwd());
    const base = (): { project: string; refresh: boolean; in?: string; } => ({ project: project(), refresh: f.refresh, in: f.in });
    const emit = (data: unknown, text: string): number => {
        console.log(f.json ? JSON.stringify(data, null, 2) : text);
        return 0;
    };
    const missing = (usage: string): number => { console.error(`Usage: enigma codegraph ${usage}`); return 1; };

    switch (sub) {
        case "ask": {
            const query = f.positionals.join(" ").trim();
            if (!query) return missing("ask \"<question>\" [--source] [--limit N] [--in <path>]");
            const r = q.codeGraphAsk(query, { ...base(), limit: f.limit, source: f.source });
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            return emit(r, fmt.formatAsk(r));
        }
        case "callers": case "callees": {
            const symbol = f.positionals[0];
            if (!symbol) return missing(`${sub} <symbol> [--depth N] [--in <path>]`);
            const direction = f.direction ?? (sub === "callees" ? "out" : "in");
            const r = q.codeGraphTrace(symbol, { ...base(), direction, depth: f.depth });
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            return emit(r, fmt.formatTrace(r));
        }
        case "skeleton": {
            const file = f.positionals[0];
            if (!file) return missing("skeleton <file>");
            const r = q.codeGraphSkeleton(file, base());
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            return emit(r, fmt.formatSkeleton(r));
        }
        case "map": {
            const r = q.codeGraphMap({ ...base(), maxDirs: f.maxDirs });
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            return emit(r, fmt.formatMap(r));
        }
        case "report": {
            const rep = await import("./codegraph-report");
            const r = rep.codeGraphReport({ project: project(), refresh: f.refresh });
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            return emit(r, rep.formatReport(r));
        }
        case "graph": {
            const sub = await import("./codegraph-subgraph");
            const r = sub.codeGraphSubgraph({
                ...base(),
                focus: f.positionals.join(" ").trim() || undefined,
                depth: f.depth, limit: f.limit, scope: f.scope,
            });
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            // --dot writes the graph itself, so it bypasses the text renderer entirely: piping it
            // into `dot` is the point, and a human-readable header would corrupt the file.
            if (f.dot) { console.log(sub.subgraphToDot(r)); return 0; }
            return emit(r, fmt.formatSubgraph(r));
        }
        case "grep": {
            const pattern = f.positionals.join(" ").trim();
            if (!pattern) return missing("grep \"<regex>\" [-i] [--fixed] [--in <path>]");
            let r: ReturnType<typeof q.codeGraphGrep>;
            // A pattern that does not compile is a usage error, not a crash: without this the
            // SyntaxError escapes run() and prints a stack trace instead of what to fix.
            try { r = q.codeGraphGrep(pattern, { ...base(), ignoreCase: f.ignoreCase, fixed: f.fixed, maxHits: f.maxHits }); }
            catch (e) { console.error(`  ${(e as Error).message}`); return 1; }
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            return emit(r, fmt.formatGrep(r));
        }
        default: {
            // `check <project>` reads as naming one, so it names one: taking the working directory
            // anyway answered about a different repository than the one asked about, silently. An
            // explicit `--project` still wins, as it does in every other subcommand here.
            const r = q.codeGraphCheck(f.project ?? f.positionals[0] ?? project());
            if (!r) { console.error(`  ${q.NOT_INDEXED}`); return 1; }
            emit(r, fmt.formatFreshness(r));
            // `check` is the drift report, so it never repairs what it finds - a non-zero exit is
            // what lets it gate a pipeline.
            return r.stale === 0 ? 0 : 1;
        }
    }
}

/**
 * `enigma add [name...]`: pull headless primitives and utilities into the project,
 * either as a dependency or copied in as editable source.
 *
 * The catalogue is read from the package installed in the project, so an agent is
 * shown the API the project actually compiles against rather than a frozen copy.
 */
/** Where the catalogue this run is showing actually came from, for an error worth reading. */
function item2Source(projectDir: string): string {
    return existsSync(join(projectDir, "node_modules", "@enigmax", "primitives", "registry.json"))
        ? "the @enigmax/primitives installed in this project"
        : "this CLI's bundled copy, because @enigmax/primitives is not installed here";
}

async function runAddCli(opts: CliOptions, interactive: boolean): Promise<number> {
    const components = await import("./components");
    const projectDir = opts.cwd ? resolve(opts.cwd) : process.cwd();

    const useColor = !("NO_COLOR" in process.env) && (process.stdout.isTTY || "FORCE_COLOR" in process.env);
    const sgr = (code: string, s: string): string => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
    const bold = (s: string): string => sgr("1", s), dim = (s: string): string => sgr("2", s);
    const cyan = (s: string): string => sgr("36", s), green = (s: string): string => sgr("32", s);
    const red = (s: string): string => sgr("31", s), amber = (s: string): string => sgr("38;5;172", s);
    const pad = (s: string, w: number): string => s + " ".repeat(Math.max(0, w - s.length));
    // --silent keeps failures, which is the half worth reading in a script.
    const say = (line: string): void => { if (!opts.silent) console.log(line); };

    const catalogue = components.listComponents(projectDir);
    if (!catalogue.length) {
        console.error(`\n  ${red("No component registry found.")}`);
        console.error(`  ${dim(`Install one: npm install ${components.REGISTRY_PACKAGES.join(" ")}`)}\n`);
        return 1;
    }

    const target = (opts.target ?? components.detectTarget(projectDir)) as ComponentTarget;
    // Tailwind is the default styling layer where the project has it; a utility class in
    // a project without Tailwind styles nothing, which is worse than plain CSS.
    const style = (opts.style ?? components.detectStyle(projectDir)) as ComponentStyle;
    const manager = components.detectPackageManager(projectDir);
    const names = opts.all ? catalogue.map((item) => item.name) : opts.positionals;

    if (opts.list || !names.length) {
        // With --list the positionals are a filter, not a shopping list - the job shadcn
        // gives its own `search` command.
        const query = opts.list ? opts.positionals.join(" ").trim().toLowerCase() : "";
        const matches = (item: { name: string; title: string; description: string; }): boolean =>
            !query || `${item.name} ${item.title} ${item.description}`.toLowerCase().includes(query);

        console.log(`\n  ${amber(bold("components"))}${dim(`  target ${target}${query ? `  matching "${query}"` : ""}`)}`);
        const width = Math.max(...catalogue.map((item) => item.name.length)) + 3;
        let shown = 0;
        for (const pkg of components.REGISTRY_PACKAGES) {
            const items = catalogue.filter((item) => item.pkg === pkg && matches(item));
            if (!items.length) continue;
            shown += items.length;
            console.log(`\n  ${bold(pkg)}${items[0].root ? "" : dim("  (not installed)")}`);
            for (const item of items) {
                const supported = item.targets.includes(target);
                const label = supported ? cyan(pad(item.name, width)) : dim(pad(item.name, width));
                console.log(`    ${label}${item.title}`);
                console.log(`    ${pad("", width)}${dim(item.description)}`);
            }
        }
        if (query && !shown) console.log(`\n  ${dim("Nothing matches that. `enigma add` on its own lists everything.")}`);
        console.log(`\n  ${dim("enigma add <name>            add as a dependency - the way to use these")}`);
        console.log(`  ${dim("enigma add <name> --copy     vendor the source instead: no more updates")}`);
        console.log(`  ${dim("enigma add <name> --copy -o  and replace what is already there")}`);
        console.log(`  ${dim("enigma add --all             everything in the catalogue")}`);
        console.log(`  ${dim("enigma add --list <query>    search the catalogue")}\n`);
        return 0;
    }

    const destination = opts.dest ? resolve(projectDir, opts.dest) : components.defaultDestination(projectDir);
    let failures = 0;
    console.log(`\n  ${amber(bold("add"))}${dim(`  target ${target}`)}`);

    for (const name of names) {
        const item = components.findComponent(name, projectDir);
        if (!item) {
            const near = components.suggestComponents(name, projectDir);
            console.error(`    ${red("x")} ${name} ${dim(near.length ? `- not in the catalogue. Did you mean ${near.join(", ")}?` : "- not in the catalogue")}`);
            // The catalogue is READ from the installed package (or this CLI's bundled copy),
            // so a component that exists but is missing here means one of the two is behind -
            // which is worth saying, because the name is not the problem in that case.
            console.error(`      ${dim(`The catalogue comes from ${item2Source(projectDir)}. A newer component needs a newer one: enigma update, or ${components.installCommand(manager, ["@enigmax/primitives@latest"])}.`)}`);
            failures++;
            continue;
        }
        if (!item.targets.includes(target)) {
            console.error(`    ${red("x")} ${item.name} ${dim(`- no ${target} adapter yet (has: ${item.targets.join(", ")})`)}`);
            failures++;
            continue;
        }
        if (opts.dryRun) {
            const files = item.files
                .filter((file) => file.targets.includes(target) && (!file.style || file.style === style))
                .map((file) => file.dest);
            const packages = [item.pkg, ...(opts.noDeps ? [] : Object.keys(item.dependencies ?? {}))].join(" + ");
            say(`    ${dim("would add")} ${cyan(item.name)} ${dim(opts.copy ? `-> ${destination} (${files.join(", ")})` : `-> ${packages}`)}`);
            if (opts.copy && item.dependencies && !opts.noDeps) say(`      ${dim(`and install ${Object.keys(item.dependencies).join(", ")}`)}`);
            continue;
        }

        const result = opts.copy
            ? components.addAsCopy(item, projectDir, target, destination, { style, withDependencies: !opts.noDeps, overwrite: opts.overwrite })
            : components.addAsDependency(item, projectDir, opts.yes, !opts.noDeps);

        if (!result.ok) {
            console.error(`    ${red("x")} ${item.name} ${dim(`- ${result.message}`)}`);
            failures++;
            continue;
        }
        say(`    ${green("+")} ${cyan(item.name)} ${dim(result.message)}`);
        // Naming them: "left 3 files alone" is only actionable if you know which three.
        for (const file of result.skipped) say(`      ${dim(`kept ${relative(projectDir, file)}`)}`);
        say(`      ${dim(components.usageSnippet(item, target, opts.copy ? destination : null))}`);
        if (!item.styles) say(`      ${dim("unstyled: style it through its data-* hooks")}`);
        // An item can carry an asset set as well as code - the flags primitive reads images,
        // and where those come from is a decision the install is the right moment to take.
        if (item.assets === "flags") await setupFlagAssets(opts, projectDir, interactive, say, dim);
    }

    say("");
    return failures ? 1 : 0;
}

/**
 * The asset half of `enigma add flags`: where the flag images come from.
 *
 * The primitive already works with nothing here - it points at jsDelivr - so this only ever
 * runs for the project that wants the files locally: an offline or air-gapped install, a CSP
 * with no third-party `img-src`, or a build that must not break the day a CDN does. It asks
 * once, downloads what was chosen, and prints the single line that moves the whole app onto
 * those files.
 */
async function setupFlagAssets(opts: CliOptions, projectDir: string, interactive: boolean, say: (line: string) => void, dim: (s: string) => string): Promise<void> {
    const flags = await import("./flag-assets");

    let mode = (opts.flags ?? "").trim().toLowerCase();
    if (!mode && interactive) {
        const answer = await p.select({
            message: "Where should the flag images come from?",
            options: [
                { value: "cdn", label: "Served by enigma", hint: "nothing to download, nothing to serve" },
                { value: "local", label: "Download into the project", hint: "no third-party request at runtime" }
            ],
            initialValue: "cdn"
        });
        // A cancelled prompt is not a choice for the other option: leave the default in place.
        mode = p.isCancel(answer) ? "cdn" : String(answer);
    }
    if (!mode) mode = "cdn";

    if (mode !== "local") {
        say(`      ${dim("flags: served by enigma over a CDN. --flags local downloads them into the project instead.")}`);
        return;
    }

    // Everything below defaults to "all of it": a set that is missing the one country the
    // page needed is the failure mode, and the whole tree is a few megabytes of SVG.
    let shapes = (opts.flagShapes ?? "").trim().toLowerCase();
    if (!shapes && interactive) {
        const answer = await p.multiselect({
            message: "Which sets?",
            options: [
                { value: "rect", label: "Rectangular 4:3", hint: "the usual one" },
                { value: "square", label: "Square 1:1" },
                { value: "circle", label: "Circular", hint: "for a chip or an avatar row" }
            ],
            initialValues: ["rect", "square", "circle"],
            required: false
        });
        shapes = p.isCancel(answer) || !Array.isArray(answer) || !answer.length ? "all" : answer.join(",");
    }
    const wantedShapes = (!shapes || shapes === "all" ? flags.FLAG_SHAPES : shapes.split(",").map((part) => part.trim()))
        .filter((shape): shape is import("./flag-assets").FlagShape => (flags.FLAG_SHAPES as string[]).includes(shape));
    if (!wantedShapes.length) {
        console.error(`      ${dim(`No such flag set: ${shapes}. Use rect, square, circle or all.`)}`);
        return;
    }

    let countries = (opts.flagCountries ?? "").trim().toLowerCase();
    if (!countries && interactive) {
        const answer = await p.text({
            message: "Which countries? (ISO codes, comma separated)",
            placeholder: "all",
            defaultValue: "all"
        });
        countries = p.isCancel(answer) ? "all" : String(answer || "all").trim().toLowerCase();
    }
    const codes = !countries || countries === "all"
        ? "all" as const
        : countries.split(",").map((part) => part.trim()).filter(Boolean);

    const formats = (opts.flagFormats ?? "svg").split(",").map((part) => part.trim().toLowerCase())
        .filter((format): format is import("./flag-assets").FlagFormat => (flags.FLAG_FORMATS as string[]).includes(format));
    if (!formats.length) {
        console.error(`      ${dim(`No such flag format: ${opts.flagFormats}. Use svg, png or webp.`)}`);
        return;
    }

    // The public directory the project already has, so the URL the primitive builds resolves.
    const publicDir = ["public", "static", "assets"].find((dir) => existsSync(join(projectDir, dir))) ?? "public";
    const outDir = opts.flagsOut ? resolve(projectDir, opts.flagsOut) : join(projectDir, publicDir, "flags");

    const spinner = interactive ? p.spinner() : null;
    spinner?.start("Downloading flags");
    let result: import("./flag-assets").FlagDownloadResult;
    try {
        result = await flags.downloadFlags(
            { shapes: wantedShapes, codes, formats, outDir, projectDir, overwrite: opts.overwrite },
            (done, total) => spinner?.message(`Downloading flags ${done}/${total}`)
        );
    } catch (error) {
        spinner?.stop("Download failed");
        console.error(`      ${dim(`flags: ${(error as Error).message}`)}`);
        return;
    }
    spinner?.stop(`Downloaded ${result.written.length} file(s)`);

    say(`      ${dim(`flags: ${result.written.length} file(s) in ${relative(projectDir, outDir) || outDir}${result.skipped ? `, ${result.skipped} already there` : ""}`)}`);
    if (result.unknown.length) console.error(`      ${dim(`no such flag: ${result.unknown.join(", ")}`)}`);
    if (result.failed.length) console.error(`      ${dim(`failed: ${result.failed.slice(0, 5).join(", ")}${result.failed.length > 5 ? ` and ${result.failed.length - 5} more` : ""}`)}`);
    if (result.missingRaster.length) {
        console.error(`      ${dim(`${result.missingRaster.join(" and ")} needs sharp in this project; SVG was written instead. Install sharp and re-run.`)}`);
    }

    // The base path is a URL, not a file path: whatever the public directory is called, it
    // is served from the site root.
    const basePath = `/${(relative(join(projectDir, publicDir), outDir) || "flags").split(sep).join("/")}`;
    say(`      ${dim(`configureFlags({ source: "local", basePath: "${basePath}" }) once at startup`)}`);
}

/**
 * `enigma autoskills [path]`: detect the project's tech stack and install the matching
 * agent skills (separate from enigma's own policy skills). `--dry-run` only reports.
 */
async function runAutoskillsCli(opts: CliOptions, interactive: boolean): Promise<number> {
    const { detectTechnologies, collectSkills, detectAgents } = await import("./autoskills");
    const projectDir = resolve(opts.positionals[0] ?? process.cwd());

    // ANSI styling (NO_COLOR-aware; ASCII only, no emojis per the engineering policy).
    const useColor = !("NO_COLOR" in process.env) && (process.stdout.isTTY || "FORCE_COLOR" in process.env);
    const sgr = (code: string, s: string): string => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
    const bold = (s: string): string => sgr("1", s), dim = (s: string): string => sgr("2", s);
    const cyan = (s: string): string => sgr("36", s), green = (s: string): string => sgr("32", s);
    const red = (s: string): string => sgr("31", s), amber = (s: string): string => sgr("38;5;172", s);
    const pad = (s: string, w: number): string => s + " ".repeat(Math.max(0, w - s.length));

    const result = detectTechnologies(projectDir);
    console.log(`\n  ${amber(bold("autoskills"))}${dim(`  ${projectDir}`)}`);

    if (result.detected.length === 0 && !result.isFrontend) {
        console.log(`\n  ${dim("No supported technologies detected. Run this inside a project directory.")}\n`);
        return 0;
    }

    // Detected technologies in 3 columns; those with skills brighter than those without.
    const techs = [...result.detected].sort((a, b) => Number(b.skills.length > 0) - Number(a.skills.length > 0));
    console.log(`\n  ${bold("Detected technologies")}`);
    const colW = Math.max(0, ...techs.map((t) => t.name.length)) + 4;
    for (let i = 0; i < techs.length; i += 3) {
        const row = techs.slice(i, i + 3).map((t) => (t.skills.length > 0 ? cyan(pad(t.name, colW)) : dim(pad(t.name, colW)))).join("");
        console.log(`    ${row.trimEnd()}`);
    }
    if (result.isFrontend) console.log(`  ${dim("Web frontend - adds design, accessibility and SEO skills")}`);
    if (result.combos.length) {
        console.log(`\n  ${bold("Combos")}`);
        for (const combo of result.combos) console.log(`    ${cyan(combo.name)}`);
    }

    const skills = collectSkills(result);
    if (skills.length === 0) { console.log(`\n  ${dim("No skills available for this stack yet.")}\n`); return 0; }

    console.log(`\n  ${bold("Skills to install")}${dim(` (${skills.length})`)}`);
    const refW = Math.max(...skills.map((s) => s.skill.length));
    skills.forEach((s, i) => {
        const parts = s.skill.split("/");
        const ref = parts.length === 3 ? dim(`${parts.slice(0, 2).join("/")}/`) + cyan(parts[2]) : cyan(s.skill);
        const gap = " ".repeat(refW - s.skill.length + 2);
        console.log(`    ${dim(`${String(i + 1).padStart(2)}.`)} ${ref}${gap}${dim(s.sources.join(", "))}`);
    });

    if (opts.dryRun) { console.log(`\n  ${dim("--dry-run: nothing was installed.")}\n`); return 0; }

    const agents = opts.agents.length ? opts.agents : detectAgents();
    console.log(`\n  ${dim(`Installing into: ${agents.join(", ")}`)}`);
    const { installStackSkills } = await import("./autoskills-install");
    const res = await installStackSkills(skills, projectDir, agents, { yes: opts.yes, interactive });
    const tail = res.failed ? red(`${res.failed} failed`) : dim("0 failed");
    console.log(`\n  ${green(`${res.installed} installed`)}${dim(`, ${res.skipped} skipped, `)}${tail}\n`);
    if (res.errors.length) for (const e of res.errors) console.error(`  ${red("!")} ${dim(e)}`);
    return res.failed > 0 ? 1 : 0;
}

/**
 * `enigma account <subcommand>` surface. Wraps the accounts data layer with
 * prompting/printing (the data layer stays UI-free). Returns a process exit code.
 */
/** A reusable Claude login (an account dir or an agent context), for `account sessions`/`transfer`. */
interface ClaudeSessionSource { id: string; label: string; dir: string; email?: string; state: SessionState; usable: boolean; }

/**
 * Every Claude session that can seed another account without a re-login: each Claude account dir
 * plus every agent context holding a credentials file. Ordered healthiest-first (usable before
 * unusable, `ok` before `refreshable`) so an auto-picked transfer source is the best available.
 */
function claudeSessionSources(): ClaudeSessionSource[] {
    const rows: ClaudeSessionSource[] = acct.listAccounts("claude").map((a) => {
        const state = sessionState(a.dir);
        return { id: `account:${a.name}`, label: a.name, dir: a.dir, email: a.email ?? sessionEmail(a.dir), state, usable: isUsableSession(state) };
    });
    for (const s of packs.packSessionSources("claude")) {
        const state = sessionState(s.dir);
        rows.push({ id: `pack:${s.id}`, label: `agent ${s.label}`, dir: s.dir, email: sessionEmail(s.dir), state, usable: isUsableSession(state) });
    }
    const rank = (s: ClaudeSessionSource): number => (s.usable ? (s.state === "ok" ? 0 : 1) : 2);
    return rows.sort((a, b) => rank(a) - rank(b));
}

async function runAccountCli(opts: CliOptions, interactive: boolean): Promise<number> {
    const [sub, name] = opts.positionals;
    const tool = opts.tool;
    if (!acct.isToolName(tool)) { console.error(`Unknown tool '${tool}'. Known tools: ${acct.TOOL_NAMES.join(", ")}.`); return 1; }
    const spec = acct.getTool(tool);

    switch (sub) {
        case undefined:
        case "list":
        case "ls": {
            const accounts = acct.listAccounts(tool);
            console.log(`${spec.label} accounts:\n`);
            for (const a of accounts) {
                const marker = a.active ? "*" : " ";
                const identity = a.email ?? a.displayName ?? "(not logged in)";
                const meta = a.name === acct.DEFAULT_NAME ? "(existing config)" : a.lastUsed ? `last used ${a.lastUsed}` : "never used";
                console.log(` ${marker} ${a.name.padEnd(14)} ${identity.padEnd(30)} ${meta}`);
                console.log(`     ${a.dir}`);
                if (a.provider) {
                    const label = a.provider.preset && a.provider.preset !== "custom" ? a.provider.preset : a.provider.baseUrl;
                    console.log(`     provider: ${label}${a.provider.model ? ` (${a.provider.model})` : ""}`);
                }
            }
            console.log(`\nActive: ${acct.getActive(tool)}. Launch with: enigma ${tool} [account].`);
            return 0;
        }
        case "add": {
            if (!name) { console.error(`Usage: enigma account add <name> [--login] [--tool ${tool}]`); return 1; }
            try {
                const account = acct.addAccount(tool, name);
                seedAccount(tool, account.dir);
                console.log(`Account '${account.name}' ready at ${account.dir} (skills, memory and settings deployed).`);
                if (opts.login) return acct.loginTool(tool, account.name);
                console.log(`Log in with: enigma account login ${account.name}${tool === acct.DEFAULT_TOOL ? "" : ` --tool ${tool}`}.`);
                return 0;
            } catch (err) { console.error((err as Error).message); return 1; }
        }
        case "use":
        case "switch": {
            if (!name) { console.error("Usage: enigma account use <name>"); return 1; }
            try { acct.setActive(tool, name); console.log(`Active ${tool} account is now '${name}'.`); return 0; }
            catch (err) { console.error((err as Error).message); return 1; }
        }
        case "login": {
            if (!name) { console.error("Usage: enigma account login <name>"); return 1; }
            try { return await loginWithSync(tool, name); }
            catch (err) { console.error((err as Error).message); return 1; }
        }
        case "run": {
            if (!name) { console.error("Usage: enigma account run <name>"); return 1; }
            try { syncForLaunch(tool, name); return await acct.launchTool(tool, name, opts.passthrough); }
            catch (err) { console.error((err as Error).message); return 1; }
        }
        case "rename": {
            const to = opts.positionals[2];
            if (!name || !to) { console.error("Usage: enigma account rename <old> <new>"); return 1; }
            try { acct.renameAccount(tool, name, to); console.log(`Renamed ${tool} account '${name}' to '${to}'.`); return 0; }
            catch (err) { console.error((err as Error).message); return 1; }
        }
        case "remove":
        case "rm": {
            if (!name) { console.error("Usage: enigma account remove <name>"); return 1; }
            if (!opts.yes) {
                if (!interactive) { console.error(`Refusing to remove '${name}' without confirmation. Re-run with -y.`); return 1; }
                const ok = await p.confirm({ message: `Remove ${tool} account '${name}' and delete its config directory?` });
                if (p.isCancel(ok) || !ok) { console.log("Aborted."); return 0; }
            }
            try { acct.removeAccount(tool, name); console.log(`Removed ${tool} account '${name}'.`); return 0; }
            catch (err) { console.error((err as Error).message); return 1; }
        }
        case "provider": {
            const presets = acct.presetsForTool(tool);
            if (!presets.length && !acct.getTool(tool).providerEnv) { console.error(`${spec.label} does not support a provider override.`); return 1; }
            if (!name) {
                console.error("Usage: enigma account provider <name> [--preset <id> | --base <url> [--model <id>]] [--token <key>] [--clear]");
                if (presets.length) console.error(`Presets for ${tool}: ${presets.map((pr) => pr.id).join(", ")}.`);
                return 1;
            }
            try {
                // No mutating flag -> show the current override.
                if (!opts.preset && !opts.base && opts.token === null && !opts.clear && !opts.providerModel) {
                    const prov = acct.getAccountProvider(tool, name);
                    if (!prov) { console.log(`'${name}' uses ${spec.label}'s default backend (Anthropic).`); return 0; }
                    console.log(`'${name}' provider:`);
                    console.log(`  base   ${prov.baseUrl}`);
                    if (prov.model) console.log(`  model  ${prov.model}`);
                    if (prov.preset) console.log(`  preset ${prov.preset}`);
                    console.log(`  token  ${prov.hasToken ? "set (encrypted)" : "not set"}`);
                    return 0;
                }
                if (opts.clear) {
                    acct.setAccountProvider(tool, name, null);
                    console.log(`Cleared the provider override for '${name}' (back to ${spec.label}'s default).`);
                    return 0;
                }
                let input: acct.ProviderInput | null = null;
                if (opts.preset) {
                    input = acct.providerFromPreset(opts.preset, opts.token ?? undefined);
                    if (!input) { console.error(`Unknown preset '${opts.preset}'. Available: ${presets.map((pr) => pr.id).join(", ") || "(none)"}.`); return 1; }
                    if (opts.base) input.baseUrl = opts.base;
                    if (opts.providerModel) input.model = opts.providerModel;
                } else if (opts.base) {
                    input = { baseUrl: opts.base, model: opts.providerModel ?? undefined, preset: "custom", token: opts.token ?? undefined };
                } else {
                    // Only a token/model given: update an existing override in place.
                    const cur = acct.getAccountProvider(tool, name);
                    if (!cur) { console.error("Set a provider first with --preset <id> or --base <url>."); return 1; }
                    input = { baseUrl: cur.baseUrl, model: opts.providerModel ?? cur.model, env: cur.env, preset: cur.preset, token: opts.token ?? undefined };
                }
                acct.setAccountProvider(tool, name, input);
                const label = input.preset && input.preset !== "custom" ? input.preset : input.baseUrl;
                console.log(`'${name}' now uses ${label}${opts.token ? " (token set)" : ""}. Launch it with: enigma ${tool} ${name}.`);
                return 0;
            } catch (err) { console.error((err as Error).message); return 1; }
        }
        case "sessions": {
            if (tool !== "claude") { console.error("Session reuse is Claude-only."); return 1; }
            const rows = claudeSessionSources();
            console.log("Claude sessions (reusable logins):\n");
            for (const s of rows) {
                console.log(` ${s.usable ? "*" : " "} ${s.id.padEnd(22)} ${(s.email ?? "(no identity)").padEnd(30)} ${s.state}`);
                console.log(`     ${s.dir}`);
            }
            console.log("\nReuse one with: enigma account transfer <target> [source-id].");
            // A tree that was mirrored keeps listing the merged superset in /resume long after
            // sharing is turned off. Surface the leftovers here rather than leaving the undo to a
            // command nobody knows to look for - but on the cheap stat-only count, since proving
            // each copy redundant reads both files whole and this is a listing, not the prune.
            try {
                const { mirroredCopies } = await import("./session-share");
                const mirrored = mirroredCopies(tool);
                const count = mirrored === 1 ? "1 transcript here looks" : `${mirrored} transcripts here look`;
                if (mirrored) console.log(`\n${count} like copies of another account's - review them with: enigma account unshare --dry-run.`);
            } catch { /* prune unavailable: listing logins still worked */ }
            return 0;
        }
        case "transfer": {
            // Reuse a live login: copy a session (another account or an agent context) into a
            // signed-out account so it works again without /login. Claude-only.
            if (tool !== "claude") { console.error("Session transfer is Claude-only."); return 1; }
            if (!name) { console.error("Usage: enigma account transfer <target-account> [source-id]"); return 1; }
            let targetDir: string;
            try { targetDir = acct.resolveConfigDir(tool, name); } catch (err) { console.error((err as Error).message); return 1; }
            const sources = claudeSessionSources().filter((s) => s.dir !== targetDir);
            const explicit = opts.positionals[2];
            let src: ClaudeSessionSource | undefined;
            if (explicit) {
                src = sources.find((s) => s.id === explicit || s.id === `account:${explicit}` || s.id === `pack:${explicit}` || s.id === explicit.replace(/^agent:/, "pack:") || s.label === explicit);
                if (!src) { console.error(`Unknown session source '${explicit}'. List them with: enigma account sessions.`); return 1; }
                if (!src.usable) { console.error(`Source '${src.id}' has no usable session (${src.state}).`); return 1; }
            } else {
                src = sources.find((s) => s.usable);
                if (!src) { console.error("No other logged-in Claude session to reuse. Log in once (or run an agent), then retry."); return 1; }
            }
            const res = transferSession(src.dir, targetDir);
            if (!res.ok) { console.error(`Transfer failed: ${res.error}`); return 1; }
            console.log(`Moved the '${src.label}' session into '${name}' - signed in now (shared login, no re-login).`);
            console.log(`Launch it with: enigma ${tool} ${name}.`);
            return 0;
        }
        case "unshare": {
            // The undo for cross-account mirroring. Turning sharing off only stops new copies;
            // a tree already mirrored keeps listing every other account's conversations in
            // /resume, and a copy taken mid-session stays truncated once nothing refreshes it.
            // Both are leftover files, and only this removes them.
            if (tool !== "claude") { console.error("Session sharing is Claude-only."); return 1; }
            // Planned once and then applied: proving a copy redundant reads both files to the end,
            // so previewing and deleting off two separate scans pays that for the whole corpus
            // twice. The plan re-checks each file's stamps before unlinking it.
            const { applyUnshare, plannedUnshare } = await import("./session-share");
            const plan = plannedUnshare(tool);
            if (!plan.removed) { console.log("No mirrored transcripts: every conversation is held by one account already."); return 0; }
            const one = plan.removed === 1;
            const mb = plan.bytes / (1024 * 1024);
            const size = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(plan.bytes / 1024)} KB`;
            console.log(`${plan.removed} transcript${one ? "" : "s"} (${size}) ${one ? "is a copy" : "are copies"} another account still holds in full.`);
            if (opts.dryRun) { console.log("--dry-run: nothing was removed."); return 0; }
            if (!opts.yes) {
                if (!interactive) { console.error("Refusing to delete transcripts without confirmation. Re-run with -y."); return 1; }
                const ok = await p.confirm({ message: `Remove ${plan.removed} mirrored ${one ? "copy" : "copies"}? The account that recorded each conversation keeps it.` });
                if (p.isCancel(ok) || !ok) { console.log("Aborted."); return 0; }
            }
            const res = applyUnshare(plan);
            console.log(`Removed ${res.removed} mirrored transcript${res.removed === 1 ? "" : "s"}. Each account now lists what it recorded.`);
            return 0;
        }
        default:
            console.error(`Unknown account subcommand: ${sub}. Try: list, add, use, login, run, rename, remove, provider, sessions, transfer, unshare.`);
            return 1;
    }
}

/**
 * `enigma profile <subcommand>` surface: profiles group one account per tool and
 * the active profile drives account resolution on launches. Returns an exit code.
 */
async function runProfileCli(opts: CliOptions, interactive: boolean): Promise<number> {
    const [sub, name, tool, account] = opts.positionals;
    try {
        switch (sub) {
            case undefined:
            case "list":
            case "ls": {
                const profiles = acct.listProfiles();
                if (!profiles.length) {
                    console.log("No profiles yet. Create one with: enigma profile add <name>.");
                    return 0;
                }
                console.log("Profiles:\n");
                for (const p of profiles) {
                    const marker = p.active ? "*" : " ";
                    const mappings = Object.entries(p.accounts).map(([t, a]) => `${t}=${a}`).join("  ") || "(no accounts pinned)";
                    console.log(` ${marker} ${p.name.padEnd(14)} ${mappings}`);
                }
                console.log("\nActive profile drives 'enigma <tool>' account resolution; 'enigma profile use none' disables.");
                return 0;
            }
            case "add": {
                if (!name) { console.error("Usage: enigma profile add <name>"); return 1; }
                acct.addProfile(name);
                console.log(`Profile '${name}' ready. Pin accounts with: enigma profile set ${name} <tool> <account>.`);
                return 0;
            }
            case "use":
            case "switch": {
                if (!name) { console.error("Usage: enigma profile use <name|none>"); return 1; }
                acct.setActiveProfile(name === "none" ? null : name);
                console.log(name === "none" ? "No active profile (tools use their own active accounts)." : `Active profile is now '${name}'.`);
                return 0;
            }
            case "set": {
                if (!name || !tool || !account) { console.error("Usage: enigma profile set <name> <tool> <account>"); return 1; }
                acct.setProfileAccount(name, tool, account);
                console.log(`Profile '${name}': ${tool} -> '${account}'.`);
                return 0;
            }
            case "unset": {
                if (!name || !tool) { console.error("Usage: enigma profile unset <name> <tool>"); return 1; }
                acct.unsetProfileAccount(name, tool);
                console.log(`Profile '${name}': ${tool} mapping removed.`);
                return 0;
            }
            case "rename": {
                const to = opts.positionals[2];
                if (!name || !to) { console.error("Usage: enigma profile rename <old> <new>"); return 1; }
                acct.renameProfile(name, to);
                console.log(`Renamed profile '${name}' to '${to}'.`);
                return 0;
            }
            case "remove":
            case "rm": {
                if (!name) { console.error("Usage: enigma profile remove <name>"); return 1; }
                if (!opts.yes && interactive) {
                    const ok = await p.confirm({ message: `Remove profile '${name}'? (its accounts are kept)` });
                    if (p.isCancel(ok) || !ok) { console.log("Aborted."); return 0; }
                }
                acct.removeProfile(name);
                console.log(`Removed profile '${name}'.`);
                return 0;
            }
            default:
                console.error(`Unknown profile subcommand: ${sub}. Try: list, add, use, set, unset, rename, remove.`);
                return 1;
        }
    } catch (err) {
        console.error((err as Error).message);
        return 1;
    }
}

/**
 * `enigma skills <list|discard|restore>` surface. Discarding removes the skill
 * from every existing deployment and skips it in future installs and updates;
 * restoring re-deploys it to existing installs immediately. Returns an exit code.
 */
function runSkillsCli(opts: CliOptions, version: string): number {
    const [sub, name, agent] = opts.positionals;
    // Several names at once (`disable a b c [agent]`, `a,b,c`), or any JSON caller, take the
    // batch path: every name is validated before anything changes, and deployments sync once.
    const many = opts.positionals.length > 3 || (opts.positionals.length === 3 && !acct.isToolName(agent!)) || (name ?? "").includes(",");
    if ((sub === "enable" || sub === "disable") && (many || opts.json)) return skillsToggleMany(sub, opts.positionals.slice(1), opts);
    switch (sub) {
        case undefined:
        case "list":
        case "ls": {
            if (opts.json) return skillsListJson(name, version);
            console.log("Skills:\n");
            for (const s of skillsMod.listSkillsStatus()) {
                const ver = s.version ? `v${s.version}` : "";
                const state = s.discarded ? "discarded" : s.agentsOff.length ? `off for ${s.agentsOff.join(", ")}` : "active";
                console.log(` ${s.discarded ? "-" : s.agentsOff.length ? "~" : "*"} ${s.name.padEnd(26)} ${ver.padEnd(8)} ${state}`);
            }
            console.log("\nDiscard removes a skill from every agent; per-agent off keeps it elsewhere.");
            console.log("Manage with: enigma skills <disable|enable> <name> [agent].");
            return 0;
        }
        case "discard":
        case "restore":
        case "disable":
        case "enable": {
            if (!name) { console.error(`Usage: enigma skills ${sub} <name> [agent]`); return 1; }
            const skill = skillsMod.listSkillsStatus().find((s) => s.name === name);
            if (!skill) { console.error(`Unknown skill '${name}'. See: enigma skills list.`); return 1; }
            const off = sub === "discard" || sub === "disable";

            // With an agent argument: per-agent opt-out. Without: the global discard.
            if (agent) {
                if (!acct.isToolName(agent)) { console.error(`Unknown agent '${agent}'. Use one of: ${acct.TOOL_NAMES.join(", ")}.`); return 1; }
                if (skill.discarded) { console.log(`Skill '${name}' is globally discarded; restore it first (enigma skills enable ${name}).`); return 0; }
                const already = skill.agentsOff.includes(agent);
                if (already === off) { console.log(`Skill '${name}' is already ${off ? "off" : "on"} for ${agent}.`); return 0; }
                for (const notice of skillsMod.setSkillAgent(name, agent, off)) console.log(`Synced ${notice}.`);
                console.log(`Skill '${name}' is now ${off ? "off" : "on"} for ${agent} (${off ? "removed from" : "deployed to"} that agent).`);
                return 0;
            }

            if (skill.discarded === off) { console.log(`Skill '${name}' is already ${off ? "discarded" : "active"}.`); return 0; }
            for (const notice of skillsMod.discardSkill(name, off)) console.log(`Synced ${notice}.`);
            console.log(off
                ? `Skill '${name}' discarded: removed from every agent and skipped by future installs and updates.`
                : `Skill '${name}' restored: it deploys again on installs and syncs.`);
            return 0;
        }
        default:
            console.error(`Unknown skills subcommand: ${sub}. Try: list, disable, enable [agent].`);
            return 1;
    }
}

/**
 * `enigma issue [bug|feature]` surface: print a GitHub new-issue URL with the
 * environment fields prefilled (OS, OS version, terminal, detected agents,
 * enigma version, install method) and offer to open it in the browser. The URL
 * is always printed so it works in non-interactive shells too.
 */
async function runIssueCli(kindArg: string | undefined, version: string, interactive: boolean): Promise<number> {
    const kind = (kindArg ?? "bug") as IssueKind;
    if (kind !== "bug" && kind !== "feature") {
        console.error(`Unknown issue type: ${kindArg}. Try: bug, feature.`);
        return 1;
    }
    const url = buildIssueUrl(kind, version);
    console.log(`Prefilled ${kind} report (environment details autocompleted):\n\n${url}\n`);
    if (interactive) {
        const open = await p.confirm({ message: "Open it in your browser now?", initialValue: true });
        if (!p.isCancel(open) && open && !openUrl(url)) console.error("Could not open the browser; use the URL above.");
    }
    return 0;
}

/**
 * `enigma compress [file]` surface: compress content with the native engine and
 * print the result to stdout (savings to stderr, so the output stays pipeable).
 * Reads a file argument, or stdin when given `-` or nothing. `--retrieve <hash>`
 * restores a CCR original; `--stats` prints cumulative savings. Returns an exit code.
 */
function runCompressCli(opts: CliOptions): number {
    if (opts.retrieve) {
        const original = retrieve(opts.retrieve);
        if (original === null) { console.error(`No cached original for hash '${opts.retrieve}'.`); return 1; }
        process.stdout.write(original);
        return 0;
    }
    if (opts.stats) {
        const s = readStats();
        const pct = s.tokensBefore ? Math.round((s.tokensSaved / s.tokensBefore) * 100) : 0;
        console.log(`calls: ${s.calls}\ntokens before: ${s.tokensBefore}\ntokens after: ${s.tokensAfter}\ntokens saved: ${s.tokensSaved} (${pct}%)`);
        return 0;
    }
    if (opts.clear) {
        const { files, bytes } = clearCcr();
        console.log(`Cleared all compression data: ${files} file(s) removed, ${(bytes / 1024).toFixed(1)} KB freed. The dashboard is now reset.`);
        return 0;
    }
    const file = opts.positionals[0];
    let content: string;
    try { content = (!file || file === "-") ? readFileSync(0, "utf8") : readFileSync(file, "utf8"); }
    catch (err) { console.error(`Cannot read input: ${(err as Error).message}`); return 1; }

    const type = (opts.compressType as ContentType | null) ?? undefined;
    const r = compress(content, { type, source: "cli", command: opts.shellCommand ?? undefined });
    process.stdout.write(r.compressed);
    if (!r.compressed.endsWith("\n")) process.stdout.write("\n");
    const pct = r.tokensBefore ? Math.round((r.tokensSaved / r.tokensBefore) * 100) : 0;
    const via = r.filter ? `${r.contentType}:${r.filter}` : r.contentType;
    console.error(`enigma compress: ${via}, ${r.tokensBefore} -> ${r.tokensAfter} tokens (${pct}% saved${r.ccrHash ? `, retrieve with: enigma compress --retrieve ${r.ccrHash}` : ""}).`);
    return 0;
}

/**
 * `enigma completion` - print the completion script for a shell on stdout. Writing it into
 * a shell profile is left to the user: a CLI that edits someone's rc file on their behalf is
 * exactly the kind of surprise enigma does not do. Returns an exit code.
 */
async function runCompletionCli(positionals: string[]): Promise<number> {
    const { completionScript, detectShell, COMPLETION_SHELLS } = await import("./completion");
    const requested = positionals[0];
    if (requested && !COMPLETION_SHELLS.includes(requested as CompletionShell)) {
        console.error(`Unknown shell '${requested}'. Supported: ${COMPLETION_SHELLS.join(", ")}.`);
        return 1;
    }
    process.stdout.write(completionScript((requested as CompletionShell) ?? detectShell(), [...COMMANDS].sort()));
    return 0;
}
/**
 * `enigma branches` - report which working branches are finished, and remove the ones that
 * are. With no subcommand it only REPORTS: every local branch with the verdict and, when it
 * is being kept, the reason. `tidy` performs it. Returns an exit code.
 */
async function runBranchesCli(positionals: string[], opts: CliOptions): Promise<number> {
    const tidyMod = await import("./git-tidy");
    const dir = opts.cwd ?? process.cwd();
    const remote = opts.noRemote ? "" : (opts.target ?? "origin");
    const [sub, ...only] = positionals;
    if (sub && sub !== "tidy") { console.error(`Unknown subcommand '${sub}'. Usage: enigma branches [tidy] [branch...]`); return 1; }

    if (sub !== "tidy") {
        const prs = remote ? await tidyMod.prHeads(dir) : null;
        const plan = await tidyMod.planTidy(dir, remote, prs);
        if (plan.blocked) { console.log(`Nothing can be cleaned up here: ${plan.blocked}.`); return 0; }
        const ready = plan.verdicts.filter((v) => v.tidyable);
        for (const v of plan.verdicts) console.log(`  ${v.tidyable ? "x" : "-"} ${v.branch.padEnd(32)} ${v.detail}`);
        const idle = await tidyMod.idleWorktrees(dir, plan.baseRef ?? plan.defaultBranch, plan.defaultBranch, remote, prs);
        for (const wt of idle) console.log(`  x worktree ${wt.path} - clean, merged and idle; tidy removes it and frees ${wt.branch || "its commit"}`);
        console.log(ready.length || idle.length
            ? `\n${ready.length} branch(es) finished. Remove them with: enigma branches tidy`
            : "\nNothing to clean up.");
        return 0;
    }

    let result: Awaited<ReturnType<typeof tidyMod.tidy>>;
    try { result = await tidyMod.tidy(dir, { remote, dryRun: opts.dryRun, only, keepCurrent: opts.keepCurrent }); }
    finally { tidyMod.releaseBackgroundTidy(dir); }
    if (result.plan.blocked) { console.error(`Refusing to touch anything: ${result.plan.blocked}.`); return 1; }
    if (opts.dryRun) {
        const ready = result.plan.verdicts.filter((v) => v.tidyable);
        for (const path of result.worktrees) console.log(`  would remove the worktree ${path}`);
        for (const { branch } of result.remoteOnly) console.log(`  would remove ${branch} from ${remote} (only there, merged by a PR at this commit)`);
        for (const { branch } of result.mirror) console.log(`  would remove gate/${branch} from the gate mirror (merged, idle)`);
        for (const { ref } of result.orphanRefs) console.log(`  would remove ${ref} (its remote no longer exists; merged)`);
        for (const v of ready) console.log(`  would remove ${v.branch}${v.remote ? ` (and on ${remote})` : ""}`);
        if (!ready.length && !result.worktrees.length && !result.remoteOnly.length && !result.mirror.length && !result.orphanRefs.length) console.log("Nothing to clean up.");
        return 0;
    }
    if (result.switched) console.log(`Back on ${result.plan.defaultBranch}.`);
    if (result.pruned) console.log(`Pruned ${result.pruned} stale remote-tracking ref(s) (branches already deleted on their remote).`);
    for (const path of result.worktrees) console.log(`Removed the idle worktree ${path}.`);
    for (const { branch, sha } of result.remoteOnly) {
        console.log(`Removed ${branch} from ${remote}. Restore it with: git push ${remote} ${sha}:refs/heads/${branch}`);
    }
    for (const branch of result.deleted) {
        const sha = result.plan.verdicts.find((v) => v.branch === branch)?.sha ?? "";
        const alsoRemote = result.deletedRemote.includes(branch) ? ` and on ${remote}` : "";
        console.log(`Removed ${branch}${alsoRemote}. Restore it with: ${tidyMod.restoreCommand(branch, sha)}`);
    }
    for (const { branch, sha, bare } of result.mirror) console.log(`Removed gate/${branch} from the gate mirror. Restore it with: git --git-dir="${bare}" branch ${branch} ${sha}`);
    for (const { ref, sha } of result.orphanRefs) console.log(`Removed ${ref} (its remote no longer exists). Restore it with: git update-ref ${ref} ${sha}`);
    for (const note of result.notes) console.log(`  ${note}`);
    for (const problem of result.problems) console.error(`  ${problem}`);
    if (!result.deleted.length && !result.worktrees.length && !result.remoteOnly.length && !result.mirror.length && !result.orphanRefs.length && !result.pruned && !result.problems.length) console.log("Nothing to clean up.");
    return result.problems.length ? 1 : 0;
}
/**
 * `enigma guardrails` surface: inspect and manage the convention rules the post-edit hook
 * enforces. No subcommand lists rules; `check <file>` runs them against a file; `stats [days]`
 * reports the compliance ledger (which rules the agent breaks, and whether it was stopped or got
 * away with it); `disable`/`enable <id>` toggles a built-in; `remove <id>` deletes a custom rule.
 * Custom rules are authored in ~/.enigma-guardrails.json. Returns an exit code.
 */
function runGuardrailsCli(positionals: string[]): number {
    const [sub, arg] = positionals;
    if (sub === "check") {
        if (!arg) { console.error("Usage: enigma guardrails check <file>"); return 1; }
        // Every listed rule runs here, diff-stage ones included. An explicit check on one named
        // file is the surface a person uses to reproduce a finding they were blocked by, and at the
        // hook's own stage it could never report the rule that blocked them - while `list` showed
        // it as [on] and `stats` reported it by name.
        const findings = checkPath(arg, "diff");
        if (!findings.length) { console.log(`No guardrail violations in ${arg}.`); return 0; }
        console.log(formatFindings(findings));
        return findings.some((f) => f.severity === "block") ? 1 : 0;
    }
    if (sub === "disable") {
        if (!arg) { console.error("Usage: enigma guardrails disable <rule-id>"); return 1; }
        disableRule(arg); console.log(`Disabled rule '${arg}'.`); return 0;
    }
    if (sub === "enable") {
        if (!arg) { console.error("Usage: enigma guardrails enable <rule-id>"); return 1; }
        enableRule(arg); console.log(`Enabled rule '${arg}'.`); return 0;
    }
    if (sub === "remove") {
        if (!arg) { console.error("Usage: enigma guardrails remove <rule-id>"); return 1; }
        removeRule(arg); console.log(`Removed custom rule '${arg}'.`); return 0;
    }
    if (sub === "stats") {
        const days = Number(arg) > 0 ? Number(arg) : 0;
        const rows = summarizeLedger(readLedger(days));
        const scope = days ? `the last ${days} day(s)` : "all recorded runs";
        // The output-style gate's rows share the ledger file but answer a different question, so
        // they are reported as their own table rather than counted as conventions.
        const style = summarizeLedger(readReplyLedger(days));
        if (!rows.length && !style.length) {
            console.log(`No guardrail findings recorded for ${scope}. Either the conventions are being followed, or the hooks are not wired (check 'enigma guardrails' and 'enigma config verify').`);
            return 0;
        }
        const table = (heading: string, entries: typeof rows): void => {
            console.log(`${heading}\n`);
            console.log("  blocked  warned   fixed  rule");
            for (const r of entries) console.log(`  ${String(r.blocked).padStart(7)}  ${String(r.warned).padStart(6)}  ${String(r.fixed).padStart(6)}  ${r.rule} (last ${r.last.slice(0, 10)})`);
        };
        if (rows.length) table(`Guardrail findings, ${scope} - which conventions the agent keeps breaking:`, rows);
        if (style.length) table(`${rows.length ? "\n" : ""}Output-style findings, ${scope} - how often a reply broke the compression level:`, style);
        console.log("\nblocked = the agent was stopped and had to fix it; warned = it was told, or the gate stood down, and the code shipped anyway; fixed = repaired by code with no turn spent.");
        return 0;
    }
    if (sub && sub !== "list") {
        console.error(`Unknown guardrails command '${sub}'. Use: list | check <file> | stats [days] | disable <id> | enable <id> | remove <id>.`);
        return 1;
    }
    const cfg = readGuardrailsConfig();
    const off = new Set(cfg.disabled);
    const on = readConfig().config.guardrails;
    console.log(`guardrails: ${on ? "on" : "off"} (toggle with 'enigma config guardrails on|off')\n`);
    console.log("Built-in rules:");
    for (const r of BUILTIN_RULES) console.log(`  ${off.has(r.id) ? "[off]" : "[on] "} ${r.id} (${r.severity}) - ${r.label}`);
    if (cfg.rules.length) {
        console.log("\nCustom rules (~/.enigma-guardrails.json):");
        for (const r of cfg.rules) console.log(`  [on]  ${r.id} (${r.severity}) - ${r.label}`);
    }
    return 0;
}

/**
 * `enigma verify` - the completion gate on demand. No subcommand checks the current change
 * for evidence of unfinished work (and runs the configured verification command);
 * `--all` sweeps every tracked file; `parity <source> <target>` compares a codebase against
 * a port or clone of it and reports what was never carried over. Returns an exit code, so
 * it doubles as a CI/pre-merge check:
 *   0 = nothing found, 1 = findings to fix, 2 = the check itself could not run.
 * The 1/2 split is what lets a caller retry a transient tool failure (the command could not
 * be spawned, no repository to read) instead of treating it as a real finding and vice versa.
 */
async function runVerifyCli(positionals: string[], all: boolean, json: boolean): Promise<number> {
    const [sub] = positionals;
    const emit = (payload: Record<string, unknown>, exit: number): number => {
        console.log(JSON.stringify({ tool: "enigma-verify", ok: exit === 0, exit, ...payload }, null, 2));
        return exit;
    };
    if (sub === "parity") {
        const [, source, target] = positionals;
        if (!source || !target) {
            if (json) return emit({ mode: "parity", error: "usage: enigma verify parity <source-dir> <target-dir>" }, 2);
            console.error("Usage: enigma verify parity <source-dir> <target-dir>"); return 2;
        }
        for (const dir of [source, target]) {
            if (!isDir(dir)) {
                if (json) return emit({ mode: "parity", error: `not a directory: ${dir}` }, 2);
                console.error(`Not a directory: ${dir}`); return 2;
            }
        }
        const { parityReport, formatParity } = await import("./verify-parity");
        const report = parityReport(source, target);
        // A comparison that could not be made at all is the tool failing; one that was made and
        // found gaps is a finding.
        const exit = report.empty || report.truncated ? 2 : report.absentTotal || report.partialTotal ? 1 : 0;
        if (json) return emit({ mode: "parity", ...report }, exit);
        console.log(formatParity(report));
        return exit;
    }
    if (sub && sub !== "check") {
        if (json) return emit({ error: `unknown verify command '${sub}'` }, 2);
        console.error(`Unknown verify command '${sub}'. Use: (no argument) | --all | parity <source> <target>.`);
        return 2;
    }
    const { collectGaps, formatGaps, verifyCommandOf } = await import("./verify");
    const command = verifyCommandOf();
    // Conventions are part of "is this change finished": the same rules the turn-end hook enforces,
    // so running the command by hand answers the same question the gate would.
    const { gaps, notes, truncated, capped, noRepo, ranCommand, scanned } = collectGaps(process.cwd(), { all, conventions: !all });
    const scope = all ? "all" : "change";
    if (json) {
        const broke = gaps.filter((g) => g.tool);
        return emit({
            mode: "check", scope, ranCommand, command: command || null, scanned, truncated, capped,
            error: noRepo ? "not a git repository, so there is no change to check"
                : broke.length ? broke[0]!.detail : null,
            findings: gaps, notes: notes ?? [],
        }, noRepo || broke.length ? 2 : gaps.length ? 1 : 0);
    }
    // Announced after the fact, because the scan decides whether it runs at all: saying it ran
    // on a turn that produced nothing would be the same kind of unearned reassurance this
    // command exists to remove.
    if (ranCommand) console.log(`Ran the verification command: ${command}`);
    if (noRepo) {
        console.error("enigma verify: this directory is not a git repository, so there is no change to check. Nothing was verified.");
        return 2;
    }
    // Never present a partial scan, or a partial list, as the whole picture.
    const partial = capped ? " (only the first findings are listed - there are more)"
        : truncated ? " (scan truncated: too large to read in full, so coverage is incomplete)" : "";
    // Advisory findings are printed either way and never touch the exit code: the same "also worth
    // doing while you are here" list the turn-end gate shows, so both surfaces answer one question.
    const suggestions = notes?.length ? `\nAlso flagged as suggestions (not blocking):\n${formatGaps(notes)}` : "";
    if (!gaps.length) {
        console.log(`No evidence of unfinished work in ${all ? "any tracked file" : "the current change"}${ranCommand ? ", and the verification command passed" : ""}.${partial}${suggestions}`);
        return 0;
    }
    console.error(`enigma verify: ${gaps.length} item(s) suggest the work is not finished${partial}:\n${formatGaps(gaps)}${suggestions}`);
    // A gap the tool raised about itself means nothing was actually checked, so it exits 2 -
    // the caller can retry that, where a real finding has to be fixed first.
    return gaps.some((g) => g.tool) ? 2 : 1;
}

/**
 * The command to tunnel this dashboard to the operator's own machine. Preferred over exposing
 * it: the port stays on loopback, and SSH already authenticates whoever reaches it.
 */
function sshTunnelHint(port: number): string {
    const user = (() => { try { return userInfo().username; } catch { return "user"; } })();
    return `ssh -N -L ${port}:127.0.0.1:${port} ${user}@${hostname()}`;
}

/**
 * Decide how a headless host should serve the dashboard. Returns the bind to use for this run,
 * or null to let the configured bind stand.
 *
 * Only asked when there is no browser to open, someone is there to answer, and the config does
 * not already settle it: a scripted or daemonized run must never block on a prompt, and never
 * silently start exposing itself. "Always" persists the choice, which is what stops the asking.
 *
 * Every answer is returned as an explicit bind rather than null, because null falls through to
 * the configured bind - so answering "keep it local" once "always" had been persisted would
 * otherwise still expose the host, silently ignoring the choice just made.
 */
async function resolveHeadlessBind(expose: boolean): Promise<DashboardBind | null> {
    if (expose) return "lan";
    if (!isHeadless() || !process.stdin.isTTY) return null;
    // Already told how to bind: honour it instead of asking the same question every run.
    // Validated the way resolveBind validates it, so an unrecognized value still gets asked
    // about rather than being read as a decision the user never made.
    const configured = readConfig().config.dashboardBind;
    if (DASHBOARD_BINDS.includes(configured) && configured !== "loopback") return null;
    const choice = await p.select({
        message: "No browser on this host. How should the dashboard be reachable?",
        initialValue: "local",
        options: [
            { value: "local", label: "Keep it local", hint: "reach it over an SSH tunnel (recommended)" },
            { value: "once", label: "Expose it on the network - just this once", hint: "requires a token" },
            { value: "always", label: "Expose it on the network - always", hint: "requires a token; remembered" },
        ],
    });
    if (p.isCancel(choice) || choice === "local") return "loopback";
    if (choice === "always") setEnigmaValue("dashboardBind", "lan", "global");
    return "lan";
}

/**
 * `enigma dashboard` (alias `dash`): serve the local savings dashboard and open it in
 * the browser. On-demand by default - the server lives only while this command runs, so
 * it costs nothing when closed. In "always" mode it just opens the running daemon. Blocks
 * until Ctrl+C. The dashboard config setting governs the daemon, not this command, which
 * always works on request.
 *
 * With no browser (a server over SSH) it prints the tunnel command instead, and offers to
 * expose the dashboard on the network - which always requires a token, since it can run
 * agents with your credentials.
 */
async function runDashboardCli(version: string, opts: CliOptions): Promise<number> {
    const mode = readConfig().config.dashboard;
    if (opts.positionals[0] === "token") return runDashboardTokenCli(opts);
    if (opts.positionals[0] === "stop") return await runDashboardStopCli();
    // The UI bundle (@enigmax/dashboard) ships separately and is fetched on demand. If it
    // is not present yet, install it now so the first open shows the real page, not the
    // fallback. Best-effort: offline just serves the fallback until a later run succeeds.
    if (!isDashboardPkgCurrent()) {
        console.log(isDashboardPkgInstalled() ? "Updating the dashboard UI (@enigmax/dashboard)..." : "Fetching the dashboard UI (@enigmax/dashboard)...");
        if (!ensureDashboardCurrent()) console.log("Could not fetch the UI bundle (offline?); serving what is available.");
    }
    // Best-effort: map http://enigma -> loopback so the URL is pretty (falls back to
    // localhost when hosts is unwritable). No-op when the entry already exists.
    dash.ensureHostsEntry();
    // The bind comes from the global config only, so a repo asking for one is dropped. Say it
    // rather than leaving the user to wonder why their setting had no effect.
    if (dash.repoBindOverrideIgnored()) console.error("Note: this project's .enigma.json sets dashboard-bind; it is ignored (the bind is a per-machine setting, so repo content cannot open a port here). Use 'enigma config dashboard-bind <mode> -g'.");
    // A background dashboard that failed to start leaves its reason behind; surface it here,
    // since the daemon itself is detached with nowhere to print.
    const failure = dash.daemonError();
    if (failure && mode === "always") console.error(`Note: the background dashboard is not running: ${failure}`);
    // Only one dashboard at a time: if one is already serving (the "always" daemon OR
    // another foreground `enigma dashboard`), open its URL instead of starting a second
    // server on a different port. This asks the recorded port to answer rather than trusting
    // the record: a pid outlives its process only as a number, and announcing a dashboard on a
    // URL that answers nothing is worse than starting one. A phantom record is cleaned up here.
    const live = await dash.liveDashboardHealth();
    if (live) {
        const running = live.rec;
        // A live server cannot move to another interface, so --expose cannot be honoured here.
        // Say so instead of printing a loopback URL and exiting 0: with `dashboard: always`
        // (the documented server setup) that silently did nothing at all, which is the exact
        // case --expose exists for.
        if (opts.expose) {
            console.error(`A dashboard is already running on ${running.url} and a running server cannot rebind.`);
            console.error("Stop it first ('enigma dashboard stop', or Ctrl+C in the terminal serving it), then run 'enigma dashboard --expose'.");
            console.error("To expose it permanently instead: 'enigma config dashboard-bind lan', then restart it.");
            return 1;
        }
        // The terminal coming straight back does not mean the dashboard closed - it means
        // something else is already serving it. Name what, and how to stop it: a background
        // server has no terminal left to Ctrl+C.
        const background = dash.isDaemonRecord(running);
        const tag = !background ? "" : mode === "always" ? "(always) " : "(background) ";
        // A daemon on an exposed bind is only reachable with its token, so print that link.
        let token: string | null = null;
        try { token = dash.resolveBind().token; } catch { /* misconfigured bind: it is not serving anyway */ }
        console.log(`enigma dashboard already running ${tag}-> ${dash.tokenizedUrl(running.url, token)}`);
        console.log(background ? "Stop it with 'enigma dashboard stop'." : `Serving from another terminal (pid ${running.pid}); Ctrl+C there, or 'enigma dashboard stop'.`);
        // A server keeps serving its own build until something restarts it, so an updated CLI
        // opens the OLD dashboard: pages the new UI bundle asks for answer 404 and panels come
        // up empty, with nothing on screen to say why. Name the mismatch rather than leaving the
        // user to infer it from a broken panel; replacing it uninvited is not this command's call.
        if (live.version && live.version !== version) {
            console.error(`Note: it is serving ${live.version}, not this CLI's ${version}, so newer pages and API routes are missing until it restarts.`);
            console.error(background && mode === "always"
                ? "Restart it with 'enigma dashboard stop' (the 'always' daemon comes straight back on this version)."
                : "Restart it with 'enigma dashboard stop', then 'enigma dashboard'.");
        }
        // The tokenized URL, or a browser here lands on the "needs a token" banner. The
        // fragment never reaches the server, so this is the same link that was printed.
        openUrl(dash.tokenizedUrl(running.url, token));
        return 0;
    }
    // Ask before binding, not after: the answer decides which interface we listen on.
    const bindOverride = await resolveHeadlessBind(opts.expose);
    // Exposing is only ever allowed with a token, so mint one now rather than letting the
    // server refuse to start on a choice the user just made.
    if (bindOverride && bindOverride !== "loopback") ensureDashboardToken();
    let server: Awaited<ReturnType<typeof dash.startDashboardServer>>;
    try { server = await dash.startDashboardServer(version, bindOverride ?? undefined); }
    catch (err) { console.error(`Could not start the dashboard: ${(err as Error).message}`); return 1; }
    // Publish a record of this foreground server so a second invocation finds it and
    // defers instead of spawning another. Cleared on exit (and self-healed if we crash).
    const unpublish = dash.publishDashboard({ pid: process.pid, port: server.port, url: server.url, startedAt: Date.now(), kind: "foreground" });
    if (server.bind.token) {
        // The tokenized URL is the only way in, and on a headless host the terminal is the
        // only channel we have to deliver it.
        console.log(`enigma dashboard -> ${dash.tokenizedUrl(server.url, server.bind.token)}`);
        console.log(`Bound to ${server.bind.host}:${server.port}. That link grants full control of this machine - treat it as a password.`);
    } else {
        console.log(`enigma dashboard -> ${server.url}`);
        if (isHeadless()) console.log(`No browser here. Reach it from your machine with:\n  ${sshTunnelHint(server.port)}\nthen open http://localhost:${server.port}`);
    }
    console.log("Press Ctrl+C to stop.");
    openUrl(dash.tokenizedUrl(server.url, server.bind.token));
    return await new Promise<number>((resolveExit) => {
        const stop = (): void => { unpublish(); server.close(); resolveExit(0); };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
    });
}

/**
 * `enigma dashboard stop`: stop whatever is serving the dashboard. The background daemon has no
 * terminal to Ctrl+C, and a foreground run can outlive the terminal that started it, so without
 * this the only way out was `enigma config dashboard off` - which also tears down the hosts entry
 * and turns the feature off. Leaves the mode setting alone: an `always` daemon comes back on the
 * next `enigma dashboard` or reboot.
 */
async function runDashboardStopCli(): Promise<number> {
    const stopped = await dash.stopDashboard();
    if (!stopped) { console.log("No dashboard is running."); return 0; }
    console.log(`Stopped the dashboard on ${stopped.url} (pid ${stopped.pid}).`);
    if (readConfig().config.dashboard === "always") console.log("The dashboard setting is 'always', so it starts again on the next 'enigma dashboard' or reboot. Turn it off with 'enigma config dashboard on-demand'.");
    return 0;
}

/**
 * `enigma dashboard token [--new]`: print the token an exposed dashboard requires, so it can
 * be recovered without digging the file out by hand, or rotated to revoke every link already
 * handed out. Printing beats `cat`-ing the file: this is the only supported way to read it.
 */
function runDashboardTokenCli(opts: CliOptions): number {
    const rotate = opts.newToken;
    if (!rotate && !readDashboardToken()) {
        console.log("No dashboard token set. One is minted when you expose the dashboard (`enigma dashboard --expose`), or now with `enigma dashboard token --new`.");
        return 0;
    }
    const token = ensureDashboardToken(rotate);
    if (rotate) console.log("Rotated. Every link handed out earlier is now dead.");
    console.log(token);
    console.log(`\nAppend it as a URL fragment to log in:  http://${hostname()}:<port>/#token=<the token above>`);
    return 0;
}

/**
 * `enigma api`: serve the local OpenAI-compatible API for Claude Code. Every request
 * spawns the local `claude` CLI in headless mode, so all of its capabilities (tools,
 * skills, MCP, sessions, the user's auth) are reachable from any OpenAI client library.
 * Loopback-bound. Blocks until Ctrl+C. Port comes from --port, else the apiPort config
 * (default 8000); an optional key from --api-key or ENIGMA_API_KEY gates every /v1 route.
 */
async function runApiCli(opts: CliOptions): Promise<number> {
    const cfg = readConfig().config;
    const port = opts.port && opts.port > 0 ? opts.port : cfg.apiPort || 8000;
    const apiKey = opts.apiKey ?? process.env.ENIGMA_API_KEY ?? null;
    const tool = opts.tool || "claude";
    const { startApiServer } = await import("./api-server");
    const { availableAdapters } = await import("./api-agents");
    // Per-run flags win; otherwise fall back to the persisted defaults (settable from the dashboard).
    const account = opts.apiAccount ?? (cfg.apiAccount || null);
    const profile = opts.apiProfile ?? (cfg.apiProfile || null);
    const pack = opts.apiPack ?? (cfg.apiPack || null);
    if (opts.apiRotation !== null && !(API_ROTATIONS as readonly string[]).includes(opts.apiRotation)) {
        console.error(`Unknown --rotation '${opts.apiRotation}'. Use one of: ${API_ROTATIONS.join(", ")}.`);
        return 1;
    }
    // A context named on the command line is an explicit choice for this run, so the saved rotation
    // does not override it; --rotation alongside it still turns rotation on.
    const flagContext = Boolean(opts.apiAccount || opts.apiProfile || opts.apiPack);
    const rotation = apiRotationOf(opts.apiRotation ?? (flagContext ? "off" : cfg.apiRotation));
    const pool = cfg.apiAccountPool ?? [];
    let server: Awaited<ReturnType<typeof startApiServer>>;
    try { server = await startApiServer({ port, apiKey, tool, account, profile, pack, rotation, pool, clientContext: cfg.apiClientContext !== false }); }
    catch (err) { console.error(`Could not start the API server: ${(err as Error).message}`); return 1; }
    const agents = availableAdapters().map((a) => a.tool);
    console.log(`enigma api (default ${tool}) -> ${server.url}`);
    console.log(`OpenAI base URL: ${server.url}/v1${apiKey ? "  (Authorization: Bearer <key> required)" : "  (no auth - loopback only)"}`);
    console.log(`Backends available: ${agents.length ? agents.join(", ") : "(none installed)"} - pick one per request via the model field (e.g. "claude-sonnet-5-6", "codex", "opencode").`);
    const ctx = [pack && `agent ${pack}`, account && `account ${account}`, profile && `profile ${profile}`].filter(Boolean).join(", ");
    const perRequest = cfg.apiClientContext !== false ? " (override per request with account/profile/agent in the body)" : " (callers cannot pick an account: api-client-context is off)";
    if (rotation !== "off") console.log(`Accounts: ${rotation} rotation across ${pool.length ? pool.join(", ") : "every account"}, failing over on usage limits${perRequest}.`);
    else console.log(ctx ? `Default context: ${ctx}${perRequest}.` : `Context: active account${perRequest}.`);
    console.log("Press Ctrl+C to stop.");
    return await new Promise<number>((resolveExit) => {
        const stop = (): void => { server.close(); resolveExit(0); };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
    });
}

/**
 * Print the [ENIGMA] status badge for an agent status bar (e.g. Claude Code's
 * statusLine). Always shows `[ENIGMA]`; when token-efficient output is active it
 * appends the level, e.g. `[ENIGMA:FULL]` / `[ENIGMA:ULTRA]`. Amber unless NO_COLOR.
 * Never throws or prints noise - a status bar must stay quiet.
 */
function printStatusline(): void {
    try {
        const style = readConfig().config.outputStyle;
        const label = (!style || style === "off") ? "ENIGMA" : `ENIGMA:${style.toUpperCase()}`;
        process.stdout.write(process.env.NO_COLOR ? `[${label}]` : `\x1b[38;5;172m[${label}]\x1b[0m`);
    } catch {
        // A status bar command must never error or emit noise.
    }
}

export async function run(argv: string[]): Promise<void> {
    // Hidden: invoked by OpenSSH as SSH_ASKPASS to auto-supply a saved connection's password
    // (enigma ssh <alias> with a stored password). Must be first and silent - stdout is the
    // password channel ssh reads. Reads the alias from ENIGMA_SSH_ASKPASS_ALIAS.
    if (process.env.ENIGMA_ASKPASS === "1") {
        const { emitAskpass } = await import("./ssh");
        emitAskpass();
        return;
    }
    // Hidden: the detached gate daemon. Its detached re-exec carries
    // ENIGMA_GATE_DAEMON=1 (the compiled binary runs with no argv, dev re-runs
    // the script), so detect the marker first and hand off to the daemon. Delete
    // the marker immediately so daemon-spawned children never re-enter daemon mode.
    if (process.env.ENIGMA_GATE_DAEMON === "1") {
        delete process.env.ENIGMA_GATE_DAEMON;
        const { run: runGateDaemon } = await import("./gate/daemon/daemon");
        await runGateDaemon();
        return;
    }
    // A Windows standalone install made before install.ps1 wrote the bash launcher has hooks that
    // all die with "enigma: command not found". Repaired on any command a person runs and on the
    // `__sync` that `enigma update` starts; the hooks themselves skip it to stay fast.
    if (!argv[0]?.startsWith("__") || argv[0] === "__sync") repairBashShim(updater.standaloneRoot());
    // Hidden internal command, handled before parsing: the detached background
    // update check re-invokes the compiled binary with this argv (a Bun-compiled
    // executable cannot run `node -e` scripts). Silent by contract.
    if (argv[0] === "__update-check") { await updater.performUpdateCheck(); return; }
    // Hidden: the session mirror and recall capture a tool launch starts in the background
    // (syncForLaunch). Silent and best-effort; each step is incremental, so a run that finds the
    // accounts in agreement is a directory walk.
    if (argv[0] === "__launch-sync") { await runLaunchSync(argv[1] ?? ""); return; }
    // Hidden: the detached background linter install kicked off when auto-lint is
    // enabled (spawnLinterInstall). Silent, best-effort; the runner self-heals.
    if (argv[0] === "__lint-install") { ensureLinterInstalled(); return; }
    // Hidden: the detached background dashboard-UI install kicked off when the dashboard
    // is enabled (spawnDashboardPkgInstall). Silent, best-effort; server self-heals.
    if (argv[0] === "__dashboard-install") { ensureDashboardCurrent(); return; }
    // Hidden: the detached dashboard daemon (dashboard=always). Serves the savings
    // dashboard forever and publishes its pidfile. Silent by contract.
    if (argv[0] === "__dashboard-serve") { await dash.serveDashboardDaemon(process.env.ENIGMA_VERSION || PKG.version || "0.0.0"); return; }
    // MCP stdio server: stdout is the JSON-RPC channel, so dispatch BEFORE any clack
    // intro/notice/parse noise and never print to stdout from here on.
    if (argv[0] === "mcp") {
        const { runMcpServer } = await import("./mcp");
        await runMcpServer(process.env.ENIGMA_VERSION || PKG.version || "0.0.0");
        return;
    }
    // Hidden: the Chrome DevTools MCP launcher every agent's browser entry points at. Same stdout
    // contract as `mcp`; it decides the server's flags and closes an idle browser (browser-mcp.ts).
    if (argv[0] === "__browser-mcp") {
        const { runBrowserMcp } = await import("./browser-mcp");
        await runBrowserMcp();
        return;
    }
    // Hidden: the merged post-edit hook - trim, guardrails and the graph's blast radius in ONE
    // process, because Claude Code starts a fresh one per settings.json entry and three starts of
    // the ~99 MB binary per edit is what a long session feels as input lag (post-edit-hook.ts).
    // The three commands below stay: opencode's plugins call them directly, and a settings.json
    // that predates the merge still names them until its next reconcile.
    if (argv[0] === "__post-edit-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runPostEditHook } = await import("./post-edit-hook");
        process.exit(await runPostEditHook(payload));
    }
    // Hidden: the post-edit guardrails hook each agent invokes. Reads the PostToolUse
    // payload from stdin, scans that file, and exits 2 on a BLOCK convention violation
    // (stderr fed back to the model). Dispatched early so its stdin read never contends
    // with clack; import is dynamic so normal commands never load the engine.
    if (argv[0] === "__guardrails-hook") {
        // Read the stdin payload SYNCHRONOUSLY before the async import: an await lets Node's
        // stdin machinery drain the pipe, leaving readFileSync(0) empty (compress works
        // because it reads fd 0 with no preceding await).
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runGuardrailsHook } = await import("./guardrails");
        process.exit(runGuardrailsHook(payload));
    }
    // Hidden: the code-graph session hooks (session-start | prompt | post-edit | stop). Same early
    // dispatch and synchronous stdin read as the guardrails hook, for the same reason - an await
    // before reading fd 0 lets Node drain the pipe and the hook silently sees an empty payload.
    if (argv[0] === "__codegraph-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runCodeGraphHook } = await import("./codegraph-hook");
        process.exit(await runCodeGraphHook(argv[1] || "", payload));
    }
    // Hidden: the turn-end completion gate. Reads the Stop payload from stdin and exits 2
    // when the agent's own "this is finished" claim is contradicted by what the turn
    // produced, which denies the stop and feeds the evidence back. Same early dispatch and
    // synchronous stdin read as the guardrails hook, for the same reasons.
    // Hidden: deploy this version's skills, memory and commands to every agent that
    // already has a deployment. `enigma update` spawns it on the NEWLY installed binary
    // once npm has replaced the old one, since the assets ship inside the version that
    // was just swapped out. Prints one line per agent it touched and nothing otherwise.
    if (argv[0] === "__sync") {
        try {
            for (const notice of skillsMod.syncDeployed()) console.log(notice);
            process.exit(0);
        } catch (err) {
            console.error(`Sync failed: ${(err as Error).message}`);
            process.exit(1);
        }
    }
    // Hidden: the post-edit EOF trimmer. Same early dispatch and synchronous stdin read as
    // the guardrails hook, for the same reasons. Always exits 0 - it is a silent tidy, not a gate.
    // Hidden: the CI failure notifier. The hook half runs at tool boundaries and prints only
    // when a push's workflow has failed; the poller half is the detached process it spawns,
    // which does the waiting outside the model's loop so a green build costs nothing.
    if (argv[0] === "__ci-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runCiWatchHook } = await import("./ci-watch");
        process.exit(runCiWatchHook(payload, argv[1] || "PostToolUse"));
    }
    // Hidden: one `enigma serve` index job. The server runs it in a child so a large tree never
    // stalls the requests of every other tenant; stdout carries the project entry as JSON.
    if (argv[0] === "__codegraph-index") {
        const { indexProject } = await import("./codegraph");
        process.stdout.write(JSON.stringify(indexProject(argv[1] || "")));
        return;
    }
    // Hidden: the detached convention-checks runner the post-edit hook and the Stop hook start.
    if (argv[0] === "__checks-run") {
        const { runChecks } = await import("./checks-judge");
        process.exit(await runChecks(argv[1] || ""));
    }
    if (argv[0] === "__ci-watch") {
        const { runCiWatchPoll } = await import("./ci-watch");
        process.exit(await runCiWatchPoll(argv[1] || "", argv[2] || ""));
    }
    if (argv[0] === "__trim-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runTrimHook } = await import("./trim");
        process.exit(await runTrimHook(payload));
    }
    // Hidden: the PreToolUse guard that refuses an AI co-author trailer or "Generated with
    // Claude Code" footer while attribution is off. Spawned only for git commit / gh pr calls
    // (the handlers carry an `if` filter), so ordinary Bash calls never pay for it.
    if (argv[0] === "__attribution-guard") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runAttributionGuardHook } = await import("./attribution-guard");
        process.exit(runAttributionGuardHook(payload));
    }
    // Hidden: the PreToolUse guard that refuses a shell command opening a visible browser window
    // (a browser started without --headless, a URL handed to the default browser, a headed test
    // run). Spawned only for commands naming one (the handlers carry `if` filters).
    if (argv[0] === "__browser-guard") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { namesPush, runBrowserGuardHook } = await import("./browser-guard");
        const browser = runBrowserGuardHook(payload);
        // Kimi, Codex and OpenCode run this one entry before EVERY shell command, so it carries
        // the push guard too: their `git push --no-verify` would otherwise skip the git-level
        // pre-push hook, the only other place the push is judged. Claude has its own entry.
        if (browser !== 0 || !namesPush(payload)) process.exit(browser);
        const { runPushGuardHook } = await import("./push-guard");
        process.exit(await runPushGuardHook(payload));
    }
    // Hidden: the PreToolUse guard that refuses a `git push` erasing commits other people pushed
    // (a force push, a `+` refspec, a branch deletion). Spawned only for `git push` (`if` filters).
    if (argv[0] === "__push-guard") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runPushGuardHook } = await import("./push-guard");
        process.exit(await runPushGuardHook(payload));
    }
    // Hidden: the same refusal as a git pre-push hook (global `hook.enigma-push-guard.*` config),
    // for pushes from any tool. Git passes the remote name and URL, and the refs on stdin.
    if (argv[0] === "__pre-push-guard") {
        let refs = "";
        try { refs = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runPrePushHook } = await import("./push-guard");
        process.exit(await runPrePushHook(argv.slice(1), refs));
    }
    // Hidden: the subagent budget (PreToolUse on Agent, SubagentStart, SubagentStop). Spawned only
    // around a subagent launch, never for other tool calls (the PreToolUse entry matches Agent).
    // Hidden: hands a saved handoff to a session that starts fresh (Claude Code, Codex, Kimi, OpenCode).
    if (argv[0] === "__handoff-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runHandoffHook } = await import("./handoff-cli");
        process.exit(runHandoffHook(argv[1] ?? "", payload));
    }
    if (argv[0] === "__subagent-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runSubagentHook } = await import("./subagents");
        process.exit(runSubagentHook(argv[1] ?? "", payload));
    }
    if (argv[0] === "__verify-hook") {
        let payload = "";
        try { payload = readFileSync(0, "utf8"); } catch { /* no stdin */ }
        const { runVerifyHookJson } = await import("./verify");
        process.exit(runVerifyHookJson(payload, argv[1] === "codex" ? "codex" : "claude"));
    }
    // Hidden: the gate post-receive hook invokes this to notify the daemon of a
    // push. Non-blocking by the hook's contract; must not print to stdout noise.
    if (argv[0] === "__gate-notify") {
        const { runGateNotify } = await import("./gate/cli");
        await runGateNotify(argv.slice(1));
        return;
    }
    // The gate subsystem (init/status/runs/rerun/doctor/eject/daemon/axi). Dispatched
    // early by argv so the gate's own flags never reach enigma's argument parser.
    if (argv[0] === "gate") {
        const { runGateCli } = await import("./gate/cli");
        process.exit(await runGateCli(argv.slice(1)));
    }
    // SSH connection manager. Dispatched early by argv so its rich flags (--host, -i,
    // -L 9090:db:5432, ...) never reach enigma's own argument parser.
    if (argv[0] === "ssh") { process.exit(await runSshCli(argv.slice(1), Boolean(process.stdout.isTTY))); }
    // The commit guard parses its own flags (parseGuardArgv), so `enigma guard` and the
    // copied .githooks/guard.mjs honour them through exactly one parser: a `--range` that
    // was asked for and cannot be honoured exits 2 on both, and never degrades to a staged
    // scan that checks nothing and passes. `--help` falls through to the command help page.
    // Domains, IPs and emails learned from conversations (private-values.ts). Listing prints the
    // values, since this is the user's own terminal; `forget` is how the user consents to publish one.
    if (argv[0] === "private-values") {
        const pv = await import("./private-values");
        const [action = "list", value] = argv.slice(1);
        if (action === "list") {
            const values = pv.readPrivateValues();
            if (!values.length) console.log("No private values learned yet.");
            for (const v of values) console.log(`${v.kind.padEnd(5)}  ${v.value}${v.publicIn.length ? `  (public in ${v.publicIn.length} repo(s))` : ""}`);
            process.exit(0);
        }
        if (action === "sync") {
            const { syncPrivateRepos } = await import("./private-values-learn");
            const result = syncPrivateRepos(value ? pv.repoRootOf(value) : pv.repoRootOf(process.cwd()));
            console.log(`${result.names} private repository name(s) known; this repository is ${result.public === null ? "of unknown visibility" : result.public ? "public" : "private"}.`);
            process.exit(0);
        }
        if (action === "forget" && value) {
            const removed = pv.forgetValues(value === "--all" ? "*" : value);
            console.log(removed ? `Forgot ${removed} value(s); they are no longer blocked.` : "No such value.");
            process.exit(removed ? 0 : 1);
        }
        console.error("usage: enigma private-values [list | sync [path] | forget <value> | forget --all]");
        process.exit(2);
    }
    if (argv[0] === "guard" && !argv.includes("-h") && !argv.includes("--help")) {
        process.exit(runGuardCli(parseGuardArgv(argv.slice(1))));
    }
    const opts = parseArgs(argv);
    // BOTH ends must be a terminal. A prompt writes to stdout and READS FROM STDIN, so with a
    // non-tty stdin (`curl ... | sh`, a redirect, a CI runner) every prompt gets EOF, which
    // clack reports as a cancel - and the installer's first select treats that as "aborted"
    // and installs nothing. Gating on stdout alone made that failure look like a broken
    // selector; requiring stdin too takes the non-interactive path, which installs the
    // defaults instead of giving up.
    // Published to the environment rather than passed down, because the calls it has to
    // stop are detached children (the linter/dashboard installs, the update check) that
    // inherit it and stand down on their own. A container can set it directly for every
    // enigma invocation, not just this one.
    if (opts.offline || opts.assetsFrom) process.env.ENIGMA_OFFLINE = "1";
    // Same reason for the ref pin: it has to reach every read of the skill cache, which is
    // scoped per ref, not only the fetch that filled it. NOT validated here - the commands
    // that take a ref validate their own (install, update), and a bad ENIGMA_SKILLS_REF in a
    // shell profile must not break `statusline`, `version` or anything else that never reads
    // a skill.
    if (opts.ref) process.env.ENIGMA_SKILLS_REF = opts.ref;
    const interactive = Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY) && !opts.yes;
    const version = process.env.ENIGMA_VERSION || PKG.version || "0.0.0";
    // Statusline: fast, silent badge for an agent's status bar (e.g. Claude Code). No
    // update notice or other output. The Node launcher also short-circuits this before
    // spawning the binary, so it stays cheap on every status refresh.
    if (opts.command === "statusline") { printStatusline(); return; }
    // /improve runs inside the agent, not the CLI; `enigma improve [--help]` only
    // explains it. Handled before the generic --help so `improve --help` shows this.
    if (opts.command === "improve") { printImproveHelp(); await updater.notifyUpdate(version, interactive); return; }
    if (opts.command === "qa") { printQaHelp(); await updater.notifyUpdate(version, interactive); return; }
    // `enigma <cmd> --help` answers about that command; `enigma help` (or --help with no
    // command) prints the manual. A command with no dedicated page falls back to it.
    if (opts.help && opts.command && opts.command !== "help" && printCommandHelp(opts.command)) {
        await updater.notifyUpdate(version, interactive);
        return;
    }
    if (opts.help || opts.command === "help") {
        const topic = opts.command === "help" ? opts.positionals[0] : undefined;
        if (!topic || !printCommandHelp(topic)) printHelp();
        await updater.notifyUpdate(version, interactive);
        return;
    }
    if (opts.version || opts.command === "version") { console.log(version); await updater.notifyUpdate(version, interactive); return; }

    // Direct (non-menu) maintenance and feature commands. Machine/CI commands
    // (seal, check, config; guard is dispatched earlier) skip the update notice to keep
    // their output clean.
    if (opts.command === "seal") return skillsMod.sealSources();
    if (opts.command === "check") return skillsMod.checkSources();
    if (opts.command === "config") {
        const hosted = await runConfigHost(opts.positionals, opts, version);
        process.exit(hosted ?? await runConfigCli(opts.positionals, opts.scope, interactive));
    }
    if (opts.command === "memory") { process.exit(await runMemoryCli(opts.positionals, opts, version)); }
    if (opts.command === "serve") { process.exit(await runServeCli(opts, version)); }
    if (opts.command && acct.isToolName(opts.command)) {
        // Resolve the account up front (explicit > active profile > tool active) so
        // the pre-launch sync targets the same config dir the tool will read.
        const account = opts.positionals[0] ?? acct.resolveLaunchAccount(opts.command);
        syncForLaunch(opts.command, account);
        process.exit(await acct.launchTool(opts.command, account, opts.passthrough));
    }
    // Agent shortcut: `enigma helio [account] [--tool <t>] [-- args]` launches the agent in its
    // isolated context, seeding the chosen account's login (default: the agent's pinned account,
    // else the active profile / tool-active account).
    if (opts.command && packs.getPack(opts.command)) {
        const tool = opts.tool && acct.isToolName(opts.tool) ? opts.tool : acct.DEFAULT_TOOL;
        process.exit(await packs.launchPack(opts.command, tool, opts.passthrough, opts.positionals[0]));
    }
    if (opts.command === "agent" || opts.command === "agents") { process.exit(await runAgentCli(opts.positionals, opts.passthrough, opts.tool)); }
    if (opts.command === "pack" || opts.command === "packs") {
        process.stderr.write(`'enigma ${opts.command}' is deprecated and will be removed in a future major release; use 'enigma agent' instead.\n`);
        process.exit(await runAgentCli(opts.positionals, opts.passthrough, opts.tool));
    }
    if (opts.command === "account") { process.exit(await runAccountCli(opts, interactive)); }
    if (opts.command === "profile") { process.exit(await runProfileCli(opts, interactive)); }
    if (opts.command === "skills") { process.exit(runSkillsCli(opts, version)); }
    if (opts.command === "issue") { process.exit(await runIssueCli(opts.positionals[0], version, interactive)); }
    if (opts.command === "branches") { process.exit(await runBranchesCli(opts.positionals, opts)); }
    if (opts.command === "completion") { process.exit(await runCompletionCli(opts.positionals)); }
    if (opts.command === "compress") { process.exit(runCompressCli(opts)); }
    if (opts.command === "guardrails") { process.exit(runGuardrailsCli(opts.positionals)); }
    if (opts.command === "trim") {
        const { runTrimScanCli } = await import("./trim");
        process.exit(await runTrimScanCli(opts.all));
    }
    if (opts.command === "verify") { process.exit(await runVerifyCli(opts.positionals, opts.all, opts.json)); }
    if (opts.command === "dashboard") { process.exit(await runDashboardCli(version, opts)); }
    if (opts.command === "fix-path") { process.exit(runFixPathCli(opts.positionals[0], opts.scope)); }
    if (opts.command === "shim") { process.exit(await runShimCli(opts.positionals)); }
    if (opts.command === "doctor") { process.exit(runDoctorCli(opts.positionals, opts.all, opts.json)); }
    if (opts.command === "resources") { process.exit(await runResourcesCli(opts.positionals)); }
    if (opts.command === "kill") { process.exit(await runKillCli(opts.positionals, opts.yes)); }
    if (opts.command === "recall") { process.exit(await runRecallCli(opts.positionals)); }
    if (opts.command === "codegraph") { process.exit(await runCodeGraphCli(opts.positionals)); }
    if (opts.command === "autoskills") { process.exit(await runAutoskillsCli(opts, interactive)); }
    if (opts.command === "testers") {
        const { launchTesters } = await import("./testers/launch");
        process.exit(launchTesters(process.argv.slice(3)));
    }

    if (opts.command === "design") {
        const { runDesignCli } = await import("./design/cli");
        process.exit(await runDesignCli(opts.positionals));
    }
    if (opts.command === "checks") {
        const { runChecksCli } = await import("./checks-cli");
        process.exit(await runChecksCli(opts.positionals));
    }
    if (opts.command === "handoff") {
        const { handoffDir, runHandoffCli } = await import("./handoff-cli");
        process.exit(runHandoffCli(opts.positionals, handoffDir()));
    }
    if (opts.command === "relay") {
        const { runRelayCli } = await import("./relay");
        process.exit(runRelayCli(opts.positionals));
    }
    if (opts.command === "add" || opts.command === "components") { process.exit(await runAddCli(opts, interactive)); }
    if (opts.command === "api") { process.exit(await runApiCli(opts)); }

    if (opts.command === "update") {
        p.intro("enigma - update");
        await runUpdateCli(version, opts.ref);
        p.outro("Done.");
        return;
    }
    if (opts.command === "install") {
        p.intro("enigma - install agent skills");
        await skillsMod.installSkills(opts, interactive);
        p.outro("Done.");
        await updater.notifyUpdate(version, interactive); // stands down by itself when ENIGMA_OFFLINE is set
        return;
    }
    if (opts.command === "security") {
        p.intro("enigma - git security hooks");
        const done = await setupGitHooks(opts, interactive);
        p.outro(done ? "Git hooks configured." : "No changes made.");
        await updater.notifyUpdate(version, interactive);
        return;
    }

    // No command: non-interactive default installs skills; a TTY gets the hub.
    if (!interactive) {
        await skillsMod.installSkills(opts, interactive);
        await updater.notifyUpdate(version, interactive);
        return;
    }

    // Full-screen hub TUI. Install/security are chosen AND executed inline in the
    // TUI: the action writes through a buffering reporter (no stdout, which would
    // corrupt the live render) and the outcome is shown in a native result panel.
    // Direct `enigma install` / `enigma security` still use the clack wizards above.
    // Imported dynamically so non-TUI commands never load the native OpenTUI core.
    const { runHomeTui } = await import("./tui/opentui");
    // Account rows for every supported tool, mapped to the renderer-neutral shape;
    // each tool's "default" (its existing config dir) is not removable.
    const hubAccounts = (): HubAccount[] =>
        acct.TOOL_NAMES.flatMap((tool) =>
            acct.listAccounts(tool).map((a) => ({
                tool, toolLabel: a.toolLabel, name: a.name, dir: a.dir,
                email: a.email ?? a.displayName, active: a.active, removable: a.name !== acct.DEFAULT_NAME,
                supportsProvider: a.supportsProvider,
                provider: a.provider ? { baseUrl: a.provider.baseUrl, model: a.provider.model, preset: a.provider.preset, hasToken: a.provider.hasToken } : null,
            })));
    const hubProfiles = (): HubProfile[] =>
        acct.listProfiles().map((p) => ({
            name: p.name, active: p.active,
            summary: Object.entries(p.accounts).map(([t, a]) => `${t}=${a}`).join("  ") || "(no accounts pinned)",
        }));
    const hubSkills = (): HubSkill[] =>
        skillsMod.listSkillsStatus().map((s) => ({ name: s.name, version: s.version, discarded: s.discarded, agentsOff: s.agentsOff }));
    const discovered = discoverAgents();
    const buildCtx = () => ({
        agents: discovered.map((a) => ({ name: a.name, label: a.label, installed: a.installed })),
        protections: GUARD_PROTECTIONS,
        // First run = nothing deployed anywhere: the hub preselects the install action
        // and shows a setup banner so the first install is a couple of keystrokes.
        firstRun: !discovered.some((a) => skillsMod.hasDeployment(a, "global") || skillsMod.hasDeployment(a, "local")),
        update: updater.getAvailableUpdate(version) ?? undefined,
        skills: hubSkills(),
        setSkillDiscarded: (name: string, discarded: boolean) => { skillsMod.discardSkill(name, discarded); return hubSkills(); },
        setSkillAgent: (name: string, agent: string, off: boolean) => { skillsMod.setSkillAgent(name, agent, off); return hubSkills(); },
        accounts: hubAccounts(),
        activateAccount: (tool: string, name: string) => { acct.setActive(tool, name); return hubAccounts(); },
        removeAccount: (tool: string, name: string) => { acct.removeAccount(tool, name); return hubAccounts(); },
        addAccount: (tool: string, name: string) => {
            try {
                const account = acct.addAccount(tool, name);
                seedAccount(tool, account.dir);
                return { ok: true, accounts: hubAccounts() };
            }
            catch (err) { return { ok: false, error: (err as Error).message, accounts: hubAccounts() }; }
        },
        renameAccount: (tool: string, oldName: string, newName: string) => {
            try { acct.renameAccount(tool, oldName, newName); return { ok: true, accounts: hubAccounts() }; }
            catch (err) { return { ok: false, error: (err as Error).message, accounts: hubAccounts() }; }
        },
        providerPresets: acct.PROVIDER_PRESETS.map((p) => ({ id: p.id, label: p.label, tool: p.tool, baseUrl: p.baseUrl, model: p.model, tokenUrl: p.tokenUrl })),
        setAccountProvider: (tool: string, name: string, input: { baseUrl: string; model?: string; preset?: string; token?: string; } | null) => {
            try {
                let resolved: acct.ProviderInput | null = input;
                // A real preset id fills baseUrl/model/env; "custom" (and null) pass through as-is.
                if (input && input.preset && input.preset !== "custom") {
                    const fromPreset = acct.providerFromPreset(input.preset, input.token);
                    if (!fromPreset) throw new Error(`Unknown preset '${input.preset}'.`);
                    if (input.baseUrl) fromPreset.baseUrl = input.baseUrl;
                    if (input.model) fromPreset.model = input.model;
                    resolved = fromPreset;
                }
                acct.setAccountProvider(tool, name, resolved);
                return { ok: true, accounts: hubAccounts() };
            } catch (err) { return { ok: false, error: (err as Error).message, accounts: hubAccounts() }; }
        },
        tools: acct.TOOL_NAMES.map((t) => ({ name: t, label: acct.getTool(t).label })),
        toolPaths: toolPathStatuses().map((t) => ({ name: t.name, label: t.label, status: t.status })),
        profiles: hubProfiles(),
        activateProfile: (name: string) => { acct.setActiveProfile(name || null); return hubProfiles(); },
        addProfile: (name: string) => {
            try { acct.addProfile(name); return { ok: true, profiles: hubProfiles() }; }
            catch (err) { return { ok: false, error: (err as Error).message, profiles: hubProfiles() }; }
        },
        renameProfile: (oldName: string, newName: string) => {
            try { acct.renameProfile(oldName, newName); return { ok: true, profiles: hubProfiles() }; }
            catch (err) { return { ok: false, error: (err as Error).message, profiles: hubProfiles() }; }
        },
        removeProfile: (name: string) => { acct.removeProfile(name); return hubProfiles(); },
        setProfileAccount: (profile: string, tool: string, account: string | null) => {
            try {
                if (account === null) acct.unsetProfileAccount(profile, tool);
                else acct.setProfileAccount(profile, tool, account);
                return { ok: true, profiles: hubProfiles() };
            } catch (err) { return { ok: false, error: (err as Error).message, profiles: hubProfiles() }; }
        },
        runAction: async (req: { action: "skills" | "security" | "fix-path"; scope?: "global" | "local"; agents?: string[]; protections?: string[]; }) => {
            const reporter = collectReporter();
            const title = req.action === "skills" ? "Install agent skills" : req.action === "fix-path" ? "Fix tool paths" : "Git security hooks";
            try {
                if (req.action === "skills") {
                    await skillsMod.installSkills({ ...opts, scope: req.scope ?? opts.scope, agents: req.agents ?? [], allAgents: !(req.agents && req.agents.length) }, false, reporter);
                    return { ok: true, title, lines: reporter.lines };
                }
                if (req.action === "fix-path") {
                    // No selection means every supported tool; persist config + PATH globally.
                    const tools = req.agents && req.agents.length ? req.agents : acct.TOOL_NAMES;
                    let ok = true;
                    for (const t of tools) {
                        const result = ensureLaunchable(t, req.scope ?? "global");
                        if (result.ok) reporter.success(result.message); else { reporter.warn(result.message); ok = false; }
                    }
                    return { ok, title, lines: reporter.lines };
                }
                const done = await setupGitHooks({ ...opts, protections: req.protections, force: true }, false, reporter);
                return { ok: done, title, lines: reporter.lines };
            } catch (err) {
                reporter.error(`Error: ${(err as Error).message}`);
                return { ok: false, title, lines: reporter.lines };
            }
        },
    });

    // Connecting an account must run the tool's own login flow, which needs the
    // terminal the TUI owns; so the hub closes, we run the login here, then reopen.
    let action: HubExitAction | null = await runHomeTui(buildCtx());
    while (action?.type === "connect" || action?.type === "ssh-connect") {
        // Connecting an account runs its login flow; an SSH connect/tunnel spawns ssh. Both
        // need the terminal the TUI owns, so run here in the freed terminal, then reopen.
        if (action.type === "connect") await loginWithSync(action.tool, action.account);
        else { const ssh = await import("./ssh"); await connectSsh(ssh, action.alias, { tunnelOnly: action.tunnel }); }
        action = await runHomeTui(buildCtx());
    }
    // "Update now" from the hub: run the full update (skills + npm) in the freed
    // terminal (the running binary is about to be replaced, so do not reopen the hub).
    if (action?.type === "update") { await runUpdateCli(version); return; }
    await updater.notifyUpdate(version, interactive);
}
