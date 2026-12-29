# npm suspended the publishing account over Helio

**Symptom.** From November 2026 no enigma package could be published to npm: every publish answered E403 and the registry stayed on `enigma-cli` 1.72.2 while releases kept shipping on GitHub. One flagged package stopped all of them, because npm acts on the account and not only on the package.

## Timeline

| Date | What happened |
| --- | --- |
| 2026-11-12 | npm's publish-time scan flagged `@enigmax/helio@0.1.4` as malware and blocked it. The account became read-only. An appeal was sent the same day. |
| 2026-11-21 | First publish answered with E403, and every one since. |
| 2026-11-27 | Helio stops being published to npm; it ships as a GitHub release asset. |
| 2026-11-28 | Vega (reverse engineering) leaves npm too, for the same reason. |
| 2026-12-29 | npm reverses the decision on 0.1.4 as an error. |

The reversal names the package version. It does not say that publishing is restored for the account, and it does not exempt later versions. Checked the same day: the CI token is still rejected with E401.

## Cause

Helio is an offensive-security agent: attack-class references, exploit wordlists, and scripts that start processes. 0.1.4 was the first version to include the vendored security-audit skill, and versions 0.1.0 to 0.1.3 had passed. npm did not say which file matched.

Two properties of npm turn that into a risk for everything else:

- Every new version is scanned again before it becomes available, and a finding can lead to [action against the maintainer's account](https://github.blog/changelog/2026-07-28-npm-publish-time-malware-scanning-and-dual-use-metadata/).
- Security tooling is "dual-use" content. It must declare `contentPolicy` in `package.json` and ship a `DISCLOSURE` file, and it may not be published directly with a token that bypasses 2FA, which is how `publish.yml` publishes. Helio declared nothing.

A second problem made it worse: the release workflow kept retrying the Helio publish on every release, because the version it looked for never reached the registry.

## Fix

Helio and Vega are never published to npm. Four things hold that:

- `"private": true` in `packages/helio/package.json` and `packages/vega/package.json`. npm itself then skips them, whoever runs the publish and from wherever. `npm pack`, which builds the release asset, still works.
- `publish.yml` has no publish step for them, and `releaseOnly` in `packs.ts` makes an install read the GitHub release first.
- A test in `packages/enigma-cli/tests/packs.test.ts` fails when a `releaseOnly` pack is not private or a workflow publishes it.
- `scripts/npm-content-guard.mjs` runs inside `scripts/npm-publish.sh`, the only script that publishes, before anything is uploaded. It refuses a private package, a package outside its list, and any file npm would upload that holds offensive-security or reverse-engineering terms. An error while checking also refuses. CI runs it over every public package on each push, so the content is caught before a release.

Verified with `npm publish --dry-run` on both workspaces: "Skipping workspace, marked as private".

## Rules for the future

- **A package with offensive-security, exploit, malware-analysis or reverse-engineering content does not go to npm.** It ships as a GitHub release asset, with `private: true` and `releaseOnly: true` from its first version.
- That content does not move into `enigma-cli` or any other package that is on npm either: the flag would then land on the package everyone installs.
- Do not remove `private` to "try again" because the appeal was accepted. The gain is small, since enigma already installs both from GitHub, and the cost of a second flag is the whole account.
- If one ever has to be on npm, it needs all of this first: `contentPolicy`, an accurate `DISCLOSURE` that names the scripts it ships, and publishing through trusted publishing (OIDC) or another 2FA-enforced method. The declaration is permanent: later versions cannot drop it. It does not guarantee publication.
- A flagged version is not retried or renamed to get past the scan. Stop publishing and appeal.

## What this does not cover

- Helio 0.1.0 to 0.1.3 are still on npm, and 0.1.4 becomes available once npm finishes processing it. Removing them needs the account owner and cannot be undone.
- The guard matches known terms, so content described in other words passes it. It lowers the risk and does not replace the rules above. It also cannot stop an `npm publish` run by hand on one of the public packages.
- npm can flag any package by mistake. `enigma-cli` does not depend on npm for that reason: installs and updates work from the GitHub release alone.
- Publishing the other packages again needs a working npm token from the account owner.
