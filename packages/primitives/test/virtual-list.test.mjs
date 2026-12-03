import test from "node:test";
import assert from "node:assert/strict";
import { createVirtualList } from "../dist/index.js";

/** A server over `total` rows, paged by an offset cursor, recording every cursor asked for. */
function server({ total = 1_000_000, pageSize = 50, fail = () => false } = {}) {
    const calls = [];
    const load = ({ cursor, signal }) => {
        calls.push(cursor);
        return new Promise((resolve, reject) => queueMicrotask(() => {
            if (signal.aborted) return reject(new DOMException("aborted", "AbortError"));
            if (fail(cursor)) return reject(new Error("boom"));
            const start = cursor ? Number(cursor) : 0;
            const items = Array.from({ length: Math.max(0, Math.min(pageSize, total - start)) }, (_, index) => ({ id: `r${start + index}` }));
            resolve({ items, next: start + pageSize < total ? String(start + pageSize) : null });
        }));
    };
    return { load, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const make = (source, options = {}) => createVirtualList({ load: source.load, getKey: (item) => item.id, estimateSize: 40, ...options });

/** Scroll to the bottom of what is laid out, letting each page arrive. */
async function scrollThrough(list, height, rounds) {
    for (let round = 0; round < rounds; round++) {
        list.setViewport(Math.max(0, list.state.totalSize - height), height);
        await settle();
    }
}

test("only the rows in view plus the overscan are returned to render", async () => {
    const list = make(server(), { overscan: 80 });
    list.setViewport(0, 400);
    await settle();
    // 400px viewport + 80px overscan below, 40px rows: 12 rows, never the whole page of 50.
    assert.equal(list.state.rows.length, 12);
    assert.equal(list.state.rows[0].index, 0);
    list.setViewport(4000, 400);
    await settle();
    const indexes = list.state.rows.filter((row) => row.kind === "item").map((row) => row.index);
    assert.ok(indexes[0] >= 98 && indexes.at(-1) <= 112, `rows near 100, got ${indexes[0]}..${indexes.at(-1)}`);
});

test("memory stays bounded however far the list is scrolled", async () => {
    const source = server();
    const list = make(source, { maxPages: 6 });
    await scrollThrough(list, 600, 60);
    assert.ok(list.state.count > 2000, `scrolled far: ${list.state.count} rows known`);
    assert.ok(list.state.heldPages <= 6, `held pages ${list.state.heldPages}`);
    assert.ok(list.state.heldItems <= 300, `held items ${list.state.heldItems}`);
});

test("a dropped page keeps its height, so the total does not shrink, and comes back by its cursor", async () => {
    const source = server();
    const list = make(source, { maxPages: 4 });
    list.setViewport(0, 400);
    await settle();
    for (const row of list.state.rows) if (row.kind === "item") list.measure(row.key, 64);
    await scrollThrough(list, 400, 20);
    const total = list.state.totalSize;
    const before = source.calls.length;
    list.setViewport(0, 400);
    await settle();
    assert.ok(source.calls.slice(before).includes(null), "the first page was fetched again by its cursor");
    assert.equal(list.state.rows[0].kind, "item");
    assert.equal(list.state.rows[0].key, "r0");
    assert.ok(Math.abs(list.state.totalSize - total) < 1, "the total held while pages came and went");
});

test("a row that grows above the viewport is paid back as a scroll adjustment", async () => {
    const list = make(server(), { overscan: 400 });
    list.setViewport(0, 400);
    await settle();
    list.setViewport(800, 400);
    await settle();
    list.measure("r2", 100); // was 40, sits at 80..120, above 800
    assert.equal(list.takeScrollAdjust(), 60);
    assert.equal(list.takeScrollAdjust(), 0, "read once");
    list.measure("r25", 100); // in view: no adjustment
    assert.equal(list.takeScrollAdjust(), 0);
});

test("the end is reported, an empty set says so, and nothing is asked past the end", async () => {
    const small = server({ total: 70 });
    const list = make(small);
    await scrollThrough(list, 400, 10);
    assert.equal(list.state.done, true);
    assert.equal(list.state.count, 70);
    assert.deepEqual(small.calls, [null, "50"]);

    const none = make(server({ total: 0 }));
    none.setViewport(0, 400);
    await settle();
    assert.equal(none.state.empty, true);
});

test("a failed page is reported and retry asks for it again", async () => {
    let failing = true;
    const source = server({ fail: (cursor) => failing && cursor === "50" });
    const list = make(source);
    await scrollThrough(list, 400, 4);
    assert.equal(list.state.failed, true);
    failing = false;
    list.retry();
    await settle();
    assert.equal(list.state.failed, false);
    assert.ok(list.state.count >= 100);
});

test("a snapshot brings the list back at the same place, fetching only the pages in view", async () => {
    const source = server();
    const list = make(source, { maxPages: 4 });
    await scrollThrough(list, 400, 12);
    list.setViewport(3000, 400);
    await settle();
    const snapshot = JSON.parse(JSON.stringify(list.snapshot()));
    const firstVisible = list.state.rows.find((row) => row.kind === "item" && row.offset + row.size > 3000).key;

    const again = server();
    const restored = make(again, { maxPages: 4, restore: snapshot });
    restored.setViewport(snapshot.scrollTop, 400);
    await settle();
    assert.equal(restored.state.rows.find((row) => row.kind === "item" && row.offset + row.size > snapshot.scrollTop)?.key, firstVisible);
    assert.ok(!again.calls.includes(null), "the first page was not fetched to get back to row 75");
});

test("reset starts again from the first page", async () => {
    const source = server();
    const list = make(source);
    await scrollThrough(list, 400, 5);
    list.reset();
    list.setViewport(0, 400);
    await settle();
    assert.equal(list.state.rows[0].key, "r0");
    assert.equal(source.calls.filter((cursor) => cursor === null).length, 2);
    list.destroy();
});
