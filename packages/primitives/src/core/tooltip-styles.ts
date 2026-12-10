/**
 * The tooltip's baseline look.
 *
 * A string rather than a stylesheet because `createTooltips()` injects it, for the reason the
 * select and the context menu do: a tooltip with no styles is not a plain-looking tooltip, it
 * is a line of transparent text floating over whatever it was hovered on. And the whole point
 * of this primitive is that a `title` attribute renders as something the product drew, not as
 * the browser's grey box - so it ships the look. `scripts/sync-recipes.mjs` generates
 * `recipes/tooltip/styles.css` from here, and CI fails when the two drift.
 *
 * Everything below is a custom property or an attribute selector: override the properties on
 * `:root` for a different look without writing one selector. The sheet is PREPENDED to
 * `<head>`, so anything the document already has wins on source order at equal specificity.
 */

export const TOOLTIP_STYLES = `
:root {
    --enigma-tooltip-bg: #1c1c1c;
    --enigma-tooltip-border: #333333;
    --enigma-tooltip-text: #f5f5f5;
    --enigma-tooltip-radius: 0.375rem;
    --enigma-tooltip-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
    --enigma-tooltip-font-size: 0.75rem;
    --enigma-tooltip-line-height: 1.4;
    --enigma-tooltip-padding: 0.3125rem 0.5rem;
    --enigma-tooltip-max-width: 20rem;

    /* The layer every popup shares, declared with the same value in the select, color and
       context-menu sheets, so overriding it once moves every popup together. */
    --enigma-floating-z: 10000;
    --enigma-tooltip-z: var(--enigma-floating-z);
}

@media (prefers-color-scheme: light) {
    :root {
        --enigma-tooltip-bg: #171717;
        --enigma-tooltip-border: #171717;
        --enigma-tooltip-text: #fafafa;
        --enigma-tooltip-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    }
}

/* Placed in VIEWPORT coordinates, so a scrolling or clipping ancestor of the trigger cannot
   cut it off. Hidden until it has been measured and placed, so it is never seen at 0,0. */
[data-enigma-tooltip-content] {
    position: fixed; left: 0; top: 0; z-index: var(--enigma-tooltip-z);
    /* Undo the user agent's popover box: centered with inset and margin, scrolling, Canvas. */
    inset: auto; margin: 0; overflow: visible;
    box-sizing: border-box;
    max-width: min(var(--enigma-tooltip-max-width), calc(100vw - 1rem));
    padding: var(--enigma-tooltip-padding);
    color: var(--enigma-tooltip-text);
    background: var(--enigma-tooltip-bg);
    border: 1px solid var(--enigma-tooltip-border);
    border-radius: var(--enigma-tooltip-radius);
    box-shadow: var(--enigma-tooltip-shadow);
    font: inherit;
    font-size: var(--enigma-tooltip-font-size);
    font-weight: 400;
    line-height: var(--enigma-tooltip-line-height);
    letter-spacing: normal;
    text-align: start;
    text-transform: none;
    /* A title is plain text and may carry its own line breaks, which the native tooltip
       honors; a pasted path or URL has no break opportunity and would stretch the box. */
    white-space: pre-line;
    overflow-wrap: anywhere;
    visibility: hidden;
    opacity: 0;
    transform: translateY(var(--enigma-tooltip-shift, 2px));
    transition: opacity 90ms ease-out, transform 90ms ease-out;
}
[data-enigma-tooltip-content][data-side=bottom] { --enigma-tooltip-shift: -2px; }
[data-enigma-tooltip-content][data-open] {
    visibility: visible;
    opacity: 1;
    transform: none;
}
/* A popover goes from display: none to shown, which a transition alone does not animate. */
@starting-style {
    [data-enigma-tooltip-content][data-open] {
        opacity: 0;
        transform: translateY(var(--enigma-tooltip-shift, 2px));
    }
}
@media (prefers-reduced-motion: reduce) {
    [data-enigma-tooltip-content] { transition: none; transform: none; }
}
`;
