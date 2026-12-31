# Diagnosed bugs

Bugs found while running enigma and the agents it drives: how each cause was established and what was changed. One file per bug.

Every entry keeps the measurement the diagnosis rests on, so a later change can be checked against it instead of re-deriving the investigation.

| Bug | Symptom it caused | State |
| --- | --- | --- |
| [The gate daemon rereads its whole history](gate-daemon-rereads-its-history.md) | While a gate run was being driven, the daemon read about 570 MB/s and kept a core busy, so every agent on the machine lagged | Fixed |
| [A prompt hook holds every message](prompt-hook-holds-every-message.md) | Each message to Claude Code waited 2.7 s to 25 s before the model saw it, longest in large repositories | Fixed |
| [Hooks fail while npm replaces enigma](hooks-fail-while-npm-updates.md) | `Cannot find module .../enigma-cli/bin/enigma.mjs` from the hooks of every open session around an `enigma update` | Fixed |
| [Estimated Claude cost used the prices of older models](usage-cost-with-old-model-prices.md) | The Usage view overpriced Opus 5.5/5.6 and Sonnet 5.x and showed no cost for Fable 5.2 | Fixed |
| [Codex on Windows asks for approvals although the bypass is on](codex-windows-sandbox-prompt-undoes-bypass.md) | The first session in a folder ran in the workspace sandbox with approvals, despite full access in `config.toml` | Fixed |
| [A new release breaks every install until its assets are uploaded](release-latest-before-assets.md) | Installs and `enigma update` got a 404 from the moment a release was created, for good when a build failed | Fixed |
| [Every hook fails with `enigma: command not found` on Windows](windows-hooks-enigma-not-found.md) | After installing with `install.ps1`, each Claude Code hook printed exit 127 and no enigma guard ran | Fixed |
| [The Docker block denies commands that run on a remote host](docker-block-denies-remote-commands.md) | `ssh <host> docker ps` and every other Docker command sent to a server over ssh was refused, as if it ran on the workstation | Fixed |
| [`enigma update` downgrades to a lagging npm](update-downgrades-to-lagging-npm.md) | An update run right after a release installed an older version from npm and redeployed old skills and memory | Fixed |
| [The Windows installer hangs while setting up the agents](installer-hangs-setting-up-agents.md) | `irm .../install.ps1 \| iex` sat on "setting up your agents..." forever, or finished hours later | Fixed (cause from code; not reproduced on the reporting devices) |
| [Stopped subagents keep holding their slots](subagent-slots-held-after-stop.md) | Under `subagent-limit`, a session that had stopped its subagents was refused new ones as if they still ran | Fixed |
| [The 120k subagent window made subagents compact every few calls](subagent-compaction-storm.md) | Hundreds of subagent compactions a day on a large project; the weekly limit went in an afternoon | Fixed (default back to auto) |
| [Gate agents were refused by a closed session proxy](gate-agents-refused-by-dead-session-proxy.md) | Every gate run failed at review with `claude exited: exit status 1:` and no reason, after about ten minutes | Fixed (a running daemon needs a restart) |
| [A headless Chrome captures the user's real mouse](headless-chrome-captures-the-real-mouse.md) | The cursor jumped and stayed inside an invisible rectangle while an agent tested a game in a hidden browser | Fixed on Windows, in sessions started by enigma |
| [npm suspended the publishing account over Helio](npm-account-suspended-over-helio.md) | One package flagged as malware stopped every npm publish for weeks | Helio and Vega can no longer be published to npm; the npm token is still rejected |

## Writing one of these

Keep the measurement and the reproduction. State what was ruled out as well as what was found, and say plainly what a fix does not cover. No private host names, domains, account names or paths: use placeholders.
