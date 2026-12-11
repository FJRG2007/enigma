import { test, expect, type Page } from "@playwright/test";

/**
 * The tooltip layer, measured in a real browser.
 *
 * The native tooltip is drawn by the browser outside the page, so no test can see it directly.
 * What can be proved is the precondition for it: while the pointer is on a trigger, the trigger
 * HAS NO `title` - and a browser cannot show a title the element does not have. Every test
 * that hovers therefore also asserts the attribute is gone, and comes back afterwards.
 */

const bubble = "[data-enigma-tooltip-content]";
const open = `${bubble}[data-open]`;

interface FixtureWindow extends Window {
    __ready: boolean;
    __layer: { destroy(): void; };
}

async function load(page: Page, path = "/test/fixture/tooltip.html"): Promise<void> {
    await page.goto(path);
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__ready === true);
    // Headless Chromium starts the pointer at (0, 0), on top of the fixture's top-left trigger:
    // left there, a real tooltip opens under any test that waits.
    await rest(page);
}

async function rest(page: Page): Promise<void> {
    await page.mouse.move(5, 700);
}

test.describe("Tooltip layer", () => {
    test("a title is shown as the styled tooltip, never left for the browser", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        // Stashed on arrival, before the delay is over: the browser has nothing to show.
        await expect(page.locator("#save")).not.toHaveAttribute("title", /.*/);
        await expect(page.locator("#save")).toHaveAttribute("data-enigma-tooltip-title", "Save the draft");
        await expect(page.locator(open)).toHaveText("Save the draft");
        await expect(page.locator(open)).toHaveAttribute("role", "tooltip");
        // Styled, from the injected theme - not a transparent line of text.
        const background = await page.locator(open).evaluate((element) => getComputedStyle(element).backgroundColor);
        expect(background).not.toBe("rgba(0, 0, 0, 0)");
        // Described by it while open, and the description it already had is kept.
        await expect(page.locator("#save")).toHaveAttribute("aria-describedby", "hint enigma-tooltip");

        await rest(page);
        await expect(page.locator(open)).toHaveCount(0);
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the draft");
        await expect(page.locator("#save")).not.toHaveAttribute("data-enigma-tooltip-title", /.*/);
        await expect(page.locator("#save")).toHaveAttribute("aria-describedby", "hint");
    });

    test("waits for the delay, then sweeps to the next trigger without paying it again", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await page.waitForTimeout(150);
        await expect(page.locator(open)).toHaveCount(0);
        await expect(page.locator(open)).toHaveText("Save the draft");

        const moved = Date.now();
        await page.hover("#copy");
        await expect(page.locator(open)).toHaveText("Copy");
        expect(Date.now() - moved).toBeLessThan(250);
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the draft");
    });

    test("opens at once on keyboard focus and closes when focus moves on", async ({ page }) => {
        await load(page);
        await page.locator("#edge").focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await expect(page.locator("#save")).toBeFocused();
        await expect(page.locator(open)).toHaveText("Save the draft");
        await page.keyboard.press("Tab");
        await expect(page.locator(open)).toHaveText("Copy");
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the draft");
    });

    test("keyboard focus moving elsewhere never hands the title back under the resting pointer", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await expect(page.locator(open)).toHaveText("Save the draft");
        await page.keyboard.press("Tab");
        await expect(page.locator(open)).toHaveText("At the top edge");
        // The mouse is still on Save: given back now, its title would draw the native box.
        await expect(page.locator("#save")).not.toHaveAttribute("title", /.*/);
        await rest(page);
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the draft");
    });

    test("a mouse click that focuses does not open it on focus", async ({ page }) => {
        await load(page);
        await page.click("#copy");
        await expect(page.locator("#copy")).toBeFocused();
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
    });

    test("a text field focused by a click keeps its title and opens nothing", async ({ page }) => {
        await load(page);
        await page.click("label[for=code]");
        await expect(page.locator("#code")).toBeFocused();
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
        await expect(page.locator("#code")).toHaveAttribute("title", "Four digits");
    });

    test("styles: false from a later holder keeps the default sheet out", async ({ page }) => {
        await load(page);
        await page.evaluate(() => {
            const win = window as unknown as FixtureWindow & { __createTooltips(options?: object): unknown; };
            win.__layer.destroy();
            win.__createTooltips();
            win.__createTooltips({ styles: false });
        });
        await page.hover("#save");
        await expect(page.locator(open)).toHaveText("Save the draft");
        await expect(page.locator("style[data-enigma-tooltip-styles]")).toHaveCount(0);
    });

    test("Escape and a press dismiss it, and it stays dismissed while the pointer is on the trigger", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await expect(page.locator(open)).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.locator(open)).toHaveCount(0);
        await page.mouse.move(...(await center(page, "#save", 3)));
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
        // Still stashed: dismissing must not hand the title back to the browser under the pointer.
        await expect(page.locator("#save")).not.toHaveAttribute("title", /.*/);

        await rest(page);
        await page.hover("#copy");
        await expect(page.locator(open)).toBeVisible();
        await page.mouse.down();
        await page.mouse.up();
        await expect(page.locator(open)).toHaveCount(0);
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
    });

    test("can be hovered without closing", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await expect(page.locator(open)).toBeVisible();
        await page.mouse.move(...(await center(page, open)), { steps: 4 });
        await page.waitForTimeout(300);
        await expect(page.locator(open)).toBeVisible();
    });

    test("stays inside the window: flips below at the top edge, shifts in at the right one", async ({ page }) => {
        await load(page);
        await page.hover("#edge");
        await expect(page.locator(open)).toHaveAttribute("data-side", "bottom");
        const edge = (await page.locator("#edge").boundingBox())!;
        const below = (await page.locator(open).boundingBox())!;
        expect(below.y).toBeGreaterThanOrEqual(edge.y + edge.height);

        await page.hover("#right-edge");
        await expect(page.locator(open)).toHaveAttribute("data-side", "top");
        const box = (await page.locator(open).boundingBox())!;
        const width = page.viewportSize()!.width;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width - 7);
    });

    test("is centered above an ordinary trigger", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await expect(page.locator(open)).toHaveAttribute("data-side", "top");
        const trigger = (await page.locator("#save").boundingBox())!;
        const box = (await page.locator(open).boundingBox())!;
        expect(Math.abs((box.x + box.width / 2) - (trigger.x + trigger.width / 2))).toBeLessThan(1.5);
        expect(box.y + box.height).toBeLessThanOrEqual(trigger.y);
    });

    test("covers a disabled control, which is where a reason is usually written", async ({ page }) => {
        await load(page);
        await page.mouse.move(...(await center(page, "#disabled")));
        await expect(page.locator(open)).toHaveText("Nothing to save");
    });

    test("reads the explicit attribute, inherits an ancestor's title, and respects an empty one", async ({ page }) => {
        await load(page);
        await page.hover("#explicit");
        await expect(page.locator(open)).toHaveText("Explicit text");

        await page.hover("#child");
        await expect(page.locator(open)).toHaveText("Parent title");
        await expect(page.locator("#parent")).not.toHaveAttribute("title", /.*/);

        await rest(page);
        await page.waitForTimeout(350);
        await page.hover("#empty");
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
    });

    test("opens only when it says something the screen does not", async ({ page }) => {
        await load(page);
        // A title the trigger already shows in full opens nothing - and the browser's box is
        // kept away all the same, because the title is still stashed while the pointer rests.
        for (const id of ["#plain", "#fits"]) {
            await page.hover(id);
            await page.waitForTimeout(450);
            await expect(page.locator(open)).toHaveCount(0);
            await expect(page.locator(id)).not.toHaveAttribute("title", /.*/);
            await rest(page);
            await page.waitForTimeout(350);
        }
        await expect(page.locator("#plain")).toHaveAttribute("title", "Plain");

        // The same text, cut by its own box, by the block an inline trigger sits in, or kept
        // for screen readers only: the tooltip is the only place it can be read.
        await page.hover("#cut");
        await expect(page.locator(open)).toHaveText("A name far too long for the narrow cell it sits in");
        await rest(page);
        // Inside the visible part: the span runs on under the block that cuts it.
        await page.hover("#cut-inline", { position: { x: 20, y: 5 } });
        await expect(page.locator(open)).toHaveText("Another value too long to fit");
        await rest(page);
        await page.hover("#sr");
        await expect(page.locator(open)).toHaveText("Delete");
    });

    test("a repeat means the whole text, and any cut counts", async ({ page }) => {
        await load(page);
        // A title that is only part of a word or phrase on screen still says something new.
        await page.hover("#part");
        await expect(page.locator(open)).toHaveText("Saved");
        await rest(page);
        await page.waitForTimeout(350);
        // The same text held by a child element is a repeat.
        await page.hover("#nested");
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
        await rest(page);
        await page.waitForTimeout(350);

        await page.evaluate(() => {
            const sliver = document.getElementById("sliver")!;
            const range = document.createRange();
            range.selectNodeContents(sliver);
            sliver.style.width = `${range.getBoundingClientRect().width - 0.4}px`;
            const deep = document.getElementById("deep")!;
            for (let index = 0; index < 250; index++) deep.append(document.createElement("i"));
            const cut = document.createElement("span");
            cut.textContent = "Deep value";
            cut.style.cssText = "display: inline-block; width: 30px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";
            deep.append(cut);
        });
        const sliver = await page.locator("#sliver").evaluate((element) => [element.scrollWidth, element.clientWidth]);
        expect(sliver[0]).toBe(sliver[1]);
        // Cut by less than a pixel: the rounded sizes match, the ellipsis is still drawn.
        await page.hover("#sliver");
        await expect(page.locator(open)).toHaveText("Sliver");
        await rest(page);
        await page.waitForTimeout(350);
        // The cut value sits past the first two hundred descendants.
        await page.hover("#deep", { position: { x: 5, y: 5 } });
        await expect(page.locator(open)).toHaveText("Deep value");
    });

    test("an ignored region is left to the browser", async ({ page }) => {
        await load(page);
        await page.hover("#ignored");
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
        await expect(page.locator("#ignored")).toHaveAttribute("title", "Left to the browser");
    });

    test("a title rewritten while open is taken and shown, never left on the element", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await expect(page.locator(open)).toHaveText("Save the draft");
        await page.evaluate(() => document.getElementById("save")!.setAttribute("title", "Save the final version"));
        await expect(page.locator(open)).toHaveText("Save the final version");
        await expect(page.locator("#save")).not.toHaveAttribute("title", /.*/);
        await rest(page);
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the final version");
    });

    test("a trigger removed while open takes its tooltip with it", async ({ page }) => {
        await load(page);
        await page.hover("#doomed");
        await expect(page.locator(open)).toBeVisible();
        await page.evaluate(() => document.getElementById("doomed")!.remove());
        await expect(page.locator(open)).toHaveCount(0);
    });

    test("never opens for touch", async ({ page }) => {
        await load(page);
        await page.locator("#save").dispatchEvent("pointerover", { pointerType: "touch", bubbles: true });
        await page.waitForTimeout(450);
        await expect(page.locator(open)).toHaveCount(0);
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the draft");
    });

    test("inside a modal dialog it is portaled into the dialog, escapes its clipping and is painted on top", async ({ page }) => {
        await load(page);
        await page.click("#open-dialog");
        await page.hover("#in-dialog");
        await expect(page.locator(open)).toHaveText("Inside the dialog");
        expect(await page.locator(open).evaluate((element) => element.parentElement?.id)).toBe("dialog");
        const hit = await page.locator(open).evaluate((element) => {
            const box = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        });
        expect(hit).toBe(true);
        // Placed against the trigger even though the dialog's transform re-parents `fixed`.
        const trigger = (await page.locator("#in-dialog").boundingBox())!;
        const box = (await page.locator(open).boundingBox())!;
        expect(Math.abs((box.x + box.width / 2) - (trigger.x + trigger.width / 2))).toBeLessThan(1.5);
        // Above the trigger, which is outside the dialog's own box - the part an in-dialog
        // fixed element was clipped at by the dialog's overflow.
        expect(box.y + box.height).toBeLessThanOrEqual(trigger.y);
        // Hoverable there too: a tooltip outside the dialog would be inert.
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
        await page.waitForTimeout(300);
        await expect(page.locator(open)).toBeVisible();
    });

    test("stopping the layer gives every title back", async ({ page }) => {
        await load(page);
        await page.hover("#save");
        await expect(page.locator(open)).toBeVisible();
        await page.evaluate(() => (window as unknown as FixtureWindow).__layer.destroy());
        await expect(page.locator(bubble)).toHaveCount(0);
        await expect(page.locator("#save")).toHaveAttribute("title", "Save the draft");
        expect(await page.evaluate(() => document.documentElement.hasAttribute("data-enigma-tooltips"))).toBe(false);
    });
});

