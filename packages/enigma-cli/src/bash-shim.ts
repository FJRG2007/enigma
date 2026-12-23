/**
 * The extensionless `enigma` launcher that Git Bash needs on a Windows standalone install.
 *
 * Claude Code on Windows runs hook commands through Git Bash, which does not resolve `enigma` to
 * `enigma.cmd`. scripts/install.ps1 used to write only the .cmd, so every hook failed with
 * "enigma: command not found" (127) and the guards behind them never ran
 * (docs/bugs/windows-hooks-enigma-not-found.md). The installer now writes both files; this module
 * adds the missing one to installs made before that.
 */

import { delimiter, dirname, join } from "node:path";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";

/** The launcher for a standalone root. Kept identical to the one scripts/install.ps1 writes. */
export function bashShim(root: string): string {
    const quoted = root.replace(/\\/g, "/").replace(/'/g, "'\\''");
    return [
        "#!/bin/sh",
        "# enigma command for Git Bash on a standalone install (enigma.cmd serves cmd and PowerShell).",
        `root='${quoted}'`,
        'ver="$(cat "$root/current" 2>/dev/null)" || { echo "enigma: no install found at $root - re-run the installer" >&2; exit 1; }',
        'pkg="$root/$ver"',
        'if [ -z "${ENIGMA_NO_NODE:-}" ] && command -v node >/dev/null 2>&1; then',
        '  exec node "$pkg/bin/enigma.mjs" "$@"',
        "fi",
        'ENIGMA_ASSETS_DIR="$pkg/assets"',
        'ENIGMA_GUARD_PATH="$pkg/dist/guard.js"',
        'ENIGMA_GUARDRAILS_PATH="$pkg/dist/guardrails.js"',
        'ENIGMA_TRIM_PATH="$pkg/dist/trim.js"',
        'ENIGMA_VERSION="$ver"',
        "export ENIGMA_ASSETS_DIR ENIGMA_GUARD_PATH ENIGMA_GUARDRAILS_PATH ENIGMA_TRIM_PATH ENIGMA_VERSION",
        'exec "$pkg/bin/enigma-bin.exe" "$@"',
        "",
    ].join("\n");
}

/**
 * Write the missing bash launcher beside every `enigma.cmd` that belongs to `root`: the default
 * command folder, plus any folder on PATH (ENIGMA_BIN_DIR moves it). An existing `enigma` is never
 * touched, and neither is a .cmd of another install. Best-effort; returns the files written.
 */
export function repairBashShim(root: string | null, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
    if (!root || platform !== "win32") return [];
    const written: string[] = [];
    const folders = new Set([join(dirname(root), "bin"), ...(env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)]);
    for (const folder of folders) {
        const target = join(folder, "enigma");
        try {
            const cmd = join(folder, "enigma.cmd");
            if (existsSync(target) || !existsSync(cmd)) continue;
            const owner = readFileSync(cmd, "utf8").match(/^set "ENIGMA_ROOT=(.+)"\r?$/m)?.[1];
            // Compared as folders, not text: Windows spells one path several ways (case, 8.3 names).
            if (!owner || realpathSync.native(owner) !== realpathSync.native(root)) continue;
            // `wx`: a launcher another process wrote in the meantime wins.
            writeFileSync(target, bashShim(root), { flag: "wx" });
            written.push(target);
        } catch { /* a read-only folder keeps what it has */ }
    }
    return written;
}
