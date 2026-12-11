import { TOOLTIP_STYLES } from "@/core/tooltip-styles";
import { placeFloating, measureFrame, floatingContainer } from "@/core/floating";

/**
 * Every `title` on the page, drawn as the product's tooltip instead of the browser's grey box.
 *
 * The native tooltip cannot be styled, positioned, themed or delayed, it appears after about a
 * second with no keyboard equivalent, and it looks different in every browser - which is why it
 * keeps being reported as "the ugly rectangle". The usual fix is a tooltip component wrapped
 * around each trigger, which is a change at every call site and is forgotten at the next one.
 * This is the other shape: ONE delegated layer for the whole document. Mount it once
 * (`createTooltips()`, or `<Tooltips />` in React) and every `title` already in the markup -
 * and every one written later - renders through it. Nothing at the call site changes, so an
 * icon button keeps the `aria-label` + `title` pair the frontend policy asks for.
 *
 * How the native box is kept away: the moment the pointer reaches an element with a `title`,
 * the attribute is moved to `data-enigma-tooltip-title` and put back when the pointer leaves.
 * The browser only shows a title the element still has when its own delay runs out, so it
 * never gets the chance. jQuery UI's tooltip has worked the same way for over a decade. While
 * the styled one is up, the trigger points at it with `aria-describedby`, so the description
 * the title gave a screen reader is not lost in the meantime.
 *
 * `data-enigma-tooltip="..."` gives a tooltip with no `title` at all (what `<Tooltip>` writes),
 * `data-enigma-tooltip-ignore` on an element or region leaves its titles to the browser.
 *
 * Behavior, each with the reason:
 *
 * - Opens after `delay` (500 ms) on hover, at once on KEYBOARD focus (`:focus-visible`) - the
 *   native one never shows on focus at all. A mouse click that focuses does not open it.
 * - Moving from one tooltip to the next within `skipDelay` opens the next at once: a toolbar is
 *   read by sweeping across it, and paying the delay on every icon makes that unusable.
 * - Hoverable and dismissible (WCAG 1.4.13): the pointer can cross onto the tooltip without it
 *   closing (`hideDelay` covers the gap), and Escape closes it without moving anything.
 * - A press closes it, and it stays closed until the pointer leaves - a tooltip reappearing
 *   over the menu or dialog the press just opened is the bug that otherwise follows.
 * - Never on touch: there is no hover to end it, and the native one never shows there either.
 * - Only when it says something the screen does not: a title the trigger already shows in full
 *   ("Save" on a Save button, a name cell titled with a name that fits) opens nothing. The same
 *   title opens as soon as the text is cut - ellipsis, line clamp, `sr-only` - so a truncated
 *   value keeps its full text one hover away.
 * - A trigger that disappears (the row it was on was deleted) takes its tooltip with it.
 * - Placed above the trigger, centered, flipped below when there is no room above, kept inside
 *   the window.
 * - Drawn in the TOP LAYER (`popover="manual"`) where the browser has the Popover API. A
 *   tooltip is exactly what sits on the edge of a small surface - the close button of a dialog,
 *   a cell of a scrolling table - and any other placement is clipped by that surface's
 *   `overflow` or shifted by its centering `transform`. It is still appended INSIDE the open
 *   dialog it was raised from: outside a modal dialog every element is inert, and an inert
 *   tooltip cannot be hovered. Without the API it falls back to a fixed element in that same
 *   container, measured with `measureFrame`.
 */

export interface TooltipsOptions {
    /** Hover time before a tooltip opens, in ms. Default 500. */
    delay?: number;
    /** After one closes, the next opens at once for this long, in ms. Default 300. */
    skipDelay?: number;
    /** Grace period for the pointer to cross from the trigger onto the tooltip, in ms. Default 120. */
    hideDelay?: number;
    /** Distance between the trigger and the tooltip, in px. Default 6. */
    gap?: number;
    /** Closest the tooltip comes to the window's edge, in px. Default 8. */
    margin?: number;
    /** Inject the baseline theme (`TOOLTIP_STYLES`). Default true. */
    styles?: boolean;
}

export interface TooltipsInstance {
    /** Releases this caller's hold; the layer stops when the last one lets go. */
    destroy(): void;
}

/** Where a title is kept while the styled tooltip stands in for it. */
export const TOOLTIP_STASH = "data-enigma-tooltip-title";
const SOURCE = `[title], [data-enigma-tooltip], [${TOOLTIP_STASH}]`;
// A title on these is not a hover tooltip: a frame's accessible name, a stylesheet's set name.
const NOT_A_TOOLTIP = "iframe, frame, link, style, meta, html, head, body";
const ACTIVE_MARK = "data-enigma-tooltips";
const TOP_LAYER = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
const BUBBLE_ID = "enigma-tooltip";

