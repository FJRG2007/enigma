/**
 * The radio group's baseline look.
 *
 * A string rather than a stylesheet because `<RadioGroup.Root>` injects it, the way the select
 * does: an unstyled native radio is the operating system's dot, a different size and colour on
 * every platform and impossible to theme, so the group would be the one control on a designed
 * page that is not. `scripts/sync-recipes.mjs` generates `recipes/radio-group/styles.css` from
 * here, and CI fails when the two drift.
 *
 * Everything below is a custom property or an attribute selector. The sheet is PREPENDED to
 * `<head>`, so anything the document already has wins on source order at equal specificity.
 */

export const RADIO_GROUP_STYLES = `
:root {
    --enigma-radio-text: #f5f5f5;
    --enigma-radio-muted: #a3a3a3;
    --enigma-radio-bg: #262626;
    --enigma-radio-border: #525252;
    --enigma-radio-border-hover: #737373;
    --enigma-radio-accent: #93c5fd;
    --enigma-radio-focus: #93c5fd;
    --enigma-radio-error: #f87171;
    --enigma-radio-size: 1.125rem;
    --enigma-radio-gap: 0.5rem;
    --enigma-radio-label-size: 1rem;
    --enigma-radio-description-size: 0.875rem;
}

@media (prefers-color-scheme: light) {
    :root {
        --enigma-radio-text: #171717;
        --enigma-radio-muted: #525252;
        --enigma-radio-bg: #ffffff;
        --enigma-radio-border: #a3a3a3;
        --enigma-radio-border-hover: #737373;
        --enigma-radio-accent: #2563eb;
        --enigma-radio-focus: #2563eb;
        --enigma-radio-error: #dc2626;
    }
}

[data-enigma-radio-group] {
    display: flex; flex-direction: column; gap: var(--enigma-radio-gap);
    min-width: 0; color: var(--enigma-radio-text);
}

[data-enigma-radio-group-label] {
    font-size: var(--enigma-radio-label-size); font-weight: 600; line-height: 1.4;
    overflow-wrap: anywhere;
}
[data-enigma-radio-group-required] { margin-left: 0.125rem; color: var(--enigma-radio-error); }

[data-enigma-radio-group-description] {
    margin-top: calc(var(--enigma-radio-gap) * -0.5);
    font-size: var(--enigma-radio-description-size); line-height: 1.45;
    color: var(--enigma-radio-muted); overflow-wrap: anywhere;
}

[data-enigma-radio-group-items] { display: flex; flex-direction: column; gap: var(--enigma-radio-gap); min-width: 0; }
/* Horizontal WRAPS: a row of long or translated labels goes onto a second line instead of
   squeezing every label down to an ellipsis. */
[data-enigma-radio-group-items][data-orientation="horizontal"] { flex-direction: row; flex-wrap: wrap; column-gap: 1.25rem; }

[data-enigma-radio-item] {
    display: flex; align-items: flex-start; gap: 0.625rem;
    min-width: 0; cursor: pointer;
    font-size: var(--enigma-radio-label-size); line-height: 1.4;
}
[data-enigma-radio-item][data-disabled] { cursor: not-allowed; opacity: 0.5; }

/* The native input, kept: it is what the arrow keys, Tab, the form and a screen reader
   already understand. Only its look is replaced. */
[data-enigma-radio-input] {
    appearance: none; -webkit-appearance: none;
    flex: none; box-sizing: border-box; margin: 0;
    width: var(--enigma-radio-size); height: var(--enigma-radio-size);
    /* Centred on the first line of the label, however tall that line is. */
    margin-top: calc((1.4em - var(--enigma-radio-size)) / 2);
    border: 1.5px solid var(--enigma-radio-border); border-radius: 999px;
    background: var(--enigma-radio-bg);
    cursor: inherit;
    transition: border-color 120ms ease-out, box-shadow 120ms ease-out, background-color 120ms ease-out;
}
[data-enigma-radio-item]:not([data-disabled]):hover [data-enigma-radio-input]:not(:checked) { border-color: var(--enigma-radio-border-hover); }
[data-enigma-radio-input]:checked {
    border-color: var(--enigma-radio-accent);
    background: var(--enigma-radio-accent);
    /* The ring between border and dot is the control's own background, so the theme has one
       accent to set rather than an accent and a matching dot colour. */
    box-shadow: inset 0 0 0 0.1875rem var(--enigma-radio-bg);
}
[data-enigma-radio-input]:focus-visible { outline: 2px solid var(--enigma-radio-focus); outline-offset: 2px; }
[data-enigma-radio-group][data-invalid] [data-enigma-radio-input]:not(:checked) { border-color: var(--enigma-radio-error); }
@media (forced-colors: active) {
    [data-enigma-radio-input] { border-color: CanvasText; }
    [data-enigma-radio-input]:checked { background: Highlight; border-color: Highlight; }
}
@media (prefers-reduced-motion: reduce) {
    [data-enigma-radio-input] { transition: none; }
}

/* min-width: 0 so a long word wraps inside the item instead of pushing it past its row. */
[data-enigma-radio-item-text] { display: flex; flex-direction: column; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
[data-enigma-radio-item-description] { font-size: var(--enigma-radio-description-size); line-height: 1.45; color: var(--enigma-radio-muted); }

[data-enigma-radio-group-error] { font-size: var(--enigma-radio-description-size); line-height: 1.45; color: var(--enigma-radio-error); overflow-wrap: anywhere; }
`;
