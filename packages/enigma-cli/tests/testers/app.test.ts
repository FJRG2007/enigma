/** `enigma testers app` without a phone: reading a screen, recording a path, playing it again, the map robot. */

import { join } from "node:path";
import { tmpdir } from "node:os";
import { FakePhone, node } from "./fake-phone";
import { afterAll, expect, test } from "bun:test";
import * as tree from "../../src/testers/app/tree";
import { replayTrace } from "../../src/testers/app/replay";
import { readFixture } from "../../src/testers/app/fixture";
import { codeHash, newSession, redact } from "../../src/testers/app/session";
import { cover, decodePng, encodePng, shrink } from "../../src/testers/app/png";
import { problemsIn, typeable, typingParts } from "../../src/testers/app/android";
import { compareMaps, dangerous, Mapper, valueFor } from "../../src/testers/app/map";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { compileToMaestro, isLink, parseAppTrace, type AppStep, type AppTrace } from "../../src/testers/app/trace";

const work = mkdtempSync(join(tmpdir(), "enigma-testers-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const trace = (steps: AppStep[]): AppTrace => ({
    schema: "ecr.trace/0", id: "grace-tasks", adapter: { id: "mobile-maestro" }, platform: "android", appId: "com.example.fake",
    persona: { id: "grace", profile: "p", goal: "g" }, params: [{ name: "PW", secret: true }], steps, provenance: { exploredAt: "2026-01-01T00:00:00.000Z", agent: "test" }
});
const open: AppStep = { id: "s1", action: { kind: "launchApp", clearState: true }, checkpoints: [] };

test("an Android dump becomes a list, a button is named by the text in it", () => {
    const dump = `UI hierchary dumped<?xml version="1.0"?><hierarchy rotation="0"><node class="android.widget.Button" clickable="true" package="a.b" bounds="[0,0][200,100]"><node class="android.widget.TextView" text="Save &amp; close&#10;now" package="a.b" bounds="[10,10][90,90]" /></node><node class="android.widget.EditText" text="hi" hint="Name" clickable="true" resource-id="a.b:id/name" package="a.b" bounds="[0,200][200,300]" /></hierarchy>`;
    const nodes = tree.parseAndroidTree(dump)!;
    expect(tree.listed(nodes, 1000, 1000).map((i) => `${nodes[i]!.kind} ${tree.nameOf(nodes, i)}`)).toEqual(["button Save & close now", "field hi"]);
    expect(tree.targetFor(nodes, 0, 1000, 1000, () => false)).toEqual({ text: "Save & close now" });
    // What a field holds is not its name.
    expect(tree.targetFor(nodes, 2, 1000, 1000, () => false)).toEqual({ text: "Name" });
    expect(tree.targetFor(nodes, 0, 1000, 1000, () => true)).toEqual({ point: "10%,5%" });
});

test("a tree that is cut, declares an entity or is not one is refused", () => {
    expect(tree.parseAndroidTree("<hierarchy><node bounds=\"[0,0][1,1]\">")).toBeNull();
    expect(tree.parseAndroidTree("<!DOCTYPE x [<!ENTITY a \"b\">]><hierarchy></hierarchy>")).toBeNull();
    expect(tree.parseAndroidTree("ERROR: null root node")).toBeNull();
    expect(tree.parseIosTree("not json")).toBeNull();
});

test("an iOS tree becomes the same list", () => {
    const nodes = tree.parseIosTree(JSON.stringify([{ type: "Application", frame: { x: 0, y: 0, width: 390, height: 844 }, children: [
        { type: "Button", AXLabel: "Add", frame: { x: 10, y: 10, width: 20, height: 20 }, children: [] },
        { type: "SecureTextField", AXValue: "Password", frame: { x: 10, y: 50, width: 300, height: 44 } }
    ] }]))!;
    expect(nodes.map((n) => [n.kind, n.label, n.password])).toEqual([["button", "Add", false], ["field", "Password", true]]);
    expect(tree.accessibility(nodes, 390, 844, "ios", 160).small).toEqual([{ i: 0, w: 20, h: 20 }]);
});

