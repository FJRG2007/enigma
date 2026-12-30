# Testers (`enigma testers`, `/testers`)

Persona testers for websites and phone apps. A coding agent plays a persona with one command per
action; each saved path is a trace (`ecr.trace/0`) that replays with no model. Adapted from two MIT
projects (notice: `packages/enigma-cli/assets/testers/NOTICE.md`).

## Where things are

- `assets/commands/testers.md` - the coordinator (`/testers`). `assets/testers/{web,app}.md` - the
  brief of one tester, printed by `enigma testers brief` with `improve.md` or `reproduce.md` added.
  A brief is printed rather than installed as an agent type, so every agent can hand it over.
- `src/testers/main.ts` - entry. `web/` is the port (2-space, listed in `lint-changed.mjs`
  `IGNORE_PREFIXES`), `app/` is ours.
- `ci.ts` - the workflow a user's repository gets. `.github/workflows/testers.yml` - ours.

## Decisions that must not regress

- **Node, not the binary.** Playwright does not launch browsers from the compiled Bun binary, so
  `bin/enigma.mjs` answers `testers` itself from `dist/testers.js`; `launch.ts` covers the other ways in.
- **`dist/testers-a11y.ts` ships next to the bundle.** A compiled test carries the source text of the
  accessibility measures it uses, types included, and the bundle no longer has them.
- **Playwright is installed on demand in `~/.enigma/testers`**, never a dependency of enigma nor of the
  project under test. A replay copies the tests there and runs them.
- **One browser server per persona**, the same program started again with the hidden `serve`. It closes
  after 30 idle minutes, so a tester that dies leaves nothing behind. App sessions are a state file.
- **A secret is known by its name only.** Its value is replaced in lists, logs, traces and replay
  notes, covered in screenshots, and the failure evidence of a path that types one is deleted.
- **A check is refused when it is false, a bug when it is true.** That is what makes a trace worth
  replaying. A known bug does not fail a replay; one that is gone is said, and becomes a held check.
- **App data**: a start clears it. On a physical phone that needs `--force`. On a simulator the only
  folder ever emptied is the app's data container of that very simulator.
- **App ids and links reach `adb shell`, which joins its arguments into one line**: ids match
  `APP_ID`, links `isLink`, typed text goes through `shellQuote`.
- **The map robot never taps** a control whose name deletes, pays, sends or signs out (`DANGER`).
- **A fixture is applied between two launches**, because clearing the app forgets its permissions; the
  replay takes the same route through `ReplayOptions.launch`.

## Checking a change

- `bun test tests/testers/app.test.ts` and `web.test.ts` - no browser, no phone (`fake-phone.ts`).
- `node tests/testers/web-check.mjs` - three real engines, after a build and `enigma testers setup`.
- `device-check.mjs` needs a phone: `testers.yml` runs it on an Android emulator and an iOS simulator
  with the apps of `tests/testers/fixture-app/`. Nothing here replaces that run for `android.ts`/`ios.ts`.
- AXe is pinned to 2.2.0 in both workflows: upstream found that 2.3.0 refuses taps on GitHub runners.

## Not carried over

Cost accounting (enigma has its usage engine), the adapters for other agent CLIs and the fleet of
agents on GitHub runners, screen recording, the map viewer page, and the model-driven repair of a
trace: a failed replay says what is on the screen, and the agent proposes the new target.
