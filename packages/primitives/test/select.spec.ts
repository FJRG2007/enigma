import { test, expect, type Page, type Locator } from "@playwright/test";

/**
 * The select, driven the way the native one is: with the keyboard, and with the mouse, and
 * with neither of them able to reach a row that is disabled.
 *
 * A listbox that replaces `<select>` has to give back everything the platform was doing for
 * free - the typeahead, the arrow keys, the value the form posts, the announcement - so
 * that is what these assert. The look is not tested here beyond the one thing that is not
 * cosmetic: the panel has to be drawn at all, because an unstyled popup is unreadable.
 */

interface FixtureWindow extends Window {
    __ready: boolean;
    __country: string;
    __guard: string;
    __stack: string[];
    __renders: number;
    __rows: number;
    __project: string;
    __projectCalls: { query: string; cursor: string | null; }[];
}

const single = '[data-testid="country"]';
const multi = '[data-testid="stack"]';
const many = '[data-testid="many"]';
const inline = '[data-testid="inline"]';
const filters = '[data-testid="filters"]';
const guarded = '[data-testid="guarded"]';
const trigger = "[data-enigma-select-trigger]";
const content = "[data-enigma-select-content]";
const options = "[data-enigma-select-option]";
const active = "[data-enigma-select-option][data-active]";
const search = "[data-enigma-select-search]";

async function open(page: Page): Promise<void> {
    await page.goto("/test/fixture/react.html");
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__ready === true);
}

async function read<K extends keyof FixtureWindow>(page: Page, key: K): Promise<FixtureWindow[K]> {
    return page.evaluate((name) => (window as unknown as Record<string, unknown>)[name], key) as Promise<FixtureWindow[K]>;
}

/**
 * The panel is portaled to `<body>`, so what lives in it is not inside the root: those parts
 * are found on the page (one select is open at a time here), and the trigger's inside it.
 */
const PANEL = [content, options, search, "[data-enigma-select-list]", "[data-enigma-select-empty]"];
const at = (page: Page, root: string, selector: string): Locator =>
    page.locator(PANEL.some((part) => selector.startsWith(part)) ? selector : `${root} ${selector}`);

