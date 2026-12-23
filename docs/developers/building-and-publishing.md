# Building and publishing

How `enigma-cli` is built and released to npm.

## Building

```bash
npm run build
```

This runs tsup (`packages/enigma-cli/tsup.config.ts`) and produces two ESM
bundles in `packages/enigma-cli/dist/`:

- `dist/enigma.js` - the CLI (the package `bin`). `@clack/prompts` stays external
  (it is a runtime dependency).
- `dist/guard.js` - the self-contained commit guard, bundled with no shared
  chunks (`splitting: false`) so it can be copied into any repo and run with only
  Node builtins.

Both get a `#!/usr/bin/env node` shebang banner and target `node18`. `clean:
true` wipes `dist/` first, so the output is always fresh.

`dist/` is gitignored. It is produced at publish time and shipped in the npm
tarball; it is never committed.

## What gets published

From `packages/enigma-cli/package.json`:

- `name`: `enigma-cli`, `bin`: `{ "enigma": "dist/enigma.js" }`.
- `files`: `["dist", "assets", "README.md", "LICENSE"]` - only these go in the
  tarball. Source (`src/`) and configs are not published.
- `prepublishOnly`: `npm run verify && npm run build` - npm runs this
  automatically before packing, so a publish cannot ship type errors, unsealed
  skills, or a stale `dist`.

Because `assets/` is shipped, the published package carries the skills and memory
files; the installed CLI copies them out of its own package directory.

## Versioning and the re-seal requirement

The version that matters for a release is
`packages/enigma-cli/package.json` `version`.

Each skill's `skill.json` records a `cliVersion`, stamped by `seal`. The
integrity gate (`check`) fails if any skill's `cliVersion` does not equal the
current package version. Therefore:

> Bumping the `enigma-cli` version REQUIRES a re-seal, or `check` / `verify` /
> `prepublishOnly` / CI will fail.

The bump sequence:

1. Edit `version` in `packages/enigma-cli/package.json`.
2. `npm run seal` - restamps every skill's `cliVersion` (and any changed `sha`).
3. `npm run verify` - typecheck + check + guard, all green.
4. Commit the version bump and the re-sealed `skill.json` files together.

Bump the skill's own `version` (separate from `cliVersion`) only when its content
actually changes.

### Pitfall: keep the bump and the re-seal in one merge

The bump and the re-seal must reach `main` together. The version bump alone makes
every skill's `cliVersion` stale, so any commit that carries the bump but not the
re-seal fails `check` / `verify`.

This bit us once: the bump and the re-seal lived in two separate commits, and the
PR was squash-merged after the bump but before the re-seal commit was pushed.
`main` landed with `package.json` at the new version but `skill.json` still on the
old `cliVersion`. The result:

- CI on `main` went red (`verify` failed on the stale seal).
- The tagged release's `publish.yml` run failed at the `verify` step, so the
  version never reached npm even though the git tag existed.

To avoid it:

- Put the bump and the re-sealed `skill.json` files in the SAME commit (or at
  least the same PR), and confirm the PR's CI is green before merging.
- If you squash-merge, make sure the re-seal commit is already part of the PR -
  do not push it after starting the merge.

Recovery if `main` ships stale: branch from `main`, run `npm run seal`, verify,
and merge a reseal-only fix; then re-publish. Because the failed release never
pushed anything to npm, that version number is still free - re-run `publish.yml`
via `workflow_dispatch` (or recreate the release) once `main` is green.

## Release flow (recommended)

The publish workflow checks that the git tag matches the package version, so the
clean path is a tagged GitHub Release:

1. Bump + re-seal + verify (above), on a topic branch.
2. Open a PR; CI (`ci.yml`) runs `verify` and `build`.
3. Merge to `main`.
4. Create a GitHub Release tagged `vX.Y.Z` where `X.Y.Z` exactly matches the
   `enigma-cli` version.
5. `publish.yml` fires on the published release: it re-verifies, builds, checks
   `tag == version`, uploads the GitHub Release assets (job `release`), then, if
   `NPM_TOKEN` authenticates, skips if that version is already on npm and runs
   `npm publish --workspace enigma-cli --provenance --access public` (job `npm`).

### Two channels: the GitHub Release does not depend on npm

The `release` job needs only `GITHUB_TOKEN`. It uploads to `v<version>`:

- the four platform binaries (`enigma-<os>-<arch>[.exe]`);
- `npm pack` tarballs of `enigma-cli` (with `bin/checksums.json` inside; the job
  fails if it is missing) and of `@enigmax/dashboard`, `helio`, `orion`, `vega`
  and `linter` at their workspace versions (`enigma-cli-1.2.3.tgz`,
  `enigmax-dashboard-0.1.9.tgz`, ...);
- `SHA256SUMS` over every one of those assets.

