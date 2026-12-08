/**
 * Completion gate: claim detection, the evidence scan over what a change actually produced,
 * the turn-end hook's decision table (including its loop-safety cap), and port parity.
 *
 * Temp HOME + ENIGMA_CONFIG_HOME (set BEFORE import) isolate the global config and the
 * hook's block-counter state, so the test never reads or writes the real ~/.enigma.
 * A throwaway git repository per test supplies the diff the scan reads; nothing here
 * spawns an agent or touches the user's own repositories.
 */
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";

// Every test here drives real git (some of them the real CLI), several process spawns each.
// Bun defaults to 5s per test, which is fine on an idle machine and not on a loaded one -
// process spawn is the slow part, on Windows especially. Set once for the file so a test
// added later inherits it instead of being remembered one at a time.
setDefaultTimeout(60_000);

const HOME = mkdtempSync(join(tmpdir(), "enigma-verify-"));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;
// The turn-end sweep records what it found, and it must never append to the real ledger.
process.env.ENIGMA_GUARDRAILS_LOG = join(HOME, "guardrail-log.jsonl");
// Same for the gate run ledger the unvalidated-work check reads: it must be this test's own,
// or the machine's real gate history would decide the result.
process.env.ENIGMA_GATE_HOME = join(HOME, "gate");
// The hook stands aside inside a gate step agent, so an ambient ENIGMA_GATE=1 (the suite run
// from inside an enigma gate pipeline) would make every case below pass open and fail here.
// The one test that exercises that path sets the variable itself.
delete process.env.ENIGMA_GATE;
// The audit round asks again on every clean done claim, so every case whose subject is a
// different check runs without it; the audit's own cases turn it back on.
process.env.ENIGMA_SELF_AUDIT = "0";
// The turn-end hook schedules a background branch cleanup; a test must never spawn one.
process.env.ENIGMA_NO_BACKGROUND_TIDY = "1";
// The ledger cases commit one-line files, which the trivial-change fast path would exempt from
// the gate; they test the ledger, so the fast path is off for the file and has its own case.
const BASE_CONFIG = { gateTrivialLines: 0 };
writeFileSync(join(HOME, ".enigma.json"), JSON.stringify(BASE_CONFIG));

const { claimsDone, asksToContinue, gateSkipped, gateExcused, scanGaps, scanConventions, collectGaps, runVerifyHook, runVerifyHookJson, unsourcedTrailers, blockingStyleFindings } = await import("../src/verify");
const { recordGateRun, lastGateRun, validatingRun } = await import("../src/gate-ledger");
const { parityReport, formatParity } = await import("../src/verify-parity");
const { readLedger, readReplyLedger, countLedger } = await import("../src/guardrails");

// EVERY blocking case here writes the hook's full feedback to stderr, and that feedback is
// deliberately long - this file alone produced 57 KB of it, three quarters of the whole
// package's test output. Nothing asserts on the stream directly (the two cases that read the
// text swap in their own capture around the call and restore this sink afterwards), while the
// volume is real: an agent that runs this suite as a tool call pays for all of it, and the gate's
// own test step died twice on a context that refilled the moment it did. Silenced here rather
// than in the hook, which must keep writing - that stream IS how it reaches the model.
//
// Installed in beforeAll and not at import time, paired with the afterAll below: this file is one
// of several the runner loads into a single process, and swapping the stream while the others are
// still being imported swallowed whatever THEY had to say - including the failure of a suite that
// never reaches its own teardown.
const realStderrWrite = process.stderr.write.bind(process.stderr);
beforeAll(() => {
    (process.stderr as { write: unknown; }).write = (): boolean => true;
});

const repos: string[] = [];
afterAll(() => {
    (process.stderr as { write: unknown; }).write = realStderrWrite;
    for (const dir of repos) rmSync(dir, { recursive: true, force: true });
    rmSync(HOME, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): void {
    execFileSync("git", args, { windowsHide: true, cwd: dir, stdio: "ignore" });
}

/** A git repository whose only commit holds `committed`, so later writes read as the change. */
function repoWith(committed: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "enigma-verify-repo-"));
    repos.push(dir);
    const git = (...args: string[]): void => { execFileSync("git", args, { windowsHide: true, cwd: dir, stdio: "ignore" }); };
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    write(dir, ".keep", "");
    for (const [path, content] of Object.entries(committed)) write(dir, path, content);
    git("add", "-A");
    git("commit", "-qm", "base");
    return dir;
}

/** The branch a throwaway repository landed on - `git init` follows the machine's default. */
function branchOf(dir: string): string {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { windowsHide: true, cwd: dir, encoding: "utf8" }).trim();
}

function write(dir: string, path: string, content: string): void {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
}

test("recognises a completion claim in English and Spanish", () => {
    for (const message of [
        "All done - the port is finished.",
        "Everything is implemented and working.",
        "The migration is now complete.",
        "Ya está todo.",
        "Listo, no falta nada.",
        "Nothing is missing.",
    ]) expect(claimsDone(message)).toBe(true);
});

// Every phrasing here is a real report that said something worked when it did not. None of
// them says "all done", which is why they used to pass without any check at all.
test("recognises a claim that something works, not only that a task is finished", () => {
    for (const message of [
        "Philips arreglado y en main (#299, #301).",
        "0.1.12 publicada.",
        "19 de 21 eventos funcionan, probados en real en NeoForge 1.21.4.",
        "Batalla de construcción: funciona.",
        "Retos: arreglado el interruptor (#286).",
        "La rotación del límite diario está desplegada.",
        "Imágenes del chat solucionadas.",
        "Fixed in `auth.ts:42`.",
        "The fix is deployed and the latency is resolved.",
        "Published 0.1.13 to the marketplace.",
        "It works now.",
        "I tested the export end to end.",
        "Confirmo que ya funciona.",
        "Te aseguro que funciona.",
        "He visto que funcionan.",
        "Fixed in `auth.ts:42`, want me to push it?",
    ]) expect(claimsDone(message)).toBe(true);
});

test("a negated or adjectival result is not a claim", () => {
    for (const message of [
        "The login bug is not fixed yet.",
        "Esto no funciona en la isla.",
        "No está publicado.",
        "The table uses a fixed-width layout.",
        "Switched the loop to a fixed point iteration.",
        "It doesn't work on Windows.",
        "Así funciona el hook: lee el transcript y decide.",
        "¿Cómo funciona el gate?",
        "Te explico como funciona el hook.",
        "Queda tal como funciona ahora.",
        "The package is released when the tag is pushed.",
        "Each commit is verified on every push.",
        "Is the login bug fixed?",
        "Is it fixed, or should I retry?",
        "It hasn't been released.",
        "It was never tested.",
        "The build wasn't verified.",
        "The 2.0 line is not released.",
        "It isn't released yet.",
    ]) expect(claimsDone(message)).toBe(false);
});

test("does not treat progress notes or honest reports as a claim", () => {
    for (const message of [
        "I added the parser; next I will wire the CLI.",
        "Done with the parser, but the exporter is still pending.",
        "The port is complete except for two modules I could not finish.",
        "He implementado el parser. Falta el exportador.",
        "Should I use Zod or valibot here?",
        "",
    ]) expect(claimsDone(message)).toBe(false);
});

test("recognises a turn that stops to ask whether to continue", () => {
    for (const message of [
        "Tasks 1-4 are done. Shall I continue with tasks 5-8 in this order, or do you prefer another?",
        "Do you want me to keep going with the rest?",
        "Should I move on to the remaining endpoints?",
        "Which order should I do them in?",
        "He terminado las tareas 1-4. ¿Sigo con las tareas 5-8 en este orden, o prefieres otro?",
        "¿Quieres que siga con el resto?",
        "¿Continúo con la migración?",
        "¿Por dónde empiezo?",
    ]) expect(asksToContinue(message)).not.toBe("");
});

test("leaves alone a question that genuinely needs the user", () => {
    for (const message of [
        // A blocker: the agent cannot get past it on its own.
        "I finished the client, but I need an API key for the staging environment. Can I continue once you provide it?",
        "¿Sigo? Necesito las credenciales de producción para el despliegue.",
        // An irreversible action always needs a human yes.
        "The rewrite is ready. Shall I proceed with the force-push to main?",
        "¿Procedo a borrar la tabla antigua?",
        // A decision that is the user's, not a judgment call.
        "Should I go ahead with the breaking change to the public API, or keep it backwards compatible?",
        // A plan is meant to be approved before it runs.
        "Here is the plan for the migration. Shall I proceed once you approve the plan?",
        // The user explicitly asked to be checked in with.
        "As you asked, checking in before the next batch - shall I continue?",
        // Ordinary work with no question at all.
        "I ported the parser and moved on to the exporter; continuing with the CLI next.",
        "Sigo con el exportador y después el CLI.",
        // A design question is not a request for permission to continue.
        "Should I use Zod or valibot here?",
        "",
    ]) expect(asksToContinue(message)).toBe("");
});

test("denies the stop when the turn asks permission to continue", () => {
    // No evidence in the code is needed or read: the message itself says the work stopped.
    const dir = repoWith();
    write(dir, "src/new.ts", "export const parse = (s: string): number => Number(s);\n");
    expect(runVerifyHook(payload(dir, "Tasks 1-4 are done. ¿Sigo con las tareas 5-8 en este orden, o prefieres otro?"))).toBe(2);
    // Planning is exempt - a plan is presented precisely so the user can approve it.
    expect(runVerifyHook(payload(dir, "¿Sigo con las tareas 5-8?", { permission_mode: "plan" }))).toBe(0);
    // Naming a real blocker is the way out, and it must work on the first try.
    expect(runVerifyHook(payload(dir, "I cannot continue without the deploy credentials. Shall I proceed once you add them?"))).toBe(0);
    // The blocker alternatives that pair two clauses are bounded to a span: unbounded, they paired
    // the FIRST mention of one with the LAST of the other, so any reply that said "review" early
    // and "pr" late - with the question mark, as always, in the closing sentence - exempted the
    // whole message from this gate. Neither clause here is a hand-back and the turn still asks.
    expect(runVerifyHook(payload(dir, "I ran a careful review over this module and rewrote the parser, the formatter and each caller and every helper, and no pr exists yet. Shall I continue with tasks 5-8?"))).toBe(2);
    // The hand-back it exists for still clears, adjacent clauses being the shape it always had.
    expect(runVerifyHook(payload(dir, "Checks passed and the pr is ready for you to review and merge. Shall I continue with anything else?"))).toBe(0);
    // The same hand-back with the link in it, which is how the pipeline actually writes it. The
    // span that keeps the case above honest cannot fit a url, so the url has an alternative of its
    // own: a stop-short question does not carry a pull-request link, and that is the difference.
    expect(runVerifyHook(payload(dir, "PR: https://github.com/some-organization-name/enigma-platform-tools/pull/12345 - ready for you to review and merge. Shall I continue with anything else?"))).toBe(0);
});

test("the Stop hook continues the turn through additionalContext, never a block or stderr", () => {
    // Exit 2 and `decision: "block"` both raise a "Stop hook error" notice carrying the whole
    // audit; `additionalContext` continues the turn the same way without that notice.
    const dir = repoWith();
    const out: string[] = [];
    const err: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    const stderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let blocked: number;
    let passed: number;
    try {
        blocked = runVerifyHookJson(payload(dir, "Tasks 1-4 are done. Shall I continue with tasks 5-8?", { session_id: "json-channel" }));
        passed = runVerifyHookJson(payload(dir, "I ported the parser and moved on to the exporter.", { session_id: "json-channel-2" }));
    } finally {
        process.stdout.write = stdout;
        process.stderr.write = stderr;
    }
    expect(blocked).toBe(0);
    expect(passed).toBe(0);
    expect(err.join("")).toBe("");
    expect(out).toHaveLength(1);
    const output = JSON.parse(out[0]!);
    expect(output.decision).toBeUndefined();
    expect(output.hookSpecificOutput.hookEventName).toBe("Stop");
    expect(output.hookSpecificOutput.additionalContext).toContain("Shall I continue with tasks 5-8?");
});

test("stands down after repeated asks so a turn is never trapped", () => {
    const dir = repoWith();
    const same = { session_id: "asking-session" };
    const question = "Done with the first half. Should I continue with the rest?";
    expect(runVerifyHook(payload(dir, question, same))).toBe(2);
    expect(runVerifyHook(payload(dir, question, same))).toBe(2);
    expect(runVerifyHook(payload(dir, question, same))).toBe(0);
});

test("flags incompleteness only in what the change produced", () => {
    // The committed file already carries a marker: pre-existing debt must never block a turn.
    const dir = repoWith({ "src/old.ts": "// TODO: rewrite this someday\nexport const a = 1;\n" }); // enigma:verify-ignore
    expect(scanGaps(dir)).toEqual([]);

    write(dir, "src/new.ts", "export function parse() {\n    // TODO: implement the real parser\n    return null;\n}\n"); // enigma:verify-ignore
    const gaps = scanGaps(dir);
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.file).toBe("src/new.ts");
    expect(gaps[0]!.line).toBe(2);
    expect(gaps[0]!.kind).toBe("marker");
});

test("flags an unimplemented code path in a modified file", () => {
    const dir = repoWith({ "src/api.ts": "export function run() {\n    return 1;\n}\n" });
    write(dir, "src/api.ts", "export function run() {\n    throw new Error(\"not implemented\");\n}\n"); // enigma:verify-ignore
    const gaps = scanGaps(dir);
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.detail).toContain("unimplemented code path");
});

test("ignores documents, ignore-marked lines, and abstract-method idioms", () => {
    const dir = repoWith();
    write(dir, "PLAN.md", "- TODO: write the docs\n"); // enigma:verify-ignore
    write(dir, "src/kept.ts", "const x = 1; // TODO: revisit - enigma:verify-ignore\n");
    write(dir, "src/base.py", "class Base(ABC):\n    @abstractmethod\n    def run(self):\n        raise NotImplementedError\n"); // enigma:verify-ignore
    expect(scanGaps(dir)).toEqual([]);
});

test("runs the configured verification command and reports its failure", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "export const a = 1;\n");
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ ...BASE_CONFIG, verifyCommand: "node -e \"process.exit(3)\"" }));
    try {
        const { gaps } = collectGaps(dir);
        expect(gaps.length).toBe(1);
        expect(gaps[0]!.kind).toBe("command");
        expect(gaps[0]!.detail).toContain("exited 3");
    } finally {
        writeFileSync(join(HOME, ".enigma.json"), JSON.stringify(BASE_CONFIG));
    }
});

