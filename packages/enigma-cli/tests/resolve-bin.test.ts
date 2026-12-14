/**
 * resolveBin remembers its hits for the process (a launch resolved the same names about ten times,
 * each miss probing every PATH folder with every PATHEXT extension), but a remembered hit must never
 * outlive the file or survive a PATH change.
 */

import { tmpdir } from "node:os";
import { resolveBin } from "../src/util";
import { delimiter, join } from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, expect, test } from "bun:test";

const ROOT = join(tmpdir(), `enigma-resolve-bin-${process.pid}`);
const PATH_BEFORE = process.env.PATH;
const NAME = `enigma-fixture-tool-${process.pid}`;
const FILE = process.platform === "win32" ? `${NAME}.cmd` : NAME;

function binIn(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, FILE);
    writeFileSync(path, "");
    return path;
}

afterEach(() => { process.env.PATH = PATH_BEFORE; });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

test("a remembered hit is dropped once its file is gone", () => {
    const first = binIn(join(ROOT, "a"));
    process.env.PATH = [join(ROOT, "a"), PATH_BEFORE].join(delimiter);
    expect(resolveBin(NAME)?.toLowerCase()).toBe(first.toLowerCase());
    rmSync(first);
    expect(resolveBin(NAME)).toBeNull();
});

test("a different PATH resolves afresh", () => {
    const a = binIn(join(ROOT, "pa"));
    const b = binIn(join(ROOT, "pb"));
    process.env.PATH = join(ROOT, "pa");
    expect(resolveBin(NAME)?.toLowerCase()).toBe(a.toLowerCase());
    process.env.PATH = join(ROOT, "pb");
    expect(resolveBin(NAME)?.toLowerCase()).toBe(b.toLowerCase());
});
