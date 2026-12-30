/**
 * `enigma testers brief`: the instructions for the agent that plays one persona. Printed by the
 * command rather than installed as an agent type, so that any coding agent can hand it over.
 */

import { join } from "node:path";
import { appPersonas } from "./app/cli";
import { ASSETS_DIR } from "../assets-dir";
import { die, parse, personas } from "./web/cli";
import { existsSync, readFileSync } from "node:fs";

export function printBrief(argv: string[]): void {
    const { words, flags } = parse(argv);
    const text = (name: string): string | undefined => typeof flags[name] === "string" ? flags[name].replace(/\s+/g, " ").trim() : undefined;
    const site = text("site"), app = text("app"), mode = text("mode"), bug = text("bug");
    if (!words[0] || !site === !app) die("enigma testers brief <persona> --site <url> | --app <app.apk | App.app | app id> [--ask \"...\"] [--mode improve|reproduce]");
    if (site && !/^https?:\/\/\S+$/.test(site)) die("--site takes an http(s) address");
    if (mode && mode !== "improve" && mode !== "reproduce") die("--mode is improve or reproduce");
    if (mode === "reproduce" && (!bug || !existsSync(bug))) die("--mode reproduce needs --bug <file with the bug report>");
    const persona = (site ? personas() : appPersonas()).find((p) => p.id === words[0]);
    if (!persona) die(`No ${site ? "web" : "app"} persona "${words[0]}": "enigma testers ${site ? "" : "app "}personas" lists them`);
    const read = (name: string): string => readFileSync(join(ASSETS_DIR, "testers", `${name}.md`), "utf8").replaceAll("\r\n", "\n");
    const device = typeof persona.device === "string" ? persona.device : persona.device.model ?? "a phone";
    const values: Record<string, string> = {
        ID: persona.id,
        PERSONA: persona.id,
        TARGET: site ?? app!,
        ASK: text("ask") ?? "the main path, as your persona would take it",
        PROFILE: `${persona.profile}\nGoal: ${persona.goal}\nDevice: ${device}${persona.locale ? `, language ${persona.locale}` : ""}`,
        BUG: `\`${bug}\``
    };
    // One pass over the template: a value is never read as a placeholder itself.
    const template = read(site ? "web" : "app").replace("{{MODE}}", () => mode ? read(mode) : "");
    console.log(template.replace(/\{\{([A-Z]+)\}\}/g, (whole, name: string) => values[name] ?? whole).trimEnd());
}