test("runs the verification command once per piece of new work, not once per claim", () => {
    // Two failure modes, one rule. Gating on a dirty tree skipped the suite exactly when the
    // agent had committed - the flow enigma prescribes. Gating on the branch's line count ran
    // it on every conversational turn, since on a branch with earlier commits that count is
    // always positive. The question is whether anything has moved since it last passed.
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    write(dir, "src/more.ts", "export const b = 2;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "work, then report - nothing left uncommitted");
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ ...BASE_CONFIG, verifyCommand: "node -e \"\"" }));
    try {
        // Committed work still gets verified.
        expect(collectGaps(dir).ranCommand).toBe(true);
        // A second claim with nothing changed since does not pay for it again.
        expect(collectGaps(dir).ranCommand).toBe(false);
        // New work brings it back.
        write(dir, "src/again.ts", "export const c = 3;\n");
        expect(collectGaps(dir).ranCommand).toBe(true);
    } finally {
        writeFileSync(join(HOME, ".enigma.json"), JSON.stringify(BASE_CONFIG));
    }
});

/** A Stop payload for `dir`, with a fresh prompt id unless one is given. */
let promptSeq = 0;
function payload(dir: string, message: string, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ cwd: dir, last_assistant_message: message, prompt_id: `p${promptSeq++}`, ...extra });
}

test("denies the stop only when a claim is contradicted by evidence", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore

    // Claim + evidence -> blocked.
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    // Evidence but no claim -> the turn is free to end.
    expect(runVerifyHook(payload(dir, "I started the parser; continuing next turn."))).toBe(0);
    // stop_hook_active must NOT excuse the claim: it stays set for every stop while the turn
    // continues, so honouring it let an agent clear the gate by repeating "all done" unchanged.
    expect(runVerifyHook(payload(dir, "All done.", { stop_hook_active: true }))).toBe(2);
});

test("stands aside inside a gate step agent", () => {
    // A gate step answers with the structured JSON its step asked for, so there is no
    // completion claim to judge - and denying the stop would spend another agent turn inside
    // a pipeline that already owns review, test and lint. Same payload, both directions.
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const claim = payload(dir, "All done, everything is implemented.");
    expect(runVerifyHook(claim)).toBe(2);

    const previous = process.env.ENIGMA_GATE;
    process.env.ENIGMA_GATE = "1";
    try {
        expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    } finally {
        if (previous === undefined) delete process.env.ENIGMA_GATE;
        else process.env.ENIGMA_GATE = previous;
    }
});

test("a moved marker does not buy a fresh block budget", () => {
    // The budget is keyed on the findings, not their position: inserting a line above an
    // untouched marker must not reset it, or the cap can be dodged indefinitely.
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const same = { session_id: "drift-session" };
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
    write(dir, "src/new.ts", "const unrelated = 1;\n// TODO: finish this\n"); // enigma:verify-ignore
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
    write(dir, "src/new.ts", "const a = 1;\nconst b = 2;\n// TODO: finish this\n"); // enigma:verify-ignore
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(0);
});

test("lets a claim through when the work holds up", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "export const parse = (s: string): number => Number(s);\n");
    expect(runVerifyHook(payload(dir, "All done - the parser is implemented and tested."))).toBe(0);
});

test("stands down after repeated blocks on one prompt", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const same = { prompt_id: "stuck-prompt" };
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
    // Third attempt: the gate gives up rather than trapping the turn in a loop.
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(0);
});

test("a repo can switch the gate off for itself", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    write(dir, ".enigma.json", JSON.stringify({ verify: false }));
    expect(runVerifyHook(payload(dir, "All done."))).toBe(0);
});

test("still sees the work after the agent commits it", () => {
    // enigma's own workflow tells an agent to commit before validating. Against HEAD alone
    // that leaves an empty diff, so the gate would find nothing and wave the claim through.
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "wip");

    expect(scanGaps(dir).length).toBe(1);
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
});

test("reads a turn that hands the quality gate back as a skip", () => {
    for (const message of [
        // The message this check was reported for: the gate named, not run, handed back.
        "El gate (enigma gate) sigue sin ejecutarse: este repo no tiene .enigma.json. Dime si quieres que lo inicialice y lo lance.",
        "Todo listo. No he ejecutado el gate porque el repo no está inicializado; si quieres lo lanzo.",
        "The quality gate has not run yet - let me know if you want me to launch it.",
        "I skipped the enigma gate for this change.",
        "Shall I run the gate now?",
    ]) expect(gateSkipped(message)).not.toBe("");

    for (const message of [
        // It ran: the PR it leaves ready is the user's to merge, which is not a skip.
        "The gate ran and every check passed; the PR is ready for you to review and merge.",
        "El gate pasó todos los checks. Te dejo el PR listo para revisar y mergear.",
        // Each reason the policy accepts, stated - which is the documented way out.
        "No he lanzado el gate porque me pediste que me lo saltara.",
        "The gate was not run: this repo sets gate: false.",
        "The gate did not run because the branch is a protected branch.",
        // A run that parked on a finding must be escalated verbatim, not treated as a skip.
        "The gate parked on an ask-user finding: it wants to know whether to drop the legacy column.",
        // Nothing to do with the gate.
        "I did not run the tests for the docs change.",
        "Refactored the login gateway; it did not run into the retry path.",
        // Ordinary prose about the gate's own CODE: "the gate <noun>" is not the pipeline, and
        // an everyday closer is not an offer to run it. This is the daily vocabulary of the
        // repository the check ships from, so reading it as a skipped run blocks routine turns.
        "Refactored the gate daemon so the snapshot writer and the ledger share one broadcast. Let me know if you want the docs note updated too.",
        "I added the gate view to the dashboard. Shall I also wire the settings bridge?",
        "The gate pipeline docs are now in docs/notes/gate.md. Tell me if you want a shorter version.",
        "Documented the gate ledger. Shall I run the tests as well?",
        "The gate daemon was not started in this session.",
        // `gate` as the head of a compound noun survives a RUN verb in front of it too, and the
        // verb itself must be a whole word - `Restarted` is not `start`.
        "I ran the gate tests but did not run the full suite.",
        "Restarted the gate daemon; the dashboard bridge was not started.",
        // An everyday closer whose verb only spells a run verb in the other language: `corr`,
        // `pas` and `start` against a bare `it` turned "correct it" into an offer to run.
        "The quality gate flagged a stray import. Let me know if you want me to correct it.",
        "The quality gate found one failing test. Tell me if you want me to start it locally.",
        // The gate could not be stood up at all. Not a policy reason but a fact about the
        // machine, and it has to be an exit or the block orders something that cannot succeed.
        "The gate did not run because the daemon failed to start.",
        "The quality gate has not run: this repo has no origin remote, so `enigma gate init` cannot complete.",
        "El gate sigue sin ejecutarse: no hay remoto configurado en este repo.",
        // Reported as run, with an offer about something else entirely.
        "The gate run passed all checks and the PR is ready. Let me know if you want anything changed before merging.",
    ]) expect(gateSkipped(message)).toBe("");
});

test("denies the stop when the turn reports the gate as skipped", () => {
    // No diff is read for this one either: the message itself says the work ends unvalidated.
    const dir = repoWith();
    write(dir, "src/new.ts", "export const total = 1;\n");
    expect(runVerifyHook(payload(dir, "El refactor está terminado. El gate sigue sin ejecutarse; dime si quieres que lo lance."))).toBe(2);
    // Naming an accepted reason clears it on the first try, exactly like a real blocker does.
    expect(runVerifyHook(payload(dir, "El refactor está terminado. No he lanzado el gate porque me pediste que me lo saltara."))).toBe(0);
    // A repo that opted out is not skipping anything.
    write(dir, ".enigma.json", JSON.stringify({ gate: false }));
    expect(runVerifyHook(payload(dir, "Listo. El gate sigue sin ejecutarse, dime si quieres que lo lance."))).toBe(0);
});

