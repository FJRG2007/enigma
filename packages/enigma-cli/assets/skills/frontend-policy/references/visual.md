# Visual hierarchy, icons and navigation

Part of frontend-policy. Sections, in order:

- Visual Hierarchy & Layout Restraint
- Icon Actions (Words Only Where No Glyph Speaks)
- Navigation Is Structured, Not A Growing List
- Links In Copy Are Links

## Visual Hierarchy & Layout Restraint

Less is more. Chrome - borders, boxes, cards, shadows, dividers - is the most overused tool in generated UI, and every extra layer of it makes the screen harder to read, not more organized. Grouping is done with space first; a container is the last resort, not the default wrapper.

**One surface level.** A card already IS a surface. Do not put a card inside a card, and never nest a third: stacked backgrounds, paddings and shadows read as visual noise and shrink the usable content width at every level. Related content inside a card is grouped with spacing, a heading, or at most a light divider - not with a second bordered box. If a block genuinely needs its own container, promote it to a sibling card rather than nesting it.

**Separate with space before you separate with lines.** There are three ways to show that two blocks are distinct, in order of preference:

1. Spacing - more space between groups than within them. This is almost always enough, and it is what a border is usually compensating for.
2. A second background tone - the same neutral one step lighter or darker. Use it for a genuinely different surface (a sidebar, a highlighted panel), not for every block.
3. A border or divider - only when the two blocks must sit flush with no room for space, such as a table edge or a list of rows.

Never apply more than one of the three to the same boundary. A block with a border AND a shadow AND a background tint is three solutions to one problem.

**A border must carry information.** It is justified when it marks a real boundary the user acts on (an input, a distinct interactive region, a table edge). A border drawn around content just to make it "look contained" carries none, so remove it. The same goes for a divider between two blocks that already have space between them.

**Shadows imply one light source.** Pick a small, fixed elevation scale (up to five levels: button or card, dropdown, popover, dialog) and use it consistently, with the light always coming from the same direction - a soft shadow offset downwards, larger and softer the higher the element sits. Each level is ONE token, and a well-made token often has two layers with distinct jobs: a soft cast shadow and a tight contact shadow that fades as elevation rises (frontend-design `references/craft.md`). Never ring an element with shadow on all sides, combine two elevation tokens or a glow with a shadow on one element, or use elevation decoratively on something that is not raised above the page.

**Fewer, larger, quieter.** Prefer one padded region over four nested ones; consistent padding over per-block variation; and type weight, size and colour over outlines when establishing hierarchy. If a screen looks busy, the fix is almost always to delete containers, not to restyle them.

**Radius, shadow and padding by role, not by habit.** The same `rounded-2xl shadow-lg p-6` on every block is the signature of generated UI: it flattens hierarchy because nothing differs. Keep a small radius scale tied to role (controls smallest, cards and panels next, dialogs and sheets largest, full pills only for tags, avatars and toggles), a shadow only on what actually floats (menus, popovers, dialogs, a dragged item), and padding sized to the content it holds.

**No text touches anything.** Every gap comes from one spacing scale (a 4px base: 4, 8, 12, 16, 24, 32, 48), never an ad hoc value, and no gap is zero by accident. Text never sits on an edge, border or another element: a container with text inside pads it at least one step past the control padding (a 16px card around 8px controls), a label sits 4-8px from its field, sibling controls in a row get 8px, and blocks in a section 16-24px with more between sections than within them (the proximity rule above). Text beside an icon, badge or avatar keeps a gap (`gap-*`, not a space character). A border, background or divider never stands in for the space; check it rendered, at the narrowest width, where padding collapses first.

**Sizes come from the project's scale, and a size you were given is exact.** Before writing UI, read the scale the project already defines (Tailwind theme, CSS custom properties, the design system's tokens) for font size, line height, weight, letter spacing, colour, radius, shadow and z-index, and use those tokens; a literal (`text-[13px]`, `style={{ fontSize: 13 }}`, `font-size: 0.82rem` in a component) where a token exists is a defect. The same role gets the same size everywhere: a table cell, a field label, a page title, a badge each match their twins in other views, so check one before styling its sibling. A size, weight or colour the user or the design states is applied as stated (14px is 14px, not "text-sm, close enough" unless sm IS 14px), and a value the scale lacks is added to it as a token rather than written once inline. "Smaller" or "bigger" means one step on the scale, not a new number. Verify by measuring the rendered element (`getComputedStyle`), not by reading the class.