test("the same name twice is told apart by its place in the list", () => {
    const nodes = [node("Add", "button", 0), node("Add", "button", 100)];
    expect(tree.targetFor(nodes, 1, 1000, 1000, () => false)).toEqual({ text: "Add", index: 1 });
    expect(tree.locate(nodes, { text: "Add", index: 1 }, 1000, 1000)).toEqual([150, 130]);
});

test("text reaches the phone's shell as data", () => {
    expect(typingParts("it's $(id) 5%s")).toEqual(["'it'\\''s%s$(id)%s5%'", "'s'"]);
    expect(typeable("Crème\nbrûlée 茶")).toBe("Creme brulee ");
});

test("only the crashes of this app are reported", () => {
    const log = "FATAL EXCEPTION: main\nProcess: com.example.fake, PID: 12\njava.lang.IllegalStateException: export\nProcess: com.other, PID: 9\nx\nANR in com.example.fake (x)";
    expect(problemsIn(log, "com.example.fake")).toEqual(["the app crashed: java.lang.IllegalStateException: export", "the app stopped responding (ANR)"]);
});

test("a screenshot is covered where the secret shows", () => {
    const image = { width: 4, height: 4, rgb: Buffer.alloc(48, 200) };
    cover(image, [0, 0, 2, 2]);
    const back = decodePng(encodePng(image));
    expect(Buffer.from(back.rgb).equals(image.rgb)).toBe(true);
    expect(back.rgb[0]).not.toBe(200);
    expect(back.rgb[47]).toBe(200);
    expect(shrink(back, 2).width).toBe(2);
});

test("a secret and a one-time code are shown by their names", () => {
    const session = newSession({ id: "grace", platform: "android", profile: "p", goal: "g", device: {} }, "fake", "com.example.fake", 0);
    process.env.ENIGMA_TEST_PW = "Plum.tea";
    session.params.push({ name: "ENIGMA_TEST_PW", secret: true }, { name: "OTP", secret: true, command: true });
    session.codes.push({ name: "OTP", hash: codeHash(session, "123456") });
    expect(redact(session, "hello PLUM.TEA code 123456 Plumxtea")).toBe("hello [secret ENIGMA_TEST_PW] code [secret OTP] Plumxtea");
    delete process.env.ENIGMA_TEST_PW;
});

test("a trace written by hand is refused with what to fix", () => {
    expect(() => parseAppTrace({ ...trace([open]), appId: "a; rm -rf /" })).toThrow("appId");
    expect(() => parseAppTrace(trace([{ ...open, action: { kind: "openLink", url: "file:///etc/passwd" } }]))).toThrow("step 1");
    expect(() => parseAppTrace(trace([{ ...open, action: { kind: "inputText", text: { param: "NOPE" } } }]))).toThrow("declared in params");
    expect(isLink("myapp://x?a=1")).toBe(true);
    expect(isLink("myapp://$(id)")).toBe(false);
});

test("a flow escapes what Maestro would read as a pattern or as code", () => {
    const flow = compileToMaestro(trace([open, { id: "s2", action: { kind: "inputText", text: "${evil}" }, checkpoints: [{ id: "c1", check: { kind: "visible", target: { text: "Total (1)" } }, observed: "failed" }] }, { id: "s3", action: { kind: "inputText", text: { param: "PW" } }, checkpoints: [] }]));
    expect(flow).toContain("- inputText: \"\\\\${evil}\"");
    expect(flow).toContain("- assertVisible: { text: \"Total \\\\(1\\\\)\", optional: true }");
    expect(flow).toContain("- inputText: ${PW}");
});

const APP = { Home: { texts: ["0 tasks"], buttons: { Settings: "Settings", "Delete everything": "!", Site: "<out>" } }, Settings: { buttons: { About: "About", Export: "!" } }, About: { buttons: {} } };
const tap = (id: string, text: string, checkpoints: AppStep["checkpoints"] = []): AppStep => ({ id, action: { kind: "tapOn", target: { text } }, checkpoints });
const value = (): string => "x";

