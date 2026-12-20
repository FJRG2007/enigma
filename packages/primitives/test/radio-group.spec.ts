import { test, expect, type Page } from "@playwright/test";

/**
 * The radio group, driven the way people use one: a click on the label, the keyboard alone,
 * a form that posts and resets, and a column too narrow for its labels.
 *
 * The items are native radios, so most of what is asserted here is the platform's behaviour
 * surviving the restyle and the React state: a group that looks right but no longer moves on
 * the arrow keys, or posts nothing, is the failure this file exists to catch.
 */

interface FixtureWindow extends Window {
    __ready: boolean;
    __status: string | null;
    __changes: string[];
    __posted: string | null;
    __submits: number;
}

const status = '[data-testid="status"]';
const plan = '[data-testid="plan"]';

async function open(page: Page): Promise<void> {
    await page.goto("/test/fixture/radio-group-react.html");
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__ready === true);
}

async function read<K extends keyof FixtureWindow>(page: Page, key: K): Promise<FixtureWindow[K]> {
    return page.evaluate((name) => (window as unknown as Record<string, unknown>)[name], key) as Promise<FixtureWindow[K]>;
}

const radio = (page: Page, root: string, name: string) => page.locator(root).getByRole("radio", { name, exact: true });

test.describe("RadioGroup", () => {
    test("the group is named by its label and described by its description", async ({ page }) => {
        await open(page);
        const group = page.getByRole("radiogroup", { name: "Status" });
        await expect(group).toHaveCount(1);
        await expect(group).toHaveAccessibleDescription("Controls whether the rule evaluates incoming traffic.");
        await expect(radio(page, status, "Paused")).toHaveAccessibleDescription("Kept, but skipped until resumed.");
        await expect(page.locator(status).getByRole("radio")).toHaveCount(4);
        await expect(radio(page, status, "Active")).toBeChecked();
    });

    test("a click anywhere on the item chooses it, and choosing the chosen one reports nothing", async ({ page }) => {
        await open(page);
        await page.locator(status).getByText("Disabled", { exact: true }).click();
        await expect(radio(page, status, "Disabled")).toBeChecked();
        await expect(page.locator(`${status} [data-enigma-radio-item][data-checked]`)).toHaveText("Disabled");
        expect(await read(page, "__status")).toBe("disabled");

        await page.locator(status).getByText("Disabled", { exact: true }).click();
        expect(await read(page, "__changes")).toEqual(["disabled"]);
    });

    test("a disabled item cannot be chosen by the pointer", async ({ page }) => {
        await open(page);
        await page.locator(status).getByText("Archived", { exact: true }).click({ force: true });
        await expect(radio(page, status, "Archived")).not.toBeChecked();
        expect(await read(page, "__changes")).toEqual([]);
    });

    test("Tab lands on the chosen item, the arrows choose, skip disabled items and wrap, and one Tab leaves", async ({ page }) => {
        await open(page);
        await page.locator("body").click({ position: { x: 1, y: 1 } });
        await page.keyboard.press("Tab");
        await expect(radio(page, status, "Active")).toBeFocused();

        await page.keyboard.press("ArrowDown");
        await expect(radio(page, status, "Paused")).toBeChecked();
        await page.keyboard.press("ArrowDown");
        // Archived is disabled: the arrow goes past it.
        await expect(radio(page, status, "Disabled")).toBeChecked();
        await expect(radio(page, status, "Disabled")).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(radio(page, status, "Active")).toBeChecked();
        await page.keyboard.press("ArrowUp");
        await expect(radio(page, status, "Disabled")).toBeChecked();
        expect(await read(page, "__changes")).toEqual(["paused", "disabled", "active", "disabled"]);

        await page.keyboard.press("Tab");
        await expect(page.locator("#reset-status")).toBeFocused();
    });

    test("a controlled value of null leaves nothing chosen, and Tab then lands on the first item", async ({ page }) => {
        await open(page);
        await page.locator("#reset-status").click();
        await expect(page.locator(`${status} input:checked`)).toHaveCount(0);
        await expect(page.locator(`${status} [data-checked]`)).toHaveCount(0);
        await page.locator("body").click({ position: { x: 1, y: 1 } });
        await page.keyboard.press("Tab");
        await expect(radio(page, status, "Active")).toBeFocused();
    });

    test("required blocks the submit, the choice posts under its name, and reset clears it", async ({ page }) => {
        await open(page);
        await expect(page.getByRole("radiogroup", { name: "Plan" })).toHaveAttribute("aria-required", "true");
        await expect(page.locator(`${plan} [data-enigma-radio-group-required]`)).toHaveText("*");

        await page.locator("#submit").click();
        expect(await read(page, "__submits")).toBe(0);

        await page.locator(plan).getByText("Pro", { exact: true }).click();
        await page.locator("#submit").click();
        expect(await read(page, "__submits")).toBe(1);
        expect(await read(page, "__posted")).toBe("pro");

        await page.locator("#reset").click();
        await expect(page.locator(`${plan} input:checked`)).toHaveCount(0);
        await expect(page.locator(`${plan} [data-checked]`)).toHaveCount(0);
        // Still a working field after the reset, not a stale one.
        await page.locator(plan).getByText("Free", { exact: true }).click();
        await expect(radio(page, plan, "Free")).toBeChecked();
        await expect(page.locator(`${plan} [data-checked]`)).toHaveText("Free");
    });

    test("two groups never share a name", async ({ page }) => {
        await open(page);
        const names = await page.locator("input[data-enigma-radio-input]").evaluateAll((inputs) => [...new Set(inputs.map((input) => (input as HTMLInputElement).name))]);
        expect(names).toHaveLength(4);
    });

    test("the theme is injected once and replaces the operating system's dot", async ({ page }) => {
        await open(page);
        await expect(page.locator("style[data-enigma-radio-group-styles]")).toHaveCount(1);
        const look = await radio(page, status, "Active").evaluate((input) => {
            const style = getComputedStyle(input);
            return { appearance: style.appearance, width: style.width, radius: style.borderTopLeftRadius, background: style.backgroundColor };
        });
        expect(look.appearance).toBe("none");
        expect(look.width).toBe("18px");
        expect(look.radius).toBe("999px");
        expect(look.background).not.toBe("rgba(0, 0, 0, 0)");
    });

    test("an error marks the group invalid and is announced with it", async ({ page }) => {
        await open(page);
        const group = page.getByRole("radiogroup", { name: "Region" });
        await expect(group).toHaveAttribute("aria-invalid", "true");
        await expect(group).toHaveAccessibleDescription("Choose a region to continue.");
    });

    test("long labels in a narrow column wrap instead of overflowing", async ({ page }) => {
        await open(page);
        const layout = await page.locator('[data-testid="narrow"]').evaluate((group) => {
            const box = group.getBoundingClientRect();
            const items = [...group.querySelectorAll("[data-enigma-radio-item], [data-enigma-radio-group-label]")].map((node) => node.getBoundingClientRect());
            const tops = new Set([...group.querySelectorAll("[data-enigma-radio-item]")].map((node) => Math.round(node.getBoundingClientRect().top)));
            return {
                overflow: group.scrollWidth > group.clientWidth,
                outside: items.filter((rect) => rect.right > box.right + 0.5 || rect.left < box.left - 0.5).length,
                rows: tops.size
            };
        });
        expect(layout.overflow).toBe(false);
        expect(layout.outside).toBe(0);
        expect(layout.rows).toBeGreaterThan(1);
    });
});
