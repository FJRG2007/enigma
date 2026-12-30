/** `enigma testers --help`. Its own module so the main help can show it without loading the testers. */

export const TESTERS_HELP = `usage: enigma testers <command> [options]
       enigma testers app <command> [options]
Personas that use a website or a phone app like real people, driven by your coding agent.
Each path they take is saved as a trace and replays with no model. In an agent, start with
the /testers command; these are the commands it and its testers run.

Set up:
  setup [--only <engines>]      install Playwright and its browsers in ~/.enigma/testers, never
                                in the project (--check: only check that they start,
                                --with-deps: system libraries too, on Linux)
  setup --axe                   install axe-core, for "axe"
  personas                      the web personas (yours go in enigma-testers/personas.json)
  accounts                      the test accounts, and whether their variables are set
  brief <persona> [--site <url> | --app <app>] [--ask "<what to check>"]
                                the instructions to hand to the agent that plays a persona
                                (--mode improve | reproduce [--bug <file>])

Web (each command takes --as <persona>, and --why "<reason>" for the trace):
  start <url> --as <persona>    open the site in the persona's browser (--goal, --device,
                                --browser chromium|webkit|firefox, --locale, --dark, --signed-in)
  look                          the screen: a screenshot and a numbered list of elements
  click N | hover N | check N | uncheck N | select N "option" | drag N M
  fill N "text"                 or --account shopper.password, --secret NAME, --param NAME
  press <key> | scroll down|up|left|right [N] | back | goto /path | tab N | close
  upload N <file> ...           files of enigma-testers/fixtures/
  dialog accept ["text"] | dismiss
  expect <check>                a check that holds now:
  bug <check>                   a check that should hold and does not:
      visible|hidden N|"text", url /path, title "text", dialog "text", focused N,
      size N, name N, contrast N|"text", zoom, motion [N]
  axe [N]                       the axe-core rules the page breaks
  save <name>                   write the path as a trace and a Playwright test
  save-signin                   keep this sign-in for "start --signed-in"
  stop [--all]

Apps, on an Android phone or emulator (adb) or an iOS simulator (Xcode and AXe):
  app devices | boot <name> | shutdown <id> | personas
  app start <app.apk | App.app | app id> --as <persona> [--device <id>] [--keep-data]
  app look | tap N | hold N | fill N "text" | type "text" | swipe down|up|left|right [N]
  app back | enter | home | hide-keyboard | relaunch | open <link> | network slow|flaky|normal
  app expect|bug visible|hidden N|"text"
  app save <name> | stop [--all]
  app map <app>                 a robot opens every control once and says what changed since the
                                last map (--taps 150, --minutes 15, --depth 8)
  A place such as 50%,90% works wherever N does. Personal phones need --force to clear an app.

With no model:
  replay [path ...]             run the saved web paths (--url, --times, --browsers)
  app replay [path ...]         run the saved app paths (--app <build>, --times, --platform)
  compile [--check]             write the tests again from the traces (app compile: Maestro flows)
  report | app report           the run as HTML pages
  ci                            write a GitHub Actions workflow that replays the paths
                                (--url <url> [--start "<command>"] | --apk <file> | --ios-app <dir>
                                [--build "<command>"], --force to replace it)

Exit codes: 0 done, 1 failed (the message says what to do), 2 unknown command.

Examples:
  enigma testers start http://localhost:3000 --as nadia
  enigma testers replay --url https://staging.example.com --times 5
  enigma testers app start app-debug.apk --as grace`;
