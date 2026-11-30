# Diagnosed bugs

Bugs found while running enigma and the agents it drives: how each cause was established and what was changed. One file per bug.

Every entry keeps the measurement the diagnosis rests on, so a later change can be checked against it instead of re-deriving the investigation.

| Bug | Symptom it caused | State |
| --- | --- | --- |
| [The Docker block denies commands that run on a remote host](docker-block-denies-remote-commands.md) | `ssh <host> docker ps` and every other Docker command sent to a server over ssh was refused, as if it ran on the workstation | Fixed |
| [`enigma update` downgrades to a lagging npm](update-downgrades-to-lagging-npm.md) | An update run right after a release installed an older version from npm and redeployed old skills and memory | Fixed |

## Writing one of these

Keep the measurement and the reproduction. State what was ruled out as well as what was found, and say plainly what a fix does not cover. No private host names, domains, account names or paths: use placeholders.
