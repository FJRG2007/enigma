/**
 * How this process starts itself again: the browser server of a persona is the same program with
 * the hidden `serve` command. Bundled, that is `node dist/testers.js`; from source, the entry file
 * with the loader flags this process was started with.
 */

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/** The arguments after `process.execPath` that run this program with `args`. */
export function selfCommand(...args: string[]): string[] {
    const here = fileURLToPath(import.meta.url);
    // Bundled, this module IS the entry; from source it sits next to it.
    const entry = here.endsWith(".ts") ? join(dirname(here), "main.ts") : here;
    return [...process.execArgv, entry, ...args];
}