test("a path plays again, and says a known bug that is still there and one that is gone", () => {
    const phone = new FakePhone(APP);
    phone.crashes.push("the app crashed: yesterday");
    const result = replayTrace(trace([{ ...open, checkpoints: [
        { id: "c1", check: { kind: "visible", target: { text: "1 task" } }, observed: "failed" }, { id: "c2", check: { kind: "visible", target: { text: "0 tasks" } }, observed: "failed" }
    ] }, tap("s2", "Settings", [{ id: "c3", check: { kind: "visible", target: { text: "About" } } }])]), phone, value, { wait: 1, pause: 1 });
    expect(result.ok).toBe(true);
    expect(result.notes.map((n) => n.split(" at ")[0])).toEqual(["known bug", "bug fixed"]);
});

test("a path fails on a missing target, a false check and a crash", () => {
    const play = (step: AppStep) => replayTrace(trace([open, tap("s2", "Settings"), step]), new FakePhone(APP), value, { wait: 1, pause: 1 });
    expect(play(tap("s3", "Gone")).notes.at(-1)).toContain("is not on the screen");
    expect(play(tap("s3", "About", [{ id: "c1", check: { kind: "notVisible", target: { text: "About" } } }])).ok).toBe(false);
    expect(play(tap("s3", "Export")).notes.at(-1)).toContain("crashed");
});

test("the robot opens every screen, finds the crash and leaves the dangerous control alone", () => {
    const phone = new FakePhone(APP);
    const paths: AppStep[][] = [];
    const map = new Mapper(phone, { taps: 60, minutes: 1, depth: 8, pause: () => {}, onStart: (steps) => paths.push(steps) }).run();
    expect(map.screens.map((s) => s.name).sort()).toEqual(["About", "Home", "Settings"]);
    expect(map.finished).toBe(true);
    expect(map.problems.join()).toContain("boom");
    expect(map.leftApp).toEqual(["Site on Home"]);
    expect(phone.tapped).not.toContain("Delete everything");
    expect(paths.length).toBeGreaterThan(0);
    for (const steps of paths) expect(() => parseAppTrace(trace(steps))).not.toThrow();

    const later = new Mapper(new FakePhone({ ...APP, Settings: { buttons: { About: "About", Export: "!", Theme: "Theme" } }, Theme: { buttons: { Dark: "" } } }), { taps: 60, minutes: 1, depth: 8, pause: () => {} }).run();
    const changes = compareMaps(map, later);
    expect(changes.added).toEqual(["Theme"]);
    expect(changes.changed.map((c) => [c.name, c.added])).toEqual([["Settings", ["label:Theme"]]]);
});

test("names that delete, pay, send or sign out are dangerous, in several languages", () => {
    for (const name of ["Delete", "Pay now", "Log out", "Cerrar sesión", "Enviar", "Supprimer", "x"]) expect(dangerous(name, "")).toBe(true);
    expect(dangerous("", "com.a:id/btnDeleteAll")).toBe(true);
    for (const name of ["Settings", "Next", "Display", "Contacts"]) expect(dangerous(name, "")).toBe(false);
    expect(valueFor(node("Email", "field", 0))).toBe("map@example.com");
    expect(valueFor(node("Search", "field", 0))).toBeNull();
});

test("a fixture is checked as a whole, and a link to a file elsewhere is refused", () => {
    const file = join(work, "fixtures.json");
    const read = (state: unknown) => { writeFileSync(file, JSON.stringify({ "com.example.fake": state })); return readFixture(file, "com.example.fake"); };
    mkdirSync(join(work, "fixtures"), { recursive: true });
    writeFileSync(join(work, "fixtures", "a.jpg"), "a");
    writeFileSync(join(work, "outside.txt"), "private");
    expect(read({ deny: ["android.permission.CAMERA"], files: [{ from: "a.jpg", to: "/sdcard/Download/a.jpg" }] })!.deny).toHaveLength(1);
    expect(() => read({ deny: ["a; reboot"] })).toThrow("deny");
    expect(() => read({ files: [{ from: "../outside.txt", to: "/sdcard/a" }] })).toThrow("files");
    expect(() => read({ files: [{ from: "a.jpg", to: "/data/x" }] })).toThrow("files");
    expect(() => read({ nope: 1 })).toThrow("only");
    try { symlinkSync(join(work, "outside.txt"), join(work, "fixtures", "link.txt")); } catch { return; } // Windows without the right to make links
    expect(() => read({ files: [{ from: "link.txt", to: "/sdcard/a" }] })).toThrow("not a link");
});
