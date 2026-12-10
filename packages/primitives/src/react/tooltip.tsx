"use client";

import { Slot } from "@/react/slot";
import { useEffect, type ReactElement } from "react";
import { createTooltips, type TooltipsOptions } from "@/core/tooltip";

/**
 * The tooltip layer for a React app: mount it once, near the root, and every `title` in the
 * app renders as the styled tooltip instead of the browser's box. It renders nothing - the
 * layer is one delegated listener on the document, so it covers markup React does not own
 * too (a third-party widget, an `innerHTML` block). See `core/tooltip.ts` for the behavior.
 *
 * ```tsx
 * <Tooltips />
 * <button aria-label="Delete" title="Delete"><TrashIcon /></button>
 * ```
 */
export function Tooltips({ delay, skipDelay, hideDelay, gap, margin, styles }: TooltipsOptions): null {
    useEffect(() => {
        const layer = createTooltips({ delay, skipDelay, hideDelay, gap, margin, styles });
        return () => layer.destroy();
    }, [delay, skipDelay, hideDelay, gap, margin, styles]);
    return null;
}

export interface TooltipProps {
    /** What the tooltip says. An empty string shows nothing. */
    content: string;
    /** One element, which receives the tooltip. Its own props win, as with any slot. */
    children: ReactElement;
}

/**
 * A tooltip on one element, for where a `title` is not wanted - content that changes while it
 * is open ("Copied"), or a trigger whose title would mean something else. Holds the layer
 * itself, so it works whether or not `<Tooltips />` is mounted.
 */
export function Tooltip({ content, children }: TooltipProps): ReactElement {
    useEffect(() => {
        const layer = createTooltips();
        return () => layer.destroy();
    }, []);
    return <Slot data-enigma-tooltip={content}>{children}</Slot>;
}

export { createTooltips, tooltipText, TOOLTIP_STASH, type TooltipsOptions, type TooltipsInstance } from "@/core/tooltip";
export { TOOLTIP_STYLES } from "@/core/tooltip-styles";
