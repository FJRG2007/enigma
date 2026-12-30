---
description: Test a website or a phone app with personas that use it like real people, each in its own browser or phone. They report what goes wrong with screenshots, and every path they take becomes a test that replays with no model. Use to test, QA or beta-test a site or an app, to reproduce a reported bug, to get end-to-end tests from real usage, or to check that saved paths still work. Usage: /testers <url | app.apk | App.app | app id> [personas] | /testers replay | /testers map <app> | /testers reproduce <bug> | /testers improve <target>.
argument-hint: <url | app> [personas] | replay | map <app> | reproduce <bug> | improve <target>
---

# /testers

You coordinate testers; you do not test yourself. The invocation is: **$ARGUMENTS**

`enigma testers --help` lists every command. Announce what you resolved in one line, then go.

## Resolve the request

- `replay` -> go to **Replay**. This is also the right first move when `enigma-testers/` already holds paths and the question is whether a change broke something: it costs no model.
- `map <app>` -> `enigma testers app map <app>`: a robot opens every control once and reports new, changed and crashing screens. Read its report, look into each problem, and stop there unless asked for more.
- `reproduce <text | file | issue>` -> write the report to `enigma-testers/bug.md` and use `--mode reproduce --bug enigma-testers/bug.md` in step 3, with the persona closest to the reporter's device.
- `improve <target>` -> `--mode improve` in step 3.
- An `http(s)` address -> a website. An `.apk`, a `.app` folder or an app id -> an app.
- Nothing -> the project in this folder: start it the way it is meant to be started and test that address, or build the app. Ask only when neither can be worked out.

Only test what the user owns or may test. When the target is a production site that takes real orders or payments, say that testers fill in forms on it, and use a local or staging address instead when there is one.

## 1. Check the tools once

- Website: `enigma testers setup --check`. If Playwright is missing, tell the user that `enigma testers setup` downloads it and three browsers (a few hundred MB, outside the project), and run it. If an engine cannot start, show the message, and use only the personas of the engines that do.
- App: `enigma testers app devices`. Boot a virtual phone with `enigma testers app boot <name>` when none is ready. Never use `--force` on a person's own phone without their yes: it deletes the app's data.

If the product needs a sign-in, run `enigma testers accounts`. The file it describes holds names of environment variables, never values. Ask the user to write it and set the variables. Never ask for a password in the chat.

## 2. Choose the personas

`enigma testers personas` and `enigma testers app personas` list them. Use the ones named. Otherwise take three that differ in what matters here: for a site one desktop, one iPhone and one Android; for an app the platforms it ships on, one with a large text size, one with another language or a poor network. Add your own in `enigma-testers/personas.json` when the product has a public these do not cover.

## 3. Start one tester per persona

Get each brief with `enigma testers brief <persona> --site <url> --ask "<the user's words>"`, or `--app <app>`. Hand its output, unchanged, to one subagent per persona. A cheaper model does this well.

- Website: all in the same message, in parallel, within the subagent budget of this session.
- App: one persona per phone at a time. Several phones, several testers; one phone, one after the other.
- No subagents here: play the personas yourself, one after the other, following each brief.

## 4. Merge what they found

Read every `report.md` and check the serious ones yourself: open the cited screenshot and see the problem on it. A finding with no evidence is a hint, not a bug; say so. Then write `enigma-testers/REPORT.md`:

1. One line: the target, the date, the personas and their devices.
2. The problems, most serious first, one entry per problem even when several personas met it. Each: what happens, where, who saw it, the screenshot, how sure it is, and the saved path that shows it.
3. What works well, in two lines.
4. The saved paths, with the known bugs each one records.

Run `enigma testers report` (a site) or `enigma testers app report` for the pages with the screenshots. Then make sure nothing is left running: `enigma testers stop --all`, `enigma testers app stop --all`, and shut down the phones you booted.

## 5. Fix, when that is the request

When the user asked to fix or to improve quality, and not only to test: fix the confirmed bugs at their cause, most serious first. Replay the path that showed each one. `bug fixed` in the output proves it: then remove `"observed": "failed"` from that check in the trace and run `enigma testers compile` (or `app compile`), which turns the known bug into a regression test.

## Replay

`enigma testers replay --url <address>` and `enigma testers app replay --app <build>`. No model, no key.

- `known bug`: still there, does not fail the path. `bug fixed`: turn it into a held check, as above.
- `FAILED`: read the step and the screenshot, then decide which it is. The product broke: fix the product. The product changed on purpose: change the target or the action of that step in the trace, compile, replay again. Never remove or loosen a check to make a path pass, and never add a step the persona did not take.
- Not sure it is stable: `--times 5`.

`enigma testers ci --url <address> [--start "<command>"]`, `--apk <file> --build "<command>"` or `--ios-app <folder>` writes a GitHub workflow that replays every path on each pull request. Offer it once there are paths worth keeping. Commit `traces/`, `tests/`, `flows/`, `maps/` and `fixtures/`; the folder's own `.gitignore` keeps screenshots, logs and sign-ins out.

## Report to the user

The three most important problems, where the report is, what was fixed, how to replay. Say which personas could not run and why.
