/**
 * `enigma testers` reached through the compiled binary or from source, where the npm launcher did
 * not answer it: hands it to Node, which Playwright needs.
 */

import { join } from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ASSETS_DIR } from "../assets-dir";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

export function launchTesters(argv: string[]): number {
    const bundle = join(ASSETS_DIR, "..", "dist", "testers.js");
    const source = join(ASSETS_DIR, "..", "src", "testers", "main.ts");
    // A checkout runs its own code, never a bundle left from an earlier build.
    const args = existsSync(source) ? ["--import", pathToFileURL(createRequire(source).resolve("tsx")).href, source] : [bundle];
    const done = spawnSync("node", [...args, ...argv], { stdio: "inherit", windowsHide: !process.stdout.isTTY });
    if (!done.error) return done.status ?? 1;
    console.error("enigma testers needs Node 20 or later on the PATH: https://nodejs.org");
    return 1;
}
