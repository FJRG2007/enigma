/**
 * The select's baseline look.
 *
 * A string rather than a stylesheet because `<Select.Root>` injects it - see the note in
 * root.tsx for why this one component ships a look at all. `scripts/sync-recipes.mjs`
 * generates `recipes/select/styles.css` from here, and CI fails when the two drift, so this
 * module is the source and the `.css` is a copy for anyone who prefers the import.
 *
 * Everything below is either a custom property or an attribute selector: override the
 * properties on `:root` for a different-looking select without writing one selector, and
 * override a selector for the rest. The sheet is PREPENDED to `<head>`, so anything the
 * document already has wins on source order at equal specificity.
 */

export const SELECT_STYLES = `
:root {
    --enigma-select-bg: #171717;
    --enigma-select-border: #404040;
    --enigma-select-border-focus: #a3a3a3;
    --enigma-select-text: #f5f5f5;
    --enigma-select-muted: #a3a3a3;
    --enigma-select-radius: 0.5rem;
    --enigma-select-font-size: 0.875rem;
    --enigma-select-padding: 0.5rem 0.75rem;

    --enigma-select-panel-bg: #1c1c1c;
    --enigma-select-panel-border: #333333;
    --enigma-select-panel-radius: 0.625rem;
    --enigma-select-panel-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    --enigma-select-list-height: 15rem;

    --enigma-select-active-bg: #2a2a2a;
    --enigma-select-accent: #fbbf24;
    --enigma-select-tag-bg: #2a2a2a;

    /* The layer every portaled popup shares: above the lightbox (9999), because a popup is
       opened FROM whatever is on top. The select, the colour picker and the context menu
       each declare it with the same value, so overriding it once moves all three. Here and
       not in the light-scheme block, or half the readers get an invalid z-index. */
    --enigma-floating-z: 10000;
}

@media (prefers-color-scheme: light) {
    :root {
        --enigma-select-bg: #ffffff;
        --enigma-select-border: #d4d4d4;
        --enigma-select-border-focus: #737373;
        --enigma-select-text: #171717;
        --enigma-select-muted: #737373;
        --enigma-select-panel-bg: #ffffff;
        --enigma-select-panel-border: #e5e5e5;
        --enigma-select-panel-shadow: 0 12px 32px rgba(0, 0, 0, 0.12);
        --enigma-select-active-bg: #f5f5f5;
        --enigma-select-accent: #b45309;
        --enigma-select-tag-bg: #f0f0f0;
    }
}

[data-enigma-select-root] { position: relative; display: inline-block; min-width: 0; }

[data-enigma-select-trigger] {
    display: flex; align-items: center; gap: 0.5rem;
    width: 100%; min-width: 0; box-sizing: border-box;
    padding: var(--enigma-select-padding);
    font: inherit; font-size: var(--enigma-select-font-size); text-align: left;
    color: var(--enigma-select-text); background: var(--enigma-select-bg);
    border: 1px solid var(--enigma-select-border); border-radius: var(--enigma-select-radius);
    cursor: pointer;
}
[data-enigma-select-trigger]:focus-visible { outline: 2px solid var(--enigma-select-border-focus); outline-offset: 1px; }
[data-enigma-select-trigger][data-open] { border-color: var(--enigma-select-border-focus); }
[data-enigma-select-trigger]:disabled,
[data-enigma-select-trigger][aria-disabled="true"] { opacity: 0.5; cursor: not-allowed; }
/* Nothing to choose, or nothing yet: the control reads as unavailable and the caret fades,
   because a caret at full strength promises a panel that will never open. Not the disabled
   look, which would say the field is off rather than that the list is empty. */
[data-enigma-select-trigger][data-empty],
[data-enigma-select-trigger][data-loading] { opacity: 1; cursor: default; }
[data-enigma-select-trigger][data-empty] [data-enigma-select-caret],
[data-enigma-select-trigger][data-loading] [data-enigma-select-caret] { opacity: 0.25; }

/* The indicator: one slot, holding the caret and the × stacked in the same cell. Side by
   side they would be two targets a pixel apart - one of which throws away your choice - and
   the pair would change the trigger's width the moment a value appeared. */
[data-enigma-select-indicator] {
    display: grid; place-items: center; flex: none;
    margin-left: auto; width: 1rem; height: 1rem;
}
[data-enigma-select-indicator] > * { grid-area: 1 / 1; }

/* The caret, drawn rather than loaded: an icon font or an SVG file is a request, and this
   is two borders. */
[data-enigma-select-caret] {
    width: 0.4rem; height: 0.4rem;
    /* Decoration, and it must not be the hit target: the rotation gives it a stacking
       context, which paints it OVER the × sharing its cell and swallows the click. */
    pointer-events: none;
    border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
    transform: translateY(-0.1rem) rotate(45deg);
    opacity: 0.6; transition: transform 120ms ease-out, opacity 120ms ease-out;
}
[data-enigma-select-trigger][data-open] [data-enigma-select-caret] { transform: translateY(0.1rem) rotate(225deg); }

[data-enigma-select-value] {
    display: flex; align-items: center; gap: 0.375rem;
    /* min-width: 0 is what lets the ellipsis happen: a flex item's default minimum is its
       content, so without it a long label pushes the caret out of the button. */
    min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
[data-enigma-select-value][data-placeholder] { color: var(--enigma-select-muted); }
[data-enigma-select-value][data-tags] { flex-wrap: wrap; white-space: normal; }

[data-enigma-select-tag] {
    display: inline-flex; align-items: center; gap: 0.25rem;
    padding: 0.125rem 0.25rem 0.125rem 0.5rem;
    font-size: 0.8125rem; line-height: 1.4;
    background: var(--enigma-select-tag-bg); border-radius: 999px;
}
[data-enigma-select-tag][data-rest] { padding: 0.125rem 0.5rem; color: var(--enigma-select-muted); }

[data-enigma-select-tag-remove] {
    display: grid; place-items: center;
    width: 1rem; height: 1rem; border-radius: 999px;
    color: var(--enigma-select-muted); font-size: 0.875rem; line-height: 1; cursor: pointer;
}
[data-enigma-select-tag-remove]:hover { color: var(--enigma-select-text); background: var(--enigma-select-active-bg); }

/* The ×, in the caret's place and only while the control is under the pointer or holds
   focus. ":focus" and not ":focus-visible": a tap focuses the button, and on a touch screen
   there is no hover to reveal it with. */
[data-enigma-select-clear] {
    display: grid; place-items: center;
    width: 1rem; height: 1rem; border-radius: 999px;
    color: var(--enigma-select-muted); font-size: 0.875rem; line-height: 1; cursor: pointer;
    opacity: 0; pointer-events: none; transition: opacity 120ms ease-out;
}
[data-enigma-select-trigger]:hover [data-enigma-select-clear],
[data-enigma-select-trigger]:focus [data-enigma-select-clear] { opacity: 1; pointer-events: auto; }
/* Scoped to a trigger that HAS a × - otherwise hovering a select with nothing to clear
   would hide its caret and leave an empty slot. */
[data-enigma-select-trigger][data-clearable]:hover [data-enigma-select-caret],
[data-enigma-select-trigger][data-clearable]:focus [data-enigma-select-caret] { opacity: 0; }
[data-enigma-select-clear]:hover { color: var(--enigma-select-text); background: var(--enigma-select-active-bg); }

/* Portaled to <body> and placed in viewport coordinates against the trigger (see
   react/floating.ts), so no ancestor's overflow can clip it and no dialog can stack over it.
   left, top, max-height and data-side are written by the placement: below the trigger,
   flipped above when there is more room there, and capped to the room it has. The column
   is what makes the cap shrink the LIST, which scrolls, instead of cutting off the panel. */
[data-enigma-select-content] {
    position: fixed; z-index: var(--enigma-floating-z);
    display: flex; flex-direction: column;
    /* As wide as the trigger, measured - 100% would now be a percentage of the window - and
       wider only for content that cannot shrink. min-content is what keeps the rest at the
       trigger's width: fixed, the panel's room is the whole window, and a long label or a
       long "Nothing matches" would otherwise widen it to max-width. --enigma-select-panel-width
       overrides the trigger's width. */
    width: min-content;
    min-width: var(--enigma-select-panel-width, var(--enigma-anchor-width, auto)); box-sizing: border-box;
    padding: 0.25rem;
    color: var(--enigma-select-text);
    font-size: var(--enigma-select-font-size);
    background: var(--enigma-select-panel-bg);
    border: 1px solid var(--enigma-select-panel-border);
    border-radius: var(--enigma-select-panel-radius);
    box-shadow: var(--enigma-select-panel-shadow);
    animation: enigma-select-in 120ms ease-out;
    /* A bound, because the content is arbitrary: a long option label or a query typed into
       the filter would otherwise widen the panel with it. min-width still wins for a
       trigger wider than this, which is what it is for. */
    max-width: min(28rem, calc(100vw - 2rem));
}
[data-enigma-select-content][data-state="closed"] { animation: enigma-select-out 120ms ease-in forwards; pointer-events: none; }

@keyframes enigma-select-in {
    from { opacity: 0; transform: translateY(-0.25rem); }
    to { opacity: 1; transform: none; }
}
@keyframes enigma-select-out {
    from { opacity: 1; }
    to { opacity: 0; transform: translateY(-0.125rem); }
}
@media (prefers-reduced-motion: reduce) {
    [data-enigma-select-content],
    [data-enigma-select-content][data-state="closed"] { animation: none; }
    [data-enigma-select-trigger]::after { transition: none; }
}

[data-enigma-select-search] {
    width: 100%; box-sizing: border-box;
    padding: 0.375rem 0.5rem 0.5rem;
    font: inherit; font-size: var(--enigma-select-font-size);
    color: var(--enigma-select-text); background: transparent;
    border: 0; border-bottom: 1px solid var(--enigma-select-panel-border);
    outline: none;
}
/* WebKit's own clear cross, gone: it is drawn on no other engine, so leaving it in gives
   half the visitors a control the other half never sees. */
[data-enigma-select-search]::-webkit-search-cancel-button,
[data-enigma-select-search]::-webkit-search-decoration { -webkit-appearance: none; appearance: none; }

[data-enigma-select-list] {
    max-height: var(--enigma-select-list-height);
    /* Allowed below its content, so the panel's placement cap shrinks it and it scrolls. */
    min-height: 0; flex: 0 1 auto;
    margin-top: 0.25rem;
    overflow-y: auto; overscroll-behavior: contain;
}

[data-enigma-select-group-label] {
    margin: 0.375rem 0 0.125rem; padding: 0 0.5rem;
    font-size: 0.6875rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em;
    color: var(--enigma-select-muted);
}

[data-enigma-select-option] {
    display: flex; align-items: center; gap: 0.5rem;
    padding: 0.4375rem 0.5rem; border-radius: 0.375rem;
    font-size: var(--enigma-select-font-size); color: var(--enigma-select-text);
    cursor: pointer;
}
[data-enigma-select-option][data-active] { background: var(--enigma-select-active-bg); }
[data-enigma-select-option][data-disabled] { opacity: 0.45; cursor: not-allowed; }

[data-enigma-select-option-text] { display: grid; min-width: 0; }
[data-enigma-select-option-label] { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
[data-enigma-select-option-description] {
    font-size: 0.75rem; color: var(--enigma-select-muted);
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}

[data-enigma-select-icon] { display: inline-flex; align-items: center; flex: none; max-height: 1.25em; line-height: 0; }

/* The check, drawn with two borders and shown only where it belongs. Reserved space either
   way, so choosing a row does not shift the label under the pointer. */
[data-enigma-select-check] {
    flex: none; margin-left: auto;
    width: 0.35rem; height: 0.6rem;
    border-right: 2px solid var(--enigma-select-accent); border-bottom: 2px solid var(--enigma-select-accent);
    transform: rotate(45deg) translate(-0.05rem, -0.05rem);
    opacity: 0;
}
[data-enigma-select-option][data-selected] [data-enigma-select-check] { opacity: 1; }

/* The end-of-window marker: one pixel, so it has a box to be scrolled into. */
[data-enigma-select-more] { height: 1px; }

[data-enigma-select-empty] {
    margin: 0; padding: 0.75rem 0.5rem;
    font-size: var(--enigma-select-font-size); color: var(--enigma-select-muted);
    /* The quoted query is cut in the text as well, but a pasted string with no spaces has
       no break opportunity at all - so this is what stops it stretching the panel. */
    overflow-wrap: anywhere;
}

/* A remote panel's footer: a page on its way, a failure with a retry, or the cap reached. */
[data-enigma-select-status] {
    margin: 0; padding: 0.5rem;
    font-size: var(--enigma-select-font-size); color: var(--enigma-select-muted);
    overflow-wrap: anywhere;
}
[data-enigma-select-retry] {
    font: inherit; color: var(--enigma-select-accent); background: none; border: 0; padding: 0;
    text-decoration: underline; cursor: pointer;
}
`;