The space belongs to the PARENT, not to each child: a list of settings rows, form fields or cards is a flex/grid container with `gap` (or `space-y-*`), so a row added later, a row that wraps its control below its text, an error line that appears, and a button row after the list are all spaced without anyone remembering to. The usual ways a stack ends up touching: a row whose layout is styled through a tag-qualified selector (`label.setting`) reused on a `<div class="setting">` silently gets none of it - style the class, never `tag.class`; a control that wraps under its text with no row gap; a trailing action row or divider placed straight after the last row. Before calling a screen done, measure it: no two visible siblings in a stack sit closer than 4px (`getBoundingClientRect`, one sibling's bottom against the next one's top), at the widest and the narrowest width.

**No accent stripe on a rounded card.** A thick coloured `border-left` on a rounded card is a template callout: the stripe fights the radius and repeats what the text says. For a real status use a status icon plus a tinted background or a labelled badge; for plain emphasis, use none.

**Left-align what people read.** Centered multi-line paragraphs, lists, forms and card bodies are harder to scan because every line starts somewhere new. Center only a short single line (a hero headline, an empty-state line, a button label); everything longer is left-aligned (start-aligned in RTL).

**Text on colour takes its colour from the surface.** Neutral grey text on a coloured or tinted background reads as washed out and often fails contrast. Use a darker shade of the surface's own hue, or the on-colour text token (white or near-white on a saturated fill), and hold 4.5:1 for body text.

**One icon set, and no emoji as icons.** Every icon comes from one library (the one the project already uses; a self-contained file with no library draws one inline SVG set on a single grid and stroke width); a second set with a different stroke and grid is visible at a glance. Emoji are content, never icons, list bullets or section markers. Generic tells in both directions (the sparkles glyph for "AI", decorative gradients, badge pills) are catalogued in frontend-design's "Template tells".

## Icon Actions (Words Only Where No Glyph Speaks)

Text in the chrome is the same problem as an extra border: it costs width, it repeats on every row, and it makes the screen slower to scan. An action that has a universally read glyph is an ICON button, not a word. Apply this by default, without being asked.

**Iconify the repeated actions.** Copy, edit, rename, duplicate, remove, delete, download/export, upload/import, refresh, share, open externally, expand/collapse, close: one icon, no label. These appear once per row or per card, so a word there is paid N times over. Take every glyph from the project's ONE icon set (never emoji, never a second library for one icon), and keep paired directions mirrored: export/download is a downward arrow, import/upload an upward one.

**An icon button is not done until it has a name.** Removing the visible word removes the meaning for anyone who cannot see or does not recognize the glyph, so replace it in the accessibility layer, always:

- `aria-label` naming the action AND what it acts on ("Remove account Work", not "Remove"). This is what a screen reader announces, and what makes a list of identical buttons distinguishable.
- `title` with the short action ("Remove") so pointer users get the hover tooltip.
- That `title` is drawn by the project's tooltip, never the browser's native grey box: mount the tooltip layer ONCE at the root (`<Tooltips />` from `@enigmax/primitives/react/tooltip`, or `createTooltips()` in the base layout of an Astro or plain page; `enigma add tooltip`) and every title in the app renders styled, opens on keyboard focus and stays inside dialogs - nothing changes at the call site. A project with its own global tooltip component routes titles through it instead and marks that mount `enigma:tooltip-layer`. The guardrail `fe-native-title-tooltip` blocks a new title while nothing in the project mounts a layer.
- A `title` only where it says something the screen does not: the name of an icon-only control, the full value behind a truncated one, an abbreviation's expansion, the reason a control is blocked. Never on a button, link, tab or cell whose visible text already says it ("Save" titled "Save", a name titled with the name it shows in full) - a repeated tooltip is noise on every hover. A value that MAY be cut (a table cell, a path, a name in a narrow column) keeps its title: the tooltip layer skips it while the text fits and shows it once it is truncated.
- `aria-hidden="true"` on the inline SVG, so the icon is not announced twice. An `<img>` icon carries the same text as its `alt` instead.
- Keep the touch target at ~44px with padding even though the glyph is 15-16px, and keep the press state (Perceived Performance): an icon button gives less visible feedback than a labelled one, so it needs the `:active` shade more, not less.

