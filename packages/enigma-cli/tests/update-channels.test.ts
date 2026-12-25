/**
 * `enigma update` never downgrades. The case that shipped the bug: npm "latest" stuck on 1.72.2
 * while this machine ran 1.81.0, and the 1.82.0 release read before its assets were uploaded - the
 * update fell back to the registry and installed 1.72.2 over 1.81.0.
 *
 * Must run under Bun: bun test tests/update-channels.test.ts
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { test, expect, afterAll } from "bun:test";

const HOME = mkdtempSync(join(tmpdir(), "enigma-update-channels-"));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.ENIGMA_CONFIG_HOME = HOME;

const { updateChannels } = await import("../src/update");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

test("a registry behind the running version is never offered", () => {
    expect(updateChannels("1.81.0", "1.72.2", null)).toEqual([]);
    expect(updateChannels("1.81.0", "1.72.2", "1.82.0")).toEqual(["release"]);
});

test("an unreadable registry is not trusted once the running version is known", () => {
    expect(updateChannels("1.81.0", null, null)).toEqual([]);
    expect(updateChannels("1.81.0", null, "1.81.0")).toEqual(["release"]);
});

test("the newer channel goes first, and the release on a tie because it needs no npm", () => {
    expect(updateChannels("1.80.0", "1.81.0", "1.82.0")).toEqual(["release", "registry"]);
    expect(updateChannels("1.80.0", "1.82.0", "1.81.0")).toEqual(["registry", "release"]);
    expect(updateChannels("1.82.0", "1.82.0", "1.82.0")).toEqual(["release", "registry"]);
});

test("an older release is dropped while a current registry stays", () => {
    expect(updateChannels("1.82.0", "1.82.0", "1.79.0")).toEqual(["registry"]);
});

test("without a known running version both channels stay available, as before", () => {
    expect(updateChannels(undefined, "1.72.2", "1.82.0")).toEqual(["release", "registry"]);
    expect(updateChannels(undefined, null, null)).toEqual(["registry"]);
});
