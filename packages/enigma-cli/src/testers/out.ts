/** The run folder (`enigma-testers/` in the project) and what git must never take from it. */

import { join } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

/**
 * Screenshots, run logs, browser state and typed values stay out of git; traces, tests, fixtures,
 * accounts.json (names only) and personas.json are meant to be committed.
 */
const IGNORED = `# Written by enigma testers. Screenshots, logs, sign-ins and typed values stay out of git;
# traces/, tests/, flows/ and fixtures/ are meant to be committed.
runs/
run/
replay/
report/
signin/
*.params.json
`;

/** Create the run folder with its .gitignore. An existing .gitignore is the user's and is kept. */
export function ensureOut(dir: string): void {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".gitignore");
    if (!existsSync(file)) writeFileSync(file, IGNORED);
}