test.describe("Tooltip in React", () => {
    test("<Tooltips /> serves titles React renders, and follows a title React rewrites while open", async ({ page }) => {
        await load(page, "/test/fixture/tooltip-react.html");
        await page.hover("#counter");
        await expect(page.locator(open)).toHaveText("Pressed 0 times");
        await page.click("#counter");
        // The press dismisses it; the re-render writes a new title that must not reach the browser.
        await expect(page.locator(open)).toHaveCount(0);
        await page.waitForTimeout(100);
        await expect(page.locator("#counter")).not.toHaveAttribute("title", /.*/);
        await rest(page);
        await expect(page.locator("#counter")).toHaveAttribute("title", "Pressed 1 times");
    });

    test("<Tooltip> answers a press with its new content (Copy -> Copied)", async ({ page }) => {
        await load(page, "/test/fixture/tooltip-react.html");
        await page.hover("#copy");
        await expect(page.locator(open)).toHaveText("Copy link");
        // A real press: it dismisses the tooltip, and the content it changes brings it back.
        await page.click("#copy");
        await expect(page.locator(open)).toHaveText("Copied");
    });

    test("a React re-render while the tooltip is open does not bring the native title back", async ({ page }) => {
        await load(page, "/test/fixture/tooltip-react.html");
        await page.hover("#rerender");
        await expect(page.locator(open)).toHaveText("Count is 0");
        await page.evaluate(() => (document.getElementById("bump") as HTMLButtonElement).click());
        await expect(page.locator(open)).toHaveText("Count is 1");
        await expect(page.locator("#rerender")).not.toHaveAttribute("title", /.*/);
    });
});

async function center(page: Page, selector: string, offset = 0): Promise<[number, number]> {
    const box = (await page.locator(selector).boundingBox())!;
    return [box.x + box.width / 2 + offset, box.y + box.height / 2];
}
