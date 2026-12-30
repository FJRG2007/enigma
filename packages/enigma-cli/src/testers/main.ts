/**
 * `enigma testers`, answered under Node: Playwright does not run inside the compiled binary. Both
 * the npm launcher (which imports `runTesters`) and a persona's browser server (which is this file
 * started again) come in here.
 */

import { TESTERS_HELP } from "./help";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export async function runTesters(argv: string[]): Promise<void> {
    const [command, ...rest] = argv;
    if (!command || command === "help" || argv.includes("--help") || argv.includes("-h")) return void console.log(TESTERS_HELP);
    const [major] = process.versions.node.split(".").map(Number);
    if (major! < 20) {
        console.error(`enigma testers needs Node 20 or later; this is ${process.versions.node}`);
        process.exit(1);
    }
    if (command === "app") return (await import("./app/cli")).runApp(rest);
    if (command === "brief") return (await import("./brief")).printBrief(rest);
    if (command === "ci") return (await import("./ci")).writeWorkflow(rest);
    return (await import("./web/cli")).runWeb(argv);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) await runTesters(process.argv.slice(2));