test.describe("Select", () => {
    test("the panel is closed until the trigger is pressed, and Escape puts focus back", async ({ page }) => {
        await open(page);
        await expect(at(page, single, content)).toHaveCount(0);

        await at(page, single, trigger).click();
        await expect(at(page, single, content)).toBeVisible();
        await expect(at(page, single, trigger)).toHaveAttribute("aria-expanded", "true");

        await page.keyboard.press("Escape");
        await expect(at(page, single, content)).toBeHidden();
        // Focus on the body would leave a keyboard visitor tabbing from the top of the page.
        await expect(at(page, single, trigger)).toBeFocused();
    });

    test("a choice replaces the value and closes the panel", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        await at(page, single, options).filter({ hasText: "France" }).click();

        expect(await read(page, "__country")).toBe("fr");
        await expect(at(page, single, content)).toBeHidden();
        await expect(at(page, single, trigger)).toContainText("France");
    });

    test("the arrow keys skip the disabled row, and Enter takes the highlighted one", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).focus();
        await page.keyboard.press("ArrowDown");
        await expect(at(page, single, content)).toBeVisible();

        // Spain is where it opens; the next two presses are France and then Portugal,
        // because Germany is disabled and the highlight does not stop there.
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        await expect(at(page, single, active)).toContainText("Portugal");

        await page.keyboard.press("Enter");
        expect(await read(page, "__country")).toBe("pt");
    });

    test("a disabled row cannot be chosen by clicking it either", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        // Forced past Playwright's own actionability check, which is the point: the
        // component has to refuse the click rather than rely on the pointer never arriving.
        await at(page, single, options).filter({ hasText: "Germany" }).click({ force: true });

        expect(await read(page, "__country")).toBe("");
        await expect(at(page, single, content)).toBeVisible();
    });

    test("typing jumps to the option, the way the native control does", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).focus();
        await page.keyboard.press("m");
        await expect(at(page, single, content)).toBeVisible();
        await expect(at(page, single, active)).toContainText("Mexico");
    });

    test("many values keep the panel open, and each one becomes a tag", async ({ page }) => {
        await open(page);
        await at(page, multi, trigger).click();
        await at(page, multi, options).filter({ hasText: "Spain" }).click();
        await at(page, multi, options).filter({ hasText: "Mexico" }).click();

        await expect(at(page, multi, content)).toBeVisible();
        expect(await read(page, "__stack")).toEqual(["es", "mx"]);
        await expect(at(page, multi, "[data-enigma-select-tag]")).toHaveCount(2);
    });

    test("the × on a tag removes that value without opening the panel", async ({ page }) => {
        await open(page);
        await at(page, multi, trigger).click();
        await at(page, multi, options).filter({ hasText: "Spain" }).click();
        await page.keyboard.press("Escape");
        await expect(at(page, multi, content)).toBeHidden();

        await at(page, multi, "[data-enigma-select-tag-remove]").first().click();
        expect(await read(page, "__stack")).toEqual([]);
        await expect(at(page, multi, content)).toBeHidden();
    });

    test("a long enough list brings its own filter, and the filter narrows the list", async ({ page }) => {
        await open(page);
        await at(page, multi, trigger).click();
        // Nine options: past the threshold, so the field is there without being asked for.
        await expect(at(page, multi, search)).toBeVisible();
        await expect(at(page, multi, search)).toBeFocused();

        await at(page, multi, search).fill("bra");
        await expect(at(page, multi, options)).toHaveCount(1);
        await expect(at(page, multi, options)).toContainText("Brazil");

        await at(page, multi, search).fill("qqq");
        await expect(at(page, multi, "[data-enigma-select-empty]")).toBeVisible();
    });

    test("a shorter list has no filter, so the panel is the list", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        await expect(at(page, single, search)).toHaveCount(0);
    });

    test("the value reaches a plain form as a hidden field", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        await at(page, single, options).filter({ hasText: "Italy" }).click();

        const posted = await page.locator(`${single} input[type="hidden"]`).inputValue();
        expect(posted).toBe("it");
        expect(await page.locator(`${single} input[type="hidden"]`).getAttribute("name")).toBe("country");
    });

    test("the panel is drawn, not left transparent over the page", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();

        const panel = at(page, single, content);
        const background = await panel.evaluate((element) => getComputedStyle(element).backgroundColor);
        // The one visual assertion worth making: a popup with no background is text lying
        // on top of the page, which is broken rather than merely unstyled.
        expect(background).not.toBe("rgba(0, 0, 0, 0)");
        await expect(page.locator("head [data-enigma-select-styles]")).toHaveCount(1);
    });

    test("the listbox says what it is, and the options say whether they are chosen", async ({ page }) => {
        await open(page);
        await at(page, multi, trigger).click();

        const list = at(page, multi, "[data-enigma-select-list]");
        await expect(list).toHaveAttribute("role", "listbox");
        await expect(list).toHaveAttribute("aria-multiselectable", "true");

        const spain = at(page, multi, options).filter({ hasText: "Spain" });
        await expect(spain).toHaveAttribute("aria-selected", "false");
        await spain.click();
        await expect(spain).toHaveAttribute("aria-selected", "true");
        await expect(at(page, multi, options).filter({ hasText: "Germany" })).toHaveAttribute("aria-disabled", "true");
    });

    test("a long list reaches the document a window at a time", async ({ page }) => {
        await open(page);
        await at(page, many, trigger).click();

        // Two hundred options with an icon each: rendering the lot is what made the panel
        // slow to open, and only about seven of them can be seen.
        const rows = at(page, many, options);
        await expect(rows).toHaveCount(40);

        // Scrolling to the end of what is rendered brings the next chunk.
        await at(page, many, "[data-enigma-select-list]").evaluate((list) => { list.scrollTop = list.scrollHeight; });
        await expect(rows).not.toHaveCount(40);
    });

    test("the keyboard reaches a row the scroll never rendered", async ({ page }) => {
        await open(page);
        await at(page, many, trigger).click();
        // PageDown moves five at a time; ten of them is row 50, well past the first window
        // and reached without scrolling at all.
        for (let press = 0; press < 10; press++) await page.keyboard.press("PageDown");
        await expect(at(page, many, active)).toContainText("Row 50");
    });

    test("options written inline do not send the page into a render loop", async ({ page }) => {
        await open(page);
        // `options={[...]}` is a new array of new objects on every render. Pushing that into
        // the instance on identity would emit a new state, render again, and never stop.
        await at(page, inline, trigger).click();
        const first = await read(page, "__renders");
        await page.waitForTimeout(400);
        expect(await read(page, "__renders")).toBe(first);
    });

    test("the filter's own props written inline leave the panel settled", async ({ page }) => {
        await open(page);
        // `searchKeys={[...]}` and `fuseOptions={{...}}` are a new object on every render,
        // exactly like the options: pushing them in on identity re-indexes the whole list
        // and redraws the panel for a filter that has not changed.
        await at(page, filters, trigger).click();
        await expect(at(page, filters, content)).toBeVisible();

        const first = await read(page, "__rows");
        await page.waitForTimeout(400);
        expect(await read(page, "__rows")).toBe(first);
        // Still there: a loop that React stops for hitting its update depth takes the tree
        // down with it, which is a panel that has vanished rather than one that settled.
        await expect(at(page, filters, content)).toBeVisible();
    });

    test("a parent that refuses a choice keeps the value it holds", async ({ page }) => {
        await open(page);
        await at(page, guarded, trigger).click();
        await at(page, guarded, options).filter({ hasText: "France" }).click();

        // The parent validated and kept its own value: the trigger has to show THAT, not
        // the choice it turned down.
        expect(await read(page, "__guard")).toBe("");
        await expect(at(page, guarded, trigger)).toContainText("Guarded");

        await at(page, guarded, trigger).click();
        await at(page, guarded, options).filter({ hasText: "Spain" }).click();
        expect(await read(page, "__guard")).toBe("es");
        await expect(at(page, guarded, trigger)).toContainText("Spain");
    });

    test("choosing from the search field puts focus back on the trigger", async ({ page }) => {
        await open(page);
        await at(page, many, trigger).click();
        await expect(at(page, many, search)).toBeFocused();

        // The panel closes on the choice and unmounts the field the focus is in: without
        // handing it back, the visitor is left on the body, tabbing from the top of the page.
        await page.keyboard.press("Enter");
        await expect(at(page, many, content)).toBeHidden();
        await expect(at(page, many, trigger)).toBeFocused();
    });

    test("Backspace on the trigger takes a value off, since the × cannot be tabbed to", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        await at(page, single, options).filter({ hasText: "Italy" }).click();
        expect(await read(page, "__country")).toBe("it");

        await at(page, single, trigger).focus();
        await page.keyboard.press("Backspace");
        expect(await read(page, "__country")).toBe("");

        // Many values drop the last one, the way the × on its tag does.
        await at(page, multi, trigger).click();
        await at(page, multi, options).filter({ hasText: "Spain" }).click();
        await at(page, multi, options).filter({ hasText: "Mexico" }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Backspace");
        expect(await read(page, "__stack")).toEqual(["es"]);
    });

    test("a long query in the filter does not stretch the panel", async ({ page }) => {
        await open(page);
        await at(page, multi, trigger).click();
        const panel = at(page, multi, content);
        const before = await panel.evaluate((el) => Math.round(el.getBoundingClientRect().width));

        // Sixty characters with no space in them: nothing in the string is a break
        // opportunity, so an untruncated echo of it grows the panel and keeps growing.
        await at(page, multi, search).fill("i".repeat(60));
        await expect(at(page, multi, "[data-enigma-select-empty]")).toBeVisible();

        const after = await panel.evaluate((el) => Math.round(el.getBoundingClientRect().width));
        expect(after).toBe(before);
        const text = await at(page, multi, "[data-enigma-select-empty]").innerText();
        expect(text).toContain("…");
        expect(text.length).toBeLessThan(60);
    });

    test("the × takes the caret's place, and only while the control is under the pointer", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        await at(page, single, options).filter({ hasText: "Italy" }).click();

        const clear = at(page, single, "[data-enigma-select-clear]");
        const caret = at(page, single, "[data-enigma-select-caret]");
        const opacity = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).opacity);

        // At rest: pointer away and nothing focused. Choosing leaves the trigger focused,
        // which is one of the two states that reveal the ×.
        await page.mouse.move(0, 0);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

        // Side by side they would be two targets a pixel apart, one of which throws the
        // choice away - so they share one cell and swap. Polled, because the swap is a
        // transition and the computed value is mid-flight for a frame or two.
        await expect(async () => expect(await opacity(clear)).toBe("0")).toPass();
        expect(Number(await opacity(caret))).toBeGreaterThan(0);
        const box = await clear.evaluate((el) => {
            const mine = el.getBoundingClientRect();
            const other = el.parentElement.querySelector("[data-enigma-select-caret]").getBoundingClientRect();
            return { sameSlot: Math.abs(mine.left - other.left) < 8 && Math.abs(mine.top - other.top) < 8 };
        });
        expect(box.sameSlot).toBe(true);

        await at(page, single, trigger).hover();
        await expect(async () => expect(await opacity(clear)).toBe("1")).toPass();
        expect(await opacity(caret)).toBe("0");

        await clear.click();
        expect(await read(page, "__country")).toBe("");
        // Emptying it is not opening it: the × is inside the trigger, which toggles on click.
        await expect(at(page, single, content)).toBeHidden();
        // And with nothing to clear the caret is back, hover or no hover.
        await expect(at(page, single, "[data-enigma-select-clear]")).toHaveCount(0);
        await expect(async () => expect(Number(await opacity(caret))).toBeGreaterThan(0)).toPass();
    });

    test("a click outside closes it without choosing anything", async ({ page }) => {
        await open(page);
        await at(page, single, trigger).click();
        await expect(at(page, single, content)).toBeVisible();

        await page.locator("body").click({ position: { x: 5, y: 5 } });
        await expect(at(page, single, content)).toBeHidden();
        expect(await read(page, "__country")).toBe("");
    });

    test("with no options it says so and opens nothing", async ({ page }) => {
        await open(page);
        const empty = page.locator('[data-testid="empty-select"]');
        // The panel would hold one line of apology, so the TRIGGER carries it instead.
        await expect(empty.locator(trigger)).toHaveText("No options");
        await expect(empty.locator(trigger)).toHaveAttribute("aria-disabled", "true");
        // Forced, because the point is that a click which gets through still opens nothing.
        await empty.locator(trigger).click({ force: true });
        await expect(empty.locator(content)).toHaveCount(0);

        // Still loading is a different thing from having nothing, and it says the other one.
        const loading = page.locator('[data-testid="loading-select"]');
        await expect(loading.locator(trigger)).toHaveText("Loading...");
        await expect(loading.locator(trigger)).toHaveAttribute("aria-busy", "true");
        await loading.locator(trigger).click({ force: true });
        await expect(loading.locator(content)).toHaveCount(0);
    });
});

