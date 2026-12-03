---
name: row-wraps-not-squeezes
description: A row of free text beside fixed-size controls wraps on a narrow screen instead of squeezing the text into a column one or two words wide
files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro", "*.css", "*.scss"]
exclude: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/*.stories.*"]
when: shrink-0|flex-shrink:\s*0|flex-none|flex:\s*none|whitespace-nowrap|white-space:\s*nowrap|<button|<Button
---

Scope: a flex row where a sentence or label of free text (a notice, banner, toast, empty state, settings description, card header) shares the line with fixed-size items (buttons, badges, a switch, a toolbar) that keep their width.
Passes: the row wraps (`flex-wrap: wrap` / `flex-wrap` with a gap, the text given a readable basis like `flex: 1 1 16rem` plus `min-width: 0`, the actions `flex: none` pushed to the end), or switches to a column at a narrow width or container size, or the text is a short fixed label that truncates with its full value reachable.
Fails: a non-wrapping row where the controls cannot shrink and the text can, so on a phone the text is left a column a few characters wide and stacks into many lines beside the buttons.