const config: Required<TooltipsOptions> = { delay: 500, skipDelay: 300, hideDelay: 120, gap: 6, margin: 8, styles: true };
let holders = 0;
let stop: (() => void) | null = null;

/**
 * Start the tooltip layer for the document, or join the one already running.
 *
 * Reference-counted, so `<Tooltips />` at the root and any number of `<Tooltip>`s can each
 * hold it without starting a second layer; options passed by any caller update the shared
 * configuration. Safe to call during a server render, where it does nothing.
 */
export function createTooltips(options: TooltipsOptions = {}): TooltipsInstance {
    if (typeof document === "undefined") return { destroy() { } };
    for (const [key, value] of Object.entries(options)) if (value !== undefined) (config as Record<string, unknown>)[key] = value;
    holders++;
    // A second copy of the package (a vendored recipe beside the dependency) would start a
    // second layer, and two layers fighting over one title show two tooltips.
    if (!stop && !document.documentElement.hasAttribute(ACTIVE_MARK)) stop = start();
    let released = false;
    return {
        destroy() {
            if (released) return;
            released = true;
            holders--;
            if (holders === 0 && stop) {
                stop();
                stop = null;
            }
        }
    };
}

/** The sheet, once, ahead of everything the document already has. */
function injectStyles(): void {
    if (document.querySelector("style[data-enigma-tooltip-styles]")) return;
    const element = document.createElement("style");
    element.setAttribute("data-enigma-tooltip-styles", "");
    element.textContent = TOOLTIP_STYLES;
    document.head.prepend(element);
}

/** The text a trigger shows: the explicit attribute first, then its title wherever it is kept. */
export function tooltipText(element: Element): string {
    const explicit = element.getAttribute("data-enigma-tooltip");
    if (explicit !== null) return explicit.trim();
    return (element.getAttribute("title") ?? element.getAttribute(TOOLTIP_STASH) ?? "").trim();
}

/** Whitespace and case do not make two texts different to a reader. */
function plain(text: string): string {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Whether the trigger, or what it is laid out in, cuts its own content: an ellipsis, a line
 * clamp, an `sr-only` span, a fixed box the text spills out of. An inline trigger is measured
 * by the block it sits in, because that block is where `text-overflow` cuts it.
 */
function clipped(element: HTMLElement): boolean {
    let box: Element | null = element;
    while (box instanceof HTMLElement && box.clientWidth === 0 && box.parentElement) box = box.parentElement;
    if (box instanceof HTMLElement && overflows(box)) return true;
    return some(descendants(element), overflows);
}

/** Overflow by a fraction of a pixel still draws an ellipsis while the rounded sizes match. */
function overflows(each: HTMLElement): boolean {
    if (each.clientWidth === 0) return false;
    if (each.scrollWidth > each.clientWidth || each.scrollHeight > each.clientHeight) return true;
    if (each.scrollWidth < each.clientWidth || !each.firstChild) return false;
    const range = document.createRange();
    range.selectNodeContents(each);
    const style = getComputedStyle(each);
    const inner = each.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
    return range.getBoundingClientRect().width > inner + 0.01;
}

/** The first elements inside a trigger, walked lazily so a large body costs no more than the cap. */
function* descendants(element: HTMLElement, cap = 200): Generator<HTMLElement> {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(), seen = 0; node && seen < cap; node = walker.nextNode(), seen++) {
        if (node instanceof HTMLElement) yield node;
    }
}

function some(items: Iterable<HTMLElement>, test: (each: HTMLElement) => boolean): boolean {
    for (const each of items) if (test(each)) return true;
    return false;
}

/**
 * True when the tooltip would only repeat what the trigger already shows in full: a "Save"
 * button titled "Save", a name cell titled with the name it fits. A tooltip earns its place
 * by carrying what the screen does not - the name of an icon-only control, the rest of a
 * truncated value, the reason a control is blocked - so a repeat is skipped, and the same
 * text comes back the moment it no longer fits.
 */
function redundantTooltip(element: Element, text: string): boolean {
    if (!(element instanceof HTMLElement)) return false;
    const wanted = plain(text);
    if (!wanted) return false;
    const repeats = (each: HTMLElement) => plain(each.innerText ?? "") === wanted;
    const shown = repeats(element) || some(descendants(element), repeats);
    return shown && !clipped(element);
}

/** Takes the title off so the browser has nothing to show, keeping it to put back. */
function stash(element: Element): void {
    const title = element.getAttribute("title");
    if (title === null) return;
    element.setAttribute(TOOLTIP_STASH, title);
    element.removeAttribute("title");
}

/**
 * Puts the title back. Skipped when the page set a NEW title meanwhile - a framework
 * re-rendering the element writes the current value, and the stashed one is older.
 */