test.describe("remote options", () => {
    const remote = '[data-testid="remote"]';

    test("a picker over 100,000 projects has a search field and asks the server, a page at a time", async ({ page }) => {
        await open(page);
        await at(page, remote, trigger).click();
        await expect(page.locator(`${content} ${search}`)).toBeVisible();
        await expect(page.locator(`${content} ${options}`)).toHaveCount(40); // first page, rendered a chunk at a time
        expect(await read(page, "__projectCalls")).toEqual([{ query: "", cursor: null }]);

        await page.locator(`${content} ${search}`).pressSequentially("99999", { delay: 10 });
        await expect(page.locator(`${content} ${options}`)).toHaveCount(1);
        await expect(page.locator(`${content} ${options}`).first()).toHaveText(/Project 99999/);
        const calls = await read(page, "__projectCalls");
        expect(calls.at(-1)).toEqual({ query: "99999", cursor: null });
        expect(calls.length).toBeLessThan(4); // debounced, not one request per letter

        await page.keyboard.press("Enter");
        await expect.poll(() => read(page, "__project")).toBe("p99999");
        await expect(at(page, remote, "[data-enigma-select-value]")).toHaveText("Project 99999");
    });

    test("scrolling to the end loads the next page, and the DOM stays bounded", async ({ page }) => {
        await open(page);
        await at(page, remote, trigger).click();
        const list = page.locator(`${content} [data-enigma-select-list]`);
        await expect(page.locator(`${content} ${options}`)).toHaveCount(40);
        for (let round = 0; round < 6; round++) {
            await list.evaluate((node) => { node.scrollTop = node.scrollHeight; });
            await page.waitForTimeout(80);
        }
        const cursors = (await read(page, "__projectCalls")).map((call) => call.cursor);
        expect(cursors).toContain("50");
        expect(cursors).toContain("100");
        expect(await page.locator(`${content} ${options}`).count()).toBeLessThanOrEqual(500);
    });

    test("ArrowDown past the last loaded row fetches the next page", async ({ page }) => {
        await open(page);
        await at(page, remote, trigger).click();
        await expect(page.locator(`${content} ${options}`)).toHaveCount(40);
        for (let index = 0; index < 45; index++) await page.keyboard.press("ArrowDown");
        await expect.poll(async () => (await read(page, "__projectCalls")).some((call) => call.cursor === "50")).toBe(true);
    });
});
