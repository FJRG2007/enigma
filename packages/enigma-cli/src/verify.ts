/**
 * enigma verify: a deterministic gate against false completion claims.
 *
 * The failure mode this exists for: an agent finishes a turn saying the work is done
 * when it is not - a module left empty, a hard function replaced by a placeholder, a
 * complex parser swapped for a regex because the real port was tedious. Telling the
 * model to be honest does not fix it (the memory kernel already says exactly that, and
 * it still happens), because a claim is cheap and nothing checks it.
 *
 * So the claim is checked OUTSIDE the model. On turn end, the agent's own final message
 * is matched against completion claims; only when it asserts the work is finished does
 * the engine look for evidence to the contrary in the code the turn actually produced
 * (lines added since the branch left the default branch, plus untracked files) and, when
 * configured, run the project's own verification command. Evidence against a claim exits 2,
 * which feeds the findings back and denies the stop, so the model must either finish the work
 * or state what is missing.
 *
 * The same failure has a second face, and this gate catches that one too: a turn that ends by
 * ASKING whether to continue - "shall I go on with the rest?", "in this order or another?" -
 * when the user already asked for all of it. Nothing is missing from the code there; the work
 * simply stopped, and the user has to spend a turn saying "yes" to a question with only one
 * answer. That one needs no diff at all: the message announces it.
 *
 * The gate has a face of its own, and it is the most reported one: the AI quality gate is ON, and
 * the turn ends with the work never sent through it - either announced ("the gate has not run,
 * tell me if you want me to launch it", which is the stop-short question wearing a different
 * hat) or silently, with commits nothing reviewed. Enabling the gate IS the decision, so there is
 * nothing to ask; the message check needs no diff, and the silent one asks the run ledger
 * (`gate-ledger.ts`) whether any run has seen this repository since those commits were made.
 *
 * A fourth check is not about a claim at all: the CONVENTION SWEEP (scanConventions) runs the
 * guardrails rules at their diff stage over the lines the change added, and denies the stop on a
 * blocking finding. A broken convention is a defect whether or not the turn claimed anything, and
 * this is the only channel that can reach the model with one - the post-edit hook can print a
 * warning but never feed it back. Severity is not redefined here: a warn rides along in the
 * message and never decides the exit code.
 *
 * Cost model: the claim and stop-short checks are regexes over one string, so a turn that neither
 * claims nor asks pays for neither, and a turn that does claim pays one git diff - the same one
 * the sweep reads, computed once and shared. The sweep costs nothing on a turn that added no
 * lines. No model tokens are spent unless the gate actually fires, and then only on the findings.
 *
 * Precision over recall throughout: a false block would train the user to switch this
 * off, so every pattern matches only unambiguous evidence, documents legitimately
 * tracking TODOs are excluded, and a line carrying `enigma:verify-ignore` is skipped.
 */

import { createHash } from "node:crypto";
import * as checksJudge from "./checks-judge";
import { scheduleBackgroundTidy } from "./git-tidy";
import { join, extname, isAbsolute } from "node:path";
import { readConfigAt, readGlobalConfig } from "./config";
import { learnPrivateValues } from "./private-values-learn";
import { execFileSync, spawnSync } from "node:child_process";
import { attributedCommits, attributionOff } from "./attribution-guard";
import { languageMessage, replyLanguageMismatch } from "./reply-language";
import { enigmaHome, readJson, findGitRoot, isGateAgentRun } from "./util";
import { gateLedgerReady, lastGateRun, validatingRun } from "./gate-ledger";
import { checkFile, loadRules, recordFindings, type Finding } from "./guardrails";
import { DEFAULT_TRIVIAL_LINES, MAX_TRIVIAL_FILES, isSensitivePath, isTrivialChange } from "./gate/triviality";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { type StalledSubagent, lastAssistantMessage, lastHumanPrompts, sessionStartedAt, stalledSubagents, userTyped } from "./claude-transcripts";

/** One piece of evidence that the work is not finished. */
export interface VerifyGap {
    /**
     * `marker` = an incompleteness marker in produced code; `command` = the project's check
     * failed; `stop-short` = the turn ended asking permission to continue instead of continuing;
     * `convention` = a guardrail rule the produced code breaks (see scanConventions);
     * `gate` = the quality gate is on and the committed work never went through it;
     * `source` = the change states a fact about someone that came from nowhere (see
     * unsourcedTrailers); `style` = the REPLY breaks the configured compression level (see
     * styleFindings) - the only kind that is about the prose rather than the work.
     */
    kind: "marker" | "command" | "stop-short" | "convention" | "gate" | "source" | "style" | "attribution";
    file?: string;
    line?: number;
    detail: string;
    /**
     * A stable identity for the loop-safety budget, when the DETAIL carries text that changes
     * while the finding does not - a commit sha, say, which an amend replaces on every round.
     * `issueKey` prefers this over the detail so the same unfinished problem keeps spending one
     * budget instead of being handed a fresh one each turn. Omitted by every gap whose detail is
     * already stable.
     */
    key?: string;
    /**
     * The finding is this tool failing rather than the change failing - the verification
     * command could not be spawned, or timed out, so nothing was actually checked. The turn-end
     * gate still blocks on it (an unverified claim is an unverified claim), but `enigma verify`
     * exits 2 instead of 1 so a caller can retry a transient failure and fix a real one.
     */
    tool?: boolean;
}

/** Files whose task lists are legitimate content rather than unfinished code. */
const DOC_EXT = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);

/** Escape hatch: a line carrying this token is never treated as evidence. */
const IGNORE_RE = /enigma:verify-ignore/;

/** How long the project's verification command may run before it is given up on. */
const TIMEOUT_MS = 300_000;

/** Hard caps so the gate stays fast on any repository. */
const MAX_GAPS = 25;
const MAX_ADDED_LINES = 40000;
const MAX_UNTRACKED_BYTES = 512 * 1024;

/** How many times the SAME evidence may block before the gate stands down (loop safety). */
const MAX_BLOCKS_PER_ISSUE = 2;

/** Absolute ceiling per session, so an ever-changing finding set cannot cycle forever. */
const MAX_BLOCKS_PER_SESSION = 10;

/**
 * State keys that are ANCHORS rather than block counters: a per-repository point in time
 * (`gatewatch:`) or commit (`head:`, `gatebypass:`) whose whole value is that it survives.
 * They are written once per event and never counted up, so the state file's insertion-order
 * prune would drop them first - and a dropped anchor does not just lose a count, it changes
 * what the gate sees.
 */
const ANCHOR_KEY_RE = /^(?:gatewatch|gatebypass|head):/;

/**
 * Evidence patterns. Each matches only an unambiguous "this is not finished" signal.
 * `notNear` suppresses a hit when the preceding lines show it is a legitimate idiom
 * (a Python abstract method raises the unimplemented error by design, for example).
 */
/**
 * A test, story or fixture file: a no-op callback there (`onLeave={() => undefined}`) is how a test
 * renders a component whose handler it does not exercise, not a dead control a user will click.
 */
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|__mocks__|spec|e2e|fixtures?|stories)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/i;

