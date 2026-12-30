/**
 * `enigma testers ci`: a GitHub Actions workflow that replays the saved paths on every pull
 * request, with no model and no key.
 */

import { die, parse } from "./web/cli";
import { ASSETS_DIR } from "../assets-dir";
import { dirname, join, relative } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const FILE = join(".github", "workflows", "enigma-testers.yml");

/** Third-party code is pinned by commit: a tag can be moved. */
const CHECKOUT = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4";
const NODE = "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4";
const UPLOAD = "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4";
const EMULATOR = "ReactiveCircus/android-emulator-runner@a421e43855164a8197daf9d8d40fe71c6996bb0d # v2";

/** A YAML double-quoted scalar is JSON. */
const quoted = (value: string): string => JSON.stringify(value);
const one = (value: string): string => value.replace(/[\r\n]+/g, " ");
/** A path in a shell line of the workflow. */
const sh = (value: string): string => `'${one(value).replaceAll("'", "'\\''")}'`;

const install = (version: string): string[] => [
    `      - uses: ${CHECKOUT}`,
    `      - uses: ${NODE}`,
    "        with: { node-version: 22 }",
    "      - name: Install enigma",
    `        run: npm install --global --ignore-scripts https://github.com/FJRG2007/enigma/releases/download/v${version}/enigma-cli.tgz`
];

const upload = (name: string, path: string): string[] => [
    "      - name: Keep the screenshots of what failed",
    "        if: failure()",
    `        uses: ${UPLOAD}`,
    `        with: { name: ${name}, path: ${path}, if-no-files-found: ignore, retention-days: 7 }`
];

export interface CiOptions { version: string; url?: string; start?: string; apk?: string; iosApp?: string; build?: string; }

export function workflow({ version, url, start, apk, iosApp, build }: CiOptions): string {
    const lines = [
        "# Written by `enigma testers ci`. Replays the paths of enigma-testers/ with no model.",
        "# A path that types a secret needs its variables: add them under `env:` from the repository's secrets.",
        "name: Testers",
        "",
        "on:",
        "  pull_request:",
        "  workflow_dispatch:",
        "",
        "permissions:",
        "  contents: read",
        "",
        "concurrency:",
        "  group: testers-${{ github.ref }}",
        "  cancel-in-progress: true",
        "",
        "jobs:"
    ];
    const prepare = build ? ["      - name: Build", `        run: ${quoted(one(build))}`] : [];
    if (url) {
        lines.push(
            "  web:",
            "    runs-on: ubuntu-latest",
            "    timeout-minutes: 30",
            "    env:",
            `      BASE_URL: ${quoted(url)}`,
            "    steps:",
            ...install(version),
            "      - name: Install the browsers",
            "        run: enigma testers setup --with-deps",
            ...(apk || iosApp ? [] : prepare),
            ...(start ? [
                "      - name: Start the site",
                `        run: ${quoted(`${one(start)} > site.log 2>&1 &`)}`,
                "      - name: Wait for it",
                "        run: |",
                "          for _ in $(seq 1 60); do curl -fsS -o /dev/null \"$BASE_URL\" && exit 0; sleep 2; done",
                "          tail -n 50 site.log; exit 1"
            ] : []),
            "      - name: Replay the web paths",
            "        run: enigma testers replay",
            ...upload("testers-web", "enigma-testers/replay/")
        );
    }
    if (apk) {
        lines.push(
            "  android:",
            "    runs-on: ubuntu-latest",
            "    timeout-minutes: 45",
            "    steps:",
            ...install(version),
            ...prepare,
            "      - name: Let the emulator use the processor",
            "        run: |",
            "          echo 'KERNEL==\"kvm\", GROUP=\"kvm\", MODE=\"0666\", OPTIONS+=\"static_node=kvm\"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules",
            "          sudo udevadm control --reload-rules && sudo udevadm trigger --name-match=kvm",
            "      - name: Replay the Android paths",
            `        uses: ${EMULATOR}`,
            "        with:",
            "          api-level: 34",
            "          target: google_apis",
            "          arch: x86_64",
            "          profile: pixel_7",
            "          disable-animations: true",
            "          emulator-options: -no-window -gpu swiftshader_indirect -no-snapshot -noaudio -no-boot-anim",
            `          script: ${quoted(`enigma testers app replay --platform android --app ${sh(apk)}`)}`,
            ...upload("testers-android", "enigma-testers/app/replay/")
        );
    }
    if (iosApp) {
        lines.push(
            "  ios:",
            "    runs-on: macos-15",
            "    timeout-minutes: 60",
            "    steps:",
            ...install(version),
            "      - name: Install AXe",
            // 2.2.0: 2.3.0 refuses taps on GitHub's runners. The formula of that commit holds the checksum.
            "        run: |",
            "          brew tap cameroncooke/axe",
            "          git -C \"$(brew --repository cameroncooke/axe)\" checkout -q 3369ab3 -- Formula/axe.rb",
            "          HOMEBREW_NO_AUTO_UPDATE=1 brew install -q cameroncooke/axe/axe",
            ...prepare,
            "      - name: Replay the iOS paths",
            "        run: |",
            "          id=$(xcrun simctl list -j devices available | jq -r '[.devices[][] | select(.name | startswith(\"iPhone\"))][0].udid')",
            "          enigma testers app boot \"$id\"",
            `          enigma testers app replay --platform ios --device "$id" --app ${sh(iosApp)}`,
            ...upload("testers-ios", "enigma-testers/app/replay/")
        );
    }
    return `${lines.join("\n")}\n`;
}

export function writeWorkflow(argv: string[]): void {
    const { flags } = parse(argv);
    const text = (name: string): string | undefined => typeof flags[name] === "string" ? flags[name] : undefined;
    const options = { url: text("url"), start: text("start"), apk: text("apk"), iosApp: text("ios-app"), build: text("build") };
    if (!options.url && !options.apk && !options.iosApp) die("enigma testers ci --url <address of the site> [--start \"<command that serves it>\"], and/or --apk <file>, --ios-app <folder>, [--build \"<command>\"]");
    if (options.url && !/^https?:\/\/\S+$/.test(options.url)) die("--url takes an http(s) address");
    if (existsSync(FILE) && !flags.force) die(`${FILE} exists: add --force to replace it`);
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, workflow({ version: (JSON.parse(readFileSync(join(ASSETS_DIR, "..", "package.json"), "utf8")) as { version: string; }).version, ...options }));
    console.log(`${relative(process.cwd(), FILE)} written: commit it with enigma-testers/`);
}