**Keep the word when the word is doing the work.** This is a default, not an absolute. A written label stays when:

- No conventional glyph exists for the action ("Reuse session", "Log in", "Provider", "Inherit global"). An invented glyph is worse than a word, because a tooltip does not exist on touch.
- It is the primary action of a form, dialog or page ("Save changes", "Publish", "Send"), including the destructive confirm, which must name what it destroys ("Delete project 'Acme'").
- It reports state rather than triggering an action (an Enabled/Disabled toggle reads its own value).
- The design, the brief, or the user asks for a label. Their call wins.

The guardrail `fe-icon-action-button` blocks a button whose entire content is a bare action verb. For a deliberate exception, mark the line with an `enigma:` note or add `enigma:allow-text-actions` to the file.

## Navigation Is Structured, Not A Growing List

A sidebar gets one more entry per feature and nobody ever goes back to reorganize it, so it ends as a flat column of a dozen similar words that has to be read top to bottom every time. Structure it as it grows, by default and without being asked: the icons, the grouping and the ordering below are part of building the nav, not a redesign to propose afterwards.

**Every entry carries an icon.** One icon set for the whole nav, one size, aligned in a single column so the labels line up. The glyph is what the eye aims at once the user knows the app, and it is what makes a collapsed rail possible later. Choose it for what the destination IS, not for the word in the label: a gauge for a dashboard, a key for credentials, sliders for settings. When no glyph reads for an abstract destination, take the set's neutral placeholder rather than a loose near-match - a wrong icon is read as a different feature.

**The label stays.** This is the opposite call from Icon Actions above, and the difference is repetition: a row action repeats per row and its glyph is conventional, while a nav entry appears once and names a place the user may never have visited. Icon plus word, and the icon takes `aria-hidden="true"` because the label is already the accessible name.

**Group once the list passes about seven entries.** A flat column of fourteen screens is the defect: nothing is findable at a glance and the list reads as noise. Group by what the user is doing at the time, e.g. daily operations, back office, setup. The `fe-nav-flat-list` guardrail blocks a flat nav list past eight entries. Labelled sections of related destinations, with the label a quiet uppercase or muted heading rather than another bordered box (Visual Hierarchy above). Order the groups and the entries inside them by how often they are used, never alphabetically - alphabetical order is the one arrangement that guarantees the daily destination is somewhere in the middle. Account, billing and sign out sit apart at the bottom, separated by space.

**Mark the active entry with more than colour**: a filled background or a leading bar plus `aria-current="page"`, so it survives a colourblind user and a screen reader. A group holding the active entry stays expanded.

**Collapsible groups persist their state.** If a section can be collapsed, remember the choice per user (localStorage is enough) and restore it on the next visit; a nav that reopens every group on every navigation is worse than one that never collapsed.

**Nav is not the only way in.** Past roughly a dozen destinations, grouping stops being enough and the user starts hunting: add the command palette from Search & Filtering below. Structure narrows the hunt; search ends it.

## Links In Copy Are Links

When UI copy names a destination - a URL, a doc page, a dashboard, a settings screen, an external service - make it reachable from where it is written. Printing a bare URL as plain text in a hint, description, empty state or error message leaves the user to select and copy it by hand, which is exactly the work the interface exists to remove.

- A URL inside a sentence becomes an inline anchor on the words that name it, not a raw address dropped mid-paragraph: "Leave empty to use the [deployment default](https://example.com)" reads better than repeating the URL. Show the bare address only when the exact value is the information (a host to whitelist, an endpoint to paste elsewhere) - and then pair it with a copy button rather than expecting a manual selection.
- External links carry `target="_blank"` with `rel="noopener noreferrer"`, and say where they go when the destination is not obvious from the text. In-app destinations use the router, never a full page reload.
- Choose the affordance by weight, not by habit: an inline anchor for a reference inside a sentence, a button for the primary action of a panel or empty state ("Open dashboard"), an icon button where it repeats per row (Icon Actions above). A whole sentence is never a link - link the noun.
- The same applies to anything else with a natural affordance: a file path gets a copy button, an email gets `mailto:`, a referenced setting gets a link to that settings screen. If the copy tells the user to go somewhere, take them there.