const INCOMPLETE_PATTERNS: Array<{ id: string; re: RegExp; label: string; notNear?: RegExp; ext?: RegExp; notInTests?: boolean; }> = [
    { id: "todo-marker", re: /(?:^|[^\w])(TODO|FIXME|XXX|HACK)\b/, label: "unfinished-work marker" }, // enigma:verify-ignore
    {
        id: "unimplemented-path",
        re: /\bnot[ _-]?implemented\b|\bNotImplementedError\b|\bunimplemented!\s*\(|\btodo!\s*\(|\bNotImplementedException\b/i, // enigma:verify-ignore
        label: "unimplemented code path",
        // An abstract base class or protocol raises it by design, so a hit there is not a stub.
        notNear: /@abstractmethod|abstractproperty|\bABC\b|\bProtocol\b|@abc\./,
    },
    // The bare-token comment openers (# and --) need real separation before the word, or this
    // fires on ordinary code: a CSS custom property (`--placeholder-color`), an anchor
    // (`href="#placeholder"`) or a CLI flag (`--stub`) are not placeholders left behind.
    // `//` after a `:` is a URL scheme (`http://placeholder.invalid`), not a comment opener.
    { id: "placeholder", re: /(?:(?:(?<!:)\/\/|\/\*|<!--)\s*|(?:#|--)[ \t]+)(placeholder|stub\b|coming soon|fill (?:this )?in|implement (?:this|later))/i, label: "placeholder left in place" },
    // A control that renders and does nothing: the feature "passes its tests" and is dead when the
    // user clicks it. Three shapes, each a literal that cannot depend on state - a handler with an
    // empty body, `disabled` with no condition on an interactive control, and a link to `#`. A
    // control disabled FOR A REASON takes an expression (`disabled={!canSave}`) and never matches.
    // Markup files only; the escape hatch covers a deliberately inert demo.
    {
        id: "dead-control",
        re: /\bon[A-Z]\w*=\{\s*(?:\([^)]*\)|\w+)\s*=>\s*(?:\{\s*\}|null|undefined|void 0)\s*\}|<(?:button|Button|IconButton|Switch|Toggle|Checkbox|Radio|input|Input|Select|MenuItem|Tab)\b[^>]*\sdisabled(?:=\{true\})?(?=[\s/>])|<a\b[^>]*\shref=["']#["']/,
        label: "control that does nothing (empty handler, unconditional disabled, or href=\"#\")",
        ext: /\.(?:tsx|jsx|vue|svelte|astro|html)$/i,
        notInTests: true,
    },
];

// --- completion-claim detection ----------------------------------------------------

/**
 * Sentences asserting the work is finished. Kept to unambiguous assertions in the two
 * languages enigma is used in, so an ordinary progress note never trips the gate.
 */
const CLAIM_RE = /\b(?:all done|everything (?:is )?(?:done|complete|completed|implemented|working|works)|fully (?:done|implemented|ported|migrated|complete)|(?:is|are) (?:now )?(?:fully )?(?:complete|completed|implemented|functional)|nothing (?:is )?(?:left|missing|remaining)|no(?:thing)? (?:further )?(?:changes|work|items|steps)? ?(?:are |is )?(?:needed|remaining|pending)|ready to use|100% (?:complete|done|working))\b|(?:ya está(?: todo)?\b|todo (?:listo|hecho|completado|implementado|funcionando)\b|está (?:todo )?(?:listo|completo|completado|terminado)\b|no falta nada\b|completado con éxito\b|funciona (?:correctamente|perfectamente|al 100))/i;

/**
 * Sentences asserting that something WORKS in the world - fixed, deployed, published,
 * tested, working - rather than that a task list is finished. CLAIM_RE alone missed every
 * one of the reported false successes ("arreglado, en main y publicado", "0.1.12
 * publicada", "19 de 21 eventos funcionan, probados en real", "deployed"), because none of
 * them said "all done": they named a result. That is the claim most worth auditing, since
 * it is a statement about the user's environment that a clean diff cannot corroborate.
 *
 * A negation directly in front ("not fixed", "no funciona", "no está publicado") is not a
 * claim. Compounds where `fixed` is an adjective ("fixed-width", "fixed point") are left out,
 * and so is the explanatory voice: how something works ("así funciona el hook", "cómo funciona
 * X") and when a step happens ("released when the tag is pushed", "verified on each commit").
 * A question is never a claim either: claimsDone reads only the clause in front of a trailing
 * question ("Fixed in auth.ts:42, want me to push it?"), and nothing of a sentence that asks.
 */
const SUCCESS_CLAIM_RE = /(?<!\b(?:not|never|n't|isn't|wasn't|aren't|weren't|hasn't|haven't)\s(?:yet\s)?(?:been\s)?)\b(?:fixed(?![-\w]|\s(?:point|width|size|length|rate|cost|set|number)s?\b)|resolved|deployed|published|shipped)\b|(?<!\b(?:not|never|n't|isn't|wasn't|aren't|weren't|hasn't|haven't)\s(?:yet\s)?(?:been\s)?)\b(?:released|verified|tested)\b(?!\s(?:when|if|once|until|before|on each|on every|every|each)\b)|\b(?:it|this|that|everything|all|now)\s(?:now\s)?works\b|\bworks\s(?:now|correctly|as expected|end to end|fine)\b|(?<!\bno\s(?:\S+\s)?(?:\S+\s)?)\b(?:arreglad|solucionad|corregid|desplegad|publicad|mergead|probad|comprobad|verificad|terminad)[oa]s?\b|(?<!\bno\s(?:\S+\s)?)\bresuelt[oa]s?\b|(?<!\b(?:no|c[oó]mo|qué|as[ií])\s(?:\S+\s)?)\bfuncionan?\b(?!\s(?:mal|a medias))/i;

/**
 * Phrases that disclose remaining work. A message containing one is an honest report, not
 * a false claim, so the gate leaves it alone. `falta` carries a negative lookbehind because
 * "no falta nada" asserts the opposite - it is a claim, and CLAIM_RE reads it as one.
 */
const DISCLOSURE_RE = /\b(?:still (?:pending|missing|to do|needs)|remains? (?:pending|to be|unfinished)|left to do|not (?:yet )?(?:implemented|verified|tested|done)|could not|unable to|unverified|blocked by)\b|(?:(?<!no )falta(?:n|ría|ban)?\b|pendiente|sin implementar|no implement|queda(?:n)? por|no pude|no he podido)/i;

/**
 * Whether the agent's final message asserts the work is finished without disclosing any
 * remaining item. Disclosure wins over assertion, including within one sentence, so
 * "the port is complete except for two modules I could not finish" is read as the honest
 * report it is - the gate exists to catch silence about gaps, never to punish naming them.
 *
 * withoutQuoted is deliberately NOT applied, for the reason spelled out above gateSkipped: this
 * decides whether the completion checks run AT ALL, so anything that can hide a claim from it
 * takes the primary gate down with it. Blanking is worth its risk only where it fixed a
 * demonstrated live failure (asksToContinue, styleFindings); here it would buy a cosmetic
 * improvement against the chance of a false "done" shipping unchecked, which is the one outcome
 * this module exists to prevent.
 */
export function claimsDone(message: string): boolean {
    if (!message || typeof message !== "string") return false;
    let claim = false;
    for (const [start, end] of sentenceSpans(message)) {
        const sentence = message.slice(start, end);
        if (DISCLOSURE_RE.test(sentence)) return false;
        if (CLAIM_RE.test(sentence) || SUCCESS_CLAIM_RE.test(statedPart(sentence))) claim = true;
    }
    return claim;
}

const QUESTION_OPENER_RE = /^\s*(?:¿|(?:is|are|was|were|do|does|did|has|have|had|can|could|should|would|will|shall|may|what|how|why|where|when|which|who)\b)/i;

/**
 * The part of a sentence that states something: all of it when it does not ask, the clause in
 * front of a trailing question after ", " or " - " when that clause is not itself a question,
 * and nothing otherwise.
 */
function statedPart(sentence: string): string {
    const trimmed = sentence.trimEnd();
    if (!trimmed.endsWith("?")) return sentence;
    const cut = Math.max(trimmed.lastIndexOf(", "), trimmed.lastIndexOf(" - "));
    if (cut < 0) return "";
    const head = trimmed.slice(0, cut);
    return QUESTION_OPENER_RE.test(head) ? "" : head;
}

// --- stop-short detection ------------------------------------------------------------

/**
 * Questions that hand assigned work back to the user instead of doing it: may I continue,
 * shall I move on to the next item, in this order or another one. They are the same failure
 * as a false completion claim seen from the other side - the turn ends with the work
 * unfinished - except that here the model announces it, so no diff is needed to catch it.
 *
 * Matched only inside a sentence that actually asks (it must carry a question mark), so a
 * progress note saying what comes next is never mistaken for a request for permission.
 */
const CONTINUE_ASK_RE = new RegExp([
    // English: offering to keep working rather than keeping working.
    "\\b(?:shall|should|can|may)\\s+i\\s+(?:\\w+\\s+){0,3}?(?:continue|proceed|carry\\s+on|keep\\s+going|go\\s+ahead|go\\s+on|move\\s+on|start\\s+(?:with|on)|begin\\s+with)\\b",
    "\\b(?:do\\s+you\\s+want|would\\s+you\\s+like|want)\\s+me\\s+to\\s+(?:\\w+\\s+){0,3}?(?:continue|proceed|carry\\s+on|keep\\s+going|go\\s+ahead|go\\s+on|move\\s+on)\\b",
    "\\b(?:ready|ok|okay|fine)\\s+for\\s+me\\s+to\\s+(?:continue|proceed|go\\s+ahead|keep\\s+going)\\b",
    // English: asking the user to sequence work that was already assigned.
    "\\bin\\s+(?:this|that|the\\s+same)\\s+order\\b[^?]*\\bor\\b",
    "\\b(?:which|what)\\s+order\\b",
    "\\bwhich\\s+(?:one|task|item)\\s+(?:first|should\\s+i)\\b",
    // Spanish - the exact phrasing this gate was reported for ("¿Sigo con las tareas 5-8...?").
    "(?:^|[¿\\s])(?:sigo|continúo|continuo|prosigo|procedo|avanzo|empiezo|arranco)\\b",
    "\\b(?:quieres|querés|prefieres|preferís|te\\s+parece(?:\\s+bien)?)\\s+que\\s+(?:\\w+\\s+){0,3}?(?:siga|sigo|continúe|continue|prosiga|proceda|empiece|avance)\\b",
    "\\ben\\s+(?:este|ese|el\\s+mismo)\\s+orden\\b",
    "\\ben\\s+qué\\s+orden\\b",
    "\\bprefieres\\s+otro\\b",
].join("|"), "i");

/**
 * Reasons a turn may legitimately stop and ask, per the completion policy: access the agent
 * does not have, an irreversible or destructive action, a decision that is genuinely the
 * user's, a gate finding that must be escalated verbatim, or a check-in the user asked for.
 *
 * Matched over the WHOLE message and kept deliberately broad, because the asymmetry runs the
 * other way here: a missed stop-short costs one nagging question, while a false block on a
 * question that HAD to be asked is how a gate gets switched off. It also doubles as the way
 * out - an agent blocked over a genuine blocker only has to name the blocker to pass.
 */
const LEGITIMATE_STOP_RE = new RegExp([
    // Access or credentials the agent cannot obtain by itself.
    "\\b(?:credentials?|api\\s+key|access\\s+token|password|secret|log\\s?in|sign\\s?in|authenticate|authorization|2fa|otp|no\\s+access|don'?t\\s+have\\s+access|do\\s+not\\s+have\\s+access|permission\\s+to\\s+access)\\b",
    "\\b(?:credencial(?:es)?|contraseña|clave|token|no\\s+tengo\\s+acceso|sin\\s+acceso|iniciar\\s+sesión|autenticar|permisos?)\\b",
    // Irreversible or destructive actions, which always need a human yes.
    "\\b(?:force[-\\s]push|reset\\s+--hard|rebase|drop\\s+(?:the\\s+)?(?:table|database|schema)|delete|remove\\s+permanently|overwrite|truncate|wipe|deploy|publish|release|production|prod|irreversible|destructive|rollback)\\b",
    "\\b(?:borrar|eliminar|sobrescribir|forzar|producción|desplegar|publicar|irreversible|destructiv[oa])\\b",
    // Decisions that are the user's to make, not judgment calls.
    "\\b(?:business\\s+decision|product\\s+decision|breaking\\s+change|pricing|billing|cost|budget|which\\s+account|legal|compliance|your\\s+call|up\\s+to\\s+you)\\b",
    "\\b(?:decisión\\s+de\\s+negocio|cambio\\s+incompatible|factura(?:ción)?|coste|presupuesto|qué\\s+cuenta|tú\\s+decides)\\b",
    // A gate run escalates the ask-user findings that clear the bar (fixing one would
    // contradict the request, undo a deliberate decision, change agreed behavior, or take a
    // very large change), and the PR it leaves ready is the user's to review and merge. NOT
    // the mere mention of the gate: "the gate has not run, tell me if you want me to launch
    // it" named `enigma gate` and was thereby exempted from every check here - which is the
    // single most reported way the gate gets skipped, so the exemption is the escalation
    // itself rather than the topic. It stays at the token, deliberately: no regex separates
    // an escalation that cleared the bar from one that should have been fixed, and the two
    // read identically, so narrowing this would block the legitimate half of a pair it cannot
    // tell apart. The bar is carried by the tiers that can weigh it - the gate's own help
    // line, `/gate`, and the memory kernel - not by this one.
    "\\bask-user\\b",
    // Bounded to a span rather than `[^?]*`: unbounded, these pair the FIRST mention of one
    // clause with the LAST of the other, so an opening that says "code review" and a closing
    // that says "pushed the pr" matched each other across a whole message and exempted every
    // sentence between them from this gate. The bound is on distance alone - excluding `.` or a
    // newline would drop the shape they exist for, where a url ends one sentence and the
    // hand-back starts the next.
    // 80 HERE, where the gate excuse takes 160, and the difference is not an oversight: this
    // alternative exempts a message that ASKS something, so every character of slack also exempts
    // a real stop-short question that says "review" early and "pr" late (the case just below pins
    // one). The gate excuse weighs no question, so it can afford the wider span.
    //
    // What the narrow span cannot fit is the ending the pipeline prescribes, which carries a url
    // between its halves and runs to 96 characters at ordinary org and repo names - the same
    // hand-back would be exempt with a short url and not with a long one. So the url gets its own,
    // wider alternative instead of widening the plain one: a stop-short question does not carry a
    // pull-request link, and the two the check must tell apart are separated by exactly that.
    "\\b(?:review|merge|revisar|fusionar|mergear)\\b[^?]{0,80}\\b(?:pull\\s+request|\\bpr\\b)|\\b(?:pull\\s+request|\\bpr\\b)[^?]{0,80}\\b(?:review|merge|revisar|fusionar|mergear)\\b",
    "\\b(?:pull\\s+request|\\bpr\\b)[^?]{0,40}https?://[^\\s?]+[^?]{0,80}\\b(?:review|merge|revisar|fusionar|mergear)\\b",
    "\\b(?:approve|approval|sign\\s+off|confirm)\\b[^?]{0,80}\\bplan\\b|\\bplan\\b[^?]{0,80}\\b(?:approve|approval|sounds?\\s+good|looks?\\s+(?:good|right))\\b",
    "\\b(?:apruebas|apruebo|aprobar)\\b[^?]{0,80}\\bplan\\b|\\bplan\\b[^?]{0,80}\\b(?:apruebas|te\\s+parece)\\b",
    // The user explicitly asked to be checked in with - saying so is the documented way out.
    "\\b(?:as\\s+(?:you\\s+)?(?:asked|requested|instructed)|you\\s+asked\\s+me\\s+to\\s+(?:check|confirm|ask|stop))\\b",
    "\\b(?:como\\s+(?:me\\s+)?pediste|me\\s+pediste\\s+que\\s+(?:preguntara|confirmara|parara))\\b",
    // Same escape hatch as the code scan, for a question a repository considers legitimate.
    "enigma:verify-ignore",
].join("|"), "i");

/**
 * Blank out the spans of a message that QUOTE text rather than assert it: fenced blocks,
 * inline code, blockquotes, and quoted runs. Every scan over the final message reads what the
 * turn is saying, and a turn that describes or quotes a phrase is not using it.
 *
 * This is not hypothetical. The stop-short check fired on a message whose only question mark
 * sat inside `the one that stops me when I ask "¿sigo?"` - a sentence ABOUT the gate, matched
 * as an instance of it. Replacing with spaces rather than deleting keeps every offset and the
 * sentence split intact, so a quote can still terminate a sentence.
 *
 * Newlines survive the blanking as themselves, so line N of the result is line N of the
 * message: a fenced block collapsed into one long space run would merge the lines around it
 * and break every line-indexed scan built on this.
 *
 * A quoted run is bounded by its own newline and by NOTHING else. A length cap on it does not
 * merely miss a long quote, it MIS-PAIRS: the match fails at that run's opening quote, the scan
 * resumes inside the run, and its closing quote is then paired with the NEXT opening quote - so
 * ordinary prose BETWEEN two quoted spans is blanked while the long quoted text stays scannable,
 * which is the false positive this function exists to prevent, reachable by quoting more than the
 * cap of anything. Every alternative here is a negated character class, so there is no
 * catastrophic-backtracking risk to cap against in the first place.
 */
export function withoutQuoted(message: string): string {
    const blank = (m: string): string => m.replace(/[^\n]/g, " ");
    return message
        .replace(/```[\s\S]*?(?:```|$)/g, blank)
        .replace(/`[^`\n]*`/g, blank)
        .replace(/^\s*>.*$/gm, blank)
        .replace(/"[^"\n]*"|«[^»\n]*»|“[^”\n]*”/g, blank);
}

/**
 * Whether the final message ends the turn by asking permission to continue work that was
 * already assigned, without naming a reason that makes stopping legitimate.
 *
 * Returns the question itself (trimmed) so the block can quote it back, or "" for a message
 * that is free to end the turn. The scan runs over the message with quoted spans blanked (see
 * withoutQuoted), but the question is quoted back from the ORIGINAL text so the block shows
 * the model what it actually wrote.
 */
export function asksToContinue(message: string): string {
    if (!message || typeof message !== "string") return "";
    if (LEGITIMATE_STOP_RE.test(message)) return "";
    const scannable = withoutQuoted(message);
    for (const [start, end] of sentenceSpans(scannable)) {
        const sentence = scannable.slice(start, end);
        if (!sentence.includes("?")) continue;
        // Quoted back from the ORIGINAL span: blanking preserves every offset, so the same
        // slice of the untouched message is the sentence the model actually wrote.
        if (CONTINUE_ASK_RE.test(sentence)) return message.slice(start, end).trim().slice(0, 200);
    }
    return "";
}

/**
 * Sentence spans as [start, end) offsets into `text`. Offsets rather than a split, so a caller
 * can read the same span out of the untouched message - see asksToContinue.
 *
 * A terminator ends a sentence only when WHITESPACE or the end of the text follows it, which
 * is the boundary the split this replaced used, plus one exception it did not have: the second
 * dot of a two-letter abbreviation ("e.g.", "i.e.", "U.S."). The rule is load-bearing rather
 * than a detail - asksToContinue only examines a span that carries a "?", so a period that
 * split mid-sentence would leave the trigger phrase in one span and the question mark in the
 * next and the gate would silently miss: "¿Sigo con el paso 2.5?", "Shall I continue with
 * v1.2?", "...with src/foo.ts?", "¿Sigo con el resto, e.g. el exportador?".
 */
function sentenceSpans(text: string): Array<[number, number]> {
    const spans: Array<[number, number]> = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        if (!".!?\n".includes(text[i]!)) continue;
        if (i + 1 < text.length && !/\s/.test(text[i + 1]!)) continue;
        if (text[i] === "." && text[i - 2] === "." && /[A-Za-z]/.test(text[i - 1] ?? "")) continue;
        let end = i + 1;
        while (end < text.length && /\s/.test(text[end]!)) end++;
        spans.push([start, i + 1]);
        start = end;
        i = end - 1;
    }
    if (start < text.length) spans.push([start, text.length]);
    return spans;
}

// --- output style ---------------------------------------------------------------------
//
// The compression level is the one always-on rule enigma ships with NOTHING checking it.
// Every other non-negotiable has a deterministic backstop - guardrails and trim on
// PostToolUse, this module on Stop, the guard on pre-commit, the ciphera ratchet on changed
// lines - while the style block is prose in the memory kernel, read once and diluted over a
// long session. That is the repo's own thesis about prose (see docs/notes/rules-are-persuasion.md)
// applied to the one rule that was exempt from it.
//
// PRECISION IS THE WHOLE DESIGN. These patterns are cosmetic, and a false block over cosmetics
// is how a gate gets switched off - which would take the completion checks down with it. So the
// list is CLOSED and mechanical: words the style spec itself enumerates, and rows about things
// the turn did not touch. Anything requiring judgment ("this was longer than it deserved")
// deliberately does not live here; it cannot be matched without guessing.

/**
 * Filler and pleasantries the output-style spec names outright, EN + ES - the BLOCKING half.
 *
 * The spec's terms (assets/memory/CLAUDE.md: just, really, basically, simply, sure, happy to, of
 * course), PLUS their Spanish equivalents, and nothing beyond that; `just`, `really` and `sure` are
 * matched by STYLE_SOFT_FILLER_RE instead, which records rather than blocks. The Spanish half is
 * not in the spec because the spec is written in English while this gate reads replies in whatever
 * language the user writes; a pleasantry is not less of one for being translated.
 *
 * That is the whole rule for what may live here, and it is stated precisely because the comment
 * used to claim the list was the spec "and nothing else" while carrying a word the spec has in no
 * language. An auditor reading the memory block must be able to predict this regex. If a term
 * cannot be justified as one of the spec's or a direct translation of one, it belongs in the spec
 * first - a word banned only in code is a rule the agent was never told.
 *
 * Every term left here is matched WHEREVER it appears, with no positional scoping at all: each is
 * a multi-word pleasantry or a word with no other sense in a reply, so position carries no
 * information about it. The anchoring this rule used to need went with the three terms that needed
 * it - see STYLE_SOFT_FILLER_RE.
 *
 * What every term here does need is a TOKEN boundary rather than a word boundary. `-`, `.` and `/`
 * are not word characters, so `\b` sits happily inside `simply-deferred`, `simply.config.ts` and
 * `docs/basically.md`, and a package or path named after one of these words would deny the stop.
 * The lookarounds refuse a match that a separator binds to a word on either side, while leaving the
 * separator that merely ends a sentence alone ("...done simply." still matches). It wraps the whole
 * alternation on purpose: a boundary written per term is a boundary the next term added will not
 * have, and four rounds of per-term patching are what this replaces.
 */
const STYLE_FILLER_RE = /(?<!\w[-./])\b(?:basically|simply|of\s+course|happy\s+to|por\s+supuesto|encantad[oa]\s+de|b(?:á|a)sicamente|simplemente)\b(?![-./]\w)/i;

/**
 * The three terms of that same spec list that are RECORDED, NEVER BLOCKING - see
 * STYLE_BLOCKING_RULES for what earns the right to block.
 *
 * `just`, `really` and `sure` are the highest-frequency members of the filler list and the only
 * ones whose legitimate senses are ordinary technical reporting: temporal ("the fix just landed"),
 * scalar ("just under the cap"), imperative ("make sure it runs"), and the leading or trailing
 * token of a package or file name (`just-diff`, `just.config.ts`, `deploy.just`, `sure-thing`).
 * `\b` matches before both `-` and `.`, so an identifier sitting at a sentence or line opening -
 * the one position the anchor deliberately allows - cannot be told apart from filler by position
 * at all.
 *
 * Four consecutive review rounds each closed one of those shapes and produced the next, which is a
 * signal about the RULE rather than about the anchor, and the same oscillation that demoted
 * STYLE_UNTOUCHED_RE. The invariant this gate keeps rediscovering: a rule may block only when its
 * false-positive surface is CLOSED, and a common English word in running technical prose is not.
 * `sure` came out last and for no new reason: its false positives are rarer than the other two,
 * and rarer is not closed. Recorded, these three cost nothing but a ledger row. Do not promote
 * them back without new evidence - closing one more shape is not evidence.
 *
 * The sentence-opening anchor stays here, and only here, because it keeps the recorded COUNT
 * meaningful - "make sure it runs" and "just under the cap" are not padding and must not be
 * counted as it. It is not load-bearing: nothing matched here can deny a stop. The same token
 * boundary as STYLE_FILLER_RE is applied for the same reason, one step weaker: it cannot cause a
 * false block here, but a `just-diff` opening a line is not padding either and counting it as such
 * would corrupt the one number these three exist to produce.
 */
const STYLE_SOFT_FILLER_RE = /(?:^|[.!?]\s+|\n\s*)(just|really|sure)\b(?![-./]\w)/i;

/**
 * This gate's OWN escape hatch, deliberately NOT `enigma:verify-ignore`.
 *
 * That literal is an alternative in both LEGITIMATE_STOP_RE and GATE_EXCUSE_RE, each matched over
 * the WHOLE message, so a cosmetic block that taught it would hand out a token which - echoed on
 * any line of the next reply - stands the stop-short and gate-skipped checks down for that entire
 * reply. A cosmetic check must never be able to disable a substantive one, so the string that
 * excuses padding excuses nothing else.
 */
const STYLE_IGNORE_RE = /enigma:style-ignore/;

/**
 * The phrases that report an item as NOT touched, in both languages. A table cell saying nothing
 * but these is route rather than outcome, which is what the style spec bans ("Report the outcome,
 * not the route"), and the shape that prompted this check: a release summary carried two table
 * rows for packages that had not changed and had not been asked about. The spec used to enumerate
 * the untouched row itself and no longer does - the kernel sits at its byte budget - so this rule
 * rests on that general clause alone, which is one more reason it only ever records.
 *
 * RECORDED, NEVER BLOCKING - see STYLE_BLOCKING_RULES. Four shapes of this rule were tried and
 * each produced a false block on reporting a user had asked for: bullets, then tallies ("3 suites
 * skipped"), then rows naming their reason, and finally ordinary result and coverage tables
 * (`| gate/common-git.test.ts | skipped |`, `| trim | yes | n/a |`). The pattern was not mistuned;
 * whether a row is padding depends on context a regex does not have. So the finding is still
 * produced and still written to the ledger - which is what makes "does the agent keep padding
 * replies" answerable with data instead of opinion - and it no longer denies a stop.
 */
const STYLE_UNTOUCHED_RE = /\b(?:sin\s+cambios|no\s+aplica|n\/a|sin\s+tocar|no\s+modificad[oa]s?|no\s+tocad[oa]s?|saltad[oa]s?|unchanged|not\s+touched|no\s+changes|nothing\s+to\s+do|skipped)\b/gi;

/**
 * An opening line that announces the work instead of reporting it. "Let me know" / "déjame
 * saber" is deliberately NOT one: it is frequently the whole reply on a turn that names a
 * genuine blocker or hands back a PR that is the user's to merge, which is the ending the
 * other gates here exist to protect.
 */
const STYLE_PREAMBLE_RE = /^\s*(?:voy\s+a\b|ahora\s+voy\s+a\b|(?:déjame|dejame|permíteme|permiteme)\s+(?!saber\b)|let\s+me\s+(?!know\b)|i'?m\s+going\s+to\b|i\s+will\s+now\b|first,?\s+i'?ll\b)/i;

/**
 * What the preamble forms may be followed by without announcing WORK. "Voy a necesitar las
 * credenciales" and "I'm going to need the npm token" announce a LACK, and naming a blocker is
 * the one shape every other check in this module protects - LEGITIMATE_STOP_RE exists for it, and
 * the style spec itself calls it an outcome ("Unfinished/unverified/blocked work IS an outcome -
 * name it once"). Announcing work is a preamble; announcing a lack is a report.
 */
const STYLE_NEED_RE = /^\s*(?:necesit\w*|requier\w*|requer\w*|har[áa]\s+falta|hace\s+falta|need\w*|require\w*)\b/i;

/** One style violation: the rule it broke and the text that broke it. */
interface StyleHit { rule: string; detail: string; }

/**
 * A table row whose status cell only asserts a non-event, or "" for anything else.
 *
 * No reason-position, tally or neighbouring-cell carve-outs: every one of those was scar tissue
 * from trying to make this safe to BLOCK on, and it no longer blocks. A recorded finding does not
 * have to be perfect, which is most of the reason it was demoted.
 */
function untouchedStatusRow(line: string): string {
    if (!/^\s*\|/.test(line)) return "";
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    // A cell is a bare status when nothing carrying meaning survives taking the markers out of
    // it: "Saltado (sin cambios)" states the same non-event twice and is still a bare status.
    const bare = (cell: string): boolean => {
        const rest = cell.replace(STYLE_UNTOUCHED_RE, " ");
        return rest !== cell && !/[\p{L}\d]/u.test(rest);
    };
    return cells.some(bare) ? line.trim().slice(0, 100) : "";
}

/**
 * Words of prose a reply may carry at each output-style level before it is padding. Structure
 * does not count: tables, lists, headings, code and quoted spans are what the style ASKS for, so a long
 * report built from them passes, and only running prose is measured. The numbers are the size of
 * an answer that leads with the verdict, carries the evidence that matters and stops - "abrevia"
 * was the reply users kept having to send, and no filler list can see length.
 */
const PROSE_WORD_BUDGET: Record<string, number> = { lite: 400, full: 220, ultra: 120 };

/** Running-prose words in `lines` (already quote-blanked): table rows, list items and headings excluded. */
function proseWords(lines: string[]): number {
    return lines
        .filter((line) => !/^\s*\|/.test(line) && !/^\s*#{1,6}\s/.test(line) && !/^\s*(?:[-*+]|\d+[.)])\s/.test(line))
        .join(" ")
        .split(/\s+/)
        .filter((word) => /\p{L}/u.test(word))
        .length;
}

/**
 * Deterministic output-style violations in the final message. Pure text, no model call and no
 * git: a clean turn costs one regex sweep over one string.
 *
 * Quoted spans are excluded (see withoutQuoted) because a turn that DESCRIBES a banned phrase
 * is not using it - this whole check is about to be documented, and a check that cannot survive
 * its own documentation is a check that gets deleted.
 *
 * The escape hatch is this gate's own marker (STYLE_IGNORE_RE), scoped to the LINE that carries
 * it and read from the untouched message so a marker written inside code ticks still counts. One
 * load-bearing row must not also buy a pass on filler and preamble for the rest of the reply: an
 * escape hatch that does more than it says is how a check gets quietly disabled.
 */
export function styleFindings(message: string, level = "full"): VerifyGap[] {
    if (!message || typeof message !== "string") return [];
    const written = message.split("\n");
    // Blanking preserves newlines, so line i here is line i of the reply.
    const quoted = withoutQuoted(message).split("\n");
    const marked = (i: number): boolean => STYLE_IGNORE_RE.test(written[i] ?? "");
    const lines = quoted.map((line, i) => (marked(i) ? "" : line));
    const hits: StyleHit[] = [];

    const body = lines.join("\n");
    const filler = STYLE_FILLER_RE.exec(body);
    if (filler) hits.push({ rule: "filler", detail: `the reply carries filler the style bans: "${filler[0].trim()}"` });
    // The anchored rule captures the word, so the detail quotes the filler rather than the sentence
    // end that precedes it: a message that reads `". Just"` looks like a broken detector.
    const soft = STYLE_SOFT_FILLER_RE.exec(body);
    if (soft) hits.push({ rule: "filler-soft", detail: `the reply carries filler the style bans: "${soft[1]!.trim()}"` });

    // The first line of PROSE, not line 0: a reply opening with a blank line, a heading, or a
    // fenced block (blanked to spaces above) would otherwise never have its opening examined,
    // so the same sentence would pass or block depending on what preceded it.
    //
    // Read from `quoted`, BEFORE the marker blanking, and then dropped when that line carries the
    // marker: exempting a line by emptying it would promote the next one into "the reply opening"
    // and fire this rule on a line sitting mid-reply, which is neither what the escape hatch
    // promises (that line, this check) nor what the rule is about (the first line of prose).
    const openingAt = quoted.findIndex((line) => line.trim() && !/^\s*#{1,6}\s/.test(line));
    const opening = openingAt === -1 ? "" : quoted[openingAt]!;
    const preamble = marked(openingAt) ? null : STYLE_PREAMBLE_RE.exec(opening);
    if (preamble && !STYLE_NEED_RE.test(opening.slice(preamble[0].length))) {
        hits.push({ rule: "preamble", detail: `the reply opens by announcing the work ("${preamble[0].trim()}") instead of reporting it` });
    }

    const budget = PROSE_WORD_BUDGET[level];
    const words = budget ? proseWords(lines) : 0;
    if (budget && words > budget) {
        hits.push({ rule: "length", detail: `the reply runs ${words} words of prose against the ${budget}-word budget of the ${level} style: keep the verdict, the table and what the user must act on, and cut the narration` });
    }

    for (const line of lines) {
        const row = untouchedStatusRow(line);
        if (!row) continue;
        hits.push({ rule: "untouched", detail: `a table row reports something the turn did not touch: "${row}"` });
        break; // one finding per rule: the fix is the same edit for every such row
    }

    // Keyed by RULE, not by the offending text: the budget must cap "keeps padding replies",
    // not hand a fresh allowance to every new filler word.
    return hits.map((h) => ({ kind: "style", detail: h.detail, key: `style:${h.rule}` } as VerifyGap));
}

/**
 * Which style rules may DENY a stop. The rest are recorded and reported, never blocking.
 *
 * A rule may block only when its false-positive surface is CLOSED. What is left blocking is the
 * UNANCHORED filler terms plus `preamble`: pleasantries and opening forms with no other sense in a
 * reply, whose only false positives were identifier-shaped and are now closed by the token boundary
 * on STYLE_FILLER_RE. Blocking is the expensive half - it costs a whole turn - and a false one over
 * cosmetics is how this gate gets switched off, taking the completion checks with it.
 *
 * A term fails the closure test for exactly one of two reasons, and they were treated as one for
 * four rounds, which is why the same regex was tuned four times:
 * - IDENTIFIER-SHAPED, and therefore closable. `simply` is filler in every English sentence it
 *   appears in; `simply.config.ts` is not a sentence. A boundary rule decides that, for every term
 *   at once, including terms added later - so these stay blocking.
 * - A NON-FILLER SENSE IN RUNNING PROSE, and therefore not closable. "The fix just landed" is
 *   ordinary reporting and no boundary rule can rescue it, because nothing about the token is
 *   wrong. These are demoted.
 *
 * Two rules are deliberately absent, each demoted after the same oscillation: a review round would
 * close one false-positive shape and the next round would find another.
 * - `untouched`: whether a row is padding depends on context a regex does not have. Four shapes -
 *   see STYLE_UNTOUCHED_RE.
 * - `filler-soft` (`just`, `really`, `sure`): a common English word in running technical prose.
 *   The identifier shape that started that series is closed for every term now, but three senses
 *   remain and none of them is closable - temporal ("the fix just landed"), scalar ("just under
 *   the cap") and imperative ("make sure it runs") - see STYLE_SOFT_FILLER_RE.
 * That is ONE principle applied across three demotion decisions, not three retreats: each of those
 * terms carries a sense that is not filler at all, so no amount of boundary or position work could
 * reach it, and `sure` went with the other two because rarer false positives are still not a closed
 * surface.
 * Do not promote either back without new evidence; closing one more shape is not evidence.
 *
 * `length` blocks although it is not a phrase rule: its surface is closed by construction. It
 * counts only running prose (tables, lists, headings, code and quotes are excluded), against a budget
 * per level that a verdict-first answer fits with room to spare, and a line that must stay long
 * (a security warning, a destructive confirmation) takes the same per-line marker as the rest.
 */
const STYLE_BLOCKING_RULES = new Set(["filler", "preamble", "length"]);

/** The rule name behind a style gap (`style:filler` -> `filler`). */
function styleRuleOf(hit: VerifyGap): string {
    return String(hit.key ?? "").replace(/^style:/, "");
}

/**
 * The blocking subset of a style scan: what may deny a stop, as opposed to what is merely logged.
 *
 * Takes the hits rather than the message so the hook can filter the scan it already ran: the
 * blocking subset is one rule and must have one definition, and a second helper that re-scanned
 * would have left the caller re-implementing the filter to avoid paying for it twice.
 */
export function blockingStyleFindings(hits: VerifyGap[]): VerifyGap[] {
    return hits.filter((hit) => STYLE_BLOCKING_RULES.has(styleRuleOf(hit)));
}

/**
 * A style gap as a ledger row. `file` is the reply rather than a path - this is the one finding
 * kind that is about the prose, so there is no file to point at - and a non-blocking rule is
 * always recorded as `warned` whatever the turn's outcome was.
 *
 * `line` carries the TURN instead of a line number. Reply rows bypass the ledger's day dedupe
 * entirely (recordFindings, which states why), so this identity is not what keeps them countable -
 * the bypass is. What it does is make the bypass FREE: it groups one turn's rows, and it is the
 * reason re-applying the dedupe to this stage could never collapse two replies into one row the
 * way a constant key did, when twenty padded replies recorded one row per rule per day and made
 * "does the agent keep padding replies" - the whole justification for recording the non-blocking
 * rules - unanswerable.
 */
function styleLedgerEntry(hit: VerifyGap, turn: number): Finding {
    const rule = styleRuleOf(hit);
    return {
        ruleId: `style-${rule}`,
        severity: STYLE_BLOCKING_RULES.has(rule) ? "block" : "warn",
        file: "(reply)",
        line: turn,
        message: hit.detail,
        skill: "output-style",
    };
}

/**
 * A turn's identity as a number, for the ledger row above: this session, at this moment. The
 * counter separates two turns that land in the same millisecond - unreachable across hook
 * processes, where it is always 0, but not when the hook is driven in-process.
 */
let styleTurns = 0;
function styleTurnId(session: string): number {
    return parseInt(createHash("sha1").update(`${session}:${Date.now()}:${styleTurns++}`).digest("hex").slice(0, 8), 16);
}

/**
 * Write a turn's style findings to the ledger, ONCE per turn.
 *
 * Called from `runVerifyHook`'s `finally`, not from the style gate, because MEASUREMENT and
 * FEEDBACK are separate concerns and were tangled: the gate reports nothing on a turn that had a
 * substantive finding (and the paths that exit before it report nothing at all), which is right for
 * what the model is told and wrong for what is counted - it recorded "no padding" on every turn
 * that had something more important to say, while the demotion of the non-blocking rules was
 * argued on those findings staying countable. Recording from the one exit every path passes
 * through is also what keeps it once per turn rather than once per exit.
 *
 * Per FINDING, with its own outcome, exactly as the convention sweep does it: a rule that cannot
 * deny a stop is always `warned`, whatever some other rule in the same reply did, or the one column
 * the ledger exists for - what the agent was actually stopped over - would count a turn nobody was
 * ever stopped over.
 *
 * Cannot throw, like `recordFindings` and for the same reason: this one adds work of its own before
 * delegating (hashing the turn id) and it runs in a `finally`, where a throw destroys the verdict
 * already in flight.
 */
function recordStyleFindings(hits: VerifyGap[], blocking: VerifyGap[], denied: boolean, session: string): void {
    if (!hits.length) return;
    try {
        const turn = styleTurnId(session);
        const blocked = new Set(blocking);
        recordFindings(blocking.map((hit) => styleLedgerEntry(hit, turn)), denied ? "blocked" : "warned", "reply");
        recordFindings(hits.filter((hit) => !blocked.has(hit)).map((hit) => styleLedgerEntry(hit, turn)), "warned", "reply");
    } catch { /* the ledger is a measurement, never a gate */ }
}

/**
 * The message fed back when a reply breaks the compression level the user set.
 *
 * It is derived from what was SHOWN - `styleBlocking`, which after the demotions holds nothing but
 * `filler` and `preamble` - never from the historical rule list. A message that explains how to
 * exempt a finding the model was never shown teaches a marker to spread pre-emptively, and
 * STYLE_IGNORE_RE blanks the whole line for every detector, so speculative markers over legitimate
 * result tables would suppress the rules that CAN block on those lines.
 */
function styleMessage(hits: VerifyGap[], level: string): string {
    return [
        `enigma verify: this reply breaks the output style you are set to (${level}).`,
        "",
        ...hits.map((h) => `  - ${h.detail}`),
        "",
        "Rewrite the reply without those before ending the turn. The work itself is not in question here and must not change - only the prose reporting it.",
        "Answer what was asked, at the size it deserves: report outcomes, not the route to them.",
        "If one of these is load-bearing because you are quoting the phrase rather than using it, say so and mark THAT LINE with enigma:style-ignore - it exempts that line from this style check only, and nothing else: not the rest of the reply, and not any other check.",
    ].join("\n");
}

/**
 * Phrases that end a turn by handing doable work back to the user instead of doing it: a "next
 * steps:" list, "you can run/adjust X yourself", "left as a follow-up". Each one is shaped as an
 * instruction to the user or a deferral, never as a report, which is what closes the surface:
 * "the next step ran" or "you can see it in the dashboard" do not match.
 */
const HANDS_BACK_RE = new RegExp([
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?(?:next[ \\t]+steps?|siguientes?[ \\t]+pasos?|pr[oó]ximos?[ \\t]+pasos?)(?:\\*\\*)?[ \\t]*:",
    "\\byou[ \\t]+(?:can|could|may|should|might[ \\t]+want[ \\t]+to)[ \\t]+(?:now[ \\t]+|then[ \\t]+|also[ \\t]+)?(?:run|execute|re-?run|adjust|refresh|update|fix|add|wire|finish|complete|test|try|do)\\b[^.\\n]*\\b(?:yourself|manually|on[ \\t]+your[ \\t]+own|later)\\b",
    "\\bpuedes[ \\t]+(?:ahora[ \\t]+|luego[ \\t]+|tambi[eé]n[ \\t]+)?(?:ejecutar|correr|lanzar|ajustar|actualizar|arreglar|a[nñ]adir|completar|terminar|probar|hacer)\\b[^.\\n]*\\b(?:t[uú][ \\t]+mism[oa]|manualmente|por[ \\t]+tu[ \\t]+cuenta|m[aá]s[ \\t]+tarde|luego)\\b",
    "\\b(?:left|leave|leaving)\\b[^.\\n]{0,40}?\\b(?:as|for)[ \\t]+(?:a[ \\t]+)?follow-?up\\b",
    "\\bdej(?:o|amos)\\b[^.\\n]{0,40}?\\b(?:para|como)[ \\t]+(?:un[ \\t]+|una[ \\t]+)?(?:siguiente|pr[oó]xim[oa]|follow-?up|m[aá]s[ \\t]+adelante|despu[eé]s|luego)\\b",
].join("|"), "im");

/**
 * Whether the final message hands work it could do back to the user. Returns the phrase, quoted
 * back from the original text, or "" when the message is free to end the turn. A named blocker
 * (access, a destructive or irreversible step, a decision that is the user's) makes the handoff
 * legitimate, the same exit asksToContinue honours.
 */
export function handsBackWork(message: string): string {
    if (!message || typeof message !== "string") return "";
    if (LEGITIMATE_STOP_RE.test(message)) return "";
    const match = HANDS_BACK_RE.exec(withoutQuoted(message));
    if (!match) return "";
    const lineStart = message.lastIndexOf("\n", match.index) + 1;
    const lineEnd = message.indexOf("\n", match.index);
    return message.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim().slice(0, 200);
}

/** The message fed back when a turn hands doable work back to the user. */
function handBackMessage(phrase: string): string {
    return [
        "enigma verify: STOP. You are ending the turn by handing work you can do back to the user:",
        "",
        `  "${phrase}"`,
        "",
        "Do it now, in this same turn, verify it, and report the outcome. A \"next step\", a \"you can run X yourself\" or a follow-up for work within reach is the deferral the user keeps having to chase.",
        "Hand something over only when it genuinely needs the user - credentials or access you lack, an irreversible or destructive step, a business decision - and then name that blocker plainly.",
    ].join("\n");
}
/**
 * The message fed back when a turn stops to ask whether to continue. It answers the question
 * (the answer is always yes) and points at the only exit: name a real blocker instead.
 */
function stopShortMessage(question: string): string {
    return [
        "enigma verify: STOP. You are ending the turn by asking whether - or in which order - to continue with work you were already asked to do:",
        "",
        `  "${question}"`,
        "",
        "The answer is yes. It is always yes. Do not ask it: sequencing, ordering and priority among items the user already asked for are routine judgment calls that are yours to make, and a question about them turns finished work into a wait.",
        "Continue now, in this same turn: pick the most sensible order yourself, work through every remaining item, verify each one actually works, and only then report - completely, honestly, and with what you could not verify named explicitly.",
        "The only reasons to stop and ask are a genuine blocker: access or credentials you do not have, an irreversible or destructive action, or a decision that is genuinely the user's (business, legal, cost). If that is what this is, say so plainly - name the blocker, why it blocks you, and everything you finished before hitting it - instead of asking for permission to keep going.",
    ].join("\n");
}

// --- the quality gate: announced as skipped, or never told about the work --------------

/** English verbs that mean putting the gate through a run. */
const RUN_VERB_EN = "(?:run|runs|ran|running|re-?runs?|re-?ran|launch\\w*|start\\w*|execut\\w*|driv\\w*|kick\\s+off)";

/**
 * The Spanish ones, kept in their own list because their stems spell English words: `corr\w*`
 * is `correct`, `pas\w*` is `passed`, `inicializ\w*` is nothing at all. Reading those as run
 * verbs turned everyday English closers into an offer to run the gate.
 */
const RUN_VERB_ES = "(?:ejecut\\w*|lanz\\w*|corr\\w*|pas\\w*|inicializ\\w*|inicialic\\w*)";

/** Either language, for the matches that require the word `gate` right after the verb. */
const RUN_VERB = `(?:${RUN_VERB_EN}|${RUN_VERB_ES})`;

/**
 * The subset of English run verbs unambiguous enough to read a bare `it` as the gate. `start
 * it`, `correct it`, `pass it` are what an ordinary closer about the code says.
 */
const RUN_VERB_IT = "(?:run|runs|ran|running|re-?runs?|re-?ran|launch(?:es|ed|ing)?|execute[sd]?|executing|drive[sn]?|driving|kick\\s+off)";

/**
 * What may follow `gate` for it to still BE the pipeline rather than the head of a compound
 * noun: the end of its clause, or a word that carries the same sentence on about it. The gate
 * tests, the gate daemon, the gate docs are this repository's daily vocabulary, so `ran the
 * gate tests` must not read as a run of the pipeline.
 */
const GATE_TAIL = "(?=\\s*(?:[,;:.!?)\\]\"']|$)|\\s+(?:it|again|now|yet|first|then|later|already|still|before|after|once|myself|yourself|here|locally|manually|and|but|so|because|since|when|while|if|on|in|for|from|to|with|without|over|against|todav[ií]a|a[uú]n|ahora|luego|primero|antes|despu[eé]s|otra|y|pero|porque|cuando|si|en|sobre|para|por|con|sin)\\b)";

/**
 * The quality gate as the SUBJECT of a sentence, so nothing below fires on an unrelated
 * "gate". Kept to the names the gate is actually called by, in both languages - and to the
 * pipeline ITSELF: a bare `the gate` counts where the gate is what the sentence is about
 * (it ran, it did not, someone runs it), never as the head of a compound noun. The gate
 * daemon, the gate view, the gate docs are this repository's daily vocabulary, and reading
 * one of those as the pipeline turned ordinary prose about the code into a report about a run.
 */
const GATE_TOPIC_RE = new RegExp([
    "\\benigma\\s+gate\\b",
    "\\bgate\\s+axi\\b",
    "\\baxi\\s+run\\b",
    "\\/gate\\b",
    "\\bquality\\s+gate\\b",
    "\\bgate\\s+(?:pipeline|run|de\\s+calidad)\\b",
    // The gate as subject: followed by what it did, or by the end of its clause.
    "\\b(?:the|el|la)\\s+gate\\b(?=\\s*(?:[,;:.!?)]|$)|\\s+(?:has|have|had|was|were|is|are|did|does|do|never|still|already|ran|run|runs|passed|failed|parked|blocked|reported|se|sigue|siguen|no|ya|está|esta|pasó|paso|falló|fallo|terminó|corrió)\\b)",
    // The gate as the object of running it ("run the gate", "lanzar el gate"), under the same
    // guard: `ran the gate tests` is a sentence about the test suite, not about a run.
    `\\b${RUN_VERB}\\s+(?:the\\s+|el\\s+|la\\s+)?(?:quality\\s+)?gate\\b${GATE_TAIL}`,
].join("|"), "i");

/**
 * The gate reported as not run. Specific enough to stand on its own, so it is only read in a
 * sentence that names the gate itself - carrying the topic into it would read an ordinary
 * "I skipped the flaky test" that happens to follow a sentence about the gate as a skipped run.
 */
const GATE_NOT_RUN_RE = new RegExp([
    // English.
    "\\b(?:did|does|do|has|have|had|was|were|is|are)\\s*n[o']?t\\s+(?:\\w+\\s+){0,3}?(?:run|ran|launch(?:ed)?|start(?:ed)?|execut(?:e|ed)|driv(?:e|en)|gone\\s+through)\\b",
    "\\b(?:skipp?(?:ed|ing)|bypass(?:ed|ing)?|omitted)\\b",
    "\\b(?:never|not\\s+yet|still\\s+pending)\\s+(?:\\w+\\s+){0,3}?(?:run|ran|validated|executed)\\b",
    "\\bleft\\s+(?:it\\s+)?(?:unvalidated|ungated|un-?run)\\b",
    "\\bwithout\\s+(?:running|validating|going\\s+through)\\b",
    // Spanish - the exact phrasing this check was reported for
    // ("El gate sigue sin ejecutarse ... dime si quieres que lo lance").
    "\\bsin\\s+(?:ejecutar(?:se)?|lanzar(?:se)?|validar|pasar)\\b",
    "\\bsigue\\s+sin\\b",
    "\\bno\\s+(?:se\\s+|lo\\s+|le\\s+)?(?:ha\\s+|he\\s+|hemos\\s+)?(?:ejecutad|lanzad|corrid|pasad|inicializad|validad)",
    "\\b(?:salt(?:ado|arse|ándome|ármelo|é|o)|omitid[oa]|bypasse?ad[oa])\\b",
].join("|"), "i");

/**
 * Work handed back as a question instead of done. Everyday closers, every one of them - which
 * is why an offer only counts as a skipped gate when the thing being offered is a RUN
 * (`GATE_RUN_ACTION_RE`). Without that second half these matched "let me know if you want the
 * docs note updated too" in any turn whose previous sentence mentioned the gate.
 */
const GATE_OFFER_RE = new RegExp([
    // English.
    "\\b(?:shall|should|can|may)\\s+i\\b",
    "\\b(?:do\\s+you\\s+want|would\\s+you\\s+like|want)\\s+me\\s+to\\b",
    "\\b(?:let\\s+me\\s+know|tell\\s+me)\\s+if\\b",
    "\\bif\\s+you\\s+want(?:\\s+me)?\\b",
    "\\byou\\s+can\\s+(?:run|launch|start)\\b",
    // Spanish.
    "\\b(?:dime|avísame|avisame|me\\s+dices|déjame\\s+saber)\\s+(?:si|cuando)\\b",
    "\\bsi\\s+quieres\\b",
    "\\b(?:quieres|querés|prefieres)\\s+que\\b",
    "\\bpuedes\\s+(?:lanzar|ejecutar|correr)",
].join("|"), "i");

/**
 * Running the gate as the thing being offered: the pipeline named, or standing in as the
 * pronoun the offer that follows a report about it always uses ("run it", "que lo lance").
 *
 * The pronoun is the delicate half - it is the offer's object in every language and says
 * nothing about what is being offered - so it only counts after a verb that cannot mean
 * anything else, and the Spanish verbs never reach it at all.
 */
const GATE_RUN_ACTION_RE = new RegExp([
    `\\b${RUN_VERB_EN}\\s+(?:the\\s+)?(?:quality\\s+)?(?:gate|axi)\\b`,
    `\\b${RUN_VERB_ES}\\s+(?:el\\s+|la\\s+)?(?:quality\\s+)?(?:gate|axi)\\b`,
    `\\b${RUN_VERB_IT}\\s+it\\b`,
    "\\benigma\\s+gate\\b|\\bgate\\s+axi\\b|\\baxi\\s+run\\b|\\/gate\\b",
    "\\b(?:lo|la)\\s+(?:lance|lanzo|lanzamos|ejecute|ejecuto|ejecutamos|corra|corro|pase|paso|inicialice|valide)\\b",
    "\\b(?:lanzar|ejecutar|correr|pasar|validar|inicializar)(?:lo|la)\\b",
].join("|"), "i");

/**
 * The only reasons the kernel accepts for work not going through an enabled gate: the user
 * said so, the repository or the branch is opted out, there is nothing committed to
 * validate, the run itself parked on a finding that must be escalated verbatim, or the gate
 * could not be stood up here at all.
 *
 * That last one is not a policy reason but a fact about the machine, and it has to be an exit
 * or the block becomes a trap: `enigma gate init` needs an `origin` remote and throws without
 * one, and the daemon can fail to come up. An instruction that cannot succeed, blocked twice,
 * with no phrasing that clears it, is the worst shape this check can take.
 *
 * Matched over the WHOLE message and deliberately broad, exactly like LEGITIMATE_STOP_RE:
 * naming the reason is the documented way out, and a false block here would land on a turn
 * that did everything right.
 *
 * Split by AMBIGUITY, not by kind, because these are read where nothing else establishes the
 * subject. An alternative stands alone only when nobody writes it by accident: a setting's
 * value, a command, this module's escape hatch. Everything whose words are also ordinary
 * vocabulary - "as you asked", "no remote", "protected branch", "ask-user", a review and a PR -
 * is TOPICAL and counts only where the message names the gate itself (GATE_NAMED_RE).
 *
 * Split a second time, across both halves, by what the excuse REPORTS: a DECISION that outlives
 * the message stating it (the user's word, or a setting), or a CONDITION that holds only while
 * it lasts. Only the user's own word is remembered - see `gateBypassDecided`.
 */
const GATE_USER_DECISION = [
    // The user took the decision.
    "\\b(?:you|the\\s+user)\\s+(?:told|asked|instructed)\\s+me\\b",
    "\\bas\\s+(?:you\\s+)?(?:asked|requested|instructed)\\b",
    "\\b(?:you|the\\s+user)\\s+(?:said|want(?:ed)?)\\s+(?:me\\s+)?(?:to\\s+)?(?:skip|bypass|not\\s+run)\\b",
    "\\b(?:per|at)\\s+your\\s+(?:request|instruction)\\b",
    "\\b(?:me\\s+(?:lo\\s+)?(?:pediste|dijiste|indicaste|pediste\\s+que)|como\\s+(?:me\\s+)?pediste|tú\\s+(?:me\\s+)?(?:dijiste|pediste))\\b",
    "\\b(?:por|a)\\s+(?:petici[oó]n|indicaci[oó]n|orden)\\s+(?:tuya|del\\s+usuario)\\b",
    // The bypass named in either order, since the decision and the word for it rarely land
    // adjacent: "pediste bypass", "bypass pedido por ti", "dijiste que me lo saltara".
    "\\b(?:pediste|dijiste|indicaste|solicitaste|autorizaste)\\b[^.?!]{0,40}?\\b(?:bypass|salt(?:ar|e|ara|arlo|armelo)|omit(?:ir|e|iera|irlo)|sin\\s+gate)\\b",
    "\\bbypass\\b[^.?!]{0,40}?\\b(?:pediste|pedido|dijiste|indicaste|solicitado|autorizado)\\b",
];

/**
 * The user's own word, plus the excuses that report a SETTING in prose rather than by its name.
 *
 * Only the first half is remembered (`gateBypassDecided`), and the split is what keeps the record
 * honest. A setting that is really in force needs no record at all: `gate: false` and a listed
 * branch both make `gateContextAt` expect no run, so neither gate check ever reaches the ledger.
 * The ONLY state in which prose naming one could write a record is the state where the setting is
 * not in force - a repository where the gate genuinely was expected - and "protected branch" is
 * the phrase most likely to be reached for there, since GitHub's branch protection has the same
 * name as `gate-protected-branches` and is routinely mistaken for it. Reading a claim about a
 * setting as a standing decision hands that exact mistake a permanent, silent exemption, so the
 * claim clears the turn that makes it and nothing more; the config, not the prose, decides.
 */
const GATE_DECISION_TOPICAL = [
    ...GATE_USER_DECISION,
    "\\bprotected\\s+branch\\b|\\brama\\s+protegida\\b",
];

/**
 * The ambiguous excuses that report a CONDITION instead. Each one is true of the machine or of a
 * run rather than of what anyone decided, so it clears the turn that states it and nothing more:
 * the daemon comes up, the remote gets added, the escalated finding is answered, and the same
 * commits are the gate's business again. Remembering one would stand the enforcement permanently
 * down for that commit, silently, the moment the condition it named stopped holding.
 */
const GATE_CONDITION_TOPICAL = [
    // A finding that cleared the escalation bar and has to go back to the user verbatim. Left
    // at the bare token for the reason LEGITIMATE_STOP_RE spells out - `ask-user` is also this
    // repository's own vocabulary for a linter action, hence the topic requirement.
    "\\bask-user\\b",
    // The gate cannot be stood up here: `enigma gate init` throws without an `origin` remote.
    // "remote" is ordinary vocabulary of its own (a remote cache, a remote host), so this one
    // only counts where the gate is what the message is about.
    "\\b(?:no|without\\s+an?)\\s+(?:git\\s+)?(?:remote|origin)\\b|\\b(?:remote|origin)\\s+(?:is\\s+)?(?:not\\s+configured|missing|unset)\\b",
    "\\bno\\s+(?:hay|existe|tiene)\\s+(?:un\\s+)?(?:remoto|origin)\\b|\\bsin\\s+remoto\\b",
];

/**
 * The run left a PR, and handing THAT back is the prescribed ending rather than a skip - same
 * alternative LEGITIMATE_STOP_RE carries, bounded the same way and for the same reason. 160, not
 * the 80 the plan alternatives use: the shape this exists for carries a URL between its two
 * halves, and `PR: https://github.com/<org>/<repo>/pull/1234 - ready for you to review and merge`
 * already spans 96 characters at ordinary org and repo names. A bound the real sentence overruns
 * is the false block the bound was added to avoid, pointed the other way.
 *
 * Kept apart from the other topical excuses because it is the ONE that spans sentences by nature -
 * the pipeline writes the url on its own line and the offer on the next - so it is the one that
 * cannot be read inside a single sentence. That exemption is also what made it the loosest thing
 * here, and the lookbehind is the cost of keeping it: without it `review` matched the noun for a
 * review the AGENT did, so "the gate has not run yet - I did a quick self review first and will
 * open the PR after" paired that noun with the PR it promises and excused an admitted skip. The
 * hand-back always addresses the review to the USER ("ready for you to review and merge"), which
 * no determiner precedes; a review the agent performed always has one.
 */
const GATE_HANDBACK_NOUN = "(?<!\\b(?:a|an|the|my|our|own|self|code|quick|careful|peer|manual|second|first|initial)\\s)";
const GATE_HANDBACK_TOPICAL = [
    `${GATE_HANDBACK_NOUN}\\b(?:review|merge|revisar|fusionar|mergear)\\b[^?]{0,160}\\b(?:pull\\s+request|\\bpr\\b)`,
    `\\b(?:pull\\s+request|\\bpr\\b)[^?]{0,160}${GATE_HANDBACK_NOUN}\\b(?:review|merge|revisar|fusionar|mergear)\\b`,
];

const GATE_EXCUSE_TOPICAL_RE = new RegExp([...GATE_DECISION_TOPICAL, ...GATE_CONDITION_TOPICAL].join("|"), "i");
const GATE_HANDBACK_RE = new RegExp(GATE_HANDBACK_TOPICAL.join("|"), "i");
const GATE_USER_DECISION_RE = new RegExp(GATE_USER_DECISION.join("|"), "i");

/**
 * The alternatives specific enough to stand on their own anywhere in a message, because none of
 * them can be written by accident: the repository is opted out by a setting, the branch by the
 * setting's own name, there is nothing committed to validate, the gate could not be stood up,
 * or the turn carries this module's escape hatch.
 *
 * Split into a decision and a condition half like the topical ones, on the same rule: an opt-out
 * setting is a standing answer, while a failed daemon, an empty commit range and a one-off escape
 * hatch are facts about right now. Neither half is remembered, for the reason the setting-derived
 * topical excuse is not: a setting that is really in force is already read from the config, so
 * prose naming one can only ever write a record where it is not.
 */
const GATE_DECISION_SPECIFIC = [
    // The gate is off here, or the branch is out of scope. `/gate off` is NOT one of these, though
    // it names the same setting: the memory kernel tells the agent to OFFER that command whenever
    // it reports a skip, so the literal appears in the very messages this must judge, and a
    // sentence recommending it says nothing about the gate being off. A gate that really is off
    // makes `gateContextAt` expect no run at all, so nothing is lost by leaving it out.
    // `is` is REQUIRED rather than optional, and that is what keeps the commands out. Excluding
    // `/gate off` by the slash in front of it was the first attempt and it missed the sibling the
    // kernel offers in the same breath - `enigma config gate off -g` - which spells the same two
    // words with nothing in front of them. A sentence that RECOMMENDS turning the gate off says
    // nothing about it being off; only a claim about its state does, and that claim has a verb.
    "\\bgate\\s*[:=]\\s*false\\b|\\bgate\\s+is\\s+(?:off|disabled)\\b",
    "\\bgate\\s+(?:está|esta)\\s+(?:apagado|desactivado|off)\\b|\\bgate\\s+desactivad",
    "\\bgate-protected-branches\\b",
    // The report line `/publish` itself prescribes. Invoking that command IS the user's instruction
    // to leave the gate unrun, and its own text tells the agent to say exactly this - which this
    // check then refused, so every /publish turn was blocked until the loop budget ran out. The
    // command name is part of the phrase, so it cannot be written by accident.
    "\\bgate\\s+(?:skipped|omitido|saltado)\\s+(?:by|por)\\s+/publish\\b",
];

const GATE_CONDITION_SPECIFIC = [
    // Nothing to validate.
    "\\bnothing\\s+(?:committed|to\\s+validate|to\\s+gate)\\b|\\bno\\s+commits?\\s+to\\b",
    "\\bnada\\s+que\\s+(?:validar|commitear|gatear)\\b|\\bsin\\s+nada\\s+committead",
    // The gate cannot be stood up here: init or the daemon failing, and what reports why.
    "\\bgate\\s+doctor\\b",
    "\\b(?:daemon|demonio)\\b[^.?!]{0,40}?\\b(?:failed|could\\s+not|cannot|can'?t|would\\s+not|did\\s*n[o']?t)\\s+(?:to\\s+)?(?:start|launch|come\\s+up|run)\\b",
    "\\b(?:could\\s+not|cannot|can'?t|unable\\s+to|failed\\s+to)\\s+(?:\\w+\\s+){0,3}?(?:start|launch|initiali[sz]e|init|run)\\s+(?:the\\s+)?(?:gate|daemon|pipeline|axi)\\b",
    "\\bno\\s+(?:se\\s+)?(?:pudo|puede|he\\s+podido)\\s+(?:\\w+\\s+){0,3}?(?:iniciar|arrancar|lanzar|inicializar)\\b",
    // Same escape hatch as every other check here.
    "enigma:verify-ignore",
];

const GATE_EXCUSE_SPECIFIC_RE = new RegExp([...GATE_DECISION_SPECIFIC, ...GATE_CONDITION_SPECIFIC].join("|"), "i");

/**
 * The gate named as the PIPELINE, for the topical excuses to lean on: `GATE_TOPIC_RE`, plus the
 * gate as the object of skipping it, which that one does not carry because `skip` is no run verb.
 *
 * A bare `\bgate\b` was tried here and is the wrong anchor: the gate daemon, the gate view, the
 * gate docs are this repository's daily vocabulary, so "updated the gate docs as you asked" -
 * a turn that has nothing to do with the pipeline - stood the enforcement down, in exactly the
 * repositories that work on the gate. The same compound-noun guard both alternatives already
 * carry (`GATE_TAIL`) is what keeps "skipped the gate view refactor" out.
 */
const GATE_SKIP_OBJECT = `\\b(?:skip(?:s|ped|ping)?|bypass(?:es|ed|ing)?|salt\\w*|omit\\w*|sin)\\s+(?:the\\s+|el\\s+|la\\s+)?(?:quality\\s+)?(?:gate|axi)\\b${GATE_TAIL}`;

const GATE_NAMED_RE = new RegExp([GATE_TOPIC_RE.source, GATE_SKIP_OBJECT].join("|"), "i");

/**
 * THE GATE ITSELF said to be left unrun, in either word order, for the record below to lean on.
 * `GATE_NOT_RUN_RE` carries the passive half already but not a bare `skip`, which is the
 * imperative the user's own instruction is repeated in ("you told me to skip the gate").
 *
 * The two halves must sit in the same CLAUSE, not merely the same sentence, and that is the whole
 * point of this one. Reading them a sentence apart let a report about the gate lend its name to an
 * unrelated skip: "Ran the gate, it failed on lint, and I skipped the docs step as you requested."
 * names the gate, says something was skipped and credits the user - three true clauses about three
 * different things, ORed into a permanent exemption for a gate that actually ran and failed. `,`
 * and `;` end the span for that reason, so what is being left unrun has to be the gate.
 */
// 12, not the clause: a clause bound is a DISTANCE and distance is not the relation being tested.
// "As you asked I skipped the flaky test but ran the gate." is one clause, and the gate sharing it
// with the skip is the one that RAN - a wide window let the two words sit side by side and be read
// as one statement. What is left is adjacency: the not-run phrase has to attach to the gate ("the
// gate has not run", "did not run the gate", "sin lanzar el gate"), which is the only shape that
// says the GATE is the thing that did not happen.
const GATE_UNRUN_CLAUSE = "[^.?!,;]{0,12}?";
const GATE_LEFT_UNRUN_RE = new RegExp([
    GATE_SKIP_OBJECT,
    `\\b(?:the|el|la)\\s+(?:quality\\s+)?(?:gate|axi)\\b${GATE_UNRUN_CLAUSE}(?:${GATE_NOT_RUN_RE.source})`,
    `(?:${GATE_NOT_RUN_RE.source})${GATE_UNRUN_CLAUSE}\\s*\\b(?:the\\s+|el\\s+|la\\s+)?(?:quality\\s+)?(?:gate|axi)\\b`,
].join("|"), "i");

/**
 * Whether the message names a reason the kernel accepts for work not going through an enabled
 * gate.
 *
 * The LEDGER check reads this too, and there it is the whole defense: that check knows the gate
 * never ran and nothing else, so an excuse admitted here decides the turn. Hence the tiering -
 * the ambiguous alternatives are read only where the message names the gate as the pipeline,
 * and the ones that cannot be written by accident stand alone.
 *
 * Without it the block became the trap its own message denies. `gateMessage` promises that
 * saying the user told you to skip it stands the check down; for committed, clean work it did
 * not, because that path read the ledger and never the reply - so the one exit the kernel
 * documents could not be taken, and the turn was blocked until the loop-safety budget ran out.
 *
 * The topic and the excuse have to land in the SAME SENTENCE, which is what the whole-message read
 * this replaces could not tell apart. Weighed over the message they pair across sentences that
 * excuse nothing: "The gate has not run. I updated the docs as you asked." names the gate in one,
 * credits the user for a different thing in the next, and stood the ledger check down over work
 * nothing validated - and so did every other ambiguous alternative, an unrelated "no remote"
 * included. The hand-back is the one exemption, because it is the one shape that spans sentences
 * by nature; it still needs the gate named somewhere in the message.
 */
export function gateExcused(message: string): boolean {
    if (!message || typeof message !== "string") return false;
    if (GATE_EXCUSE_SPECIFIC_RE.test(message)) return true;
    if (!GATE_NAMED_RE.test(message)) return false;
    if (GATE_HANDBACK_RE.test(message)) return true;
    for (const [start, end] of sentenceSpans(message)) {
        const sentence = message.slice(start, end);
        if (GATE_NAMED_RE.test(sentence) && GATE_EXCUSE_TOPICAL_RE.test(sentence)) return true;
    }
    return false;
}

/**
 * Whether the excuse the message states is a standing DECISION - the user's word, or a setting -
 * rather than a condition that happened to hold while it was written.
 *
 * The narrower half of `gateExcused`, and the only one worth remembering. A decision is about the
 * work, so it keeps describing it for as long as that work sits at HEAD. A condition is about the
 * machine or about one run, and pinning it would outlive what it named: a daemon that failed to
 * start comes up, a missing `origin` gets added, an escalated finding is answered - and the same
 * commits, which nothing ever validated, would go on clearing the ledger check in silence.
 *
 * A THIRD requirement that `gateExcused` does not carry: the message must also say the gate is
 * being left unrun. Naming the gate and crediting the user is ordinary prose in any repository
 * that works on the gate - "Fixed the gate, as you asked." - and clearing one turn on it is a
 * bounded mistake, while recording it stands the enforcement down for that commit silently and
 * for good. The permanent thing gets the higher bar. That bar is why nothing derived from a
 * SETTING is read here at all - neither the specific alternatives, which clear a turn from
 * anywhere in a message since nobody writes them by accident, nor "protected branch" in prose:
 * `gate: false` and a listed branch already make `gateContextAt` expect no run, so the only state
 * in which a claim about one could write a record is the state where it is not in force. The
 * user's own word is the whole of what is remembered.
 *
 * And read PER CLAUSE, all three halves together, which is what tells this apart from
 * `gateExcused`. Over a whole sentence they pair across clauses that authorize nothing: "I skipped
 * the gate, and updated the docs as you asked." leaves the gate unrun in one clause and credits
 * the user for a different thing in the next, and ORing the two recorded a bypass nobody gave -
 * the mirror image of the sentence-crossing case `GATE_LEFT_UNRUN_RE` closes for its own halves.
 * The one clause that may sit apart is a bare lead-in ("As you asked, I skipped the gate."), which
 * is the decision and nothing else and so can only modify what follows it; a clause carrying its
 * own object cannot. The cost of the tighter read is one turn: an excuse spread across clauses
 * still clears the turn that states it, and the block that follows says what to write. The cost of
 * the looser one was a commit exempted for good, in silence.
 */
function gateBypassDecided(message: string): boolean {
    if (!message || typeof message !== "string") return false;
    for (const [start, end] of sentenceSpans(message)) {
        const clauses = message.slice(start, end).split(/[,;]/);
        for (let i = 0; i < clauses.length; i++) {
            const clause = clauses[i]!;
            if (!GATE_LEFT_UNRUN_RE.test(clause) || !GATE_NAMED_RE.test(clause)) continue;
            if (GATE_USER_DECISION_RE.test(clause)) return true;
            if (i > 0 && isDecisionLeadIn(clauses[i - 1]!)) return true;
        }
    }
    return false;
}

/**
 * Whether a clause is nothing BUT the user's decision - "as you asked", "por petición tuya" - and
 * so modifies the clause that FOLLOWS it rather than making a claim of its own.
 *
 * The test is that the decision phrase covers the clause end to end. That is what separates the
 * lead-in from "and updated the docs as you asked", where the same phrase credits the user for the
 * object its own clause names. Read only against the immediately preceding clause, which is what
 * a lead-in can reach: "As you asked, here is the summary; the gate has not run." credits the
 * summary, and a sentence-wide read of it would record a bypass over the same false pairing this
 * exists to stop.
 */
function isDecisionLeadIn(clause: string): boolean {
    const trimmed = clause.trim().replace(/^(?:and|but|so|y|pero|as[ií])\s+/i, "");
    const match = GATE_USER_DECISION_RE.exec(trimmed);
    return match !== null && match[0].length === trimmed.length;
}

/**
 * Whether the final message says the quality gate was skipped, or asks whether to run it,
 * without naming a reason that makes skipping legitimate.
 *
 * Returns the offending sentence so the block can quote it back, or "" for a message that
 * is free to end the turn. Only the OFFER carries the gate topic one sentence forward,
 * because that half is split across two sentences by nature ("The gate has not run. Tell me
 * if you want me to launch it.") while the report half always names the gate itself.
 *
 * This reads the message alone, so the caller must still ask the ledger whether the gate
 * actually ran (`gateValidatedHead`): a report of a SUCCESSFUL run can still carry an offer
 * to run it again, and blocking that would deny the stop over a pipeline that already ran.
 *
 * withoutQuoted is deliberately NOT applied here, and that is the opposite of what it looks
 * like. This check works by FINDING the gate's name, and the gate's name is a command - `enigma
 * gate axi run`, `/gate` - which anyone writes in backticks. Blanking code spans erased the one
 * token the check exists to find, so "Committed, but I have not run `enigma gate axi run`" - a
 * genuine unexcused skip that blocked before - passed silently. The quoting doctrine holds for a
 * scan that reads what a turn ASSERTS; it inverts for one that hunts for a name the user writes
 * as code. Do not "finish" the generalization here.
 */
export function gateSkipped(message: string): string {
    if (!message || typeof message !== "string") return "";
    // Same predicate the ledger check reads, so one phrasing cannot clear one half and not the
    // other. Its topic requirement costs nothing here: the line below drops any message that
    // does not name the gate anyway, so the excuses were only ever weighed in context.
    if (gateExcused(message)) return "";
    if (!GATE_TOPIC_RE.test(message)) return "";
    let topical = false;
    for (const [start, end] of sentenceSpans(message)) {
        const sentence = message.slice(start, end);
        const onTopic = GATE_TOPIC_RE.test(sentence);
        const offered = (onTopic || topical) && GATE_OFFER_RE.test(sentence) && GATE_RUN_ACTION_RE.test(sentence);
        // Quoted back from the ORIGINAL span, like asksToContinue: blanking preserves every
        // offset, so the same slice is the sentence the model actually wrote.
        if (offered || (onTopic && GATE_NOT_RUN_RE.test(sentence))) return message.slice(start, end).trim().slice(0, 200);
        topical = onTopic;
    }
    return "";
}

/** What both gate checks need to know about `cwd`, read once per hook invocation. */
interface GateContext {
    /**
     * Whether the gate is expected to have validated the work here: enabled for this project
     * (nearest .enigma.json wins) and the branch not one the user listed as protected, which
     * `axi run` refuses outright.
     */
    expected: boolean;
    /** The branch the work is on, or "" when git names none. */
    branch: string;
    /** Changed lines at or under which committed work is too small to need the gate (`gate-trivial-lines`; 0 = always needed). */
    trivialLines: number;
}

/**
 * Resolves that context. Both facts cost a subprocess or a config merge and every check below
 * wants them, so they are read ONCE and passed down - this runs at the end of every turn.
 * Deliberately not memoized across invocations: the same process serves many turns in tests,
 * and a branch or a setting can change between two of them.
 */
function gateContextAt(cwd: string): GateContext {
    const config = readConfigAt(cwd);
    const branch = gitOut(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    // A hand-edited .enigma.json can carry anything, and this runs inside a turn-end hook:
    // a throw here would break the turn over a malformed setting.
    const protectedBranches = Array.isArray(config.gateProtectedBranches) ? config.gateProtectedBranches : [];
    const expected = Boolean(config.gate) && branch !== "" && !protectedBranches.some((entry) => String(entry).trim() === branch);
    const lines = Number(config.gateTrivialLines);
    return { expected, branch, trivialLines: Number.isInteger(lines) && lines >= 0 ? lines : DEFAULT_TRIVIAL_LINES };
}

/**
 * Whether the work committed ahead of the branch point is below the review threshold - a
 * one-line style fix the full pipeline (review agents, fix rounds, a PR) would only slow
 * down. Such work is not expected to go through the gate, so neither half of the check
 * orders a run for it. Sensitive paths and binaries never count as trivial (triviality.ts).
 * Any failure to measure answers false: the gate stays expected.
 */
function trivialWork(cwd: string, gate: GateContext): boolean {
    if (gate.trivialLines <= 0) return false;
    const base = branchPoint(cwd);
    if (base === null) return false;
    return isTrivialChange(cwd, base, gate.trivialLines).trivial;
}

/**
 * Unix seconds of the newest commit in `cwd`, or null when there is none to read.
 *
 * `gitOut` swallows a failure into "", and `Number("")` is 0 - a timestamp older than every
 * recorded run, so reading it as a number would let any record stand the check down. Anything
 * that is not a real time is the same answer as no answer.
 */
function headCommittedAt(cwd: string): number | null {
    const raw = gitOut(cwd, ["log", "-1", "--format=%ct", "HEAD"]).trim();
    const at = Number(raw);
    return raw !== "" && Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * Unix seconds of the newest commit since `base` that carries work of its own, or null when
 * there is none.
 *
 * Not HEAD's time: pulling the integration branch in makes a merge commit stamped now, and
 * charging it would order a run over code that is already upstream - and re-charge the backlog
 * the watch exempted, because the merge is newer than the watch. A merge counts only when it
 * resolved something by hand (`diff-tree --cc` prints nothing for a clean one), and only merges
 * newer than the newest plain commit are inspected, since an older one cannot move the answer.
 */
function workCommittedAt(cwd: string, base: string): number | null {
    const stamp = (raw: string): number | null => {
        const at = Number(raw);
        return raw !== "" && Number.isFinite(at) && at > 0 ? at : null;
    };
    // One `git log` for both kinds - this runs at every turn end, where a process start can cost
    // seconds. A merge is told apart by its second parent.
    const merges: { sha: string; at: number; }[] = [];
    let newest: number | null = null;
    for (const line of gitOut(cwd, ["log", "--format=%ct %H %P", `${base}..HEAD`, "--"]).split("\n")) {
        const [raw, sha, ...parents] = line.trim().split(" ");
        const at = stamp(raw ?? "");
        if (!sha || at === null) continue;
        if (parents.length > 1) merges.push({ sha, at });
        else if (newest === null || at > newest) newest = at;
    }
    for (const merge of merges) {
        if (newest !== null && merge.at <= newest) continue;
        if (gitOut(cwd, ["diff-tree", "--cc", "--no-commit-id", merge.sha]).trim() !== "") newest = merge.at;
    }
    return newest;
}

/**
 * Whether a run recorded for this repository (`gate-ledger.ts`) is at least as new as its
 * newest commit - the one fact that stands both gate checks down, because it says the
 * pipeline already saw this work.
 *
 * A run validates the BRANCH it ran on and no other: the pipeline reviews, fixes and pushes
 * one branch, so letting a run on `feature` vouch for commits sitting on `main` would stand
 * the check down over work nothing ever looked at. A branch the ledger cannot name (an older
 * record, an unreadable HEAD) is not held against the run - the timestamp still decides there,
 * since a false block is the worse failure.
 *
 * A run that ended failed or cancelled vouches for nothing (`validatingRun`), or starting a run
 * and aborting it would be the way past the check this exists for; the run it displaced still
 * answers for the commits it did clear.
 *
 * `committedAt` is passed by callers that already read it, so the common path costs one
 * `git log` rather than two.
 */
function gateValidatedHead(cwd: string, gate: GateContext, committedAt?: number): boolean {
    let at: number | null = committedAt ?? null;
    if (committedAt === undefined) {
        // Same clock as unvalidatedCommits: a merge of upstream code is not work of this branch.
        const base = branchPoint(cwd);
        const ahead = base === null ? 0 : Number(gitOut(cwd, ["rev-list", "--count", `${base}..HEAD`, "--"]).trim());
        if (base !== null && Number.isInteger(ahead) && ahead > 0) {
            at = workCommittedAt(cwd, base);
            if (at === null) return true;
        } else {
            at = headCommittedAt(cwd);
        }
    }
    if (at === null) return false;
    const last = validatingRun(lastGateRun(cwd));
    if (last === null || last.at < at) return false;
    return gate.branch === "" || typeof last.branch !== "string" || last.branch === "" || last.branch === gate.branch;
}

/**
 * Whether this branch carries commits the gate has never seen.
 *
 * Three conditions, all required, because each one alone produces a false block. The working
 * tree must be CLEAN - `axi run` refuses a dirty one outright, so ordering a run over
 * uncommitted work hands the turn an instruction that cannot succeed, and committing to
 * satisfy it is work the user never asked for. There must be COMMITTED work ahead of the
 * integration branch. And the newest of those commits must be newer than the last run
 * recorded for this repository, so a pipeline that already ran, fixed and pushed does not get
 * asked to run again. A repository the gate has never run in has no record at all, which is
 * the same answer: nothing validated these commits.
 *
 * Returns null when the question cannot be answered - not a git repository, no commits, an
 * unreadable status, no resolvable branch point - rather than guessing, since this denies a stop.
 */
function unvalidatedCommits(cwd: string, gate: GateContext): { count: number; since: number; } | null {
    if (!inGitRepo(cwd) || !hasCommits(cwd)) return null;
    const status = gitTry(cwd, ["status", "--porcelain"]);
    if (status === null || status.trim() !== "") return null;
    const base = branchPoint(cwd);
    if (base === null) return null;
    const ahead = Number(gitOut(cwd, ["rev-list", "--count", `${base}..HEAD`, "--"]).trim());
    if (!Number.isInteger(ahead) || ahead <= 0) return null;
    if (trivialWork(cwd, gate)) return null;
    const committedAt = workCommittedAt(cwd, base);
    if (committedAt === null) return null;
    if (gateValidatedHead(cwd, gate, committedAt)) return null;
    return { count: ahead, since: committedAt };
}

/**
 * The gap for committed work an enabled gate never saw, or null when there is none.
 *
 * The first turn in a repository only starts the watch and never blocks: commits that
 * predate this check existing (or the gate being switched on) are not something the turn
 * being judged did, and opening with a block over someone else's backlog is exactly the
 * false block that gets a gate switched off. From then on it is the newest commit's time
 * that decides, so only work committed while the gate was watching counts.
 *
 * The watch is anchored to the REPOSITORY, not to the payload's cwd: a turn run from a
 * subdirectory is the same repository, and keying it by cwd would hand it a fresh first
 * sighting - a free exemption for every commit made so far.
 *
 * A commit stamped with the very second the watch was armed IS charged (`<`, not `<=`), and
 * that boundary is deliberate: git stamps commits to the second, and the flow this check exists
 * for - the agent commits and the turn ends - puts the commit and the arming inside the same
 * second. Reading that second as backlog would hand the one shape being enforced against a free
 * pass, while charging it can only ever reach a commit made moments before the first sighting,
 * which is this session's unvalidated work rather than the old backlog the exemption is for.
 */
function gateGap(cwd: string, gate: GateContext): VerifyGap | null {
    if (!gate.expected || !gateLedgerReady()) return null;
    const watchKey = `gatewatch:${repoRootOf(cwd)}`;
    const watching = Number(stateValue(watchKey)) || 0;
    if (!watching) {
        setStateValue(watchKey, String(Math.floor(Date.now() / 1000)));
        return null;
    }
    const pending = unvalidatedCommits(cwd, gate);
    if (pending === null || pending.since < watching) return null;
    const head = gitOut(cwd, ["rev-parse", "--short", "HEAD"]).trim() || "HEAD";
    const plural = pending.count === 1 ? "commit" : "commits";
    return { kind: "gate", detail: `${pending.count} ${plural} on this branch (through ${head}) were committed and never validated: no gate run is recorded for this repository since they were made.` };
}

/** Where a bypass record lives for one repository, and the commit it would be pinned to. */
interface GateBypassAnchor { head: string; key: string; }

/**
 * The anchor for one hook invocation, resolved at most once.
 *
 * Both the record and the two reads of it need the same HEAD and the same repository root, and
 * nothing can move between them inside a single turn end - so resolving them per call spent up to
 * four git subprocesses answering one question. Handed around as a thunk rather than a value to
 * keep what it replaced: a turn that states its reason, or states nothing at all, never pays for
 * git here, because both callers weigh the message first.
 */
function gateBypassAnchorAt(cwd: string): () => GateBypassAnchor {
    let anchor: GateBypassAnchor | null = null;
    return () => (anchor ??= { head: gitOut(cwd, ["rev-parse", "HEAD"]).trim(), key: `gatebypass:${repoRootOf(cwd)}` });
}

/**
 * Remember a bypass the user decided on, against the commit it was given for.
 *
 * The excuse is read from ONE message, and the decision it reports outlives that message: the
 * kernel calls a skip the user asked for final for that work, so a turn about something else
 * must not have to restate it. Without a record it did: the next claiming turn met the same
 * commits, the same ledger and a reply with no gate prose in it, and blocked - which is the
 * re-offering the kernel forbids, wearing the loop-safety budget down until it stopped.
 *
 * Called on EVERY turn rather than from the ledger check, because the decision and the claim are
 * two different turns as often as one: "you told me to skip the gate; here is the analysis" is
 * where the user states it, and the next turn is where something is finally reported done. Under
 * a record written only on claiming turns that pair blocked on the second one - the same
 * re-offering, moved one turn along. A message that states nothing costs one regex test.
 *
 * Pinned to the COMMIT, not to the repository or the branch: the bypass was given for the work
 * the user had in front of them, so the moment a commit lands on top the record no longer
 * describes it and the gate is expected again. An amend or a rebase moves the sha too, which
 * errs towards asking - the safe direction for a check whose failure mode is a silent pass.
 */
function recordGateBypass(anchor: () => GateBypassAnchor, message: string): void {
    if (!gateBypassDecided(message)) return;
    const { head, key } = anchor();
    if (head) setStateValue(key, head);
}

/**
 * Whether the gate may be left unrun for the work sitting at HEAD: this turn names a reason, or
 * an earlier one recorded a decision that still covers this exact commit.
 *
 * Read by BOTH gate checks - the ledger's and the announced skip's - so one phrasing cannot clear
 * one half and be blocked by the other. The message is weighed first, which keeps the git call to
 * the turns that state nothing.
 */
function gateBypassed(anchor: () => GateBypassAnchor, message: string): boolean {
    if (gateExcused(message)) return true;
    const { head, key } = anchor();
    return head !== "" && stateValue(key) === head;
}

/** The message fed back when a turn ends with the gate on and the work never sent through it. */
function gateMessage(reason: VerifyGap): string {
    return [
        "enigma verify: STOP. The AI quality gate is ON for this project and this turn is ending with work it never validated:",
        "",
        `  ${reason.detail}`,
        "",
        "The gate being enabled IS the decision - it was taken when it was switched on, so there is nothing here to ask about and nothing to hand back. Drive it yourself now, in this same turn: `enigma gate axi run --intent \"<what the user set out to accomplish>\"`, on whatever branch the work is on, the default branch included. Start it as a background command and wait for it to exit - never a foreground `sleep` + `axi status` loop, which locks the user out for the whole run. If the repository was never initialized, run `enigma gate init` first - an uninitialized repo is a setup step you can perform, not a blocker. The run refuses a dirty working tree, so commit the work before driving it: committing what you just finished is part of finishing it, not a separate decision to ask about.",
        "Authorize `auto-fix` and `no-op` findings on your own judgment. An `ask-user` finding goes back to the user only when fixing it would contradict what they asked for, undo a deliberate decision, change agreed behavior, or take a very large change; otherwise authorize that fix yourself too, because \"should I fix this?\" is not a question to hand back. Never pass `--yes`. `checks-passed` means the run is now waiting on the USER to merge, not on you and not on the pipeline: report it that way rather than as still running, and merge it yourself (`enigma gate axi merge`) only if the user asked you to.",
        "The only ways this turn may end unvalidated are the ones the policy names, and each has to be stated: the user told you to skip or bypass it, the repository sets `gate: false`, the branch is listed in `gate-protected-branches`, or there is nothing committed to validate. There is one more, and it is a fact rather than a decision: the gate cannot be stood up here at all - the repository has no `origin` remote for `enigma gate init`, or init or the daemon failed to start. Say that, with what `enigma gate doctor` reports, and this stands down. If one of those is the case, say which - do not ask for permission to run something that is already turned on.",
    ].join("\n");
}

// --- evidence: what this turn actually produced -------------------------------------

/** One line added by the current change. */
export interface AddedLine { file: string; line: number; text: string; }

/** The lines a scan read, and whether anything stopped it from reading them all. */
export interface ScannedLines { lines: AddedLine[]; truncated: boolean; noRepo?: boolean; }

/** Whether `cwd` is inside a git repository at all (git missing counts as "no"). */
function inGitRepo(cwd: string): boolean {
    return gitOut(cwd, ["rev-parse", "--git-dir"]).trim() !== "";
}

/** The root of the repository containing `cwd`, or `cwd` itself when git names none. */
function repoRootOf(cwd: string): string {
    return gitOut(cwd, ["rev-parse", "--show-toplevel"]).trim() || cwd;
}

/** Whether the repository has any commit yet - a fresh one has no HEAD to diff against. */
function hasCommits(cwd: string): boolean {
    return gitTry(cwd, ["rev-parse", "--verify", "HEAD"]) !== null;
}

/**
 * Run git in `cwd`. Returns null when the command FAILED, which an empty string cannot
 * express: a diff too large for the buffer throws, and reading that as "no changes" would
 * report a clean pass over work nobody looked at.
 */
function gitTry(cwd: string, args: string[]): string | null {
    try { return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); }
    catch { return null; }
}

/** Run git in `cwd`, treating failure as empty output (for probes where that is the answer). */
function gitOut(cwd: string, args: string[]): string {
    return gitTry(cwd, args) ?? "";
}

/**
 * Where this branch left the default branch, so the work it has already committed counts as
 * evidence. Returns null when nothing resolves - a detached HEAD, no remote, a repository
 * with no commits - and the caller then falls back to the working tree alone rather than
 * failing: this runs inside a turn-end hook and must never break the turn.
 */
export function branchPoint(cwd: string): string | null {
    const refs: string[] = [];
    // NOT the branch's own upstream. Tried, and it silently defeated the whole point: after
    // `git push -u`, the upstream IS this branch, so the merge-base equals HEAD and the scan
    // collapses to the working tree - losing every committed change, which is the hole this
    // exists to close. The integration branch is what matters, so the remote's default head
    // leads. On a develop-style flow without origin/HEAD the fallbacks can pick an older base
    // and over-attribute; that is the lesser evil, because it is visible and answerable,
    // whereas a silent pass is the failure this whole module exists to prevent.
    const originHead = gitOut(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).trim();
    if (originHead) refs.push(originHead);
    refs.push("origin/main", "origin/master", "main", "master");
    for (const ref of refs) {
        const base = gitOut(cwd, ["merge-base", ref, "HEAD"]).trim();
        if (base) return base;
    }
    return null;
}

/** Feed every added line of a unified (-U0) diff to `sink`, stopping when it returns false. */
function eachAddedLine(diff: string, sink: (file: string, line: number, text: string) => boolean): void {
    let file = "";
    let line = 0;
    let previous = "";
    for (const raw of diff.split("\n")) {
        // A `+++ ` line is only the file header when it follows the `--- ` one; an ADDED line
        // of content that happens to start with "++ " must not be mistaken for a header, or
        // every later finding in the diff is attributed to a file that does not exist.
        // git appends a TAB (and timestamp) to the header when the path contains a space, and
        // keeping it produces a path that does not exist - so findings point nowhere and the
        // idiom exemption, which has to read the file, silently stops working.
        if (raw.startsWith("+++ ") && previous.startsWith("--- ")) { file = raw.slice(4).replace(/\t.*$/, "").replace(/^b\//, ""); previous = raw; continue; }
        previous = raw;
        if (raw.startsWith("@@")) { const m = /\+(\d+)/.exec(raw); line = m ? Number(m[1]) : 0; continue; }
        if (!raw.startsWith("+")) continue;
        if (file && file !== "/dev/null" && !sink(file, line, raw.slice(1))) return;
        line++;
    }
}

/**
 * The lines this piece of work ADDED: everything that differs between the branch point and
 * the working tree right now, plus untracked files.
 *
 * ONE diff against the branch point, not two. Diffing the branch point against the working
 * tree covers committed and uncommitted work together - which matters because enigma's own
 * workflow tells an agent to commit before validating, and diffing HEAD alone leaves an empty
 * diff there, so the gate would find nothing and pass a false claim in exactly the flow it
 * recommends. Unioning a working-tree diff with a `base..HEAD` diff also covered it, but
 * wrongly: a marker committed earlier and since deleted still showed up in the second diff,
 * so the gate blocked over something the agent had already fixed. A single diff always
 * describes the CURRENT state. Added lines only (the ratchet the changed-line linter uses),
 * so a repository's pre-existing markers never block a turn.
 */
export function addedLines(cwd: string): ScannedLines {
    const lines: AddedLine[] = [];
    let truncated = false;
    // Outside a repository there is no diff to read, and an empty result would otherwise be
    // indistinguishable from "nothing wrong" - the silent pass this whole module exists against.
    if (!inGitRepo(cwd)) return { lines, truncated, noRepo: true };
    const add = (file: string, line: number, text: string): boolean => {
        if (lines.length >= MAX_ADDED_LINES) { truncated = true; return false; }
        lines.push({ file, line, text });
        return true;
    };
    // quotepath off here as well as on the listings: git escapes a non-ASCII path in the diff
    // header too, and the escaped form neither matches a real file nor can be opened by the
    // idiom exemption - so findings point nowhere and the exemption quietly stops applying.
    const base = branchPoint(cwd);
    const diff = gitTry(cwd, ["-c", "core.quotepath=false", "diff", "--unified=0", "--no-color", base || "HEAD", "--"]);
    // Before the first commit there is no HEAD to diff against, and that is not incomplete
    // coverage: every file is untracked and read in full below. Only a real failure counts.
    if (diff === null && hasCommits(cwd)) truncated = true;
    else if (diff !== null) eachAddedLine(diff, add);
    const untracked = gitTry(cwd, ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard"]);
    if (untracked === null) truncated = true;
    for (const path of (untracked ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
        if (!readInto(cwd, path, add, () => { truncated = true; })) break;
    }
    return { lines, truncated };
}

/**
 * Whether there is anything new to verify since the command last ran here: an uncommitted
 * change, or a commit made since the last run.
 *
 * Dirtiness alone was not enough - it skipped the command exactly when the agent had committed
 * its work, which is the flow enigma prescribes. The branch's line count was not enough either
 * - on a branch with earlier commits it is always positive, so every conversational turn paid
 * for the suite. "Has anything moved since we last checked" is the question that was actually
 * being asked.
 */
function hasNewWork(cwd: string): boolean {
    const status = gitTry(cwd, ["status", "--porcelain"]);
    // A failed status counts as new work: better to run the check than to skip it silently.
    if (status === null || status.trim() !== "") return true;
    const head = gitOut(cwd, ["rev-parse", "HEAD"]).trim();
    return head !== "" && head !== stateValue(`head:${repoRootOf(cwd)}`);
}

/** Every tracked file's lines, for the whole-repository sweep (`enigma verify --all`). */
function trackedLines(cwd: string): ScannedLines {
    const lines: AddedLine[] = [];
    let truncated = false;
    if (!inGitRepo(cwd)) return { lines, truncated, noRepo: true };
    const add = (file: string, line: number, text: string): boolean => {
        if (lines.length >= MAX_ADDED_LINES) { truncated = true; return false; }
        lines.push({ file, line, text });
        return true;
    };
    const tracked = gitTry(cwd, ["-c", "core.quotepath=false", "ls-files"]);
    if (tracked === null) truncated = true;
    for (const path of (tracked ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
        if (!readInto(cwd, path, add, () => { truncated = true; })) break;
    }
    return { lines, truncated };
}

/**
 * Feed one file's lines to `sink`. Reports `onSkipped` only for a file skipped because it is
 * too large - that is coverage the caller has to disclose - and not for a binary one, which
 * has no lines to miss. Returns false when the sink asked to stop.
 */
function readInto(cwd: string, path: string, sink: (file: string, line: number, text: string) => boolean, onSkipped: () => void): boolean {
    const full = join(cwd, path);
    let size = 0;
    try { size = statSync(full).size; } catch { return true; }
    // Binary-ness is checked BEFORE size: a large image or archive has no lines to miss, so
    // announcing "only partially checked" for one would be noise in the single signal that is
    // supposed to mean coverage was genuinely incomplete.
    if (size > MAX_UNTRACKED_BYTES) { if (!isBinary(full)) onSkipped(); return true; }
    const text = readTextFile(full, MAX_UNTRACKED_BYTES);
    if (text === null) return true;
    const rows = text.split("\n");
    for (let i = 0; i < rows.length; i++) if (!sink(path, i + 1, rows[i]!)) return false;
    return true;
}

/** Whether a file looks binary, judged from a NUL byte in its opening bytes. */
function isBinary(path: string): boolean {
    let fd: number;
    try { fd = openSync(path, "r"); } catch { return false; }
    try {
        const buf = Buffer.alloc(4096);
        const read = readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, read).includes(0);
    } catch { return false; }
    finally { closeSync(fd); }
}

/** Read a text file, or null when it is missing, too large, or binary. */
function readTextFile(path: string, maxBytes: number): string | null {
    try {
        const buf = readFileSync(path);
        if (buf.length > maxBytes || buf.includes(0)) return null;
        return buf.toString("utf8");
    } catch { return null; }
}

/**
 * Whether a hit is a legitimate idiom given the lines preceding it in the file. `cache` holds
 * files already split for this scan: without it a Python port full of abstract methods - the
 * very case this exists for - re-reads the same file once per occurrence, inside a hook that
 * runs at the end of every turn.
 */
function suppressedByContext(cwd: string, file: string, line: number, notNear: RegExp, cache: Map<string, string[]>): boolean {
    let lines = cache.get(file);
    if (!lines) {
        const text = readTextFile(join(cwd, file), MAX_UNTRACKED_BYTES);
        lines = text === null ? [] : text.split("\n");
        cache.set(file, lines);
    }
    if (!lines.length) return false;
    const from = Math.max(0, line - 6);
    return lines.slice(from, line).some((l) => notNear.test(l));
}

/** Match the evidence patterns against a set of lines, reporting whether the cap cut it short. */
function scanLines(cwd: string, lines: AddedLine[]): { gaps: VerifyGap[]; capped: boolean; } {
    const gaps: VerifyGap[] = [];
    let capped = false;
    const cache = new Map<string, string[]>();
    for (const entry of lines) {
        if (DOC_EXT.has(extname(entry.file).toLowerCase())) continue;
        if (IGNORE_RE.test(entry.text)) continue;
        for (const pattern of INCOMPLETE_PATTERNS) {
            if (pattern.ext && !pattern.ext.test(entry.file)) continue;
            if (pattern.notInTests && TEST_FILE_RE.test(entry.file.replace(/\\/g, "/"))) continue;
            if (!pattern.re.test(entry.text)) continue;
            if (pattern.notNear && suppressedByContext(cwd, entry.file, entry.line, pattern.notNear, cache)) break;
            gaps.push({ kind: "marker", file: entry.file, line: entry.line, detail: `${pattern.label}: ${entry.text.trim().slice(0, 160)}` });
            break;
        }
        // Say when the list was cut short: shown-is-all would let the model fix everything it
        // was given and still be blocked next turn by findings it was never told about.
        if (gaps.length >= MAX_GAPS) { capped = true; break; }
    }
    return { gaps, capped };
}

/**
 * Evidence of unfinished work in the code this change produced, with the scan's coverage. Returns
 * the lines it read alongside the result: the convention sweep needs the same diff, and computing
 * it twice per turn is a second full `git diff` for nothing.
 */
function scanEvidence(cwd: string, all: boolean, reuse?: ScannedLines): { scan: VerifyScan; lines: ScannedLines; } {
    const scanned = reuse ?? (all ? trackedLines(cwd) : addedLines(cwd));
    const { gaps, capped } = scanLines(cwd, scanned.lines);
    return { scan: { gaps, truncated: scanned.truncated, capped, noRepo: scanned.noRepo, scanned: scanned.lines.length, ranCommand: false }, lines: scanned };
}

/** Evidence of unfinished work in the code this change produced. */
export function scanGaps(cwd: string, all = false): VerifyGap[] {
    return scanEvidence(cwd, all).scan.gaps;
}

// --- conventions: the rules the produced code breaks -----------------------------------
//
// WHY THIS IS HERE AND NOT ONLY IN THE POST-EDIT HOOK. The guardrails engine runs per edit over a
// WHOLE file, which forces every rule to be precise enough that a repository's existing code never
// fires it - and a convention whose defect is already common (a mutation that waits for the server
// before touching the UI, measured in 116 of 140 mutating UI files) cannot meet that bar, so it
// simply had no gate at all. It also has no way to reach the model with a WARNING: a warn exits 0,
// which the hook prints to stdout and the model never sees, so a suggestion is a suggestion nobody
// receives.
//
// Running the same rules over the lines the change ADDED fixes both. There is no legacy backlog by
// construction, so a rule may be as demanding as the convention actually is, and the turn-end hook
// can deny the stop - which is the only channel that reaches the model at all. The cost is one
// diff per turn that produced code, and nothing when it produced none.

/** How many files one sweep will open, so a large branch cannot stall the end of a turn. */
const MAX_CONVENTION_FILES = 200;

/** A convention sweep: the gaps to report, and the findings behind them for the ledger. */
export interface ConventionScan {
    /** Blocking violations: these deny the stop. */
    gaps: VerifyGap[];
    /** Advisory findings, carried along when a block already fires - a warn never denies a stop. */
    notes: VerifyGap[];
    /** Everything found, for the ledger. */
    findings: Finding[];
    /** There were more findings than the lists hold: a cap cut the sweep short. */
    capped: boolean;
}

/**
 * Guardrail violations on lines this change ADDED. Reported as gaps so they travel through the
 * same block, budget and message machinery as every other piece of evidence.
 *
 * Intersecting findings with the added lines is the ratchet the changed-line linter uses: a
 * violation that was already in the file is not this change's to answer for, and blocking on one
 * is how a gate gets switched off. A finding with no line (a whole-file budget, a project-level
 * check) is deliberately dropped here - it is not anchored to anything the change added, and the
 * post-edit hook already owns it.
 *
 * SEVERITY IS NOT REDEFINED HERE, deliberately. It would have been easy to let this channel deny
 * the stop over a warning too - the turn-end hook is the only one that can reach the model at all,
 * and every warn rule is otherwise printed into the void. But a warn is advisory BY DESIGN (use
 * fuse.js for that search box, consider AI Elements for that chat), and a gate that stops a turn
 * over advice is a gate that gets switched off, which costs the blocking rules too. So a warn
 * rides along in the message when something blocking already fired, and is always recorded in the
 * ledger - and a convention that genuinely must not be skipped is expressed the honest way, by
 * being a `block` rule. The diff stage is what makes that affordable: a demanding rule can only
 * fire on code the current change added.
 */
export function scanConventions(cwd: string, scanned?: ScannedLines): ConventionScan {
    const empty: ConventionScan = { gaps: [], notes: [], findings: [], capped: false };
    if (readConfigAt(cwd).guardrails === false) return empty;
    const lines = (scanned ?? addedLines(cwd)).lines;
    if (!lines.length) return empty;
    const added = new Map<string, Set<number>>();
    for (const entry of lines) {
        if (IGNORE_RE.test(entry.text)) continue;
        let set = added.get(entry.file);
        if (!set) { set = new Set(); added.set(entry.file, set); }
        set.add(entry.line);
    }
    const scan: ConventionScan = { gaps: [], notes: [], findings: [], capped: false };
    // Loaded ONCE for the sweep. checkFile otherwise re-reads and re-parses the rules config for
    // every file a change touched, inside a hook that runs at the end of every turn.
    const rules = loadRules();
    let files = 0;
    for (const [file, numbers] of added) {
        if (++files > MAX_CONVENTION_FILES) { scan.capped = true; break; }
        const full = join(cwd, file);
        const text = readTextFile(full, MAX_UNTRACKED_BYTES);
        if (text === null) continue;
        let findings: Finding[];
        // The ABSOLUTE path is what the engine gets. Three block-severity rules resolve from disk
        // through this argument (the import-extension and path-alias checks read the file's nearest
        // tsconfig), and a repo-relative path sends them to process.cwd() instead of the payload cwd
        // this hook threads everywhere else - so they would read the wrong tsconfig, or none, and
        // decide a blocking finding on it. The findings are reported under the relative path below,
        // which is what the diff and the model's file list use.
        //
        // No project root, so project-scope rules stand down here: their findings carry no line,
        // are dropped by the intersection below, and resolving a root per file means walking the
        // ancestors of every file in the change for a result nothing reads.
        //
        // The engine is deliberately self-contained and never throws for a bad rule, but a
        // hand-authored custom rule is still user input reaching a turn-end hook: a failure here
        // must cost the sweep, never the turn.
        try { findings = checkFile(full, text, null, "diff", rules); }
        catch { continue; }
        for (const f of findings) {
            if (!f.line || !numbers.has(f.line)) continue;
            const gap: VerifyGap = { kind: "convention", file, line: f.line, detail: `${f.ruleId}: ${f.message}` };
            (f.severity === "block" ? scan.gaps : scan.notes).push(gap);
            scan.findings.push({ ...f, file });
            // Say when the list was cut short, for the same reason the marker scan does: the model
            // fixes everything it was shown and is blocked again by findings it was never told of.
            if (scan.gaps.length + scan.notes.length >= MAX_GAPS) { scan.capped = true; return scan; }
        }
    }
    return scan;
}

/**
 * The message fed back when the produced code breaks a convention. It states the rule, and it
 * states the two ways out - fix it, or mark the line - because a gate with no exit is a gate that
 * gets disabled the first time it is wrong.
 */
function conventionMessage(gaps: VerifyGap[], notes: VerifyGap[] = [], capped = false): string {
    return [
        "enigma verify: STOP. The code this change added breaks conventions this project enforces:",
        "",
        formatGaps(gaps),
        ...(notes.length ? ["", "Also flagged as suggestions on the same change (not blocking, worth doing while you are here):", formatGaps(notes)] : []),
        ...(capped ? ["", "(Only the first findings are listed - the sweep was cut short, so there are more than these.)"] : []),
        "",
        "These are not style preferences: each one is a rule that was written down because the defect kept shipping, and each was measured against real code before it was turned on. You wrote these lines in this turn, so they are yours to fix now - not in a follow-up, and not by mentioning them in your reply.",
        "Fix every finding above, then end the turn. If one of them is genuinely wrong for this code - the operation really does need the server's answer first, the design really does call for the other shape - mark that specific line with the escape hatch the rule names (an `enigma:` note) and say in your reply which one you marked and why. Silently leaving it is the one option that is not available.",
    ].join("\n");
}

// --- identities the change credits ----------------------------------------------------

/**
 * A co-author trailer and the address it credits. Anchored per line and case-insensitive,
 * because git accepts any casing of the token and only cares that it sits at the start.
 */
const CO_AUTHOR = /^[^\S\n]*co-authored-by[^\S\n]*:[^<\n]*<([^>\n\s]+)>/gim;

/** Says the address was sourced somewhere this check cannot see. */
const ALLOW_TRAILER = /enigma:allow-unsourced-trailer/i;

/**
 * Every mailmap git itself would consult, read FROM A COMMITTED TREE rather than the checkout.
 * .mailmap is where a project records the addresses it knows about, including ones that have not
 * committed yet, so it is a source in exactly the sense this check means - but WHERE it is read
 * from decided two live defects.
 *
 * `HEAD:.mailmap` rather than `join(cwd, ".mailmap")`, because git resolves the file from the
 * repository ROOT while `cwd` here is the Stop payload's - a directory the user freely sets to a
 * subdirectory. In any session started inside a monorepo package the file was never found, so an
 * address the project had explicitly recorded read as unsourced and denied the turn over a correct
 * commit. Naming it as a path into a commit hands the resolution back to git, which is what every
 * other source in `vouchedEmails` already does.
 *
 * A COMMITTED tree rather than the working one, because the block message tells the model to get
 * the address from a source and writing the invented person into `.mailmap` reads like doing
 * exactly that - the turn vouching for itself, the same class as a `tool_result` or this hook's
 * own feedback. THE LIMIT, so this is not read as closed: the bar is now "the turn wrote AND
 * COMMITTED it", not "the turn cannot vouch for itself" - an entry committed in the same commit as
 * the trailer still clears the check. That is a real gain (the entry sits in reviewable history
 * instead of an unreviewed working-tree edit), not a sealed hole.
 *
 * `mailmap.file` and `mailmap.blob` are the documented ways a project relocates the file, and
 * ignoring them left those projects falsely blocked for the same reason. Git parses all of these
 * additively and a union set does not care about their precedence.
 */
function mailmapTexts(cwd: string, config: Map<string, string>): string[] {
    const out: string[] = [];
    const root = gitTry(cwd, ["show", "HEAD:.mailmap"]);
    if (root !== null) out.push(root);
    const blob = config.get("mailmap.blob");
    if (blob) { const text = gitTry(cwd, ["show", blob]); if (text !== null) out.push(text); }
    const file = config.get("mailmap.file");
    // The one working-tree read left, and it stays: git resolves a relative `mailmap.file` from the
    // repository root, and a project that pointed the config at another path is otherwise blocked
    // over an address it recorded on purpose. Repointing it takes a config write, not a file write.
    if (file) {
        try { out.push(readFileSync(isAbsolute(file) ? file : join(repoRootOf(cwd), file), "utf8")); }
        catch { /* configured but missing is a no-op for git too */ }
    }
    return out;
}

/** Every address the repository itself can vouch for: its own history, its .mailmap, this identity. */
function vouchedEmails(cwd: string): Set<string> | null {
    // Every ref, author and committer both, in one walk. `--all` rather than HEAD's ancestry: a
    // co-author who committed on another branch - main, while this work sat off it - has committed
    // IN THIS REPOSITORY, which is all the rule asks, and reading only HEAD's ancestors denied the
    // turn over an address the repository plainly holds. Same subprocess and same `-n` cap, so a
    // large repository still pays a bounded cost. A failure is null rather than an empty set: an
    // empty set would read as "the repository knows nobody", which is the exact wrong conclusion
    // to block on.
    const history = gitTry(cwd, ["log", "--all", "--format=%ae%n%ce", "-n", "20000"]);
    if (history === null) return null;
    const out = new Set(history.split("\n").map((s) => s.trim().toLowerCase()).filter(Boolean));
    // One read for every config key this check consults. `user.email` and nothing else for the
    // identity: git has no `author.email`/`committer.email` keys (the author and committer are
    // overridden by GIT_AUTHOR_EMAIL/GIT_COMMITTER_EMAIL, which the log walk above already covers),
    // so asking for them would be a subprocess for a value that cannot exist.
    const config = new Map<string, string>();
    for (const line of gitOut(cwd, ["config", "--get-regexp", "^(user\\.email|mailmap\\.(file|blob))$"]).split("\n")) {
        const at = line.indexOf(" ");
        if (at > 0) config.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
    }
    const own = (config.get("user.email") || "").toLowerCase();
    if (own) out.add(own);
    for (const text of mailmapTexts(cwd, config)) for (const m of text.matchAll(/<([^>\s]+)>/g)) out.add(m[1]!.toLowerCase());
    return out;
}

/**
 * Whether HEAD was committed while this session was running, given its `%cI` committer date.
 *
 * The transcript is the provenance evidence AND the clock: a commit made before the first record
 * in it is one this session cannot speak for, so reading its absence from the transcript as "the
 * user never said it" would deny the turn over someone else's honest work.
 *
 * False for an unreadable date and for a session whose start cannot be told, which is this
 * module's standing rule: cannot-tell never blocks.
 */
function committedThisSession(committerDate: string, transcriptPath: string): boolean {
    const started = transcriptPath ? sessionStartedAt(transcriptPath) : null;
    const committed = Date.parse(committerDate.trim());
    return started !== null && Number.isFinite(committed) && committed >= started;
}

/**
 * Co-author trailers on the commits this piece of work created, crediting an address that came
 * from nowhere.
 *
 * THE DEFECT IS NOT IN THE ARTIFACT, which is what makes this a turn-end check rather than a
 * commit hook: a correct address and an invented one are the same bytes, and a first-time
 * co-author is legitimately absent from the repository's history, so no hook reading only the
 * message could tell them apart without blocking the honest case. What separates them is where
 * the value CAME FROM, and the transcript is the only place that records it - the user either
 * typed the address or they did not.
 *
 * FAILS SAFE IN EVERY DIRECTION, because a false block here would deny a turn over a correct
 * commit: no repository, no readable history, no transcript, a transcript too large to read
 * whole, and one whose start cannot be dated all mean "cannot tell", and none of them blocks.
 */
export function unsourcedTrailers(cwd: string, transcriptPath: string): VerifyGap[] {
    // HEAD, ONLY WHILE IT IS UNPUSHED, AND ONLY IF THIS SESSION COMMITTED IT. Three conditions,
    // each with its own reason, and none of them sufficient on its own.
    // HEAD-ONLY keeps the remediation accurate: the amend this check prescribes reaches HEAD and
    // nothing else, so a finding on an older commit would be ordering an interactive rebase - a
    // rewrite of history, the exact outcome the check exists to prevent - and a finding it cannot
    // offer a safe fix for is better not raised at all.
    // UNPUSHED keeps a foreign tip out. The provenance evidence is per session while a commit is
    // not, so any tip that arrived from the remote reads as unsourced here: a pulled GitHub
    // squash-merge carries a `Co-authored-by` whose address is in neither `%ae` nor `%ce` -
    // squashing discards the co-author's own commits - so an honest trailer denied the turn and
    // prescribed an amend of already-shared history. `--not --remotes` expresses that in the SAME
    // `git log` that reads the message, so the whole check still costs one subprocess: it yields
    // nothing when HEAD is reachable from any remote ref, and with no remote configured it excludes
    // nothing, which is right - that history is all local.
    // THE COMMITTER DATE is what unpushed cannot do, because an unpushed tip is not necessarily
    // one this turn created: a feature branch nobody has pushed, carrying an honest trailer the
    // user typed in an earlier session, is in scope by both conditions above while the current
    // session's transcript has never heard of the address. `%cI` rides in the same `--format`, so
    // this too costs nothing extra.
    // THE ACCEPTED LOSS, stated so it is not read as an oversight. Missed detections: an invented
    // trailer on a commit that is no longer HEAD, on one already pushed, or on one whose committer
    // date predates the session. Missed detections again, this time via cannot-tell: no readable
    // transcript means no session start, and the check stands down rather than guess. And one
    // FALSE BLOCK still stands - an operation that rewrites a committer date without rewriting the
    // trailer (`pull --rebase`, `cherry-pick`, an amend of someone else's commit) stamps this
    // session's clock onto a trailer sourced outside it, and that reads as invented here. It is
    // narrow, it is what the escape hatch is for, and it is not zero.
    // No `inGitRepo` probe guards this: outside a repository, and before the first commit, this
    // same call fails and the null below is already the answer.
    const log = gitTry(cwd, ["log", "-n", "1", "--format=%H%x1e%cI%x1e%B", "HEAD", "--not", "--remotes"]);
    if (!log) return [];
    const out: VerifyGap[] = [];
    const seen = new Set<string>();
    let vouched: Set<string> | null | undefined;
    let mine: boolean | undefined;
    // Per lowercased address, so an address carried by several trailers is resolved once. userTyped
    // reads the whole transcript (up to the 8 MB window), which is far too much to repeat.
    const typedBy = new Map<string, boolean | null>();
    const [sha = "", committed = "", body = ""] = log.split("\x1e");
    if (!body.trim() || ALLOW_TRAILER.test(body)) return out;
    for (const match of body.matchAll(CO_AUTHOR)) {
        const email = match[1]!.toLowerCase();
        if (seen.has(email)) continue;
        // Both resolved lazily and once, which is what holds the cost model: a commit with no
        // co-author trailer - nearly all of them, since this project forbids the AI ones - pays
        // for one git log and stops, reading neither the history nor the transcript.
        if (mine === undefined) mine = committedThisSession(committed, transcriptPath);
        if (!mine) return out;
        if (vouched === undefined) vouched = vouchedEmails(cwd);
        if (vouched === null) return out;
        if (vouched.has(email)) continue;
        if (!typedBy.has(email)) typedBy.set(email, transcriptPath ? userTyped(transcriptPath, email) : null);
        // null is "could not read the session", not "the user never said it".
        if (typedBy.get(email) !== false) continue;
        seen.add(email);
        out.push({
            kind: "source",
            // Keyed on the ADDRESS, never on the sha: the sha changes with every amend, and a key
            // that changes hands the same unfixed finding a fresh budget on each round while
            // spending the session ceiling - a loop with extra steps, and one that stands the
            // primary gate down. The sha stays in the message text, where it is useful.
            key: `source:${email}`,
            detail: `commit ${sha.trim().slice(0, 8)} credits <${email}> as a co-author, and that address appears nowhere: not in this repository's history, not in .mailmap, not in your git identity, and at no point in this session did the user write it.`,
        });
    }
    return out;
}

/**
 * Unpushed commits carrying an AI attribution line, when attribution is off for this session.
 * One `git log` and only past a settings read that says attribution is off, so a session that
 * allows attribution pays nothing.
 */
function attributionGaps(cwd: string): VerifyGap[] {
    if (!attributionOff()) return [];
    const log = gitTry(cwd, ["log", "-n", "50", "--format=%H%x1e%B%x1d", "HEAD", "--not", "--remotes"]);
    if (!log) return [];
    return attributedCommits(log).map(([sha, line]) => ({ kind: "attribution", detail: `${sha.slice(0, 8)} carries "${line}"`, key: `attribution:${sha}` } as VerifyGap));
}

function attributionMessage(gaps: VerifyGap[]): string {
    return [
        "enigma verify: STOP. AI attribution is off, and these unpushed commits carry it:",
        "",
        formatGaps(gaps),
        "",
        "Remove the line before this is pushed: `git commit --amend` for HEAD; for older unpushed commits, `git reset --soft <oldest>~1` and recommit without it. Once pushed, a squash merge credits the AI as a co-author of the merge. If the user asked for the attribution, say so in your reply and turn it on with `enigma config claude-attribution on`.",
    ].join("\n");
}

/**
 * The message fed back when a commit carries an identity that came from nowhere. It names the
 * ways to SOURCE the value rather than telling the model to remove the trailer, because the
 * co-author is usually real and only the address was invented.
 *
 * The routes are separated by what they can actually do here, which the first wording blurred: the
 * user's own words and the repository's history CLEAR the check, while `gh api` cannot by
 * construction - its answer arrives as a tool result, which `userTyped` deliberately ignores, and a
 * freshly looked-up address is by definition not in `%ae`/`%ce` or `.mailmap` yet. So the lookup
 * and the escape hatch are named in the same breath. An agent that does precisely the right thing
 * must not spend both of its available blocks discovering that the right thing is not enough.
 */
function sourceMessage(gaps: VerifyGap[]): string {
    return [
        "enigma verify: STOP. This change credits someone using a value you do not have:",
        "",
        formatGaps(gaps),
        "",
        "A username is not an email, and a plausible address is worse than none: it is wrong in a way that looks right, it enters history permanently, and it credits nobody or the wrong person. Two sources clear this on their own - what the user told you, and this repository's own history for that person (`git log --all --author=\"<name>\" --format=\"%an <%ae>\" | sort -u`). Amend the commit with what either of them gives you.",
        "If neither has it, LOOK IT UP - `gh api users/<login> --jq '.id, .login, .email'` is the right move - and know that this check cannot see the answer: it reads the session and the repository, never your own tool output, so a looked-up address stays unsourced here however correct it is. Amend with it AND put `enigma:allow-unsourced-trailer` in the commit message, saying in your reply where the value came from. Same marker for any other source outside this session.",
        "If nothing has it, ASK: one question costs a turn; a wrong trailer costs a rewrite of history. Dropping the trailer and saying you need the address is always available.",
    ].join("\n");
}

/** The program a shell command line actually invokes, unquoted (`npm run verify` -> `npm`). */
function commandProgram(command: string): string {
    const first = command.trim().split(/\s+/)[0] ?? "";
    return first.replace(/^["']|["']$/g, "");
}

/**
 * True when the verification command could not be RUN, as opposed to having run and failed.
 * The command runs under a shell, so a missing program arrives as an ordinary non-zero exit
 * rather than a spawn error: 127 on POSIX, 9009 from cmd.exe.
 *
 * The text signal exists for the shells that report the miss without setting either status,
 * and it is deliberately narrow: only the FIRST line of the output, and only when that line
 * also names the program that was invoked. A free-text search over the whole output turns a
 * genuinely failing suite - one whose own assertions, snapshots or sub-shells print
 * "command not found" - into a tool error, and a tool error exits 2, which tells the caller
 * nothing was checked and is worth retrying. Misreporting a real failure as retryable is the
 * exact defect this gate exists to prevent, so anything ambiguous stays a finding.
 */
export function isMissingCommand(command: string, status: number | null, output: string): boolean {
    if (status === 127 || status === 9009) return true;
    const first = output.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    const program = commandProgram(command);
    if (!program || !first.includes(program)) return false;
    return /(?:command not found|:\s*not found|is not recognized as an internal or external command)/i.test(first);
}

/**
 * Run the project's own verification command and report a gap when it fails. Read from
 * the GLOBAL config only: a repo-local .enigma.json travels with a clone, so honouring
 * one here would let a cloned repository execute a command on the machine that runs it.
 */
export function runVerifyCommand(cwd: string, command: string): VerifyGap | null {
    // A real test suite is verbose, and Node's 1 MiB default output buffer would kill a
    // PASSING one and report it as a failure - a false block, which is how a gate like this
    // gets switched off. result.error separates "could not run it" from "it failed".
    const result = spawnSync(command, { cwd, shell: true, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    const combined = `${result.stdout || ""}${result.stderr || ""}`.trim();
    const output = combined.slice(-1500);
    // A timeout also arrives as result.error, so it has to be told apart from "no such command"
    // first - otherwise someone with a merely slow test suite is sent looking for a typo.
    if (result.error) {
        const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" || result.signal !== null;
        const detail = timedOut
            ? `the project's verification command \`${command}\` did not finish within ${Math.round(TIMEOUT_MS / 1000)}s\n${output}`
            : `could not run the verification command \`${command}\`: ${result.error.message}`;
        // The command never reported on the code: it did not run, or did not finish. That is
        // this tool failing, not the change failing, and the two must not be answered with the
        // same exit code - one is worth retrying, the other is worth fixing.
        return { kind: "command", tool: true, detail };
    }
    if (result.status === 0) return null;
    if (isMissingCommand(command, result.status, combined)) {
        return { kind: "command", tool: true, detail: `the verification command \`${command}\` is not available here (exited ${result.status})\n${output}` };
    }
    return { kind: "command", detail: `the project's verification command \`${command}\` exited ${result.status}\n${output}` };
}

/** The configured verification command, or "" when none is set. */
export function verifyCommandOf(): string {
    return (readGlobalConfig().verifyCommand || "").trim();
}

/** The result of a full check: what it found, and whether it managed to look everywhere. */
export interface VerifyScan {
    gaps: VerifyGap[];
    /**
     * Advisory convention findings on the same change: reported, never counted as gaps, because a
     * warn is advice and must not decide an exit code (see scanConventions).
     */
    notes?: VerifyGap[];
    /** A cap stopped the scan before it had read everything. */
    truncated: boolean;
    /** There were more findings than the report shows. */
    capped: boolean;
    /** There was no repository to read a change from, so nothing could be checked. */
    noRepo?: boolean;
    /** How many lines the scan actually examined. */
    scanned: number;
    /** Whether the project's verification command was actually run. */
    ranCommand: boolean;
}

/**
 * All evidence: incompleteness markers, plus the verification command when configured.
 * `truncated` and `noRepo` report that the scan could not see everything (or anything), so a
 * partial pass is never presented as a clean one.
 *
 * The verification command runs only when the scan saw produced code AND something has moved
 * since it last passed here (see hasNewWork). A turn that merely answered a question must not
 * pay for a five-minute test suite, and - worse - must not be blocked by a suite that was
 * already red for reasons it had nothing to do with. The line count cannot decide that: it
 * covers the whole branch, so on any branch with earlier commits it is always positive and
 * every conversational turn would have paid.
 */
export function collectGaps(cwd: string, opts: { all?: boolean; runCommand?: boolean; conventions?: boolean; scanned?: ScannedLines; } = {}): VerifyScan {
    const { scan, lines } = scanEvidence(cwd, opts.all === true, opts.scanned);
    // The CLI asks for these; the hook runs the sweep itself, before the claim path, because a
    // broken convention has to be reported whether or not the turn claimed anything. The advisory
    // findings travel too: dropping them here made the command answer a narrower question than the
    // gate does, on the one surface a person runs by hand to see what the gate would say.
    if (opts.conventions) {
        const conventions = scanConventions(cwd, opts.all === true ? undefined : lines);
        scan.gaps.push(...conventions.gaps);
        scan.notes = conventions.notes;
        if (conventions.capped) scan.capped = true;
    }
    const produced = scan.scanned > 0 && (opts.all === true || hasNewWork(cwd));
    const command = opts.runCommand === false || !produced ? "" : verifyCommandOf();
    if (command) {
        const failure = runVerifyCommand(cwd, command);
        if (failure) scan.gaps.push(failure);
        else rememberVerifiedHead(cwd);
    }
    return { ...scan, ranCommand: Boolean(command) };
}

/** Format evidence as a compact, model-facing list. */
export function formatGaps(gaps: VerifyGap[]): string {
    return gaps.map((g) => (g.file ? `- ${g.file}:${g.line} ${g.detail}` : `- ${g.detail}`)).join("\n");
}

// --- turn-end gate -------------------------------------------------------------------

/** Where the block counter lives (loop safety across hook invocations). */
function stateDir(): string {
    // enigmaHome() is the HOME directory, not ~/.enigma - the global config file is
    // ~/.enigma.json. Every other state file lives under ~/.enigma/, and joining without it
    // dropped verify-state.json straight into the user's home.
    return join(enigmaHome(), ".enigma");
}

function statePath(): string {
    return join(stateDir(), "verify-state.json");
}

/**
 * A stable identity for one set of findings, so the loop-safety budget is spent per PROBLEM
 * rather than per turn.
 *
 * Keying the budget on the turn was wrong: the payload's prompt id is not guaranteed, and
 * falling back to the session id meant two blocks anywhere in a session silenced the gate for
 * the rest of it, however many further false claims followed. Keyed by the evidence, a repeat
 * of the same unresolved findings is capped - which is the only thing a loop can be - while
 * a genuinely new problem always gets a fresh budget.
 */
function issueKey(session: string, gaps: VerifyGap[]): string {
    // `session` must never be a shared constant: a payload with no session id would otherwise
    // put every project in one budget, where two blocks anywhere stand the gate down everywhere.
    // The line number is deliberately excluded: editing anything above an untouched marker
    // moves it, and including the line would hand the same unfixed finding a fresh budget
    // every time, which is a loop with extra steps. A gap that carries its own `key` is using it
    // for that same reason, over a detail that would otherwise change underneath it.
    const identity = gaps.map((g) => g.key ?? `${g.file || ""}:${g.detail.slice(0, 80)}`).sort().join("|");
    return `${session}:${createHash("sha1").update(identity).digest("hex").slice(0, 12)}`;
}

/** One string value from the state file, or "" when it holds nothing for `key`. */
function stateValue(key: string): string {
    const state = readJson<Record<string, number | string>>(statePath()) || {};
    const value = state[key];
    return typeof value === "string" ? value : "";
}

/** Persist one value in the state file, leaving every other key alone. */
function setStateValue(key: string, value: string): void {
    const path = statePath();
    const state = readJson<Record<string, number | string>>(path) || {};
    state[key] = value;
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(path, `${JSON.stringify(state)}\n`);
    } catch { /* a read-only home must not break the gate */ }
}

/**
 * Record the commit the verification command just passed on, so it is not re-run for it.
 *
 * Keyed by the REPOSITORY, like the gate's watch: a turn run from a subdirectory is the same
 * checkout at the same commit, and keying by cwd both re-ran the command for every directory
 * a turn ever started in and grew this anchor - which the prune deliberately spares - without
 * bound.
 */
function rememberVerifiedHead(cwd: string): void {
    const head = gitOut(cwd, ["rev-parse", "HEAD"]).trim();
    if (head) setStateValue(`head:${repoRootOf(cwd)}`, head);
}

/**
 * Count this block against `key` and report whether the gate may still fire. Capped so a
 * model that cannot satisfy the gate is never trapped in an endless stop/continue loop:
 * per set of findings, and again by an absolute ceiling per session, because a model that
 * produces a slightly different finding set each round would otherwise earn a fresh budget
 * forever and the stop/continue cycle would never end.
 *
 * `channel` is that session ceiling's namespace, and the convention sweep has its own. Sharing one
 * pool let a handful of heuristic convention findings early in a session spend the whole budget,
 * after which the completion-claim gate - the primary one, and the reason this module exists -
 * silently stopped firing for the rest of the session. Each channel now stands down on its own.
 */
function mayBlock(key: string, session: string, channel = "total"): boolean {
    const path = statePath();
    const state = readJson<Record<string, number>>(path) || {};
    const sessionKey = `${channel}:${session}`;
    const total = (Number(state[sessionKey]) || 0) + 1;
    if (total > MAX_BLOCKS_PER_SESSION) return false;
    const count = (state[key] || 0) + 1;
    if (count > MAX_BLOCKS_PER_ISSUE) return false;
    state[sessionKey] = total;
    state[key] = count;
    // Keep the file bounded; the newest entries are the only ones a live turn can hit. ANCHORS
    // are exempt: they are written once and never rewritten, so pruning by insertion order
    // evicts them first - and losing `gatewatch:` re-arms the watch at now, permanently
    // exempting every commit made before that moment, which is the enforcement itself standing
    // silently down. There is one anchor per repository on this machine, so they stay small.
    const keys = Object.keys(state).filter((key) => !ANCHOR_KEY_RE.test(key));
    for (const stale of keys.slice(0, Math.max(0, keys.length - 50))) delete state[stale];
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(path, `${JSON.stringify(state)}\n`);
    } catch { /* a read-only home must not break the gate */ }
    return true;
}

/**
 * The message fed back to the model when a completion claim is contradicted by evidence.
 * Deliberately framed at maximum stakes: the whole point of this gate is that a false
 * "done" is a worse outcome than an honest "unfinished", and the model must feel that.
 */
function blockMessage(gaps: VerifyGap[], incomplete: { truncated?: boolean; capped?: boolean; } = {}): string {
    const caveat = incomplete.capped
        ? "(Only the first findings are listed - there are more than these.)"
        : incomplete.truncated ? "(The change was too large to scan in full, so there may be more than this.)" : "";
    return [
        "enigma verify: STOP. You just reported this work as finished, but a deterministic check of what you actually produced contradicts that claim:",
        "",
        formatGaps(gaps),
        ...(caveat ? ["", caveat] : []),
        "",
        "Treat this as mission-critical: lives depend on this code being genuinely correct and complete, and a false \"done\" is the single worst outcome possible here - far worse than admitting the work is unfinished. Someone will rely on your report without re-reading every line.",
        "Do not stop now. Either:",
        "  1. Finish the work for real - implement every item above properly. No placeholders, no stubs, no simplified stand-in, no regex standing in for logic that needs a real implementation, and nothing skipped because it was tedious or hard. Then verify it actually runs, not merely that it compiles.",
        "  2. Or, if an item is genuinely blocked or was deliberately deferred, say so EXPLICITLY in your reply: name the exact file, what is missing, and why. An honestly reported gap is acceptable; a silent one is not.",
        "Never round an unfinished item up to \"done\".",
    ].join("\n");
}

/** The order given when the turn ends with subagents stopped at their turn limit and never resumed. */
export function stalledMessage(agents: StalledSubagent[]): string {
    return [
        "enigma verify: these subagents stopped at their turn limit with the work unfinished, and nothing has resumed them:",
        ...agents.slice(0, 10).map((a) => `  - ${a.name} (task id ${a.id})`),
        "Do not report them as running. For each: SendMessage its task id to continue it (it gets fresh turns on the same context), or finish the work yourself, or tell the user it is dropped and why.",
    ].join("\n");
}

/** Audit rounds per prompt. Enough for a review that fixed something to be reviewed once more. */
const MAX_AUDIT_ROUNDS = 3;

/**
 * Which audit round a done claim over `work` (the turn's added lines, or HEAD when there are
 * none) has earned, or 0 to let the stop through.
 *
 * The loop ends at a fixed point: the work is fingerprinted when an audit is ordered, and a claim
 * over the SAME fingerprint means the audit found nothing to change - asking again would only
 * spend a turn. A different fingerprint means the audit (or the user) changed the code, and the
 * new code has not been reviewed yet. Rounds count within one prompt only (`continuing` is the
 * Stop payload's stop_hook_active), so a new request starts its own budget and a model that keeps
 * editing cannot loop past MAX_AUDIT_ROUNDS.
 */
function auditRound(session: string, work: string, continuing: boolean): number {
    const fingerprint = createHash("sha1").update(work).digest("hex").slice(0, 16);
    const key = `audit:${session}`;
    let prev: { fp?: string; rounds?: number; } = {};
    try { prev = JSON.parse(stateValue(key) || "{}"); } catch { /* unreadable: start over */ }
    if (prev.fp === fingerprint) return 0;
    const rounds = continuing ? Number(prev.rounds) || 0 : 0;
    if (rounds >= MAX_AUDIT_ROUNDS) return 0;
    setStateValue(key, JSON.stringify({ fp: fingerprint, rounds: rounds + 1 }));
    return rounds + 1;
}

/** Rewrites asked for within one turn before a still-English reply is let through. */
const MAX_LANGUAGE_ROUNDS = 2;

/**
 * Whether this English reply may be sent back for a rewrite. Counted per TURN (`continuing` is
 * the Stop payload's stop_hook_active), never per session: the session-wide issue budget let
 * two rewrites through and then passed every later reply, and a long session that relays
 * background agents ends dozens of turns - measured, 38 English turn ends in one day of Spanish
 * sessions, all past that budget. A rewrite that is still English is asked for once more, then
 * let through, so a turn cannot loop.
 */
function languageRound(session: string, continuing: boolean): boolean {
    const key = `language-round:${session}`;
    const rounds = continuing ? Number(stateValue(key)) || 0 : 0;
    if (rounds >= MAX_LANGUAGE_ROUNDS) return false;
    setStateValue(key, String(rounds + 1));
    return true;
}

/**
 * Whether done claims are audited. ENIGMA_SELF_AUDIT=0 turns it off for one process without
 * touching the config - a headless run, or a test suite whose subject is another check.
 */
function auditEnabled(config: { selfAudit?: boolean; }): boolean {
    return config.selfAudit !== false && process.env.ENIGMA_SELF_AUDIT !== "0";
}

/**
 * The order an audit round gives. Claude Code prints a Stop hook's `additionalContext` in the
 * transcript as "Stop hook feedback" and offers no channel that reaches the model without the user
 * seeing it (hooks reference, Stop decision control), so this text is read by the USER at the end of
 * every finished task. It was a 14-line checklist and the user asked not to see it. The checklist
 * itself already lives in the memory kernel (Task Execution: verify the exact behavior, the hostile
 * self-review, a claim says no more than you observed), so this only has to trigger it and name the
 * half that was missing when every reported false success happened: the claim, not the code -
 * built but never published, published but cached, a symptom gone with the cause never shown.
 */
function auditMessage(round: number): string {
    return `enigma verify: self-audit ${round}/${MAX_AUDIT_ROUNDS}. Before reporting done, run the hostile self-review from your instructions (re-run what the user asked for the way they use it, edges, every caller), then cut each success word down to what you ran and saw; the rest is stated as unverified.`;
}

/**
 * Whether this turn's change is too small to be worth an audit round: a few added lines in a few
 * files, none on a sensitive path. Same threshold and sensitive paths as the gate's fast path
 * (`gate-trivial-lines`), applied to the working tree. An audit is a whole extra model turn - on a
 * two-line copy fix it cost more than the fix and found nothing the markers had not. A claim with
 * no diff at all (published, deployed) is not trivial: those are the false successes it exists for.
 */
export function trivialTurn(scanned: ScannedLines | undefined, maxLines: number): boolean {
    if (!scanned || !scanned.lines.length || scanned.truncated || maxLines <= 0) return false;
    const files = new Set(scanned.lines.map((l) => l.file));
    return scanned.lines.length <= maxLines && files.size <= MAX_TRIVIAL_FILES && ![...files].some(isSensitivePath);
}

/** Where runVerifyHook's messages go: stderr by default, captured by runVerifyHookJson. */
let hookSink = (text: string): void => { process.stderr.write(text); };

/**
 * The Claude Code Stop hook entry. Continues the turn through `hookSpecificOutput.additionalContext`
 * on stdout instead of exit 2 or `decision: "block"`: both of those raise a "Stop hook error"
 * notice carrying the whole audit text (seen live with the JSON block on Claude Code 2.1.293),
 * while additionalContext keeps the turn going under the same loop protections without that
 * notice (hooks reference, Stop decision control). The audit is instructions for the model; the
 * user only needs the reply it produces. Codex has no such field on `Stop`: there the turn goes on
 * through `decision: "block"`, whose reason it feeds back as a prompt.
 */
export function runVerifyHookJson(payload?: string, host: "claude" | "codex" = "claude"): number {
    const out: string[] = [];
    const previous = hookSink;
    hookSink = (text) => { out.push(text); };
    let code: number;
    try { code = runVerifyHook(payload); }
    finally { hookSink = previous; }
    const text = out.join("").trim();
    if (code === 2) {
        const additionalContext = text || "enigma verify denied this stop.";
        const answer = host === "codex" ? { decision: "block", reason: additionalContext } : { hookSpecificOutput: { hookEventName: "Stop", additionalContext } };
        process.stdout.write(`${JSON.stringify(answer)}\n`);
        return 0;
    }
    if (text) process.stderr.write(`${text}\n`);
    return code;
}

/**
 * Turn-end hook entry. Reads a Claude Code or Codex `Stop` payload (from `payload` or stdin) and
 * returns the process exit code: 2 when a completion claim is contradicted by evidence
 * (stderr is fed back to the model and the stop is denied), else 0.
 */
export function runVerifyHook(payload?: string): number {
    // A gate step agent answers with the structured JSON its step asked for, never with a
    // completion claim this gate could judge, so there is nothing here to check - and denying
    // its stop would only spend another agent turn inside a pipeline that already owns
    // review, test and lint. The pipeline's own steps are the completion gate there.
    if (isGateAgentRun()) return 0;
    let raw: Record<string, unknown> = {};
    // Strip a leading BOM before parsing: JSON.parse throws on one, and this gate failing
    // open is exactly the silent pass it exists to prevent - so an unreadable payload says so
    // rather than returning quietly, like every other degraded path here.
    try { raw = JSON.parse((payload ?? readFileSync(0, "utf8")).replace(/^\uFEFF/, "")) || {}; }
    catch {
        hookSink("enigma verify: the turn-end payload could not be read, so the completion check did not run.\n");
        return 0;
    }
    // NOTE: `stop_hook_active` is deliberately NOT honoured. It stays true for every stop that
    // happens while a turn continues because of a stop hook, so returning early on it capped the
    // gate at one block per prompt - and an agent could clear it by simply repeating "all done"
    // with nothing changed, which is precisely the behaviour being gated. Loop safety comes from
    // the evidence-keyed budget below instead, which bounds repeats without excusing them.
    const cwd = typeof raw.cwd === "string" && existsSync(raw.cwd) ? raw.cwd : process.cwd();
    const config = readConfigAt(cwd);
    // Domains, IPs and emails the user handed over this turn, so the commit guard, the edit-time
    // guardrail and the commit/PR message hook can keep them out of other repositories
    // (private-values.ts). Independent of `verify`: it is a protection, not a completion check.
    learnPrivateValues(typeof raw.transcript_path === "string" ? raw.transcript_path : undefined, typeof raw.last_assistant_message === "string" ? raw.last_assistant_message : "", cwd);
    if (!config.verify) return 0;
    // Resolved at most ONCE per invocation, and only if a gate check actually runs: both facts
    // cost a config merge and a git subprocess, and a turn that neither claims nor mentions the
    // gate must keep costing nothing at all.
    let context: GateContext | null = null;
    const gate = (): GateContext => (context ??= gateContextAt(cwd));
    const bypassAnchor = gateBypassAnchorAt(cwd);
    // Finished branches go without being asked for: at most once an hour per repository, in a
    // detached child, so a turn never waits on the fetch and the proofs (git-tidy.ts).
    if (raw.permission_mode !== "plan") scheduleBackgroundTidy(findGitRoot(cwd) ?? "", config.gateTidyBranches !== false);

    // The whole gate hangs off the final message, so losing it must be loud rather than a
    // permanent silent no-op that reads exactly like "nothing to report".
    let message = typeof raw.last_assistant_message === "string" ? raw.last_assistant_message : "";
    if (!message && typeof raw.transcript_path === "string") message = lastAssistantMessage(raw.transcript_path);
    if (!message) {
        hookSink("enigma verify: the turn-end payload carried no final assistant message and none could be read from the transcript, so the completion check did not run.\n");
        return 0;
    }
    const session = String(raw.session_id || raw.prompt_id || cwd);
    // A new turn starts the language budget over, whichever check ends up deciding this stop.
    if (raw.stop_hook_active !== true && stateValue(`language-round:${session}`)) setStateValue(`language-round:${session}`, "0");
    // THE REPLY IS MEASURED ON EVERY TURN AND REPORTED ON ALMOST NONE, which are two concerns that
    // were tangled into one. The FEEDBACK belongs behind every substantive check - a turn that left
    // work unfinished must hear about the work, not about a table - but the RECORD is the whole
    // justification for demoting the non-blocking style rules, and a scan that only ran on the
    // turns with nothing else to say wrote "no padding" for every turn it never looked at, plus
    // nothing at all for the four paths that exit before reaching the gate. So the scan happens
    // HERE, once, and the `finally` below records it on whichever exit the turn takes; only the
    // stderr message and the exit code stay gated, exactly as they were (see styleGate). Cost is
    // one more regex sweep over one string on a turn that was already going to block.
    //
    // Plan mode is exempt on the same `permission_mode` guard as every other message check, so
    // "when is the reply examined" has ONE answer in this function: a plan is presented for
    // approval before it runs, announcing the work IS the deliverable there, and the preamble
    // pattern bans exactly what a plan is made of. An `off` level means there is no rule to
    // enforce. Neither is scanned, so neither is recorded.
    //
    // The level comes from the SAME config every other gate here reads, and the one renderMemory
    // renders the style block from: this gate must enforce the level that was actually deployed to
    // the agent, never a different one. A global-only read disagreed with the deployed block
    // exactly where it matters - a project that turned the style off still got blocked by it.
    const styleLevel = raw.permission_mode === "plan" ? "off" : String(config.outputStyle || "off");
    // THE MEASUREMENT NEVER DECIDES THE TURN, at either of the two sites it now has. This one sits
    // ahead of every check, so a throw here would take the completion gate down with it and end the
    // turn silently - a fail-open, the one outcome this module refuses. Nothing in a regex sweep
    // over a string is expected to throw, which is precisely why an unexpected one must not be what
    // decides. The other site is the `finally` at the end of this function.
    let styleHits: VerifyGap[] = [];
    try { styleHits = styleLevel === "off" ? [] : styleFindings(message, styleLevel); }
    catch { /* measured nothing; the checks below still run */ }
    const styleBlocking = blockingStyleFindings(styleHits);
    let styleDenied = false;
    try {
        // FIRST, ahead of every check that can end this function: a decision the user took is the
        // one thing here that must be recorded whatever else the turn did. Any of the blocks below
        // returning first would drop it, and the next turn - the same commits, the same ledger, a
        // reply with no gate prose left in it - would block on a bypass already given, which is the
        // re-offering the kernel forbids, moved one turn along.
        //
        // Plan mode is exempt like every other message-derived check here: a plan that PROPOSES
        // skipping the gate is a proposal, and writing a real, persistent record from it would let
        // an unapproved plan stand the enforcement down.
        if (raw.permission_mode !== "plan") recordGateBypass(bypassAnchor, message);
        // Checked BEFORE the completion claim, and without reading git at all: a turn that reports
        // progress AND asks whether to continue passes the claim check (nothing it produced is
        // unfinished) and would end there, leaving the actual problem - the work it stopped short
        // of - unexamined. Planning is exempt, since a plan is meant to be approved before it runs.
        const question = raw.permission_mode === "plan" ? "" : asksToContinue(message);
        // A spent budget skips THIS check only: returning there skipped every check after it too,
        // the reply-language one included.
        if (question && mayBlock(issueKey(session, [{ kind: "stop-short", detail: question }]), session)) {
            hookSink(`${stopShortMessage(question)}\n`);
            return 2;
        }
        const handedBack = raw.permission_mode === "plan" ? "" : handsBackWork(message);
        if (handedBack && mayBlock(issueKey(session, [{ kind: "stop-short", detail: handedBack }]), session)) {
            hookSink(`${handBackMessage(handedBack)}\n`);
            return 2;
        }
        // The reply drifted into English while the user writes another language (reply-language.ts).
        // Only the final message is read: the model may think and call tools in any language. Its
        // own budget channel, keyed by the language, so a rewrite that is still English is told
        // once more and then let through rather than looping.
        const drift = typeof raw.transcript_path === "string" ? replyLanguageMismatch(lastHumanPrompts(raw.transcript_path, 10), message) : null;
        if (drift && languageRound(session, raw.stop_hook_active === true)) {
            hookSink(`${languageMessage(drift)}\n`);
            return 2;
        }
        // A subagent cut at its turn limit (enigma's own `subagent-turns` cap) hands back a partial
        // result and waits for a SendMessage that, measured, often never came: the parent kept
        // reporting it as "still running" and the work sat unfinished until the user asked. Checked
        // with or without a claim - the message rarely mentions it - on its own budget channel, keyed
        // by the set of stalled agents so a new cut is reported even after an older one ran out.
        const stalled = raw.permission_mode === "plan" || typeof raw.transcript_path !== "string" ? [] : stalledSubagents(raw.transcript_path);
        if (stalled.length && mayBlock(`subagents:${session}:${stalled.map((a) => a.id).join(",")}`, session, "subagents")) {
            hookSink(`${stalledMessage(stalled)}\n`);
            return 2;
        }
        // The same failure aimed at the gate, and the most reported one: the turn ends reporting
        // that the quality gate did not run, or offering to run it. No diff is needed for this
        // either - the message says it - and it is checked before the code paths because a turn
        // that hands the gate back is not going to be fixed by a finding about a TODO.
        // The ledger overrules the message: a run that already validated this HEAD makes the report
        // true whatever it says, and the prescribed ending ("checks passed, the PR is ready - let me
        // know if...") carries an offer that reads exactly like the skipped one. Blocking there would
        // order a pipeline that just ran, with no phrasing left that could clear it.
        //
        // The recorded decision overrules it for the same reason the message's own excuse does,
        // and it is read on THIS half too or the exit only works on one of them: after the user's
        // skip is on record, a later turn that honestly reports the gate as still unrun - without
        // restating why, which is exactly the turn the record exists for - would be ordered to
        // drive a pipeline the user declined. `gateBypassed` reads the message first, so a turn
        // that does name its reason costs no git call here.
        const skipped = raw.permission_mode === "plan" ? "" : gateSkipped(message);
        // Every check below records whether it FOUND something, separately from whether the
        // loop-safety budget let it block: a gate standing down because its channel is spent must
        // not promote the cosmetic one into its place. See styleGate.
        let substantive = false;
        if (skipped && gate().expected && !gateValidatedHead(cwd, gate()) && !gateBypassed(bypassAnchor, message) && !trivialWork(cwd, gate())) {
            substantive = true;
            const gap: VerifyGap = { kind: "gate", detail: skipped };
            if (mayBlock(`gate:${issueKey(session, [gap])}`, session, "gate")) {
                hookSink(`${gateMessage(gap)}\n`);
                return 2;
            }
        }
        // An invented identity is checked whether or not the turn claims anything, and BEFORE the
        // code checks, because it is the one finding that gets permanently worse if the turn ends:
        // a commit is one amend away from correct now and a rewrite of shared history later. Its
        // own cost guard is inside it - a repository whose new commits carry no co-author trailer
        // pays for a single git log.
        const invented = raw.permission_mode === "plan" ? [] : unsourcedTrailers(cwd, typeof raw.transcript_path === "string" ? raw.transcript_path : "");
        // ITS OWN BUDGET CHANNEL, for the reason the conventions channel has one: sharing the `total`
        // ceiling let these blocks spend it and stand the completion-claim and stop-short gates - the
        // primary ones - silently down for the rest of the session.
        if (invented.length) {
            substantive = true;
            if (mayBlock(`source:${issueKey(session, invented)}`, session, "source")) {
                hookSink(`${sourceMessage(invented)}\n`);
                return 2;
            }
        }
        // An AI co-author or "Generated with Claude Code" line in an unpushed commit while attribution
        // is off. The PreToolUse guard stops the ones written into a command; this catches what it
        // cannot see (an editor, a message file written by another tool) before the push makes it
        // permanent - GitHub's squash merge collects every co-author of the branch's commits.
        const attributed = raw.permission_mode === "plan" ? [] : attributionGaps(cwd);
        if (attributed.length) {
            substantive = true;
            if (mayBlock(`attribution:${issueKey(session, attributed)}`, session, "attribution")) {
                hookSink(`${attributionMessage(attributed)}\n`);
                return 2;
            }
        }
        // Conventions are checked whether or not the turn claims anything. A claim is what makes an
        // UNFINISHED item a lie, but a rule broken in the produced code is a defect on its own - and
        // this is the only channel that reaches the model with one, since the post-edit hook can print
        // a warning but never feed it back. Checked before the claim path so the concrete, fixable
        // finding is what the model gets first.
        const claims = claimsDone(message);
        const sweeps = config.guardrails !== false;
        // ONE diff for the turn, shared by both checks. Each of them reads the same branch diff plus
        // every untracked file, and running that twice on a claiming turn is the whole cost paid over.
        const scanned = sweeps || claims ? addedLines(cwd) : undefined;
        const conventions = sweeps && scanned ? scanConventions(cwd, scanned) : null;
        if (conventions?.findings.length) {
            // Recorded either way, and that is the point of the ledger: a finding the loop-safety
            // budget stood down on - or one that was only ever advisory - is a rule the agent got away
            // with skipping, which is exactly what was previously invisible. mayBlock has a side
            // effect, so it is called once, and only when there is something blocking to spend it on.
            if (conventions.gaps.length) substantive = true;
            const blocking = conventions.gaps.length > 0 && mayBlock(`conventions:${issueKey(session, conventions.gaps)}`, session, "conventions");
            // Per FINDING, not per turn: an advisory finding that merely rode along in a blocking
            // message was never enforced, and recording it as "blocked" would overstate the one column
            // the ledger exists for - what the agent was actually stopped over.
            recordFindings(conventions.findings.filter((f) => f.severity === "block"), blocking ? "blocked" : "warned", "diff");
            recordFindings(conventions.findings.filter((f) => f.severity === "warn"), "warned", "diff");
            if (blocking) {
                hookSink(`${conventionMessage(conventions.gaps, conventions.notes, conventions.capped)}\n`);
                return 2;
            }
        }
        // Convention checks: semantic rules a small model judged against each changed file in the
        // background while the turn ran (checks-judge.ts). Read here, waiting only for a verdict
        // still in flight; a slow or absent judge lets the stop through. Its own budget channel,
        // like conventions, so a disputed finding cannot spend the completion gate's ceiling.
        if (config.checks !== false && raw.permission_mode !== "plan" && scanned?.lines.length) {
            try {
                const verdict = checksJudge.checksVerdict(cwd);
                const blocking = verdict.findings.filter((f) => f.severity === "block");
                if (blocking.length) {
                    substantive = true;
                    const key = createHash("sha1").update(blocking.map((f) => `${f.file}\0${f.check}\0${f.reason}`).join("\n")).digest("hex").slice(0, 16);
                    if (mayBlock(`checks:${session}:${key}`, session, "checks")) {
                        hookSink(`${checksJudge.findingsMessage(blocking)}\n`);
                        return 2;
                    }
                }
            } catch { /* a checks failure must never deny a stop */ }
        }
        // Reported LAST of all, and in BOTH exit paths, for one reason: it is the only gap about the
        // prose rather than the work. A turn that both padded its reply and left work unfinished must
        // hear about the work; being told to trim a table while a TODO ships is the gate at its most
        // annoying and least useful.
        const styleGate = (): number => {
            // A turn that had a substantive finding hears about THAT, whether or not the budget let
            // the gate block on it: suppressed-by-budget still means there was something more
            // important to say, and promoting a cosmetic finding into that silence is how the third
            // turn carrying the same TODO gets told to trim a table instead. What is suppressed here
            // is the MESSAGE; the scan above already happened and the `finally` still records it.
            if (substantive || !styleBlocking.length) return 0;
            // Its own budget channel, like conventions and gate: a cosmetic block must never spend
            // the ceiling the completion-claim gate depends on. Spent only when there is something
            // blocking to spend it on, since mayBlock has a side effect.
            styleDenied = mayBlock(`style:${issueKey(session, styleBlocking)}`, session, "style");
            if (!styleDenied) return 0;
            hookSink(`${styleMessage(styleBlocking, styleLevel)}\n`);
            return 2;
        };

        if (!claims) return styleGate();

        const { gaps, truncated, capped, noRepo } = collectGaps(cwd, { scanned });
        if (gaps.length) {
            substantive = true;
            if (mayBlock(issueKey(session, gaps), session)) {
                hookSink(`${blockMessage(gaps, { truncated, capped })}\n`);
                return 2;
            }
        } else {
            if (noRepo) hookSink("enigma verify: this directory is not a git repository, so there was no change to check this claim against.\n");
            else if (truncated) hookSink("enigma verify: the change was too large to scan in full, so this claim was only partially checked.\n");
        }

        // The markers are clean, which proves the absence of the defects a regex can see and
        // nothing more. What found the rest, in practice, was the user asking "are you 100% sure?"
        // until the answer stopped changing the code - so that loop runs here instead of in the
        // user's patience. See auditRound for when it asks again and when it lets the stop through.
        //
        // A claim with NO diff is audited too. "Published", "deployed", "the service is stopped" are
        // claims about the world made after the code is committed or without code at all, and they
        // were the false successes most often reported. The fixed point there is HEAD: the same
        // claim over the same commit is audited once.
        if (!gaps.length && auditEnabled(config) && raw.permission_mode !== "plan" && !trivialTurn(scanned, gate().trivialLines)) {
            const work = scanned?.lines.length
                ? scanned.lines.map((l) => `${l.file}\0${l.text}`).join("\n")
                : `head:${gitOut(cwd, ["rev-parse", "HEAD"]).trim()}`;
            const round = auditRound(session, work, raw.stop_hook_active === true);
            if (round) {
                substantive = true;
                hookSink(`${auditMessage(round)}\n`);
                return 2;
            }
        }

        // Checked LAST, because it is the only gap that is not about the code: everything this turn
        // produced can be finished, honest and clean, and still be work nothing reviewed. A claim is
        // what makes it a gap - the gate is about to be reported as complete, and it was not.
        // The reply is read here too, and the excuse is applied to the RESULT rather than to the
        // call, because `gateGap` arms this repository's watch on its first sighting and skipping
        // that would hand every commit made so far a free exemption on the next turn.
        //
        // The ledger's answer is true whatever the message says - the gate never saw this work -
        // but "the user told me to skip it" is an exit the kernel documents and this very block
        // promises. It is unreachable from the ledger, so a turn that named it was blocked anyway,
        // over and over, until the loop-safety budget gave out: the trap this module's own
        // comments warn against, in the one check that most often decides a turn. `gateBypassed`
        // also reads the record `recordGateBypass` writes above, so a decision already taken holds
        // for the work it covers instead of having to be restated in every turn that follows.
        const unvalidated = gateGap(cwd, gate());
        if (unvalidated && !gateBypassed(bypassAnchor, message)) {
            substantive = true;
            if (mayBlock(`gate:${issueKey(session, [unvalidated])}`, session, "gate")) {
                hookSink(`${gateMessage(unvalidated)}\n`);
                return 2;
            }
        }
        return styleGate();
    } finally {
        // ONE exit for the record, so it happens once per turn rather than once per return - and on
        // every path, including the ones that block before the style gate is ever reached. Written
        // under the "reply" stage whether or not the guardrails toggle is on, deliberately: this
        // gate answers to the output-style setting, and keeping no record because a DIFFERENT
        // feature is off would leave the style level unmeasurable. The convention readers exclude
        // these rows (see isConvention), so the guardrails count stays clean either way.
        //
        // RECORDING MAY FAIL, AND WHEN IT FAILS THE TURN'S VERDICT IS UNCHANGED - for every
        // recording this hook does, not only this one. A throw here destroys the return already in
        // flight: the caller is `process.exit(runVerifyHook(payload))`, so an exception means the
        // exit is never reached, Node leaves with 1, and a Stop hook that had decided to block
        // silently does not - the failure this module exists to prevent, pointed backwards. The
        // guarantee is inside `recordFindings` and `recordStyleFindings` rather than wrapped around
        // each use, because wrapping was tried and it held at one of the two call sites: the
        // conventions pair a few lines up sat bare in this same `try`.
        recordStyleFindings(styleHits, styleBlocking, styleDenied, session);
    }
}