function unstash(element: Element): void {
    const title = element.getAttribute(TOOLTIP_STASH);
    if (title === null) return;
    element.removeAttribute(TOOLTIP_STASH);
    if (!element.hasAttribute("title")) element.setAttribute("title", title);
}

function start(): () => void {
    const root = document.documentElement;
    root.setAttribute(ACTIVE_MARK, "");

    let bubble: HTMLElement | null = null;
    let trigger: Element | null = null;
    let via: "pointer" | "focus" = "pointer";
    let shown = false;
    let suppressed = false;
    let warmUntil = 0;
    let openTimer = 0;
    let hideTimer = 0;
    let watch = 0;
    let pointerFocus = false;
    // Let go of while the pointer still rested on them; their titles come back on pointerleave.
    const parked = new Set<Element>();

    const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => {
        if (!trigger) return;
        // The page wrote a title back while we hold it (a re-render): take the new one.
        if (trigger.hasAttribute("title")) stash(trigger);
        // A press closed it, and the press is what changed the explicit text ("Copy" ->
        // "Copied"): that answer is the reason the text changed, so it is shown at once.
        // A changing TITLE does not reopen it; that is usually a re-render, not an answer.
        if (!shown && suppressed && records.some((record) => record.attributeName === "data-enigma-tooltip")) {
            suppressed = false;
            show();
            return;
        }
        if (!shown || !bubble) return;
        const text = tooltipText(trigger);
        if (!text || redundantTooltip(trigger, text)) return hide();
        if (bubble.textContent !== text) {
            bubble.textContent = text;
            place();
        }
    });

    function sourceOf(target: EventTarget | null): Element | null {
        if (!(target instanceof Element)) return null;
        if (bubble?.contains(target) || target.closest("[data-enigma-tooltip-ignore]")) return null;
        const element = target.closest(SOURCE);
        return element && !element.matches(NOT_A_TOOLTIP) ? element : null;
    }

    function ensureBubble(): HTMLElement {
        if (bubble) return bubble;
        bubble = document.createElement("div");
        bubble.id = BUBBLE_ID;
        bubble.setAttribute("role", "tooltip");
        bubble.setAttribute("data-enigma-tooltip-content", "");
        if (TOP_LAYER) bubble.setAttribute("popover", "manual");
        return bubble;
    }

    function place(): void {
        if (!trigger || !bubble) return;
        const rect = trigger.getBoundingClientRect();
        // In the top layer `fixed` is the viewport whatever the ancestors do; the probe would
        // measure the dialog's transform, which no longer applies.
        const root = document.documentElement;
        const frame = TOP_LAYER
            ? { x: 0, y: 0, boundary: { left: 0, top: 0, right: root.clientWidth || window.innerWidth, bottom: root.clientHeight || window.innerHeight } }
            : measureFrame(bubble);
        const width = bubble.offsetWidth;
        const height = bubble.offsetHeight;
        // Centered: the anchor handed to the shared placement is the tooltip's own width,
        // centered on the trigger, so its edge rules (flip, then keep inside) apply unchanged.
        const center = rect.left + rect.width / 2;
        const anchor = { left: center - width / 2, right: center + width / 2, top: rect.top, bottom: rect.bottom };
        const roomAbove = rect.top - config.gap - frame.boundary.top - config.margin;
        const placed = placeFloating(anchor, { width, height }, {
            boundary: frame.boundary, margin: config.margin, gap: config.gap, side: height <= roomAbove ? "top" : "auto"
        });
        bubble.style.left = `${placed.left - frame.x}px`;
        bubble.style.top = `${placed.top - frame.y}px`;
        bubble.setAttribute("data-side", placed.side);
    }

    function describe(on: boolean): void {
        if (!trigger) return;
        const ids = (trigger.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((id) => id && id !== BUBBLE_ID);
        if (on) ids.push(BUBBLE_ID);
        if (ids.length) trigger.setAttribute("aria-describedby", ids.join(" "));
        else trigger.removeAttribute("aria-describedby");
    }

    function show(): void {
        if (!trigger || !trigger.isConnected) return;
        if (config.styles) injectStyles();
        stash(trigger);
        const text = tooltipText(trigger);
        // The title stays stashed either way, so the browser does not draw the repeat instead.
        if (!text || redundantTooltip(trigger, text)) return;
        const element = ensureBubble();
        element.textContent = text;
        const host = floatingContainer(trigger) ?? document.body;
        if (element.parentElement !== host) host.appendChild(element);
        if (TOP_LAYER && !element.matches(":popover-open")) element.showPopover();
        place();
        element.setAttribute("data-open", "");
        shown = true;
        describe(true);
        // A trigger removed from the page fires no pointerout; without this its tooltip
        // would stay on screen over whatever replaced it.
        watch = window.setInterval(() => { if (trigger && !trigger.isConnected) leave(); }, 250);
    }

    /** Hides the tooltip and keeps the trigger: the title stays stashed while the pointer is on it. */
    function hide(): void {
        clearTimeout(openTimer);
        clearTimeout(hideTimer);
        clearInterval(watch);
        if (shown) warmUntil = Date.now() + config.skipDelay;
        shown = false;
        bubble?.removeAttribute("data-open");
        if (TOP_LAYER && bubble?.matches(":popover-open")) bubble.hidePopover();
        describe(false);
    }

    /**
     * Gives a title back - but never under a resting pointer, where the browser would draw its
     * own box at once (focus moving to another trigger while the mouse stays put does this).
     */
    function release(element: Element): void {
        let hovered = false;
        try { hovered = element.isConnected && element.matches(":hover"); } catch { /* no :hover: give it back */ }
        if (!hovered) return unstash(element);
        parked.add(element);
        element.addEventListener("pointerleave", () => {
            parked.delete(element);
            if (element !== trigger) unstash(element);
        }, { once: true });
    }

    /** Hides it and lets go of the trigger, giving its title back. */
    function leave(): void {
        hide();
        observer?.disconnect();
        if (trigger) release(trigger);
        trigger = null;
        suppressed = false;
    }

    function enter(element: Element, how: "pointer" | "focus"): void {
        if (element === trigger) {
            clearTimeout(hideTimer);
            return;
        }
        leave();
        trigger = element;
        via = how;
        stash(element);
        observer?.observe(element, { attributes: true, attributeFilter: ["title", "data-enigma-tooltip"] });
        const wait = how === "focus" || Date.now() < warmUntil ? 0 : config.delay;
        openTimer = window.setTimeout(show, wait);
    }

    const onPointerOver = (event: PointerEvent): void => {
        if (event.pointerType === "touch") return;
        // Onto the tooltip itself: it is hoverable, so the close the gap scheduled is called off.
        if (bubble?.contains(event.target as Node)) return clearTimeout(hideTimer);
        const element = sourceOf(event.target);
        if (element && !(element === trigger && suppressed)) enter(element, "pointer");
    };

    const onPointerOut = (event: PointerEvent): void => {
        if (!trigger || via !== "pointer") return;
        const to = event.relatedTarget as Node | null;
        if (to && (trigger.contains(to) || bubble?.contains(to))) return;
        clearTimeout(openTimer);
        if (!shown) return leave();
        clearTimeout(hideTimer);
        hideTimer = window.setTimeout(leave, config.hideDelay);
    };

    const onPointerDown = (event: PointerEvent): void => {
        pointerFocus = true;
        if (!trigger || bubble?.contains(event.target as Node)) return;
        hide();
        suppressed = true;
    };

    const onFocusIn = (event: FocusEvent): void => {
        const target = event.target as Element | null;
        const element = sourceOf(target);
        if (!element || element !== target) return;
        let keyboard = false;
        try { keyboard = !pointerFocus && element.matches(":focus-visible"); } catch { /* an engine without the selector: treat as a click */ }
        if (keyboard) enter(element, "focus");
    };

    const onFocusOut = (event: FocusEvent): void => {
        if (trigger && via === "focus" && event.target === trigger) leave();
    };

    const onKeyDown = (event: KeyboardEvent): void => {
        pointerFocus = false;
        if (event.key !== "Escape" || !shown) return;
        hide();
        suppressed = true;
    };

    // Fixed coordinates do not follow a scroll, so the tooltip goes. The title stays stashed:
    // given back while the pointer still rests on the trigger, the browser would show its own
    // box there. The pointerout the scroll produces is what lets go of it.
    const onScroll = (event: Event): void => {
        if (!trigger || bubble?.contains(event.target as Node)) return;
        hide();
        suppressed = true;
    };
    const onAway = (): void => { if (trigger) leave(); };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("visibilitychange", onAway);
    window.addEventListener("resize", onAway);
    window.addEventListener("blur", onAway);

    return () => {
        leave();
        for (const element of parked) unstash(element);
        parked.clear();
        document.removeEventListener("pointerover", onPointerOver, true);
        document.removeEventListener("pointerout", onPointerOut, true);
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("focusin", onFocusIn, true);
        document.removeEventListener("focusout", onFocusOut, true);
        document.removeEventListener("keydown", onKeyDown, true);
        document.removeEventListener("scroll", onScroll, true);
        document.removeEventListener("visibilitychange", onAway);
        window.removeEventListener("resize", onAway);
        window.removeEventListener("blur", onAway);
        bubble?.remove();
        bubble = null;
        root.removeAttribute(ACTIVE_MARK);
    };
}
