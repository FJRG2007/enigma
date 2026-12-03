import { test, expect, type Page } from "@playwright/test";

/**
 * A million rows, scrolled for real: what is in the document, what is in memory and what
 * was asked of the server are read from the page, never from the engine's opinion of them.
 */

interface FixtureWindow extends Window {
    __ready: boolean;
    __feed: { held: number; pages: number; count: number; } | null;
    __feedCalls: (string | null)[];
}

const list = '[data-testid="feed"] [data-enigma-virtual-list]';
const rows = '[data-testid="feed"] [data-enigma-virtual-row]';

async function open(page: Page): Promise<void> {
    await page.goto("/test/fixture/react.html");
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__ready === true);
}

const feed = (page: Page) => page.evaluate(() => (window as unknown as FixtureWindow).__feed);
const calls = (page: Page) => page.evaluate(() => (window as unknown as FixtureWindow).__feedCalls);

async function scrollToEnd(page: Page, times: number, wait = 40): Promise<void> {
    for (let step = 0; step < times; step++) {
        await page.locator(list).evaluate((element) => { element.scrollTop = element.scrollHeight; });
        await page.waitForTimeout(wait);
    }
}

/** The first row whose box reaches into the list's viewport, by what is drawn. */
async function firstVisible(page: Page): Promise<string> {
    return page.locator(list).evaluate((element) => {
        const top = element.getBoundingClientRect().top;
        const candidates = [...element.querySelectorAll<HTMLElement>("[data-enigma-virtual-row]")]
            .filter((row) => row.getBoundingClientRect().bottom > top + 1)
            .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        return candidates[0]?.dataset.key ?? "";
    });
}

test("the first page renders a window of rows, not the page", async ({ page }) => {
    await open(page);
    await expect(page.locator(rows).first()).toHaveText("Row 0");
    const count = await page.locator(rows).count();
    expect(count).toBeGreaterThan(5);
    expect(count).toBeLessThan(30); // 400px viewport + one viewport of overscan, rows of 40-85px
});

test("scrolling far keeps the DOM and the memory flat", async ({ page }) => {
    await open(page);
    await expect(page.locator(rows).first()).toBeVisible();
    await scrollToEnd(page, 80);
    const state = await feed(page);
    expect(state!.count).toBeGreaterThan(1500);
    expect(state!.pages).toBeLessThanOrEqual(6);
    expect(state!.held).toBeLessThanOrEqual(300);
    expect(await page.locator(rows).count()).toBeLessThan(40);
});

test("scrolling back refetches dropped pages without the row under the reader moving", async ({ page }) => {
    await open(page);
    await expect(page.locator(rows).first()).toBeVisible();
    await scrollToEnd(page, 30);
    const before = (await calls(page)).length;
    await page.locator(list).evaluate((element) => { element.scrollTop = 1200; });
    await expect.poll(async () => (await calls(page)).slice(before).includes(null)).toBe(true);
    await page.waitForTimeout(200);
    const anchor = await firstVisible(page);
    const top = await page.locator(`${rows}[data-key="${anchor}"]`).evaluate((row) => row.getBoundingClientRect().top);
    await page.waitForTimeout(300); // measurements settle
    const after = await page.locator(`${rows}[data-key="${anchor}"]`).evaluate((row) => row.getBoundingClientRect().top);
    expect(Math.abs(after - top)).toBeLessThan(2);
});

test("leaving and coming back lands on the same row", async ({ page }) => {
    await open(page);
    await expect(page.locator(rows).first()).toBeVisible();
    await scrollToEnd(page, 6, 60);
    await page.locator(list).evaluate((element) => { element.scrollTop = element.scrollTop - 500; });
    await page.waitForTimeout(400);
    const anchor = await firstVisible(page);
    await page.getByTestId("feed-toggle").click();
    await expect(page.locator(list)).toHaveCount(0);
    await page.getByTestId("feed-toggle").click();
    await expect.poll(() => firstVisible(page)).toBe(anchor);
});