That is everything the standalone installer (`scripts/install.sh`,
`scripts/install.ps1`), `enigma update` on a standalone install, and the
npm-free fallback for the on-demand `@enigmax/*` packages download. The `npm` job
runs after it and only when `npm-auth` reports a working token; a dead token or a
suspended account is a warning and a skipped job, never a missing release.

Requires the repo secret `NPM_TOKEN` (an npm automation token with publish
rights) for the npm channel only. Provenance needs `id-token: write`, granted to
the `npm` job alone; only `hold` and `release` get `contents: write`.

A release stays a prerelease until its assets are uploaded: `hold` demotes one
created without `--prerelease`, and `release` promotes it to "latest" at the end.
Installers download from "latest", so an empty release there breaks every install
(`docs/bugs/release-latest-before-assets.md`).

The dashboard's own fast workflow (`publish-dashboard.yml`) still publishes UI-only
bumps to npm alone; those reach the GitHub channel with the next CLI release.

### Other publish triggers

`publish.yml` also runs on:

- `workflow_dispatch` - manual run from the Actions tab (no tag check).
- a push to `main` whose head commit message contains the publish marker
  (`publish` followed by a colon) - convenient for a quick release without
  cutting a GitHub Release by hand. It still skips cleanly if the version is
  already on npm, so remember to bump first.

A plain push to `main` without that marker does not publish; it only runs CI.

On these two paths nothing has created the release the binaries are uploaded to,
so the upload step creates it (tagged `v<version>`, from the pushed commit)
before uploading. That is not cosmetic: the installed CLI downloads its binary
from that release, so a version on npm without one cannot run. It also means the
git tag is cut for you, keeping npm and git in sync.

> Beware when writing commit messages: the trigger matches the marker anywhere in
> the head commit message, body included. Mentioning it while describing the
> release process is enough to fire a publish run.

### When the publish job fails with `E404 ... is not in this registry`

That message is npm's answer to an **unauthorized** publish, not to a missing
package. npm returns 404 rather than 403 so that a token cannot be used to probe
which private packages exist, which means the error names the wrong problem: the
package is on the registry, the credential is what was refused.

Every publish workflow proves the credential first (the `npm-auth` job in
`publish.yml`; an equivalent step in the dashboard, linter and components
workflows) and spells out the cause. In `publish.yml` a dead token no longer
stops anything: the binaries build and the GitHub Release ships, and only the
`npm` job is skipped, with a warning on the run.

The fix is always the same, and it is not in this repository:

1. npmjs.com -> Access Tokens -> Generate New Token -> **Automation** (publish
   rights; classic automation tokens expire, which is the usual cause).
2. Repo Settings -> Secrets and variables -> Actions -> update `NPM_TOKEN`.
3. Re-run the failed workflow (Actions -> the run -> Re-run jobs), or dispatch
   `Publish enigma-cli` and `Publish dashboard` manually. No code change and no
   version bump is needed: each workflow skips a version already on npm.

A release tagged and uploaded while npm publishing was broken is a real
release: standalone installs (`curl ... | sh`, `irm ... | iex`) pick it up. Once
the token is fixed, re-running the workflow publishes the same version to npm.

## Publishing manually (without CI)

If you ever publish from your machine:

```bash
# from the repo root, after a clean `git status`
npm publish --workspace enigma-cli --provenance --access public
```

`prepublishOnly` runs `verify && build` first, so this is as safe as the CI path
for integrity. You still need to be logged in to npm (`npm whoami`) with publish
rights, and you should bump + re-seal + tag beforehand to keep npm and git in
sync. Prefer the CI release flow; manual publish is a fallback.

## CI summary

- `.github/workflows/ci.yml` - on push to `main` and on every PR: `npm ci`,
  `npm run verify`, `npm test` (one step, which runs every `tests/*.test.ts` in a
  process of its own - see `packages/enigma-cli/scripts/test.ts` for why that is
  a contract and not a preference; a new test file is covered the day it lands),
  `npm run build`,
  then `npm run check:hooks` (rebuilds every committed hook copy - guard,
  guardrails, trim - and fails if any has drifted from source). A second
  `linter` job gates `@enigmax/linter` and runs the Ciphera-style lint over
  the diff's changed lines. This is the merge gate.
- `.github/workflows/publish.yml` - on release / dispatch / `publish:` push:
  binaries per OS, then `release` (verify, build, tag-vs-version check, pack,
  SHA256SUMS, upload to the GitHub Release), then `npm` when the token works
  (skip-if-already-published, `npm publish`).

### When a publish fails with `E409 Cannot publish over previously staged version`

npm can accept a publish and still answer the client with that conflict: the tarball and its
provenance land, then a repeated PUT of the same version is refused. Every publish step goes
through `scripts/npm-publish.sh`, which checks the registry after an E409 and passes the step when
that exact version is live, so one false failure no longer skips the packages published after it.
Any other error, or a version that never appears, still fails the step.