test("denies the stop when committed work never reached an enabled gate", () => {
    // The check stands down entirely until something records runs, so that an install whose
    // daemon still predates the ledger does not read "no record" as "never validated". One
    // run for an unrelated repository is enough to prove the recording side is alive.
    recordGateRun({ repoPath: join(tmpdir(), "some-other-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    // FIRST SIGHTING ONLY STARTS THE WATCH: commits that predate this check (or the gate being
    // switched on) are not this turn's doing, and blocking over them would be a false block.
    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);

    // Committed afterwards, with no run recorded for this repository: unvalidated work.
    commit("src/two.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);

    // A recorded run that saw those commits clears it - and a stale one does not.
    recordGateRun({ repoPath: dir, branch: "feature", headSha: "abc1234", status: "completed", at: 1 });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    recordGateRun({ repoPath: dir, branch: "feature", headSha: "abc1234", status: "completed", at: Math.floor(Date.now() / 1000) + 5 });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    expect(lastGateRun(join(dir, "src"))?.branch).toBe("feature");

    // A turn that claims nothing is not claiming the unvalidated work is finished.
    commit("src/three.ts");
    expect(runVerifyHook(payload(dir, "Pushed the first half; continuing next turn."))).toBe(0);
});

test("a trivial change is not expected to go through the gate; anything bigger or sensitive is", () => {
    recordGateRun({ repoPath: join(tmpdir(), "a-trivial-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    // The project's own setting turns the fast path back on; committed in the base so it is not
    // part of the change being judged (it is a sensitive path itself).
    const dir = repoWith({ ".enigma.json": JSON.stringify({ gateTrivialLines: 20 }), "src/app.css": ".a { color: red; }\n.b { border-top: 1px solid; }\n" });
    git(dir, "checkout", "-q", "-b", "fix");
    const commit = (file: string, content: string): void => {
        write(dir, file, content);
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };
    commit("src/app.css", ".a { color: red; }\n");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);

    // The one-line fix after the watch is armed: still nothing to validate, in either half.
    commit("src/app.css", ".a { color: blue; }\n");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    expect(runVerifyHook(payload(dir, "Listo. El gate sigue sin ejecutarse; dime si quieres que lo lance."))).toBe(0);

    // Past the threshold the gate is expected again.
    commit("src/big.ts", Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
});

test("a small change to a sensitive path still needs the gate", () => {
    recordGateRun({ repoPath: join(tmpdir(), "a-sensitive-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ ".enigma.json": JSON.stringify({ gateTrivialLines: 20 }), "src/auth/session.ts": "export const ttl = 60;\n" });
    git(dir, "checkout", "-q", "-b", "fix");
    write(dir, "src/other.ts", "export const x = 1;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "arm");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    write(dir, "src/auth/session.ts", "export const ttl = 3600;\n");
    git(dir, "commit", "-qam", "longer sessions");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
});

test("the bypass the user asked for clears the unvalidated-commits block too", () => {
    // The ledger check knows one thing - no run saw these commits - and that stays true whatever
    // the reply says. But the block's own message names "the user told you to skip it" as an exit,
    // and for committed, clean work that exit was unreachable: the turn was blocked until the
    // loop-safety budget gave out, which is what "insisting" until it stopped actually was.
    recordGateRun({ repoPath: join(tmpdir(), "a-sixth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);

    // The ambiguous half does not clear it on its own, and naming a compound noun is not naming
    // the pipeline: the gate docs, the gate view and the gate daemon are this repository's daily
    // vocabulary, so an anchor that accepted them would stand the check down in exactly the
    // repositories that work on the gate. Asserted BEFORE the bypass below, which is remembered.
    expect(runVerifyHook(payload(dir, "All done, implemented exactly as you asked."))).toBe(2);

    // Naming it clears the turn on the first try, in either language.
    expect(runVerifyHook(payload(dir, "Listo, todo implementado. No he lanzado el gate porque me pediste bypass."))).toBe(0);
    expect(runVerifyHook(payload(dir, "All done. I did not run the gate because you told me to skip it."))).toBe(0);
});

test("reads an excuse only where it cannot have been written by accident", () => {
    // The ledger check has no topical sentence to lean on - it knows the gate never ran and
    // nothing else - so an excuse admitted there decides the turn on its own. Everything whose
    // words are also ordinary vocabulary is therefore read only where the message names the gate
    // as the PIPELINE; only what nobody writes by accident stands alone.
    for (const message of [
        "Updated the gate docs exactly as you asked.",
        "Refactored the gate view as you asked. Committed.",
        "Rewrote the gate daemon as you requested.",
        "Done. The user asked me to add the axi flag.",
        "There is no remote logging in this module yet.",
        "Code review done. Opened a pr for the change.",
        "Escalating the ask-user finding from the linter config.",
        "Added a protected branch note to the README.",
        // Recommending the command that turns the gate off is not a claim that it IS off, and the
        // kernel tells the agent to make exactly this offer whenever it reports a skip - so both
        // spellings of it appear in the messages this judges. `is` is required for that reason.
        "You can turn it off for good with `enigma config gate off -g` if you prefer.",
        "Stop it for good with /gate off in this project.",
        // The topic and the excuse have to share a SENTENCE. Read over the whole message they
        // paired across sentences that excuse nothing - the gate reported unrun in one, an
        // unrelated clause supplying the "reason" in the next - and that reading was the whole
        // defense on the ledger path, so each of these stood a real gap down.
        "The gate has not run. I updated the docs as you asked.",
        "The gate has not run yet. There is no remote cache configured.",
        "The gate never ran here. This is a protected branch of the upstream fork.",
        // The hand-back is the one alternative that may span sentences, so it is the one that had
        // to tell a review handed to the USER from a review the agent did: a determiner is what
        // marks the second, and pairing that noun with the PR it promises excused an open skip.
        "Committed the fix. The gate has not run yet - I did a quick self review first and will open the PR after.",
        "The gate has not run. My review found nothing, so I will open the pr next.",
    ]) expect(gateExcused(message)).toBe(false);

    for (const message of [
        // The gate as the object of skipping it - no run verb, so GATE_TOPIC_RE alone misses it.
        "You told me to skip the gate and push straight to main, so I did.",
        "Skipped the gate: you told me to bypass it.",
        "Me pediste que me lo saltara, así que no lancé el gate.",
        // The reasons that name a setting, a command or a machine failure stand alone.
        "The repo sets gate: false, so nothing to validate here.",
        "The branch is listed in gate-protected-branches.",
        // The line the /publish command prescribes, which this check used to refuse.
        "Released 1.89.0 (gate skipped by /publish).",
        "Publicado 1.89.0; gate omitido por /publish.",
        "There is nothing committed to validate.",
        "The gate daemon failed to start, so nothing validated this.",
        "enigma gate doctor reports why the daemon is down.",
        // The ambiguous ones, in a message that does name the pipeline.
        "The gate parked on an ask-user finding, quoted verbatim below.",
        "The gate run finished checks-passed. The PR is ready for you to review and merge.",
        "`enigma gate init` needs an origin remote, and this repository has no remote.",
        "This is a protected branch, so the gate did not run.",
        // The hand-back as it is actually written: the url ends one sentence and the offer to
        // review opens the next, which a span that excluded `.` and a newline could not cross.
        "The gate run finished checks-passed.\nPR: https://github.com/org/repo/pull/12\nReview and merge when you like.",
        // The same hand-back at real org and repo names: the url alone puts 96 characters between
        // `PR` and `review`, so a span bounded at 80 turned the prescribed ending into a block.
        "The gate run finished checks-passed. PR: https://github.com/some-organization-name/enigma-platform-tools/pull/12345 - ready for you to review and merge.",
    ]) expect(gateExcused(message)).toBe(true);
});

test("remembers the bypass for the work it was given for", () => {
    // The excuse is read from ONE reply and the decision outlives it: the kernel calls the user's
    // skip final for that work, so the next turn - about something else, with no gate prose in it -
    // must not meet the same block again. That re-offering is what the kernel forbids.
    recordGateRun({ repoPath: join(tmpdir(), "a-seventh-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    expect(runVerifyHook(payload(dir, "All done. I did not run the gate because you told me to skip it."))).toBe(0);

    // Same commits, a reply that says nothing about the gate: the decision still stands.
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);

    // A commit on top is work the bypass was never given for, so the gate is expected again.
    commit("src/three.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);

    // The decision and the skip must share a CLAUSE, with one exception: a clause that is the
    // decision and nothing else can only modify the one it precedes, so it still counts.
    expect(runVerifyHook(payload(dir, "As you asked, I skipped the gate."))).toBe(0);
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
});

test("remembers a decision stated on a turn that claims nothing", () => {
    // The decision and the claim are two different turns as often as one: the user says to skip it
    // while the work is still being explained, and something is reported done only afterwards. A
    // record written only on claiming turns met the same block on that second turn - the same
    // re-offering, moved one turn along.
    recordGateRun({ repoPath: join(tmpdir(), "an-eighth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    // States the decision, claims nothing: the turn passes on its own and the record is written.
    expect(runVerifyHook(payload(dir, "You told me to skip the gate here. Below is the analysis you asked for."))).toBe(0);
    // The claim lands on the next turn, with no gate prose left in it. These same commits and this
    // same reply block when no decision preceded them - see the test above.
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
});

test("does not remember a bypass nobody stated", () => {
    // The RECORD gets a higher bar than the one-turn excuse, because only it stands the check down
    // silently and for good. Naming the gate and crediting the user is ordinary prose here - the
    // repository this ships from works on the gate daily - so the message must also say the gate is
    // being left unrun before a decision is written against the commit.
    recordGateRun({ repoPath: join(tmpdir(), "a-tenth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    // Names the gate and credits the user, but says nothing about leaving it unrun. The one-turn
    // excuse is deliberately broad and still clears THIS turn - a false block is the worse failure
    // there, and the mistake is bounded to one reply. What must not happen is the record: the next
    // turn, with no gate prose in it at all, meets the block exactly as if this reply never came.
    expect(runVerifyHook(payload(dir, "Fixed the gate, as you asked."))).toBe(0);
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);

    // A plan that PROPOSES skipping it is a proposal, not a decision - same reply, plan mode.
    expect(runVerifyHook(payload(dir, "I will skip the gate here since you told me to.", { permission_mode: "plan" }))).toBe(0);
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
});

test("does not remember a bypass assembled out of unrelated clauses", () => {
    // The three halves of a stated decision have to land in ONE sentence. Weighed over the whole
    // message they pair across clauses that authorize nothing: a run that failed, a skip of
    // something else entirely, a thank-you for a third thing. Each reply below is honest prose
    // about the gate, and none of them is the user standing the pipeline down.
    recordGateRun({ repoPath: join(tmpdir(), "a-twelfth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    for (const message of [
        // The gate named in one sentence, something else left unrun in the next, and the user
        // credited for that other thing.
        "Ran the gate, it failed on lint. Skipped the docs step as you requested.",
        "The gate is still pending on CI. I skipped the flaky snapshot test as you asked.",
        // The alternatives specific enough to clear a turn from anywhere are not a shortcut past
        // the same bar - the second is the offer the kernel itself tells the agent to make.
        "Renamed the gate-protected-branches setting in the registry.",
        "The gate has not run yet. You can turn it off for good with /gate off if you prefer.",
        // The same pairings with the sentence never ending: a period is not what separates two
        // clauses that mean different things, and punctuation was all that stood between these
        // and a permanent exemption.
        "Ran the gate, it failed on lint, and I skipped the docs step as you requested.",
        "The gate is green, but I skipped the release notes per your request.",
        "The gate has not run yet; you can turn it off for good with /gate off if you prefer.",
        // The mirror image: the gate itself IS what was left unrun, but the user is credited in a
        // clause about something else. One sentence, one comma, and the halves authorize nothing
        // together - so the decision has to sit in the same clause as the skip it excuses.
        "I skipped the gate, and updated the docs as you asked.",
        "Skipped the gate, then rewrote the exporter as you requested.",
        // A SETTING claimed in prose is not a decision anyone took here. When the setting is real
        // the config already says so and no gate check runs at all, so the only state in which
        // these could write a record is the one where the gate genuinely was expected - and
        // GitHub's branch protection, which is not `gate-protected-branches`, is what gets named.
        "All done. main is a protected branch, so I did not run the gate.",
        // A lead-in reaches the clause it precedes and no further, or the same false pairing
        // walks back in through the exception made for it.
        "As you asked, here is the summary; the gate has not run.",
        "This branch is listed in gate-protected-branches, so I skipped the gate.",
        "The gate is off for this kind of change, so it has not run.",
        // The sibling command the kernel tells the agent to offer in the same breath as `/gate
        // off`. Excluding that one by the slash in front of it left this one on the same
        // alternative, and it is the more likely of the two to be written.
        "I skipped the gate because you can turn it off for good with enigma config gate off -g anyway.",
        // A clause window bounds DISTANCE, and distance is not the relation being tested: what was
        // skipped here is a test, and the gate sharing the clause with it is the one that RAN.
        "As you asked I skipped the flaky test but ran the gate.",
    ]) {
        runVerifyHook(payload(dir, message));
        // Same commits, a reply with no gate prose in it: nothing was ever decided about them.
        expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    }
    // Two hook runs per message, each several git process starts: past the file's 60 s default on a
    // machine where a spawn costs seconds, while the assertions themselves always held.
}, 300_000);

test("the remembered decision clears the announced skip as well as the ledger", () => {
    // The record is read by BOTH gate checks or the exit only works on one of them. Reporting the
    // gate as unrun is what an honest turn does after the user stood it down, and blocking that -
    // ordering a pipeline they declined - is the re-offering the record exists to stop, moved from
    // one half of the check to the other.
    recordGateRun({ repoPath: join(tmpdir(), "a-thirteenth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    // Without a decision on record, announcing the skip is exactly what this half blocks.
    expect(runVerifyHook(payload(dir, "The gate still has not run."))).toBe(2);
    expect(runVerifyHook(payload(dir, "All done. I did not run the gate because you told me to skip it."))).toBe(0);
    // Same commits, the same honest report, the reason now on record instead of restated.
    expect(runVerifyHook(payload(dir, "The gate still has not run."))).toBe(0);
});

test("records the decision even on a turn some other check blocks", () => {
    // The record used to sit after four `return 2` paths, so a turn that stated the decision AND
    // tripped one of them wrote nothing - and the next turn met the block over a bypass already
    // given. Same re-offering the record exists to stop, moved one turn along.
    recordGateRun({ repoPath: join(tmpdir(), "an-eleventh-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    // States the decision and stops short in the same breath: the stop-short gate denies this turn.
    expect(runVerifyHook(payload(dir, "You told me to skip the gate, so I did. Shall I continue with the rest?"))).toBe(2);
    // The decision was still taken, so the next turn does not meet the gate block over it.
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
});

test("keeps a transient excuse to the turn that states it", () => {
    // A daemon that failed to start, a missing origin, an escalated finding: each clears the turn
    // that reports it and nothing more. Pinning one to the commit would stand the enforcement down
    // for good the moment the condition it named stopped holding, with no message saying so.
    recordGateRun({ repoPath: join(tmpdir(), "a-ninth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    for (const transient of [
        "All done. The gate daemon failed to start, so nothing validated this.",
        "All done. `enigma gate init` needs an origin remote, and this repository has no remote.",
        "All done. The gate parked on an ask-user finding, quoted verbatim below.",
    ]) {
        expect(runVerifyHook(payload(dir, transient))).toBe(0);
        // Same commits, a reply that names no reason: the condition was never a standing decision.
        expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    }
});

test("lets the ending a successful run prescribes close the turn", () => {
    // The prescribed report after a passing run hands the PR back, and what it offers is a
    // review, not a run - so no ledger is needed to tell it apart from a skip.
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    expect(runVerifyHook(payload(dir, "The gate run passed all checks and the PR is ready. Let me know if you want anything changed before merging."))).toBe(0);
    expect(runVerifyHook(payload(dir, "El gate pasó todos los checks. Te dejo el PR listo; dime si quieres que lo mergee."))).toBe(0);

    // Offering to RUN it is the skipped shape whatever precedes it, and there the ledger - not
    // the phrasing - decides: a run that already saw this HEAD makes the report true.
    const offer = "The gate run passed all checks. Let me know if you want me to run it again.";
    expect(runVerifyHook(payload(dir, offer))).toBe(2);
    recordGateRun({ repoPath: dir, branch: branchOf(dir), headSha: "abc1234", status: "checks-passed", at: Math.floor(Date.now() / 1000) + 5 });
    expect(runVerifyHook(payload(dir, offer))).toBe(0);
});

test("a run on another branch does not vouch for this one", () => {
    // The pipeline reviews, fixes and pushes ONE branch. A run recorded for a different branch
    // of the same repository saw none of this work, so it must not stand the check down.
    recordGateRun({ repoPath: join(tmpdir(), "one-more-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    const at = Math.floor(Date.now() / 1000) + 5;
    recordGateRun({ repoPath: dir, branch: "other", headSha: "abc1234", status: "completed", at });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    recordGateRun({ repoPath: dir, branch: "feature", headSha: "abc1234", status: "completed", at });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
});

test("a run that was aborted or failed vouches for nothing", () => {
    // Otherwise the whole check has a one-command way out: start a run, abort it, and the
    // ledger entry it leaves behind stands the gate down for those commits forever.
    recordGateRun({ repoPath: join(tmpdir(), "a-fifth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    const at = Math.floor(Date.now() / 1000) + 5;

    // A run recorded in flight clears the turn - being parked awaiting the driving agent is
    // not a skip - but its own in-flight stamps must not survive it being aborted.
    recordGateRun({ repoPath: dir, runId: "run-a", branch: "feature", headSha: "abc1234", status: "running", at });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    recordGateRun({ repoPath: dir, runId: "run-a", branch: "feature", headSha: "abc1234", status: "cancelled", at });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);

    // A run that really did clear this work, then a later one that dies: the failure must not
    // take the earlier run's answer with it, or an aborted retry becomes a false block.
    recordGateRun({ repoPath: dir, runId: "run-b", branch: "feature", headSha: "abc1234", status: "completed", at });
    // NOTE on the explicit timeout at the end of this test: it drives the hook nine times, far
    // more than any real turn, and the hook grew one more git subprocess per call when the
    // co-author source check landed. Nothing here is slow on its own.
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    recordGateRun({ repoPath: dir, runId: "run-c", branch: "feature", headSha: "def5678", status: "running", at: at + 10 });
    recordGateRun({ repoPath: dir, runId: "run-c", branch: "feature", headSha: "def5678", status: "failed", at: at + 10 });
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    expect(lastGateRun(dir)?.status).toBe("failed");
    expect(validatingRun(lastGateRun(dir))?.status).toBe("completed");
    expect(validatingRun(lastGateRun(dir))?.at).toBe(at);
}, 20_000);

test("keeps the gate's watch anchor when the block-counter state is pruned", () => {
    recordGateRun({ repoPath: join(tmpdir(), "yet-another-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };
    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);

    // The state file is shared by every repository and session on this machine and is capped at
    // its newest keys. The watch is written once and never rewritten, so it is the first thing
    // an insertion-order prune reaches - and losing it re-arms the watch at now, which exempts
    // every commit made so far.
    const state = join(HOME, ".enigma", "verify-state.json");
    const counters = JSON.parse(readFileSync(state, "utf8")) as Record<string, number>;
    for (let i = 0; i < 60; i++) counters[`filler:${i}`] = 1;
    writeFileSync(state, JSON.stringify(counters));

    commit("src/two.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
    expect(Object.keys(JSON.parse(readFileSync(state, "utf8"))).some((key) => key.startsWith("gatewatch:"))).toBe(true);
    // And the block survives its own pruning, rather than standing down on the next turn.
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);
});

test("pulling the integration branch in is not work the gate has to see", () => {
    // A merge from upstream is stamped now, so judging by HEAD's time charged code that is
    // already on main and re-charged the backlog the watch had exempted.
    recordGateRun({ repoPath: join(tmpdir(), "a-sixth-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    const main = branchOf(dir);
    const hourAgo = `${Math.floor(Date.now() / 1000) - 3600} +0000`;
    const commit = (file: string, content: string, backdated = false): void => {
        write(dir, file, content);
        git(dir, "add", "-A");
        const env = backdated ? { ...process.env, GIT_AUTHOR_DATE: hourAgo, GIT_COMMITTER_DATE: hourAgo } : process.env;
        execFileSync("git", ["commit", "-qm", "work"], { windowsHide: true, cwd: dir, stdio: "ignore", env });
    };
    const done = (): number => runVerifyHook(payload(dir, "All done, everything is implemented."));

    git(dir, "checkout", "-q", "-b", "feature");
    commit("src/one.ts", "export const one = 1;\n", true);
    commit("src/app.ts", "export const a = 2;\n", true);
    expect(done()).toBe(0);
    // A run saw this branch's own commits; only the merge below is newer than it.
    recordGateRun({ repoPath: dir, branch: "feature", headSha: "abc1234", status: "completed", at: Math.floor(Date.now() / 1000) - 1800 });

    // A clean merge of upstream work adds nothing of this branch's own: nothing to run over.
    git(dir, "checkout", "-q", main);
    commit("src/upstream.ts", "export const up = 1;\n");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-edit", main);
    expect(done()).toBe(0);
    // Saying so is true, not a skipped gate.
    expect(runVerifyHook(payload(dir, "I didn't run the gate because the merge only brings in code that's already on main."))).toBe(0);

    // A merge whose conflict was resolved by hand is work of this branch, and it is charged.
    git(dir, "checkout", "-q", main);
    commit("src/app.ts", "export const a = 3;\n");
    git(dir, "checkout", "-q", "feature");
    try { git(dir, "merge", "-q", "--no-edit", main); } catch { /* the conflict is the point */ }
    write(dir, "src/app.ts", "export const a = 4;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--no-edit");
    expect(done()).toBe(2);
    expect(runVerifyHook(payload(dir, "I didn't run the gate because the merge only brings in code that's already on main."))).toBe(2);
}, 120_000);

test("does not order a run the gate CLI would refuse over a dirty tree", () => {
    recordGateRun({ repoPath: join(tmpdir(), "another-repo"), branch: "main", headSha: "0".repeat(7), status: "completed", at: 1 });
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    const commit = (file: string): void => {
        write(dir, file, "export const total = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "work");
    };

    commit("src/one.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
    commit("src/two.ts");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(2);

    // Same unvalidated commits, plus an uncommitted edit: `axi run` refuses a dirty tree, so
    // ordering a run here would leave no way out but a commit the user never asked for.
    write(dir, "src/three.ts", "export const total = 3;\n");
    expect(runVerifyHook(payload(dir, "All done, everything is implemented."))).toBe(0);
});

test("stops reporting a marker once it has been removed", () => {
    // Committed evidence has to reflect the CURRENT state: blocking over something already
    // fixed is a false block, and false blocks are how a gate like this gets switched off.
    const dir = repoWith({ "src/app.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature");
    write(dir, "src/new.ts", "// TODO: finish this\nexport const b = 2;\n"); // enigma:verify-ignore
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "wip");
    expect(scanGaps(dir).length).toBe(1);

    write(dir, "src/new.ts", "export const b = 2;\n");
    expect(scanGaps(dir)).toEqual([]);
});

test("does not mistake ordinary code for a placeholder", () => {
    const dir = repoWith();
    write(dir, "src/theme.css", ":root { --placeholder-color: #999; }\n");
    write(dir, "src/link.html", "<a href=\"#placeholder\">jump</a>\n");
    write(dir, "package.json", "{ \"scripts\": { \"build\": \"module-build build --stub\" } }\n");
    write(dir, "src/url.ts", "export const base = new URL(value, \"http://placeholder.invalid\");\n");
    expect(scanGaps(dir)).toEqual([]);
});

test("a done claim is audited until a review changes nothing, at most three rounds per prompt", () => {
    delete process.env.ENIGMA_SELF_AUDIT;
    try {
        const dir = repoWith();
        const work = (n: number): string => `${Array.from({ length: 25 }, (_, i) => `export const a${i} = ${n};`).join("\n")}\n`;
        write(dir, "src/new.ts", work(1));
        const claim = (extra: Record<string, unknown> = {}): number => runVerifyHook(payload(dir, "All done, everything is implemented.", { session_id: "audit-s", ...extra }));
        // First claim over clean work: one audit round is ordered.
        expect(claim()).toBe(2);
        // The audit changed nothing: the same work is not audited again.
        expect(claim({ stop_hook_active: true })).toBe(0);
        // A new prompt over new work starts over; each review that changes the code earns another,
        // up to the cap.
        write(dir, "src/new.ts", work(2));
        expect(claim()).toBe(2);
        write(dir, "src/new.ts", work(3));
        expect(claim({ stop_hook_active: true })).toBe(2);
        write(dir, "src/new.ts", work(4));
        expect(claim({ stop_hook_active: true })).toBe(2);
        write(dir, "src/new.ts", work(5));
        expect(claim({ stop_hook_active: true })).toBe(0);
        // A trivial change (a few lines, nothing sensitive) is not worth an audit round.
        // This file turns the fast path off (BASE_CONFIG), so the repository turns it back on.
        const small = repoWith({ ".enigma.json": JSON.stringify({ gateTrivialLines: 20 }) });
        write(small, "src/new.ts", "export const a = 1;\n");
        expect(runVerifyHook(payload(small, "All done, everything is implemented.", { session_id: "audit-small" }))).toBe(0);
        // Turned off in the config, a claim goes straight through.
        write(dir, ".enigma.json", JSON.stringify({ selfAudit: false }));
        write(dir, "src/new.ts", work(6));
        expect(claim()).toBe(0);
    } finally {
        process.env.ENIGMA_SELF_AUDIT = "0";
    }
    // Seven hook runs, each several git process starts: slow on a machine where a spawn is costly.
}, 300_000);

// "Published", "deployed", "stopped" are claimed after the code is committed or with no code at
// all, so a claim with nothing in the diff must still be audited - once per commit.
test("a success claim with no diff is audited once, and the audit asks what the claim covers", () => {
    delete process.env.ENIGMA_SELF_AUDIT;
    const stderr: string[] = [];
    const write0 = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
        const dir = repoWith();
        const claim = (extra: Record<string, unknown> = {}): number => runVerifyHook(payload(dir, "0.1.12 publicada.", { session_id: "audit-nodiff", ...extra }));
        expect(claim()).toBe(2);
        const said = stderr.join("");
        // The claim half, in the one line the user also sees (the full dimensions are in the kernel).
        expect(said).toContain("cut each success word down to what you ran and saw");
        expect(said).toContain("unverified");
        expect(said.trim().split("\n")).toHaveLength(1);
        // Nothing changed since: the same claim over the same commit passes.
        expect(claim({ stop_hook_active: true })).toBe(0);
    } finally {
        process.stderr.write = write0;
        process.env.ENIGMA_SELF_AUDIT = "0";
    }
}, 120_000);

test("a control that renders and does nothing is unfinished work", () => {
    const dead = [
        "<Button onClick={() => {}}>Save</Button>",
        "<Switch checked={on} onChange={(e) => null} />",
        "<Switch checked disabled />",
        "<button type=\"submit\" disabled={true}>Send</button>",
        "<a href=\"#\">Docs</a>",
    ];
    // A control disabled FOR A REASON, a real handler, an in-page anchor, and non-markup files.
    const live = [
        "<Button disabled={!canSave} onClick={save}>Save</Button>",
        "<Switch checked={on} onChange={(e) => setOn(e.target.checked)} />",
        "<a href=\"#pricing\">Pricing</a>",
        "<option value=\"\" disabled>Pick one</option>",
    ];
    // One repository for every case: each costs several git process starts, and they add up.
    const dir = repoWith();
    write(dir, "src/Dead.tsx", `${dead.join("\n")}\n`);
    write(dir, "src/Live.tsx", `${live.join("\n")}\n`);
    write(dir, "src/handlers.ts", "export const noop = { onClick={() => {}} };\n");
    // A test renders a component with a no-op for the handler it does not exercise; no user clicks it.
    const fixture = "<CallRoom call={call} onLeave={() => undefined} />\n";
    write(dir, "apps/web/test/chat/call-room.test.tsx", fixture);
    write(dir, "src/AppSwitcher.spec.tsx", fixture);
    write(dir, "src/__tests__/Grid.tsx", fixture);
    const gaps = scanGaps(dir);
    expect(gaps.map((g) => `${g.file}:${g.line}`)).toEqual(dead.map((_, i) => `src/Dead.tsx:${i + 1}`));
    expect(gaps.every((g) => g.detail.includes("control that does nothing"))).toBe(true);
});

test("a marker committed before the branch existed stays out of scope", () => {
    const dir = repoWith({ "src/old.ts": "// TODO: someone else's debt\n" }); // enigma:verify-ignore
    git(dir, "checkout", "-q", "-b", "feature");
    write(dir, "src/new.ts", "export const clean = true;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "clean work");
    expect(scanGaps(dir)).toEqual([]);
});

test("falls back to the transcript when the payload has no final message", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const transcript = join(dir, "session.jsonl");
    writeFileSync(transcript, [
        JSON.stringify({ type: "user", message: { role: "user", content: "port it" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All done, everything is implemented." }] } }),
        "",
    ].join("\n"));
    expect(runVerifyHook(JSON.stringify({ cwd: dir, transcript_path: transcript, prompt_id: "no-message" }))).toBe(2);
});

test("says so when it cannot read the final message at all", () => {
    const dir = repoWith();
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const said: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown; }).write = (chunk: string): boolean => { said.push(String(chunk)); return true; };
    try {
        expect(runVerifyHook(JSON.stringify({ cwd: dir, prompt_id: "no-message-at-all" }))).toBe(0);
    } finally {
        (process.stderr as { write: unknown; }).write = original;
    }
    expect(said.join("")).toContain("completion check did not run");
});

test("parity reports a module the port never carried over", () => {
    const source = mkdtempSync(join(tmpdir(), "enigma-parity-src-"));
    const target = mkdtempSync(join(tmpdir(), "enigma-parity-dst-"));
    repos.push(source, target);
    write(source, "parser.ts", "export function parseHeader() {}\nexport function parseBody() {}\n");
    write(source, "exporter.ts", "export function exportCsv() {}\nexport function exportJson() {}\n");
    // The port renames across conventions but skips the exporter entirely.
    write(target, "parser.py", "def parse_header():\n    pass\n\ndef parse_body():\n    pass\n");

    const report = parityReport(source, target);
    expect(report.absent.length).toBe(1);
    expect(report.absent[0]!.module).toBe("exporter.ts");
    expect(report.absent[0]!.missing).toEqual(["exportCsv", "exportJson"]);
    expect(report.coverage).toBe(50);
});

test("parity refuses to call an empty comparison a pass", () => {
    const source = mkdtempSync(join(tmpdir(), "enigma-parity-empty-src-"));
    const target = mkdtempSync(join(tmpdir(), "enigma-parity-empty-dst-"));
    repos.push(source, target);
    write(target, "app.ts", "export function run() {}\n");

    const report = parityReport(source, target);
    expect(report.empty).toBe(true);
    expect(formatParity(report)).toContain("NOTHING TO COMPARE");
    // 100% coverage over zero symbols must never read as "every module has a counterpart".
    expect(formatParity(report)).not.toContain("Every source module");
});

test("a repository before its first commit is fully covered, not truncated", () => {
    // Every file is untracked and read in full, so there is nothing incomplete to report -
    // but diffing HEAD fails there, and treating that as a failed scan told a scaffolding turn
    // its work had only been partially checked.
    const dir = mkdtempSync(join(tmpdir(), "enigma-verify-fresh-"));
    repos.push(dir);
    execFileSync("git", ["init", "-q"], { windowsHide: true, cwd: dir, stdio: "ignore" });
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const scan = collectGaps(dir);
    expect(scan.truncated).toBe(false);
    expect(scan.gaps.length).toBe(1);
});

test("does not silently pass outside a git repository", () => {
    const plain = mkdtempSync(join(tmpdir(), "enigma-verify-nogit-"));
    repos.push(plain);
    write(plain, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const scan = collectGaps(plain);
    expect(scan.noRepo).toBe(true);
    expect(scan.gaps).toEqual([]);
});

test("a fresh problem gets its own block budget", () => {
    const dir = repoWith();
    write(dir, "src/a.ts", "// TODO: first problem\n"); // enigma:verify-ignore
    const same = { session_id: "one-session" };
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
    // The same unresolved evidence has spent its budget...
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(0);
    // ...but a different problem in the same session must still be caught, which keying the
    // budget on the turn (rather than on the evidence) silently prevented.
    write(dir, "src/b.ts", "// FIXME: second problem\n"); // enigma:verify-ignore
    expect(runVerifyHook(payload(dir, "All done.", same))).toBe(2);
});

test("parity accepts a faithful port across naming conventions", () => {
    const source = mkdtempSync(join(tmpdir(), "enigma-parity-ok-src-"));
    const target = mkdtempSync(join(tmpdir(), "enigma-parity-ok-dst-"));
    repos.push(source, target);
    write(source, "parser.ts", "export function parseHeader() {}\nexport function parseBody() {}\n");
    write(target, "parser.py", "def parse_header():\n    pass\n\ndef parse_body():\n    pass\n");

    const report = parityReport(source, target);
    expect(report.absent).toEqual([]);
    expect(report.partial).toEqual([]);
    expect(report.coverage).toBe(100);
});

/** A handler that changes server state and only then touches the UI - the shape the rule names. */
const SERVER_FIRST = [
    "export function Rows({ items, setItems }) {",
    "    const remove = async (id) => {",
    "        await fetch(`/api/items/${id}`, { method: \"DELETE\" });",
    "        setItems((prev) => prev.filter((item) => item.id !== id));",
    "    };",
    "}",
].join("\n");

test("the convention sweep reports only what the change added", () => {
    // The committed file breaks the same rule: a repository's existing code is not this change's
    // to answer for, and blocking on it is how a gate gets switched off. Same ratchet as markers.
    const dir = repoWith({ "src/Legacy.tsx": SERVER_FIRST });
    write(dir, "src/New.tsx", SERVER_FIRST);
    const { gaps, findings } = scanConventions(dir);
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.kind).toBe("convention");
    expect(gaps[0]!.file).toBe("src/New.tsx");
    expect(gaps[0]!.detail).toContain("fe-server-first-mutation");
    expect(findings[0]!.ruleId).toBe("fe-server-first-mutation");
});

test("a broken convention denies the stop even when the turn claims nothing", () => {
    // The claim path cannot catch this: nothing about the code is unfinished, it is wrong - and a
    // warn from the post-edit hook exits 0, so this is the only channel that reaches the model.
    const dir = repoWith();
    write(dir, "src/New.tsx", SERVER_FIRST);
    expect(runVerifyHook(payload(dir, "Added the delete action.", { session_id: "conv-1" }))).toBe(2);
    // Fixed: the update is applied first and rolled back on failure, so the sweep is silent.
    write(dir, "src/New.tsx", [
        "export function Rows({ items, setItems }) {",
        "    const remove = async (id) => {",
        "        const previous = items;",
        "        setItems((prev) => prev.filter((item) => item.id !== id));",
        "        const res = await fetch(`/api/items/${id}`, { method: \"DELETE\" });",
        "        if (!res.ok) setItems(previous);",
        "    };",
        "}",
    ].join("\n"));
    expect(runVerifyHook(payload(dir, "Added the delete action.", { session_id: "conv-2" }))).toBe(0);
});

test("the sweep reads, and never writes", () => {
    // Repairs belong to the post-edit hook, where the file is dirty by construction. A sweep that
    // wrote to source could rewrite a line that is ALREADY COMMITTED - enigma's own flow is
    // commit-then-validate - leaving the working tree silently disagreeing with the commit every
    // later gate step reads, with one best-effort notice as the only way anyone heard about it.
    const added = '<span className="truncate">{user.name}</span>\n';
    const dir = repoWith({ "src/Legacy.tsx": '<span className="truncate">{user.email}</span>\n' });
    write(dir, "src/Row.tsx", added);
    const scan = scanConventions(dir);
    expect(readFileSync(join(dir, "src/Row.tsx"), "utf8")).toBe(added);
    // Unrepaired, so it is reported - which is what the sweep is for.
    expect(scan.gaps.length).toBe(1);
    expect(scan.gaps[0]!.file).toBe("src/Row.tsx");
    expect(scan.gaps[0]!.detail).toContain("fe-truncated-value-unreachable");
});

test("a 5xx that leaks the caught error denies the stop; the backlog does not", () => {
    // The billing-route shape: the body spans lines, so the old one-line warn never saw it.
    const leak = (name: string): string => [
        `router.get("/${name}", async (req, res) => {`,
        "    try {",
        "        res.json(await load());",
        "    } catch (error) {",
        "        console.error(error);",
        "        return res.status(500).json({",
        "            success: false,",
        "            message: error.message",
        "        });",
        "    }",
        "});",
        "",
    ].join("\n");
    const dir = repoWith({ "src/routes/legacy.ts": leak("legacy") });
    write(dir, "src/routes/billing.ts", leak("billing"));
    const scan = scanConventions(dir);
    const leaks = scan.gaps.filter((g) => g.detail.includes("be-no-leak-internal-error"));
    expect(leaks.map((g) => `${g.file}:${g.line}`)).toEqual(["src/routes/billing.ts:8"]);
    expect(runVerifyHook(payload(dir, "Added the billing route.", { session_id: "leak-1" }))).toBe(2);
    write(dir, "src/routes/billing.ts", leak("billing").replace("message: error.message", "code: \"internal_error\""));
    expect(scanConventions(dir).gaps.filter((g) => g.detail.includes("be-no-leak-internal-error"))).toEqual([]);
});

test("a reply that drifts into English while the user writes Spanish denies the stop", () => {
    const human = (text: string): unknown => ({ type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: text }] } });
    const prompts = [
        human("revisa por qué la instalación es tan lenta y dime qué pasa con el gate"),
        // A plugin's prompt and a compaction summary are English whatever the user writes.
        { type: "user", origin: { kind: "plugin", name: "enigma-relay" }, message: { role: "user", content: "The context was cleared to save tokens. Continue the work from the handoff now, starting at its next step." } },
        { type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context, and the summary is below." } },
        // A short prompt has no language of its own; the older ones decide.
        human("sigue"),
    ];
    const dir = repoWith();
    const tx = transcriptOf(prompts);
    const english = "The installer was slow because the download showed a progress bar for every chunk, and that is fixed now. The gate has finished and there is nothing left to do on it.";
    expect(runVerifyHook(payload(dir, english, { session_id: "lang-1", transcript_path: tx }))).toBe(2);
    const spanish = "El instalador iba lento porque la descarga pintaba una barra de progreso por cada bloque, y ya está arreglado. El gate ha terminado y no queda nada pendiente.";
    expect(runVerifyHook(payload(dir, spanish, { session_id: "lang-2", transcript_path: tx }))).toBe(0);
    // An English-speaking user is never told to switch, and neither is a reply to an English paste.
    const englishUser = transcriptOf([human("why is the installer so slow, and what is the state of the gate run?")]);
    expect(runVerifyHook(payload(dir, english, { session_id: "lang-3", transcript_path: englishUser }))).toBe(0);
});

test("the language check holds for every turn of a long session, and lets a stubborn rewrite through", () => {
    // Measured: a session relaying background agents ends dozens of turns, and a session-wide budget
    // passed every English reply after the second one.
    const tx = transcriptOf([{ type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "dime cómo van los agentes y qué falta por subir" }] } }]);
    const dir = repoWith();
    const english = "The voice agent is still running its checks, and the publish has not finished yet. Nothing else is waiting on you right now.";
    for (let turn = 0; turn < 15; turn++) expect(runVerifyHook(payload(dir, english, { session_id: "lang-long", transcript_path: tx }))).toBe(2);
    // Within one turn: the first rewrite that is still English is asked for once more, then let through.
    const again = { session_id: "lang-loop", transcript_path: tx };
    expect(runVerifyHook(payload(dir, english, again))).toBe(2);
    expect(runVerifyHook(payload(dir, english, { ...again, stop_hook_active: true }))).toBe(2);
    expect(runVerifyHook(payload(dir, english, { ...again, stop_hook_active: true }))).toBe(0);
    // A spent budget on an earlier check skips that check only, never the language one after it.
    const asks = "The voice agent is still running its checks and the publish has not finished. Do you want me to keep going with the rest?";
    const spent = { session_id: "lang-spent", transcript_path: tx };
    for (let turn = 0; turn < 2; turn++) expect(runVerifyHook(payload(dir, asks, spent))).toBe(2);
    expect(runVerifyHook(payload(dir, asks, spent))).toBe(2);
});

test("a clipped value the fixer declines still reaches the model", () => {
    // A fallback expression, a call, a component that may not forward the attribute: the fixer
    // declines all of them in the hook, so the sweep is where they land. Declining is safe;
    // guessing is not.
    const dir = repoWith();
    write(dir, "src/Row.tsx", '<span className="truncate">{user.name ?? "Unknown"}</span>\n');
    const scan = scanConventions(dir);
    expect(scan.gaps.length).toBe(1);
    expect(scan.gaps[0]!.detail).toContain("fe-truncated-value-unreachable");
    expect(readFileSync(join(dir, "src/Row.tsx"), "utf8")).not.toContain("title=");
});

test("the convention sweep stands aside when guardrails are off for the project", () => {
    const dir = repoWith();
    write(dir, "src/New.tsx", SERVER_FIRST);
    write(dir, ".enigma.json", JSON.stringify({ guardrails: false }));
    expect(scanConventions(dir).gaps).toEqual([]);
});

test("a suggestion never denies the stop, but it is recorded", () => {
    // Severity keeps its meaning here: a warn rule is advice, and a gate that stops a turn over
    // advice is a gate that gets switched off - which would cost the blocking rules too. What it
    // must NOT do is vanish, which is what happened before: the post-edit hook prints a warn to
    // stdout, exits 0, and nothing anywhere remembers that the rule was skipped.
    const dir = repoWith();
    write(dir, "src/route.ts", "export const handler = (req, res) => {\n    const body = req.body;\n    res.json(body);\n};\n");
    const scan = scanConventions(dir);
    expect(scan.gaps).toEqual([]);
    expect(scan.notes.some((n) => n.detail.includes("be-validate-input-ts"))).toBe(true);
    expect(runVerifyHook(payload(dir, "Added the handler.", { session_id: "warn-only" }))).toBe(0);
    expect(readLedger().some((e) => e.rule === "be-validate-input-ts" && e.outcome === "warned")).toBe(true);
});

test("a hand-run check reports the suggestions too, without failing on them", () => {
    // The turn-end hook shows these; dropping them here made the command a person runs by hand
    // answer a narrower question than the gate it is supposed to stand in for.
    const dir = repoWith();
    write(dir, "src/route.ts", "export const handler = (req, res) => {\n    const body = req.body;\n    res.json(body);\n};\n");
    const scan = collectGaps(dir, { conventions: true, runCommand: false });
    expect(scan.gaps).toEqual([]);
    expect(scan.notes?.some((n) => n.detail.includes("be-validate-input-ts"))).toBe(true);
});

test("the convention sweep says when its list was cut short", () => {
    // Shown-is-all would let the model fix everything it was given and be blocked again next turn
    // by findings it was never told about - and the dropped ones never reach the ledger either.
    const dir = repoWith();
    const handlers = Array.from({ length: 26 }, (_, n) => [
        `    const remove${n} = async (id) => {`,
        '        await fetch("/api/items/" + id, { method: "DELETE" });',
        "        setItems((prev) => prev.filter((item) => item.id !== id));",
        "    };",
    ].join("\n")).join("\n");
    write(dir, "src/Many.tsx", `export function Rows({ setItems }) {\n${handlers}\n}\n`);
    const scan = scanConventions(dir);
    expect(scan.gaps.length).toBe(25);
    expect(scan.capped).toBe(true);
});

test("convention blocks spend their own budget, not the completion gate's", () => {
    // Both channels counted against one session-wide ceiling, so a handful of heuristic convention
    // findings early in a session could exhaust it - and the completion-claim gate, the primary one
    // and the reason this module exists, then stopped firing silently for the rest of that session.
    const dir = repoWith();
    const session = "own-budget";
    write(dir, "src/New.tsx", SERVER_FIRST);
    expect(runVerifyHook(payload(dir, "Added the delete action.", { session_id: session }))).toBe(2);
    const state = JSON.parse(readFileSync(join(HOME, ".enigma", "verify-state.json"), "utf8"));
    expect(state[`conventions:${session}`]).toBe(1);
    expect(state[`total:${session}`]).toBeUndefined();
    // The same issue still stands down on its own after two blocks, so a turn is never trapped.
    expect(runVerifyHook(payload(dir, "Added the delete action.", { session_id: session }))).toBe(2);
    expect(runVerifyHook(payload(dir, "Added the delete action.", { session_id: session }))).toBe(0);
});

// --- an identity that came from nowhere ------------------------------------------------

/**
 * A transcript file holding exactly `records`, one JSON object per line, opened by a timed record
 * the way a real session is. That timestamp is the session clock the provenance check compares
 * HEAD's committer date against, so the default sits far enough in the past that every commit
 * these tests make falls inside the session; the case that needs a session younger than the
 * commit passes its own.
 */
function transcriptOf(records: unknown[], startedAt = "2000-01-01T00:00:00.000Z"): string {
    const dir = mkdtempSync(join(tmpdir(), "enigma-verify-tx-"));
    repos.push(dir);
    const path = join(dir, "session.jsonl");
    const lines = [{ type: "system", timestamp: startedAt }, ...records].map((r) => JSON.stringify(r));
    writeFileSync(path, `${lines.join("\n")}\n`);
    return path;
}

/** A transcript holding one user message and one tool result, in Claude Code's JSONL shape. */
function transcript(userText: string, toolResult = ""): string {
    return transcriptOf([
        { type: "user", message: { role: "user", content: [{ type: "text", text: userText }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } },
        ...(toolResult ? [{ type: "user", message: { role: "user", content: [{ type: "tool_result", content: toolResult }] } }] : []),
    ]);
}

/** A commit crediting `email` as a co-author, on top of the repository's base commit. */
function coAuthored(dir: string, email: string, extra = ""): void {
    write(dir, "feature.txt", "work");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", `feat: add the thing\n\n${extra}Co-authored-by: Someone <${email}>`);
}

test("blocks a co-author address that came from nowhere", () => {
    const dir = repoWith();
    coAuthored(dir, "team.octocat@gmail.com");
    const gaps = unsourcedTrailers(dir, transcript("Add me as co-contributor, my username is octocat."));
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.kind).toBe("source");
    expect(gaps[0]!.detail).toContain("team.octocat@gmail.com");
});

test("clears an address the user actually typed", () => {
    // The whole discrimination: the trailer is identical, only its provenance differs.
    const dir = repoWith();
    coAuthored(dir, "team.octocat@gmail.com");
    expect(unsourcedTrailers(dir, transcript("Add me as co-author: team.octocat@gmail.com"))).toEqual([]);
    // Case is not provenance - git and mail treat the domain case-insensitively.
    expect(unsourcedTrailers(dir, transcript("co-author: Team.Octocat@Gmail.com"))).toEqual([]);
});

test("a tool result does not vouch for an address", () => {
    // The value the agent invented three turns ago comes back through its own tool output, so
    // reading a tool_result as a source would let a fabrication clear itself.
    const dir = repoWith();
    coAuthored(dir, "invented@example.org");
    const gaps = unsourcedTrailers(dir, transcript("add the co-author", "Co-authored-by: X <invented@example.org>"));
    expect(gaps.length).toBe(1);
});

test("clears an address the repository already knows", () => {
    const dir = repoWith();
    // The identity that made the base commit is vouched for by definition.
    coAuthored(dir, "test@example.com");
    expect(unsourcedTrailers(dir, transcript("add a co-author"))).toEqual([]);
    // As is one the project recorded in .mailmap without it ever having committed. This case
    // commits the mailmap in the SAME commit as the trailer, which is precisely the residual the
    // committed-tree read does not close - it raises the bar to "written and committed", not to
    // "the turn cannot vouch for itself", and it still passes for that reason.
    write(dir, ".mailmap", "Someone Else <known@example.org>\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "chore: mailmap\n\nCo-authored-by: Someone Else <known@example.org>");
    expect(unsourcedTrailers(dir, transcript("add a co-author"))).toEqual([]);
});

test("the mailmap is read from the repository root, not from the session's directory", () => {
    // `cwd` here is the Stop payload's, which the user freely sets to a monorepo package. Reading
    // `join(cwd, ".mailmap")` found nothing there and denied the turn over an address the project
    // had explicitly recorded - the direction this check must never fail in.
    const dir = repoWith({ ".mailmap": "Someone Else <known@example.org>\n" });
    mkdirSync(join(dir, "packages", "thing"), { recursive: true });
    coAuthored(dir, "known@example.org");
    expect(unsourcedTrailers(join(dir, "packages", "thing"), transcript("add a co-author"))).toEqual([]);
});

test("an uncommitted mailmap does not vouch for the address the turn invented", () => {
    // Same self-vouching class as a tool result and as this hook's own feedback: the block message
    // says to get the address from a source, and writing the invented person into the working
    // tree's .mailmap reads like doing exactly that.
    const dir = repoWith();
    coAuthored(dir, "invented@example.org");
    write(dir, ".mailmap", "Someone <invented@example.org>\n");
    expect(unsourcedTrailers(dir, transcript("add the co-author")).length).toBe(1);
});

test("clears an address that committed on a branch HEAD cannot reach", () => {
    // Alice pushes to main while this work sits off it: her address is in the repository, just not
    // among HEAD's ancestors, and a HEAD-only walk read it as coming from nowhere.
    const dir = repoWith();
    const base = branchOf(dir);
    git(dir, "checkout", "-qb", "alice");
    write(dir, "hers.txt", "work");
    git(dir, "add", "-A");
    git(dir, "-c", "user.email=alice@example.org", "-c", "user.name=Alice", "commit", "-qm", "feat: alice's work");
    git(dir, "checkout", "-q", base);
    coAuthored(dir, "alice@example.org");
    expect(unsourcedTrailers(dir, transcript("credit alice"))).toEqual([]);
});

test("the escape hatch and every unreadable source fail open", () => {
    const dir = repoWith();
    coAuthored(dir, "sourced@example.org", "enigma:allow-unsourced-trailer\n\n");
    expect(unsourcedTrailers(dir, transcript("add a co-author"))).toEqual([]);
    // No transcript at all is "cannot tell", never "the user never said it".
    const other = repoWith();
    coAuthored(other, "unknown@example.org");
    expect(unsourcedTrailers(other, "")).toEqual([]);
    expect(unsourcedTrailers(other, join(HOME, "no-such-session.jsonl"))).toEqual([]);
    // Outside a repository there is nothing to read and nothing to block.
    const plain = mkdtempSync(join(tmpdir(), "enigma-verify-notrepo-"));
    repos.push(plain);
    expect(unsourcedTrailers(plain, transcript("hello"))).toEqual([]);
});

test("a commit with no co-author trailer is never reported", () => {
    const dir = repoWith();
    write(dir, "feature.txt", "work");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feat: no trailers here");
    expect(unsourcedTrailers(dir, transcript("do the thing"))).toEqual([]);
});

test("this hook's own feedback does not vouch for the address it just blocked", () => {
    // THE CHANNEL THAT ACTUALLY FIRES IN PRODUCTION, and the one that would have let the check
    // clear the exact value it blocked: the block message quotes the invented address verbatim,
    // Claude Code appends the hook's stderr to the transcript as a `user` record with STRING
    // content, and reading it as provenance means the fabrication ships on the second turn.
    // The shape below is the one verified on real transcripts, isMeta included.
    const dir = repoWith();
    coAuthored(dir, "team.octocat@gmail.com");
    const feedback = transcriptOf([
        { type: "user", message: { role: "user", content: [{ type: "text", text: "Add me as co-contributor, my username is octocat." }] } },
        {
            type: "user",
            isMeta: true,
            isSidechain: false,
            message: { role: "user", content: "Stop hook feedback:\n[enigma __verify-hook]: enigma verify: STOP. This change credits someone using a value you do not have:\n- commit abc12345 credits <team.octocat@gmail.com> as a co-author, and that address appears nowhere." },
        },
    ]);
    expect(unsourcedTrailers(dir, feedback).length).toBe(1);
});

test("no agent-authored user record vouches for an address", () => {
    const dir = repoWith();
    coAuthored(dir, "invented@example.org");
    const quoted = "please credit invented@example.org";
    // A prompt the AGENT wrote for a subagent is not the user speaking.
    expect(unsourcedTrailers(dir, transcriptOf([
        { type: "user", isSidechain: true, message: { role: "user", content: quoted } },
    ])).length).toBe(1);
    // Slash-command scaffolding, the stdout of a command the agent ran and the report a background
    // task hands back are all stored as plain user strings, and none of them carries isMeta - so
    // the tag set has to be checked too. `<task-notification>` is the largest of the three in the
    // real corpus and its body is text the AGENT wrote, quoting what it just did.
    for (const wrapper of [
        "<command-name>commit</command-name>",
        "<local-command-stdout>Co-authored-by: X <invented@example.org></local-command-stdout>",
        `<system-reminder>${quoted}</system-reminder>`,
        `<task-notification>Agent finished.\n<summary>Committed with Co-authored-by: X <invented@example.org></summary></task-notification>`,
    ]) {
        expect(unsourcedTrailers(dir, transcriptOf([
            { type: "user", message: { role: "user", content: wrapper } },
        ])).length).toBe(1);
    }
    // But a REAL prompt keeps its provenance when the harness appends a reminder to it: the
    // synthetic block is stripped, not used to discard what the user actually wrote.
    expect(unsourcedTrailers(dir, transcriptOf([
        { type: "user", message: { role: "user", content: `${quoted}\n<system-reminder>be careful</system-reminder>` } },
    ]))).toEqual([]);
});

test("a slash command's arguments are the user speaking, unlike the command's own name", () => {
    // `/commit please credit invented@example.org` is stored as all three wrappers in ONE user
    // string. Dropping `<command-args>` with the other two read an address the user typed verbatim
    // as unsourced and denied the turn over a correct commit - the direction this check must never
    // fail in. The leading `<command-message>` must not discard the record either.
    const dir = repoWith();
    coAuthored(dir, "invented@example.org");
    expect(unsourcedTrailers(dir, transcriptOf([
        {
            type: "user",
            message: {
                role: "user",
                content: "<command-message>commit is running…</command-message>\n<command-name>/commit</command-name>\n<command-args>please credit invented@example.org</command-args>",
            },
        },
    ]))).toEqual([]);
});

test("only HEAD is examined, so no finding ever prescribes a history rewrite", () => {
    // The remediation this check gives is an amend, which reaches HEAD and nothing else. Scanning
    // wider reported commits whose only safe fix would be an interactive rebase - the very outcome
    // the check exists to prevent - and re-flagged an old honest trailer every session in a
    // repository with no remote. The accepted loss is asserted here, not just commented.
    const dir = repoWith();
    coAuthored(dir, "invented@example.org");
    expect(unsourcedTrailers(dir, transcript("do the thing")).length).toBe(1);
    // One more commit on top and the invented trailer is no longer HEAD's, so it is not reported.
    write(dir, "later.txt", "more");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "chore: follow-up with no trailer");
    expect(unsourcedTrailers(dir, transcript("do the thing"))).toEqual([]);
});

test("a pushed HEAD is out of scope, so a pulled trailer never denies the turn", () => {
    // The provenance evidence is per session while a commit is not, so any tip that arrived from
    // the remote reads as unsourced. The case that made it concrete: a pulled GitHub squash-merge
    // carries a Co-authored-by whose address is in neither %ae nor %ce, because squashing discards
    // the co-author's own commits - an honest trailer, blocked, and told to amend shared history.
    const dir = repoWith();
    const remote = mkdtempSync(join(tmpdir(), "enigma-verify-remote-"));
    repos.push(remote);
    execFileSync("git", ["init", "-q", "--bare"], { windowsHide: true, cwd: remote, stdio: "ignore" });
    git(dir, "remote", "add", "origin", remote);
    coAuthored(dir, "squashed@users.noreply.github.com");
    // Unpushed it is exactly what an amend can still fix, so it is reported.
    expect(unsourcedTrailers(dir, transcript("do the thing")).length).toBe(1);
    git(dir, "push", "-q", "origin", "HEAD");
    expect(unsourcedTrailers(dir, transcript("do the thing"))).toEqual([]);
});

test("an unpushed HEAD committed before this session began is out of scope", () => {
    // Unpushed is not the same as "this turn made it". A feature branch nobody has pushed can carry
    // an honest trailer the user typed in session 1 - and session 2 cannot read session 1's
    // transcript, while a co-author who has never committed is in neither %ae nor %ce - so the
    // address read as invented and the turn was denied over work it had not touched, with a
    // remedy that amends someone else's commit.
    const dir = repoWith();
    coAuthored(dir, "alice@corp.example");
    const prompt = [{ type: "user", message: { role: "user", content: [{ type: "text", text: "carry on with the branch" }] } }];
    const afterTheCommit = new Date(Date.now() + 60_000).toISOString();
    expect(unsourcedTrailers(dir, transcriptOf(prompt, afterTheCommit))).toEqual([]);
    // A session that was already running when the commit was made still sees it, or the scoping
    // would have turned the check off rather than aimed it.
    expect(unsourcedTrailers(dir, transcriptOf(prompt)).length).toBe(1);
});

test("a source block keys on the address, not the sha, and spends its own budget", () => {
    // Two failures in one: the detail leads with the commit sha, so keying the budget on it handed
    // every amend a fresh allowance while draining the session-wide ceiling that the
    // completion-claim and stop-short gates depend on.
    const dir = repoWith();
    const session = "source-budget";
    coAuthored(dir, "invented@example.org");
    const hookArgs = { session_id: session, transcript_path: transcript("add the co-author please") };
    expect(runVerifyHook(payload(dir, "Added the co-author.", hookArgs))).toBe(2);
    const stateFile = (): Record<string, number> => JSON.parse(readFileSync(join(HOME, ".enigma", "verify-state.json"), "utf8"));
    expect(stateFile()[`source:${session}`]).toBe(1);
    expect(stateFile()[`total:${session}`]).toBeUndefined();
    // Amending rewrites the sha while the finding is unchanged, so the SAME key must be spent.
    const keyOf = (state: Record<string, number>): string => Object.keys(state).find((k) => k.startsWith(`source:${session}:`))!;
    const before = keyOf(stateFile());
    git(dir, "commit", "-q", "--amend", "-m", "feat: add the thing\n\nCo-authored-by: Someone <invented@example.org>");
    expect(runVerifyHook(payload(dir, "Added the co-author.", hookArgs))).toBe(2);
    expect(keyOf(stateFile())).toBe(before);
    expect(stateFile()[before]).toBe(2);
    // And it still stands down after two blocks on that one issue, so the turn is never trapped.
    expect(runVerifyHook(payload(dir, "Added the co-author.", hookArgs))).toBe(0);
});

test("a command that is missing here is the tool failing, not the change failing", async () => {
    const { runVerifyCommand } = await import("../src/verify");
    // A real failure: the command ran and reported on the code. That is a finding to fix.
    const failed = runVerifyCommand(process.cwd(), `"${process.execPath}" -e "process.exit(3)"`);
    expect(failed?.kind).toBe("command");
    expect(failed?.tool).toBeUndefined();

    // Nothing ran, so nothing was checked. The commands run under a SHELL, so this arrives as
    // an ordinary non-zero exit (127 / 9009 / "not recognized"), not a spawn error - which is
    // why matching on that is what keeps `enigma verify` able to exit 2 instead of 1.
    const missing = runVerifyCommand(process.cwd(), "enigma-no-such-command-xyz --run");
    expect(missing?.kind).toBe("command");
    expect(missing?.tool).toBe(true);

    expect(runVerifyCommand(process.cwd(), `"${process.execPath}" -e "process.exit(0)"`)).toBeNull();
});

test("a failing suite that PRINTS 'command not found' is a finding, not a tool failure", async () => {
    const { runVerifyCommand, isMissingCommand } = await import("../src/verify");
    // A suite that spawns binaries, or whose assertion text quotes a shell error, prints these
    // strings while genuinely failing. Reading them as "the tool could not run" exits 2, which
    // tells the caller nothing was checked and is worth retrying - a real failure, silenced.
    const noisy = runVerifyCommand(
        process.cwd(),
        `"${process.execPath}" -e "console.log('ok'); console.error('bash: rustc: command not found'); process.exit(1)"`
    );
    expect(noisy?.kind).toBe("command");
    expect(noisy?.tool).toBeUndefined();
    expect(noisy?.detail).toMatch(/exited 1/);

    // The classifier itself: status wins, and the text signal needs the FIRST line to name the
    // program that was actually invoked, so a match deeper in a test log never counts.
    expect(isMissingCommand("npm run verify", 127, "")).toBe(true);
    expect(isMissingCommand("npm run verify", 9009, "")).toBe(true);
    expect(isMissingCommand("npm run verify", 1, "sh: 1: npm: not found")).toBe(true);
    expect(isMissingCommand("npm run verify", 1, "'npm' is not recognized as an internal or external command")).toBe(true);
    expect(isMissingCommand("npm run verify", 1, "ok\nsh: 1: npm: not found")).toBe(false);
    expect(isMissingCommand("npm run verify", 1, "bash: rustc: command not found")).toBe(false);
    expect(isMissingCommand("npm run verify", 1, "2 tests failed")).toBe(false);
});

// --- output style: the compression level, enforced instead of merely asked for -------------

test("a done claim is not made to open with a verdict word", async () => {
    const { styleFindings } = await import("../src/verify");
    // The forced "Ready / Not ready / Blocked" opening read unnaturally, and blocked replies that
    // only explained something; a report leads with where each item stands instead (the kernel).
    for (const m of [
        "Cambié `auth.ts:42` y pasé los tests.\n\nTodo listo, funciona correctamente.",
        "Updated the parser and the fixtures. Everything is done.",
    ]) expect(blockingStyleFindings(styleFindings(m))).toEqual([]);
});

test("styleFindings catches the padding the style bans, and nothing else", async () => {
    const { styleFindings } = await import("../src/verify");

    // The case this check exists for: a release summary carrying rows for packages that had not
    // changed and had not been asked about.
    const padded = [
        "| Paquete | Version | Estado |",
        "| enigma-cli | 1.35.3 | En npm |",
        "| @enigmax/dashboard | 0.1.104 | Saltado (sin cambios) |",
    ].join("\n");
    expect(styleFindings(padded).map((h) => h.key)).toEqual(["style:untouched"]);
    expect(styleFindings("| dashboard | 0.1.104 | unchanged |").map((h) => h.key)).toEqual(["style:untouched"]);

    expect(styleFindings("Por supuesto, basicamente ya esta.")[0]!.key).toBe("style:filler");
    expect(styleFindings("Of course, I just fixed it.")[0]!.key).toBe("style:filler");
    // `just`, `really` and `sure` are their OWN rule and it is recorded, never blocking. They fire
    // at a sentence opening, in both languages...
    expect(styleFindings("Just fixed the expiry check.")[0]!.key).toBe("style:filler-soft");
    expect(styleFindings("Listo. Really, ya esta.")[0]!.key).toBe("style:filler-soft");
    expect(styleFindings("Sure, done.")[0]!.key).toBe("style:filler-soft");
    // ...and the detail quotes the word, not the sentence end in front of it.
    expect(styleFindings("Listo. Really, ya esta.")[0]!.detail).toContain('"Really"');
    // ...while nothing they match can deny a stop, which is what the shapes below bought: an
    // identifier carrying one of these words at the one position the anchor deliberately allows is
    // indistinguishable from filler, since `\b` matches before both `-` and `.`. Four review rounds
    // each closed one and produced the next, so the rule was demoted instead of tuned again -
    // `sure` last of all, on no new evidence beyond its false positives being rarer, which is not
    // the same as its surface being closed.
    for (const shape of [
        "Just fixed the expiry check.",
        "Bumped deps. just-diff went to 5.3.0.",           // sentence-initial package name
        "just.config.ts is now at the root.",              // line-initial file name
        "Actualizado el lockfile.\nreally-simple-ssr 2.1.0 sigue igual.",
        "Sure, done.",
        "Bumped deps. sure-thing went to 4.1.0.",          // the same hole, one word over
        "sure.config.ts moved to the root.",
    ]) expect(blockingStyleFindings(styleFindings(shape))).toEqual([]);
    // The non-filler senses mid-sentence are reports and are not even recorded.
    expect(styleFindings("The fix just landed in auth.ts:42.")).toEqual([]);
    expect(styleFindings("Only one file changed, and it was really the loader that broke.")).toEqual([]);
    expect(styleFindings("Actualizado just-diff a 5.2.0 en el lockfile.")).toEqual([]);
    expect(styleFindings("El loader era realmente el fallo; just-diff sigue igual.")).toEqual([]);
    expect(styleFindings("Make sure it runs before merging.")).toEqual([]);
    // The anchor needs a real BREAK, not a bare terminator character: a dot before the word is
    // exactly what a trailing `\s*` mistakes for a sentence end, and `.just` is the `just` task
    // runner's own extension.
    expect(styleFindings("Added deploy.just to the repo root.")).toEqual([]);
    expect(styleFindings("Renombrado tasks.just y Makefile.just en el worktree.")).toEqual([]);
    expect(styleFindings("Recipes live in deploy.just")).toEqual([]);
    // The BLOCKING terms keep their own half of that lesson: their only false positives are
    // identifier-shaped, and `\b` is the wrong boundary for those - `-`, `.` and `/` are not word
    // characters, so it sits inside every identifier built from one of these words. That surface IS
    // closable, which is why these stayed blocking instead of being demoted as a fourth retreat.
    for (const shape of [
        "Bumped deps. simply-deferred went to 1.2.0.",     // sentence-initial package name
        "simply.config.ts moved to the root.",             // line-initial file name
        "Renombrado basically-ssr en el worktree.",
        "Los ejemplos viven en docs/basically.md ahora.",
        "Actualizado simplemente-cli a 0.4.0 en el lockfile.",
    ]) expect(styleFindings(shape)).toEqual([]);
    // ...and every one of them still blocks where it is actually filler, in both languages.
    for (const shape of [
        "Basically, the loader was the problem.",
        "Simply run the build.",
        "Of course, done.",
        "Happy to help with that.",
        "Por supuesto, ya esta.",
        "Encantado de ayudar.",
        "Basicamente era el loader.",
        "Simplemente esto.",
    ]) expect(blockingStyleFindings(styleFindings(shape)).map((h) => h.key)).toContain("style:filler");
    expect(styleFindings("Voy a revisar el fichero.")[0]!.key).toBe("style:preamble");
    expect(styleFindings("Let me check the file.")[0]!.key).toBe("style:preamble");
    expect(styleFindings("Déjame revisar el fichero.")[0]!.key).toBe("style:preamble");

    // A report that states outcomes is clean, which is the whole point - a check that fires on
    // ordinary prose would be switched off within a day.
    expect(styleFindings("enigma-cli 1.35.3 y linter 0.5.1 en npm. Binarios en el release.")).toEqual([]);
    expect(styleFindings("Fixed in auth.ts:42. Tests green.")).toEqual([]);
    // The ban list is exactly the spec's list. "actually" is not in it - the completion rule
    // ("VERIFY it actually works") is another always-on rule, and blocking a reply for following
    // it is the worst thing a cosmetic check can do.
    expect(styleFindings("Fixed; verified it actually runs.")).toEqual([]);
    expect(styleFindings("El estado actual es correcto y hay que actualizar el lockfile.")).toEqual([]);
    // THE SCOPE IS A TABLE STATUS CELL, and the limit is deliberate: three rounds of widening this
    // rule to bullets and prose produced three false blocks on ordinary reporting, and a rule that
    // fires on a shape nobody can predict is the rule that gets switched off. Padding written as a
    // bullet is not caught, which is the accepted cost of never blocking a tally or a report.
    expect(styleFindings("- helio: sin cambios")).toEqual([]);
    expect(styleFindings("- 159 tests green, 2 skipped")).toEqual([]);
    expect(styleFindings("- 3 suites skipped")).toEqual([]);
    expect(styleFindings("- 1 test skipped, 158 green")).toEqual([]);
    expect(styleFindings("- 2 saltados en el runner")).toEqual([]);
    expect(styleFindings("- @enigmax/dashboard 0.1.104 skipped")).toEqual([]);
    // ...while a bare status CELL is one, whatever sits in front of it, and a marker restated is
    // still bare: "Saltado (sin cambios)" says the same non-event twice.
    expect(styleFindings("| dashboard | 0.1.104 | skipped |").map((h) => h.key)).toEqual(["style:untouched"]);
    expect(blockingStyleFindings(styleFindings("| dashboard | 0.1.104 | skipped |"))).toEqual([]);
    expect(styleFindings("| helio | 0.3.2 | Saltado (sin cambios) |").map((h) => h.key)).toEqual(["style:untouched"]);

    // Naming a blocked item is REQUIRED elsewhere in this file (see blockMessage), and a row that
    // says WHY is that report. The rule no longer tries to tell the two apart - four attempts each
    // produced a false block on reporting a user had asked for - so such a row is RECORDED like any
    // other and the guarantee moved to where it is mechanical: it can never deny a stop.
    for (const row of [
        "| dashboard | n/a | no npm credentials |",
        "| dashboard | no npm credentials | skipped |",
        "| helio | falta el token | sin cambios |",
        "| gate/common-git.test.ts | skipped |",   // an ordinary test-result table
        "| trim | yes | n/a |",                    // an ordinary coverage matrix
    ]) {
        expect(styleFindings(row).map((h) => h.key)).toEqual(["style:untouched"]);
        expect(blockingStyleFindings(styleFindings(row))).toEqual([]);
    }

    // "Let me know" is not a preamble: it is frequently the whole reply on a turn that names a
    // blocker or hands back a PR that is the user's to merge.
    expect(styleFindings("Let me know which account to use.")).toEqual([]);
    expect(styleFindings("Déjame saber si quieres el PR fusionado.")).toEqual([]);
    // Neither is announcing a NEED: announcing WORK is a preamble, announcing a LACK is reporting
    // the blocker every other check in this module protects.
    expect(styleFindings("Voy a necesitar las credenciales de npm para publicar.")).toEqual([]);
    expect(styleFindings("I'm going to need the npm token before this can ship.")).toEqual([]);
    expect(styleFindings("Voy a requerir el acceso al repo de la organizacion.")).toEqual([]);
    // ...and the work forms still fire, in both languages.
    expect(styleFindings("Voy a publicar los paquetes en npm.")[0]!.key).toBe("style:preamble");
    expect(styleFindings("I'm going to publish the packages to npm.")[0]!.key).toBe("style:preamble");

    // The opening examined is the first line of PROSE, so a blank line, a heading or a fenced
    // block in front of it is not a way past the check.
    expect(styleFindings("\nVoy a revisar el fichero.")[0]!.key).toBe("style:preamble");
    expect(styleFindings("## Plan\n\nI'm going to rewrite the loader.")[0]!.key).toBe("style:preamble");
    expect(styleFindings("```\ncode\n```\nLet me check the file.")[0]!.key).toBe("style:preamble");
    // ...and a preamble phrase further down a reply that opens by reporting is still not one.
    expect(styleFindings("Fixed in auth.ts:42.\nLet me check the file.")).toEqual([]);

    // The budget keys on the RULE, so repeated padding cannot earn a fresh allowance per word.
    expect(styleFindings("Por supuesto. Simplemente esto.").map((h) => h.key)).toEqual(["style:filler"]);

    expect(styleFindings("| dashboard | sin cambios | enigma:style-ignore")).toEqual([]);
    // ...and that marker exempts the LINE it sits on, not the rest of the reply.
    expect(styleFindings("| dashboard | sin cambios | enigma:style-ignore\n\nOf course, done.").map((h) => h.key)).toEqual(["style:filler"]);
    // A marker on the FIRST line must not move what counts as the opening: exempting a line by
    // emptying it promoted line 2 into the opening and fired the preamble rule mid-reply, which is
    // neither what the hatch promises (that line, this check) nor what the rule is about.
    expect(styleFindings("Voy a publicar los paquetes. enigma:style-ignore\nLet me check the file.")).toEqual([]);
    // ...while the line the marker is NOT on is still read as it was.
    expect(styleFindings("Voy a publicar los paquetes.\nenigma:style-ignore").map((h) => h.key)).toEqual(["style:preamble"]);
    // The style gate does NOT answer to the marker the other checks use, and vice versa.
    expect(styleFindings("| helio | sin cambios | enigma:verify-ignore |").map((h) => h.key)).toEqual(["style:untouched"]);
});

test("the style gate's escape hatch cannot stand down the checks about the work", async () => {
    const { styleFindings } = await import("../src/verify");
    // A cosmetic block must never hand out a master key: the marker it teaches is echoed into the
    // NEXT reply, and if the substantive checks honoured it, one padded table would buy a pass on
    // the stop-short and gate-skipped gates for that whole reply.
    expect(asksToContinue("Paso 1 hecho. enigma:style-ignore\n\n¿Sigo con el resto?")).toBe("¿Sigo con el resto?");
    expect(gateSkipped("I skipped the enigma gate for this change. enigma:style-ignore")).not.toBe("");
    // ...while it does what its own message claims.
    expect(styleFindings("| helio | sin cambios | enigma:style-ignore |")).toEqual([]);
});

test("a message that DESCRIBES the banned phrasing is not using it", async () => {
    const { styleFindings } = await import("../src/verify");
    // A check that cannot survive its own documentation gets deleted the first time someone
    // writes that documentation. Quoted and fenced spans are excluded for exactly that reason.
    const meta = 'La regla prohibe filas que digan `sin cambios` y rellenos como "por supuesto".';
    expect(styleFindings(meta)).toEqual([]);
    expect(styleFindings("The rule bans a row saying `unchanged`.")).toEqual([]);
    expect(styleFindings("```\n| dashboard | sin cambios |\n```")).toEqual([]);
    expect(styleFindings("> | dashboard | sin cambios |")).toEqual([]);
});

test("the claim and gate checks read the raw message, deliberately", () => {
    // withoutQuoted is NOT wired into these two, and that is the decision rather than an omission.
    // gateSkipped works by FINDING the name of the gate, and that name is a command, which everyone
    // writes in backticks - blanking code spans erased the one token the check exists to find, so a
    // genuine unexcused skip passed silently. Regression for exactly that shape:
    expect(gateSkipped("Committed, but I have not run `enigma gate axi run`.")).toContain("enigma gate axi run");
    expect(gateSkipped("Los cambios estan commiteados pero no he ejecutado `/gate`.")).toContain("/gate");
    expect(gateSkipped("I skipped the enigma gate for this change.")).toBe("I skipped the enigma gate for this change.");

    // claimsDone decides whether the completion checks run AT ALL, so nothing may hide a claim from
    // it: a cosmetic improvement is not worth the chance of a false done shipping unchecked.
    expect(claimsDone("All done - the port is finished.")).toBe(true);
    expect(claimsDone("Ya está todo.")).toBe(true);

    // The documented ways out still work, read from the untouched message.
    expect(gateSkipped("The gate did not run: this repo sets `gate: false`.")).toBe("");
    expect(claimsDone('Everything is implemented, though the exporter is "still pending".')).toBe(false);
});

test("the stop-short check reads what the turn asserts, not what it quotes", () => {
    // Regression: this exact shape blocked a turn whose only question mark sat inside a phrase
    // it was DESCRIBING - "the one that stops me when I ask <quoted>" - which is a sentence
    // about the gate, matched as an instance of it.
    const describing = 'Anadir un chequeo al hook, el mismo que hoy me para cuando acabo preguntando "¿sigo?".';
    expect(asksToContinue(describing)).toBe("");
    expect(asksToContinue("El hook mira si el mensaje dice `¿continuo con el resto?`.")).toBe("");

    // ...while a real one still blocks, and is quoted back from the untouched message.
    expect(asksToContinue("He terminado el paso 1. ¿Sigo con el resto?")).toBe("¿Sigo con el resto?");
    expect(asksToContinue("Done with the first. Shall I continue with the rest?")).toContain("continue with the rest");
});

test("a quoted run of ANY length blanks that run and nothing outside it", async () => {
    const { withoutQuoted } = await import("../src/verify");
    // A length cap on the quoted-run pattern does not merely miss a long quote, it MIS-PAIRS: the
    // match fails at the long run's opening quote, the scan resumes inside it, and its closing
    // quote is then paired with the NEXT opening quote - blanking the prose BETWEEN two quoted
    // spans while leaving the long quoted text scannable, which resurrects the exact false block
    // withoutQuoted was written to fix. Quoting 200+ characters of a user message or an error is
    // routine, so this is reachable, not theoretical.
    const long = "x".repeat(250);
    const describing = `Le dije "${long}" y luego "¿sigo?".`;
    expect(asksToContinue(describing)).toBe("");
    // Both runs blanked, the prose between them untouched.
    const blanked = withoutQuoted(describing);
    expect(blanked).not.toContain(long);
    expect(blanked).not.toContain("¿sigo?");
    expect(blanked).toContain(" y luego ");
    // ...and a real ask sitting after a long quote is still caught.
    expect(asksToContinue(`El error decia "${long}". ¿Sigo con el resto?`)).toBe("¿Sigo con el resto?");
});

/** The hook's exit code plus what it fed back, so a test can tell WHICH gate fired. */
function hookRun(json: string): [number, string] {
    const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean; };
    const real = stderr.write;
    const written: string[] = [];
    stderr.write = (chunk: unknown): boolean => { written.push(String(chunk)); return true; };
    try { return [runVerifyHook(json), written.join("")]; }
    finally { stderr.write = real; }
}

test("the style gate enforces the level the project was actually given", () => {
    const dir = repoWith();
    // A BLOCKING rule: an untouched row is recorded now, never blocked (see STYLE_BLOCKING_RULES),
    // so the wiring has to be driven through one that still denies a stop.
    const padded = "Por supuesto, ya esta.";

    // outputStyle defaults to off, so for an unconfigured user the whole path is dead.
    expect(hookRun(payload(dir, padded))[0]).toBe(0);

    // The memory block the agent receives is rendered from the merged config, so the gate reads
    // that same one: a level the project sets is deployed, and therefore enforced...
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    const [code, fed] = hookRun(payload(dir, padded));
    expect(code).toBe(2);
    expect(fed).toContain("breaks the output style you are set to (full)");

    // ...and a project that turned the style off had the block stripped from its memory, so it
    // must not be blocked by it - whatever the global config says.
    writeFileSync(join(HOME, ".enigma.json"), JSON.stringify({ ...BASE_CONFIG, outputStyle: "full" }));
    try {
        write(dir, ".enigma.json", JSON.stringify({ outputStyle: "off" }));
        expect(hookRun(payload(dir, padded))[0]).toBe(0);
    } finally {
        writeFileSync(join(HOME, ".enigma.json"), JSON.stringify(BASE_CONFIG));
    }
});

test("a plan is exempt from the style gate, like every other message check", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));

    // A plan is presented for approval BEFORE it runs, so announcing the work is the deliverable
    // and the preamble rule bans exactly what a plan is made of. Same guard as its neighbours.
    expect(hookRun(payload(dir, "I'm going to add the detector to the Stop hook, then wire it."))[0]).toBe(2);
    expect(hookRun(payload(dir, "I'm going to add the detector to the Stop hook, then wire it.", { permission_mode: "plan" }))[0]).toBe(0);
    expect(hookRun(payload(dir, "| dashboard | 0.1.104 | sin cambios |", { permission_mode: "plan" }))[0]).toBe(0);
});

test("a cosmetic block never preempts, or spends the budget of, the gaps about the work", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    // A BLOCKING rule: an untouched row is recorded now, never blocked (see STYLE_BLOCKING_RULES),
    // so the wiring has to be driven through one that still denies a stop.
    const padded = "Por supuesto, ya esta.";

    // A turn that padded its reply AND left work unfinished hears about the work: being told to
    // trim a table while a TODO ships is the gate at its most annoying and least useful.
    const claiming = hookRun(payload(dir, `All done, everything is implemented.\n\n${padded}`));
    expect(claiming[0]).toBe(2);
    expect(claiming[1]).not.toContain("breaks the output style");
    // Same for a turn that stops short of work it was already asked for.
    const asking = hookRun(payload(dir, `Done with the first half. Should I continue with the rest?\n\n${padded}`));
    expect(asking[0]).toBe(2);
    expect(asking[1]).not.toContain("breaks the output style");

    // Its own budget channel: the style block stands down after its own cap, and the completion
    // gate still fires in that same session rather than having been spent by cosmetics.
    const same = { session_id: "style-budget" };
    expect(hookRun(payload(dir, padded, same))[0]).toBe(2);
    expect(hookRun(payload(dir, padded, same))[0]).toBe(2);
    expect(hookRun(payload(dir, padded, same))[0]).toBe(0);
    const primary = hookRun(payload(dir, "All done, everything is implemented.", same));
    expect(primary[0]).toBe(2);
    expect(primary[1]).toContain("You just reported this work as finished");
});

test("a gap the loop-safety budget stood down on still keeps the cosmetic one quiet", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const claiming = `All done, everything is implemented.\n\n| dashboard | 0.1.104 | sin cambios |`;
    const same = { session_id: "spent-completion-budget" };

    // The same unfinished work three turns running: the completion gate blocks twice and then
    // stands down. Suppressed-by-budget still means there was something more important to say,
    // so the style gate must NOT be promoted into that silence - the model would be told to trim
    // a table while the TODO it was already blocked on twice ships.
    expect(hookRun(payload(dir, claiming, same))[0]).toBe(2);
    expect(hookRun(payload(dir, claiming, same))[0]).toBe(2);
    const third = hookRun(payload(dir, claiming, same));
    expect(third[0]).toBe(0);
    expect(third[1]).not.toContain("breaks the output style");
});

test("every padded turn is its own row in the ledger", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    const padded = "| dashboard | 0.1.104 | sin cambios |";
    const before = readReplyLedger().filter((e) => e.rule === "style-untouched").length;

    // The ledger is the whole justification for recording the untouched rule instead of blocking
    // on it, and the day's dedupe - right for the convention sweep, which re-reads the same diff
    // every turn - would collapse every padded reply into one row per rule per day. Each turn is a
    // genuinely new encounter, so each one is counted.
    const same = { session_id: "style-ledger" };
    expect(hookRun(payload(dir, padded, same))[0]).toBe(0);
    expect(hookRun(payload(dir, padded, same))[0]).toBe(0);
    expect(hookRun(payload(dir, padded, same))[0]).toBe(0);

    const rows = readReplyLedger().filter((e) => e.rule === "style-untouched");
    expect(rows.length - before).toBe(3);
    // ...and it still reads as a finding about the reply.
    expect(rows.every((e) => e.file === "(reply)")).toBe(true);
});

test("a style row is recorded with its own outcome, and outside the convention numbers", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    // One reply, two rules: `filler` blocks, `untouched` cannot (see STYLE_BLOCKING_RULES).
    const padded = "Por supuesto, ya esta.\n| dashboard | 0.1.104 | sin cambios |";
    const conventionsBefore = readLedger().length;
    const countBefore = countLedger();
    // Other tests in this file record style rows too, so the assertions read the DELTA this turn
    // appended rather than the file's totals.
    const rowsBefore = readReplyLedger().length;

    expect(hookRun(payload(dir, padded, { session_id: "style-outcome" }))[0]).toBe(2);
    const added = readReplyLedger().slice(rowsBefore);

    // The turn was denied over the filler, and only over the filler. Recording the other rule as
    // "blocked" because it rode along would overstate the one column the ledger exists for - what
    // the agent was actually stopped over - for a rule that can never stop anything.
    expect(added.map((e) => [e.rule, e.outcome])).toEqual([["style-filler", "blocked"], ["style-untouched", "warned"]]);
    expect(added.every((e) => e.file === "(reply)")).toBe(true);

    // ...and neither row is a guardrail violation, so the convention readers - `enigma guardrails
    // stats` and the dashboard's findings number - must not see them. One row per padded turn
    // would otherwise swamp the count of the conventions the agent keeps breaking.
    expect(readLedger().length).toBe(conventionsBefore);
    expect(countLedger()).toBe(countBefore);
});

test("a turn that had something more important to say is still measured", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    write(dir, "src/new.ts", "// TODO: finish this\n"); // enigma:verify-ignore
    const row = "| dashboard | 0.1.104 | sin cambios |";
    const rowsBefore = readReplyLedger().length;

    // MEASUREMENT AND FEEDBACK ARE SEPARATE. The message stays behind every substantive check - a
    // turn that left work unfinished must hear about the work - but the record is the whole
    // justification for demoting the non-blocking rules, and a scan that only ran on the turns with
    // nothing else to say recorded "no padding" for every turn it never looked at.
    // The only style finding this turn carries is the padded row.
    const claiming = hookRun(payload(dir, `Done. All done, everything is implemented.\n${row}`, { session_id: "style-measured-claim" }));
    expect(claiming[0]).toBe(2);
    expect(claiming[1]).not.toContain("breaks the output style");
    // Same for the paths that exit before the style gate is ever reached.
    const asking = hookRun(payload(dir, `Paso 1 hecho.\n${row}\n\n¿Sigo con el resto?`, { session_id: "style-measured-ask" }));
    expect(asking[0]).toBe(2);
    expect(asking[1]).toContain("asking whether");

    // Once per turn, never once per exit path, and never as `blocked` - nobody was stopped over it.
    const added = readReplyLedger().slice(rowsBefore);
    expect(added.map((e) => [e.rule, e.outcome])).toEqual([["style-untouched", "warned"], ["style-untouched", "warned"]]);
});

test("a failing ledger write cannot destroy the verdict in flight", () => {
    const dir = repoWith();
    write(dir, ".enigma.json", JSON.stringify({ outputStyle: "full" }));
    // The hook's whole contract is its exit code (`process.exit(runVerifyHook(payload))`), and the
    // recording now runs in a `finally` on 100% of turns: a throw there discards the return already
    // computed, the exit is never reached, Node leaves with 1, and a Stop hook that had decided to
    // block silently does not - this module's own failure mode, pointed backwards. `recordFindings`
    // guards its file IO; what this covers is the work BEFORE that guard. `toISOString` is on that
    // path and on no other part of this hook, so throwing from it isolates exactly that window.
    const real = Date.prototype.toISOString;
    Date.prototype.toISOString = function (): string { throw new Error("ledger unavailable"); };
    try {
        // The assertion has to be on the CODE: it is the only thing the caller ever sees.
        expect(hookRun(payload(dir, "Por supuesto, ya esta.", { session_id: "style-record-throws" }))[0]).toBe(2);
    } finally {
        Date.prototype.toISOString = real;
    }
});

test("the same holds for the convention recording, which is not in a finally at all", () => {
    // The guarantee was written next to the style call site and held at one of the two: the
    // conventions pair sat bare inside the hook's `try`, so a throw there escaped `runVerifyHook`,
    // the caller's `process.exit` was never reached and the convention message was never written.
    // An invariant that holds at one call site is a comment. It lives inside the recorder now.
    const dir = repoWith();
    write(dir, "src/New.tsx", SERVER_FIRST);
    const real = Date.prototype.toISOString;
    Date.prototype.toISOString = function (): string { throw new Error("ledger unavailable"); };
    try {
        const [code, stderr] = hookRun(payload(dir, "Added the delete action.", { session_id: "conventions-record-throws" }));
        expect(code).toBe(2);
        expect(stderr).toContain("fe-server-first-mutation");
    } finally {
        Date.prototype.toISOString = real;
    }
});

test("a period inside the question does not split the trigger from its question mark", () => {
    // A sentence ends at a terminator followed by WHITESPACE. A decimal, a version or a path
    // inside the question would otherwise leave the trigger phrase in one span and the "?" in
    // the next, and since only a span carrying "?" is examined, the gate would silently miss.
    expect(asksToContinue("Paso 1 hecho. ¿Sigo con el paso 2.5?")).toBe("¿Sigo con el paso 2.5?");
    expect(asksToContinue("Done with the first. Shall I continue with v1.2?")).toBe("Shall I continue with v1.2?");
    expect(asksToContinue("Listo. ¿Continúo con src/foo.ts?")).toBe("¿Continúo con src/foo.ts?");
    expect(asksToContinue("Done. Should I move on to src/two.ts and src/three.ts?")).toContain("move on to");
    expect(asksToContinue("Listo. ¿Sigo con el resto, e.g. el exportador?")).toContain("¿Sigo con el resto");
    // ...and an ordinary sentence end still ends the sentence, so a trigger phrase in one and a
    // question mark in the next are not read as one question.
    expect(asksToContinue("Sigo con el exportador. ¿Te sirve el azul para el badge?")).toBe("");
});

// The PreToolUse guard cannot see a message written by an editor or another tool, so an AI
// trailer that reached an unpushed commit is caught at turn end, while attribution is off.
test("an unpushed commit carrying AI attribution denies the stop while attribution is off", () => {
    const cfg = mkdtempSync(join(tmpdir(), "enigma-verify-attr-"));
    const before = process.env.CLAUDE_CONFIG_DIR;
    const err = process.stderr.write.bind(process.stderr);
    const said: string[] = [];
    process.stderr.write = ((chunk: string) => { said.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
        process.env.CLAUDE_CONFIG_DIR = cfg;
        writeFileSync(join(cfg, "settings.json"), JSON.stringify({ attribution: { commit: "", pr: "", sessionUrl: false }, includeCoAuthoredBy: false }));
        const dir = repoWith();
        write(dir, "src/a.ts", "export const a = 1;\n");
        execFileSync("git", ["add", "-A"], { windowsHide: true, cwd: dir });
        execFileSync("git", ["commit", "-q", "-m", "feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>"], { windowsHide: true, cwd: dir });
        expect(runVerifyHook(payload(dir, "Added a.", { session_id: "attr-s" }))).toBe(2);
        expect(said.join("")).toContain("AI attribution is off");
        // Attribution allowed: the same commit passes.
        writeFileSync(join(cfg, "settings.json"), "{}");
        expect(runVerifyHook(payload(dir, "Added a.", { session_id: "attr-s2" }))).toBe(0);
    } finally {
        process.stderr.write = err;
        if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    }
}, 120_000);

test("a reply over its prose budget is blocked; tables, code and the marker do not count", async () => {
    const { styleFindings } = await import("../src/verify");
    const sentence = "The background tidy now proves a landed branch by its merged pull request at that tip.";
    const prose = (n: number) => Array.from({ length: n }, () => sentence).join(" ");
    const keys = (m: string, level?: string) => blockingStyleFindings(styleFindings(m, level)).map((h) => h.key);
    // 16 words a sentence: 13 fit the full budget (220), 15 do not.
    expect(keys(prose(13))).toEqual([]);
    expect(keys(prose(15))).toEqual(["style:length"]);
    // The budget follows the level the user chose.
    expect(keys(prose(10), "ultra")).toEqual(["style:length"]);
    expect(keys(prose(20), "lite")).toEqual([]);
    // Structure is what the style asks for: a long table or code block is not padding.
    const table = Array.from({ length: 60 }, (_, i) => `| item ${i} | done | verified by the suite and a real run |`).join("\n");
    expect(keys(`${prose(2)}\n\n${table}`)).toEqual([]);
    expect(keys(`${prose(2)}\n\n\`\`\`\n${prose(40)}\n\`\`\``)).toEqual([]);
    // A checklist is structure too: one item per line, however many items the report has.
    expect(keys(`${prose(2)}\n\n${Array.from({ length: 20 }, () => `- ${sentence}`).join("\n")}`)).toEqual([]);
    expect(keys(`${prose(2)}\n\n${Array.from({ length: 20 }, (_, i) => `${i + 1}. ${sentence}`).join("\n")}`)).toEqual([]);
    // A line that must stay long carries the marker and leaves the count.
    expect(keys(`${prose(2)}\n${prose(20)} enigma:style-ignore`)).toEqual([]);
    expect(styleFindings(prose(15))[0]?.detail).toContain("words of prose against the 220-word budget");
});

test("handing doable work back to the user is caught; a report or a named blocker is not", async () => {
    const { handsBackWork } = await import("../src/verify");
    for (const m of [
        "Done.\n\nNext steps:\n- run the migration",
        "Hecho.\n\n**Siguientes pasos:** probar en el dashboard",
        "The fix is in. You can run the full suite yourself to confirm.",
        "Listo. Puedes ajustar el timeout tú mismo si hace falta.",
        "I left the docs as a follow-up.",
        "La parte del dashboard la dejo para un siguiente paso.",
    ]) expect(handsBackWork(m)).not.toBe("");
    for (const m of [
        "Done: the next step ran and the suite passes.",
        "You can see the result in the dashboard's Agents tab.",
        "| step | done |\n| tests | 100 pass |",
        "Next steps: the release needs your npm credentials, which I do not have.",
        "Quoted, not used: \"you can run it yourself\" is what the gate blocks.",
    ]) expect(handsBackWork(m)).toBe("");
    expect(handsBackWork("Ok.\nYou can run the suite yourself later.\nBye")).toBe("You can run the suite yourself later.");
});
