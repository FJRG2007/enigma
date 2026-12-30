import { defineConfig } from "tsup";
import { copyFileSync } from "node:fs";

// The CLI app itself is shipped as a Bun-compiled binary (see scripts/
// build-binaries.ts), not as a Node bundle. tsup builds the parts that have to run
// under a Node that is not the binary.
//
// The standalone engines enigma copies into a repo's .githooks and runs under that
// repo's Node (these MUST stay Node-builtins-only; the one exception is a builtins-only,
// side-effect-free leaf such as src/private-terms.ts, which splitting:false inlines):
//   src/guard.ts      -> dist/guard.js       (commit secret/junk guard)
//   src/guardrails.ts -> dist/guardrails.js  (convention-rule commit/CI backstop)
//   src/trim.ts       -> dist/trim.js        (end-of-file blank-line trimmer)
// Each ships as a real file in the main package; the binary reads guard.js via
// ENIGMA_GUARD_PATH, guardrails.js via ENIGMA_GUARDRAILS_PATH and trim.js via
// ENIGMA_TRIM_PATH. splitting:false keeps each output a single self-contained file.
//
// And the two session hooks, for the same reason and with the same saving:
//   src/post-edit-hook.ts  -> dist/post-edit.js
//   src/codegraph-hook.ts  -> dist/codegraph-hook.js
// which the npm launcher imports instead of spawning the binary, so a hook costs one
// Node start rather than a Node start plus a Bun start (see post-edit-hook.ts for the
// numbers). The code graph's own hooks are the ones that hurt most: `UserPromptSubmit`
// fires before EVERY message and blocks it, so its cost is input lag the user waits out
// on every turn - measured on this machine at ~21 s a prompt, against a 25 s host budget
// it kept losing to. Unlike the three above these are free to import across the source
// tree - they are bundled whole - and post-edit is the one entry that also runs the
// managed linter, which only a Node resolver can reach.
//
// And the status bar's janitor, which the renderer spawns DETACHED at most once an hour:
//   src/leftovers.ts -> dist/leftovers.js
// Not the binary and not a branch of a hook - leftovers.ts records what it sweeps
// and why neither the renderer nor the post-edit hook can be the one to do it.
export default defineConfig({
    entry: {
        guard: "src/guard.ts",
        guardrails: "src/guardrails.ts",
        trim: "src/trim.ts",
        "post-edit": "src/post-edit-hook.ts",
        "codegraph-hook": "src/codegraph-hook.ts",
        // The CI notifier's hook and poller, answered by the launcher for the same reason.
        "ci-watch": "src/ci-watch.ts",
        // The convention-checks runner, spawned detached after an edit: answered by the launcher
        // under Node so a background judge never pays a Bun start too.
        "checks-run": "src/checks-judge.ts",
        leftovers: "src/leftovers.ts",
        // The browser guard, answered by the launcher: Kimi, Codex and OpenCode run it before every shell command.
        "browser-guard": "src/browser-guard.ts",
        // `enigma testers`, answered by the launcher: Playwright needs Node, not the binary's Bun.
        testers: "src/testers/main.ts",
    },
    format: ["esm"],
    target: "node18",
    platform: "node",
    outDir: "dist",
    splitting: false,
    clean: true,
    dts: false,
    sourcemap: false,
    shims: false,
    // The compiled web tests carry the accessibility measures as source text, types included.
    onSuccess: async () => { copyFileSync("src/testers/web/a11y.ts", "dist/testers-a11y.ts"); },
    banner: { js: "#!/usr/bin/env node" },
});
