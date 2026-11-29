/**
 * Precision matrix for lang-american-spelling: the British forms it must catch (in prose,
 * comments, identifiers and strings) with the American replacement it suggests, and the American
 * words that share a British stem and must stay quiet. This file quotes British spelling on
 * purpose: enigma:allow-british.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { test, expect, afterAll } from "bun:test";

const HOME = mkdtempSync(join(tmpdir(), "enigma-gr-spelling-"));
process.env.USERPROFILE = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_GUARDRAILS_CONFIG = join(HOME, "guardrails.json");

const { BUILTIN_RULES, checkFile } = await import("../src/guardrails");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const RULE = BUILTIN_RULES.find((r) => r.id === "lang-american-spelling")!;

function spelling(file: string, code: string): { line: number; message: string; }[] {
    return checkFile(file, code, null, "diff", [RULE]).map((f) => ({ line: f.line!, message: f.message }));
}

const CAUGHT: { code: string; suggests: string; }[] = [
    { code: "// Pick a colour for the badge.", suggests: "colour -> color" },
    { code: "const Colours = [];", suggests: "Colours -> Colors" },
    { code: "function getBehaviour() {}", suggests: "Behaviour -> Behavior" },
    { code: "export const normaliseEmail = (v) => v;", suggests: "normalise -> normalize" },
    { code: "The organisation owns it.", suggests: "organisation -> organization" },
    { code: "# Initialises the store", suggests: "Initialises -> Initializes" },
    { code: "<div class=\"centred\">", suggests: "centred -> centered" },
    { code: "See the licence file.", suggests: "licence -> license" },
    { code: "Data modelling notes", suggests: "modelling -> modeling" },
    { code: "Use your judgement here.", suggests: "judgement -> judgment" },
    { code: "Keep it whilst loading.", suggests: "whilst -> while" },
    { code: "The analysed rows", suggests: "analysed -> analyzed" },
    { code: "MY_FAVOURITE = 1", suggests: "FAVOURITE -> FAVORITE" },
    { code: "the build artefacts", suggests: "artefacts -> artifacts" },
    { code: "a training programme", suggests: "programme -> program" },
];

for (const { code, suggests } of CAUGHT) {
    test(`catches: ${code}`, () => {
        const found = spelling("src/a.ts", `${code}\n`);
        expect(found).toHaveLength(1);
        expect(found[0]!.message).toContain(suggests);
    });
}

const QUIET: string[] = [
    "Optimistic updates roll back on failure.",
    "An organism and its organs.",
    "Two analyses of the same data.",
    "<div aria-labelledby=\"title\">",
    "The programmer programmed a program.",
    "Use the color picker and the center column.",
    "The run was cancelled by the user.",
    "Realistic estimates; a specialist reviewed it.",
    "A behavior that favors honor.",
    "Read https://example.com/my-favourite-colour-guide for the details.",
    "const colour = api.colour; // enigma: third-party field name",
    "const analyzer: AnalyserNode = ctx.createAnalyser();",
];

for (const code of QUIET) {
    test(`stays quiet: ${code}`, () => expect(spelling("src/a.ts", `${code}\n`)).toEqual([]));
}

test("reports every British word on one line", () => {
    const found = spelling("README.md", "The colour of the centre.\n");
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("colour -> color, centre -> center");
});

test("a file marked enigma:allow-british is skipped", () => {
    expect(spelling("src/a.ts", "// enigma:allow-british\nconst colour = 1;\n")).toEqual([]);
});

test("a British English locale file is out of scope", () => {
    expect(spelling("locales/en-GB.json", "{\"color\": \"colour\"}\n")).toEqual([]);
    expect(spelling("src/i18n/en_GB/common.json", "{\"color\": \"colour\"}\n")).toEqual([]);
});

test("a translation into another language is out of scope, an English one is not", () => {
    expect(spelling("src/renderer/i18n/ribbon/fr.ts", "export const use = \"Utiliser\";\n")).toEqual([]);
    expect(spelling("locales/pt-BR/app.json", "{\"org\": \"organisation\"}\n")).toEqual([]);
    expect(spelling("locales/en.json", "{\"org\": \"organisation\"}\n")).toHaveLength(1);
    expect(spelling("src/i18n/en-US/app.json", "{\"org\": \"organisation\"}\n")).toHaveLength(1);
});

test("suggests the American past tense of catalogue", () => {
    expect(spelling("src/a.ts", "// catalogued items\n")[0]!.message).toContain("catalogued -> cataloged");
});

test("runs only at the diff stage, never on a whole legacy file", () => {
    expect(checkFile("src/a.ts", "const colour = 1;\n", null, "edit", [RULE])).toEqual([]);
});
