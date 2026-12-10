/**
 * Where a floating panel goes: below or above the thing that opened it, inside the window.
 *
 * One function for every popup here - the select's list, the colour picker, the context menu
 * - because they are the same question with different anchors. The select and the picker
 * hang from a trigger's box; the context menu hangs from the pointer, which is the same box
 * with no size. `placeFloating` is pure arithmetic on rectangles; `floatingContainer` and
 * `measureFrame` are the two DOM questions every renderer asks before applying it (where to
 * portal, what `left: 0` means there), kept here so a renderer with no framework - the
 * tooltip layer - asks them the same way. The React half is `react/floating.ts`.
 */

/** A box in viewport coordinates, the shape `getBoundingClientRect()` returns. */
export interface FloatingRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export type FloatingSide = "top" | "bottom";

export interface FloatingOptions {
    /** The area the panel has to stay inside - the window, or less when something clips it. */
    boundary: FloatingRect;
    /** Kept clear of the boundary's edge, so a panel never sits flush against it. */
    margin?: number;
    /** Between the anchor and the panel. */
    gap?: number;
    /** A side the caller insists on. `"auto"` (the default) measures. */
    side?: FloatingSide | "auto";
}

export interface FloatingPlacement {
    left: number;
    top: number;
    side: FloatingSide;
    /**
     * The tallest the panel can be on that side without leaving the boundary. Applied as a
     * `max-height`, so a list longer than the room scrolls inside the panel instead of
     * running off the screen where its last rows cannot be reached.
     */
    maxHeight: number;
}

/**
 * Below when it fits, above when it does not and there is more room there.
 *
 * Flipped only when the other side is genuinely roomier: near the bottom of the window an
 * unflipped panel hangs off the screen, but flipping a panel that fits neither way into the
 * SMALLER side just moves the problem. Whichever side wins, `maxHeight` is the room it has.
 *
 * Horizontally it starts at the anchor's left edge and flips to end at its right edge when
 * it would run past the window - flipped rather than dragged back, because a context menu
 * dragged back to fit sits under the pointer and the release chooses its first row. The
 * clamp after it only matters for a panel wider than the room on both sides.
 */
export function placeFloating(anchor: FloatingRect, size: { width: number; height: number; }, options: FloatingOptions): FloatingPlacement {
    const { boundary, margin = 8, gap = 0, side = "auto" } = options;
    const below = boundary.bottom - margin - anchor.bottom - gap;
    const above = anchor.top - gap - boundary.top - margin;
    const chosen: FloatingSide = side !== "auto" ? side : size.height <= below || below >= above ? "bottom" : "top";
    const maxHeight = Math.max(0, Math.floor(chosen === "bottom" ? below : above));
    const height = Math.min(size.height, maxHeight);
    const top = chosen === "bottom" ? anchor.bottom + gap : anchor.top - gap - height;

    const maxLeft = boundary.right - margin - size.width;
    let left = anchor.left;
    if (left > maxLeft) left = anchor.right - size.width;
    left = Math.max(boundary.left + margin, Math.min(left, maxLeft));

    return { left: Math.round(left), top: Math.round(top), side: chosen, maxHeight };
}

/** Where a panel that hangs from `anchor` is portaled to. Null during a server render. */
export function floatingContainer(anchor: Element | null): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const host = anchor?.closest<HTMLElement>("dialog[open], [popover], [role=dialog], [role=alertdialog], [aria-modal=true]");
    return host ?? document.body;
}

/**
 * The frame a fixed panel lives in: what `left: 0; top: 0` resolves to, and the box it has
 * to stay inside.
 *
 * Measured with a probe rather than assumed, because `fixed` resolves against the viewport
 * only until an ancestor has a `transform`, a `filter` or `contain` - and then it resolves
 * against that ancestor, so viewport coordinates written as-is land offset by wherever the
 * ancestor happens to be.
 */
export function measureFrame(panel: HTMLElement): { x: number; y: number; boundary: FloatingRect; } {
    const root = document.documentElement;
    const viewport: FloatingRect = { left: 0, top: 0, right: root.clientWidth || window.innerWidth, bottom: root.clientHeight || window.innerHeight };
    const host = panel.parentElement;
    if (!host || host === document.body) return { x: 0, y: 0, boundary: viewport };

    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none";
    host.appendChild(probe);
    const origin = probe.getBoundingClientRect();
    probe.remove();

    const box = host.getBoundingClientRect();
    // The host IS the containing block when the probe sits on its padding box. Then its own
    // overflow clips the panel, and the room the panel has is the part of the host on screen.
    const isBlock = Math.abs(origin.left - (box.left + host.clientLeft)) < 1 && Math.abs(origin.top - (box.top + host.clientTop)) < 1;
    const style = getComputedStyle(host);
    const clips = style.overflowX !== "visible" || style.overflowY !== "visible";
    const boundary = isBlock && clips
        ? {
            left: Math.max(viewport.left, box.left), top: Math.max(viewport.top, box.top),
            right: Math.min(viewport.right, box.right), bottom: Math.min(viewport.bottom, box.bottom)
        }
        : viewport;
    return { x: origin.left, y: origin.top, boundary };
}
