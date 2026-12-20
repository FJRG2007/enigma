# Component registry: primitives and utilities

Two published packages plus the `enigma add` command that puts them into a project.
They exist so the rules the frontend policy can only *persuade* an agent to follow
become a dependency it can *import*.

- `packages/primitives` -> `@enigmax/primitives`: everything that RENDERS - components
  with no visual styles of their own, plus the behaviour, timing and accessibility
  underneath them.
- `packages/utils` -> `@enigmax/utils`: everything that renders NOTHING - functions and
  state. A cache, a breached-password check.

**The line between them is "does it produce DOM".** toast, relative-time and network moved
out of utils for it: the first two ship components, and network moved with them because a
package split on "UI vs not-UI" put a hook returning data on the wrong side of its own rule
once the other two left. "Primitive" here means what it means in Radix and shadcn - an
unstyled component - so a component belongs in primitives whatever it renders.

Neither package depends on the other, and the move was done in a way that keeps it that
way: the whole item travels, queue and renderer together, because leaving the notification
queue in utils would have made primitives depend on it. There are no re-export shims in
utils for the same reason - a deprecation shim would have created exactly the dependency
this split exists to avoid, so it is a clean break at 0.x.

## Why a package and not a skill

A rule in a SKILL.md is skippable (`skills-are-skippable.md`) and a rule in the
memory kernel costs tokens on every task. A dependency is neither: the behaviour
is in the project's `node_modules`, versioned, and typechecked. The doctrine in
`rules-are-persuasion.md` applied to the user's runtime rather than to ours.

The corollary: a primitive is only finished when its guardrail rule exists too.
Without the rule, an agent keeps hand-rolling the thing and the package changes
nothing.

## Architecture

Framework-agnostic core, thin adapters. One rule: the core never assumes a
framework and never touches a framework's DOM behind its back.

```
src/core/<name>.ts    plain factory: create<Name>(...) -> instance with subscribe/destroy
src/react/use-<name>  a hook over the core
src/index.ts          package entry (core)
src/react/index.ts    package entry (react)
```

The copy-count negotiation is the pattern to reuse when a primitive needs to
create DOM: the core either owns it (`copies: "clone"`, for vanilla and Astro) or
reports what it needs through a callback and lets the framework render it
(`copies: "external"`, for React). Cloning behind React's back is undone on the
next render.

Vue, Svelte and TanStack adapters are not written yet. They reuse the same core;
Astro already works today through the vanilla entry.

## Theming without styles

A primitive sets only what the behaviour requires - `overflow`, `touch-action`,
`user-select`, `will-change`, `transform` - and nothing that is a look. State is
published as data attributes so a theme package can style it later without the
primitive knowing a theme exists:

`[data-enigma-marquee]`, `[data-dragging]`, `[data-hovering]`,
`[data-reduced-motion]`, `[data-enigma-marquee-track]`, `[data-enigma-marquee-copy]`.

`manageStyles: false` hands even the functional styles back to the consumer.

Registry entries carry `styles: false` and a `themeHooks` list, so the future
theme package can be generated from the registry rather than hand-maintained.

## marquee

The whole contract is **speed in px/s, never a duration**. A duration makes the
speed `content / duration`, so the row accelerates as items are added. Measured:
a 50s rail ran at 45, 67 and 87 px/s at 10, 15 and 20 items.

Twelve rules are encoded in `core/marquee.ts`, each commented with the bug it
prevents. The three that cost production incidents:

1. `setPointerCapture` retargets the compatibility mouse events, so every link in
   the row silently stops opening. Bind to `window` instead.
2. `touch-action: none` steals the page scroll on a phone. It must be `pan-y`
   (`pan-x` when vertical).
3. A hover handler that ignores `pointerType === "mouse"` sticks at the hover
   speed forever after the first tap, because touch never fires `pointerleave`.
   That gate alone is NOT sufficient and the shortfall is platform-dependent:
   Chromium follows a touch with compatibility pointer events carrying
   `pointerType: "mouse"`, and it emits them on Linux but not on Windows. The
   naive gate therefore passed every local run and failed in CI. A touch now
   also opens a 1s hover-suppression window (stamped from `touchstart`, which
   arrives before the compatibility events), and `pointerleave` clears the state
   whatever the pointer type. The regression test dispatches the fake mouse
   enter itself, so it reproduces on any platform rather than only on the one
   that happens to emit it.

**Hover is ONE option, not a family of flags.** `hover` takes `"off"` (the default),
`"pause"`, a number that multiplies the cruise speed, or `{ speed }` for an absolute px/s
whose direction still follows `reverse`. It replaced `hoverScale`, which could only ever
express a multiplier - "stop", "go faster" and "an exact speed" all had to be encoded as
one, and `0` meaning pause was a convention rather than a type. A discriminated union says
what it means and the compiler checks it.

The rest: measure the lap from `copies[1].offsetLeft - copies[0].offsetLeft`
(never compute it from item widths); `max(2, ceil(lane / period) + 1)` copies,
recomputed from a `ResizeObserver` and after `document.fonts.ready`; one rAF loop
rather than CSS keyframes; one integrator
(`velocity += (target() - velocity) * (1 - decay ** dt)`) for cruise, hover and
momentum, so none of the three can arrive as a cut; `target()` read live every
frame; drag past ~6px cancels the click in the capture phase; right click never
drags; a pointer still for ~90ms throws nothing; reduced motion drops autoplay
and keeps the drag; `dt` clamped to 0.05 so a backgrounded tab does not teleport
the row.

In clone mode the copy count must be reconciled against **the DOM**, not against the
previous count. `copyCount` starts optimistically at 2 while the markup ships one copy,
so keying the clone on "the count changed" left every row whose content already fills
the lane - the common case for a logo wall - with a single copy and a visible gap. It
survived the first release because the suite's own link tests only passed WHILE the
clone was missing: with one copy their `getByTestId` locators were unambiguous. Scope a
locator to the source copy (`getByTestId("copy").first()`), or a test will quietly
depend on the bug.

The spin-up is a consequence of the shared integrator: `0.12^t` leaves under 1%
of the gap after ~2.2s, so a test that samples the cruise speed must wait that
long or it measures the ramp. Two tests were written wrong this way first.

### Verification

`packages/primitives/test/` drives real Chromium and samples
`new DOMMatrixReadOnly(getComputedStyle(track).transform).m41` per animation
frame - never the engine's own state. `test/measure.ts` holds the sampler,
the wrap correction (a delta past half a period is the loop, not a jump) and the
first-samples discard.

Playwright's `test.use({ reducedMotion: "reduce" })` did NOT apply under the
project's device descriptor here; the emulation is done with
`page.emulateMedia()` in the test, and the test asserts the emulation is on so it
cannot become a false pass. Same class of trap as the brief's warning that a
link assertion proves nothing when the DOM has no links.

## logo-marquee

A RECIPE, not a primitive: it has a look and the look is the point. `<LogoMarquee logos={...}>`
takes a URL, or a tagged union per item - `{ kind: "img", src, alt? }` or
`{ kind: "node", node }` - because some of the logos in any real wall are set in type
(Bloomberg, NASA, Harvard) rather than drawn, and the rest are usually just a path. The
three forms mix in one list; a bare URL carries no `alt`, because one guessed from a file
name is a fabricated one and a wrong alt is worse than an empty one. The API shape comes from performativeUI's LogoMarquee; the timing does not.

**Their `speed` is seconds per loop.** That is the exact defect the marquee exists to
prevent: a lap is as long as its content, so a duration makes the speed content/duration and
the row runs faster every time a logo is added. Ours stays px/s.

Two things a logo wall needs that a marquee does not: one optical height for images that
arrive at a dozen aspect ratios (never stretched - the ratio of a logo IS the brand), and
`tone="mono"` to drain the colour so twelve palettes stop competing, restored on hover.

### The runaway this exposed

A marquee lane whose width comes from its own CONTENT feeds back: more copies make the lane
wider, a wider lane needs more copies. The playground pane centres its items, which sizes
them to max-content, and the lane measured 18,326px and asked for 25 copies of seven logos.

Three changes, in the order they matter:

1. `requiredCopies` is CAPPED. The zero guard did not catch this because the width was not
   zero - a row of images measured before they load is a few pixels wide, and lane/period
   then asks for hundreds of copies. In React that renders hundreds of subtrees before the
   images arrive to correct it, which trips React's update-depth limit and takes the page
   down with error #185. The cap turns a dead page into a wasteful render, which is the
   difference between a bug and an outage.
2. The core now **re-measures when an image finishes loading**. The ResizeObserver watches
   the first copy, but only while that exact node survives - a framework re-rendering the
   copies replaces it - so the images are waited on directly, `error` included, since a logo
   that 404s still settles the layout it was holding open.
3. The recipe's lane declares `width: 100%; min-width: 0`, and says why in a comment. Never
   `loading="lazy"` on a marquee image either: the row measures its lap from the rendered
   width, and a lazy image has none.

## One entry per component, not one entry for the package

`@enigmax/primitives/react` exports everything and is still the convenient import, but every
component ALSO has its own entry - `/react/input`, `/react/palette`, `/react/button`. That is
the shape Radix ships, and the reason is measurable rather than stylistic.

A barrel is only as tree-shakeable as its least pure module. Enough of what a component
library does at module scope reads as a side effect to a bundler - `forwardRef(...)`,
`createContext(...)`, `lazy(...)`, `SearchPalette.Root = PaletteRoot` - and one of those
keeps the whole chunk alive. Measured on a form of two text fields, importing from the
barrel: **20.8 KB before the split, 4.5 KB after**, with no palette, no password estimator
and no search engine in it. The barrel improved too, because it is now a re-export of small
modules rather than one fat chunk.

`sideEffects: ["*.css"]` in the manifest is the other half: without it a bundler must assume
every module might do something on import and keeps them all. The CSS recipes are listed
because a stylesheet IS a side effect, and dropping one leaves a component styled by nothing.

## asChild: the escape hatch that decides whether a package is usable

`Slot` (`react/slot.tsx`) is Radix's, deliberately - the semantics are the ones a React
developer already knows. A component that always renders its own `<button>` forces anyone
who needs a `motion.button`, a router `Link` or their own design system's button to
reimplement the behaviour, and that is the moment a team stops using the package.

Its rules, and why each is the way round it is: the CHILD's props win, because the child is
what someone wrote by hand at that call site; event handlers are CHAINED, ours first, since
dropping ours takes the behaviour with it silently (the exact failure `onClick` on the Button
cost once); `className` and `style` are merged; refs are composed.

`<Button asChild>` does not inject its shortcut badge, because a slot takes exactly one child
and a second one throws. `state.shortcut` from `useButton` is how a custom render places it.

## input

**React gets a component, not a hook over a DOM mutator.** `<Input>` renders the field, its
buttons and the meter itself; `createInput` is the adapter for pages that are not React.
The imperative version injecting buttons next to a field React owns meant two writers on
one subtree - which is exactly what made the wrapper feel wrong to work with, and the
reason the API now leads with `<Input {...props} />`. The shared parts (the icon paths, the
generator, the estimator) live in core and both renderers use them.

Nothing switches on by itself except the reveal. `generate`, `strength` and `breach` are one
prop each and off until asked for, because they belong on registration and change-password
forms and are noise on a sign-in.

- **A generated password is written the way a keystroke would be.** Assigning `input.value`
  is invisible to React - it compares against the last value it rendered and skips the
  change event - so the value goes through the prototype's setter followed by a bubbling
  `input` event. That is what makes the generator work with a controlled field, an
  uncontrolled one and a form library without knowing which it is in. Tested by breaking it.
- **`crypto.getRandomValues`, never `Math.random`**, and the index is drawn by rejection
  rather than `% length`, which is biased. No CSPRNG means an exception: a generator that
  quietly produces predictable passwords is worse than one that refuses, because nothing
  downstream can tell.
- **The meter reports, it does not decorate.** Score, bits and warnings come out of a pure
  estimator; the component renders five segments and a `data-score`, and the recipe owns
  red-through-green. The bands are a convention, not a measurement, and say so - swap the
  estimator for zxcvbn where the number has to mean something.
- **`userInputs` is the check no character-class rule makes.** `Ada@example.com1!` has four
  classes and sixteen characters and is guessable by anyone looking at the form.
- **The breach check is a prop**, not a built-in, because it makes a network request. It is
  debounced and aborted on the next keystroke, so an answer about a password three
  characters old can never overwrite the current one. The component reports `data-breached`
  and a count and stops there: a breach is a warning in one form, a hard block in another,
  and each form already renders that its own way.

**One component keyed on `type`, because that is what HTML is.** `type` is an attribute of a
single element, so `<Input type="password">` and `<Input type="search">` are one component -
what differs is which PROPS exist, and that is a discriminated union: `strength` on a text
field is a compile error rather than a prop that silently does nothing. Radix splits Select,
Checkbox and Slider into their own primitives because those are composed WIDGETS rather than
an `<input>`; the same reasoning puts the command palette in its own component and keeps the
field as one.

**Each type loads its own machinery.** `react/input/index.tsx` is the field, its buttons and
the reveal, and nothing else. `password.tsx` (estimator, meter, breach watcher) and
`search.tsx` (the engine) are separate modules pulled in with `lazy()` the moment a type that
needs them is used, and the generator is imported on the first press of its button. A form of
text and email fields therefore downloads none of it. Nothing may re-export a value from those
chunks through the field: a static edge is exactly what stops a chunk being a chunk, and the
bundler folds it straight back in. The types are re-exported freely, because a type is erased.

The icons moved to `core/input-icons.ts` for the same reason - importing two arrays of path
data from `core/input.ts` put the whole imperative vanilla renderer into every React bundle.

`createInput(field, options)`. A `type="password"` field gets a reveal toggle; the icon,
the labels, the side and the container are all replaceable, and the built-in is expressed
as an ordinary `InputAction` so passing one named `"reveal"` replaces it outright.

Four things the hand-rolled version gets wrong, each with a test:

1. The toggle must be `type="button"`. A bare `<button>` inside a form defaults to
   submit, so looking at your password posts the half-filled sign-in form.
2. Pressing it must not pull focus out of the field. `preventDefault()` on `mousedown`
   keeps focus where it is; keyboard users still tab to the button and keep focus there.
3. **The caret.** Assigning `input.type` INSIDE a click handler resets the selection to 0
   in Chromium - and does not when the same assignment runs outside an event. Worse, the
   reset lands one MACROTASK later: the value is still correct in the handler and in a
   microtask. So the selection is captured before the switch, restored after the render,
   and restored once more from a `setTimeout(0)`. Reproduced in twenty lines with no
   library before any of it was written.
4. An invisible action is REMOVED from the DOM, never `hidden`. The hidden attribute
   works through a UA `display: none`, and any author rule setting `display` on the
   button beats it - which a theme styling these buttons always does. A headless
   primitive cannot rely on a UA default its consumers are expected to override.

`destroy()` puts a revealed field back to `password`; leaving it as text would show the
value to whoever sees the screen next.

### type="color": the picker

`<Input type="color">` is the same field with a swatch in it, and the swatch opens a panel:
a saturation/brightness square, a hue rail, an optional alpha rail, presets, and the
browser's screen eyedropper where there is one. Its own chunk (`react/input/color.tsx`)
behind the same `lazy()` as the meter and the search engine, plus `core/color.ts` for the
arithmetic, so a form of text fields downloads none of it.

**The field is a TEXT input in the DOM**, not `type="color"`. The native one opens a picker
drawn by the OPERATING SYSTEM: unstylable, different on every platform, with no presets, no
alpha, and a value that can only ever be `#rrggbb` - and it cannot be typed or pasted into,
which is the fastest way to enter a colour somebody already has. So the value is a plain
string in a plain field, submitted with the form like any other, and the panel is ours. It is
the same reasoning that replaced the native `<select>`, for the same cost.

**Hue is what the component keeps state for, and the only thing.** Hue is undefined at black,
at white and at every grey - there is no dominant channel to measure it from - so a picker
that re-derives HSV from the field's RGB on every render answers 0, and dragging the square
into a corner and back resets a hue the visitor chose. `rgbToHsv(rgb, fallbackHue)` takes the
hue in hand for exactly that case, the component holds the HSV, and the field is re-read only
when it says a genuinely DIFFERENT colour (`colorEquals` against what the current HSV
produces). There is a browser test that walks a colour through a grey and asserts the rail
did not move; it is the one defect this component exists for.

The rest of the arithmetic, each with the case it was written for:

- **Five and seven hex digits are refused, not padded.** A truncated paste is how you arrive
  at one, and inventing the missing digit invents a colour nobody picked.
- **`oklch()` and `color()` parse to null** rather than being clipped into sRGB. Answering
  with a hex for a colour a hex cannot hold changes the value silently.
- **Named colours are not a table here.** 148 names to drag a square is weight, and the DOM
  already resolves them. The swatch takes the same route: its fill is `style={{ background:
  value }}`, so the BROWSER validates it and an unparseable string simply paints nothing.
- **Both syntaxes are read** - `rgba(59, 130, 246, .5)` and `rgb(59 130 246 / 50%)` - because
  the space-and-slash form is what devtools puts on the clipboard. Only the legacy comma form
  is written back, because that is what older toolchains still take.
- **Alpha is off by default.** It turns `#3b82f6` into `#3b82f680`, which is not what a column
  typed as a seven-character hex, or a server reading a native colour input, expects.
- **Normalizing happens on BLUR.** `#3b8` and `RGB(59 130 246)` are the same colour as what
  the picker writes, and storing both is two spellings of one value; rewriting mid-keystroke
  would fight the caret.

**It ships a theme**, like the toast and the select and for the same reason: there is no
useful "unstyled" version of a gradient someone drags a handle across - a saturation square
with no size is nothing at all. `react/input/color-styles.ts` is the source, injected once and
prepended to `<head>`, and generated into `recipes/color/styles.css` by
`scripts/sync-recipes.mjs` (checked in CI, so the two cannot drift). `styles={false}` opts out;
every colour and distance is a `--enigma-color-*` property. The rest of `<Input>` still ships
none.

Four smaller things that are easy to get wrong, all fixed in place:

- **The swatch is `type="button"`.** Inside a form a bare `<button>` submits, so opening the
  picker would post the half-filled form - the same trap as the password reveal.
- **The panel is portaled and placed against the swatch**, not hung from it. It used to be an
  absolutely positioned child of the field - no portal, no scroll listener - and the price was
  that any ancestor with `overflow: hidden` cut it in half, which is exactly where a colour
  field sits (a dialog, a settings card). That trade is gone; see "Floating panels" under the
  select for the shared mechanism. Two consequences here: dismissal treats the swatch OR the
  panel as inside, since the panel is no longer in the anchor's subtree, and Tab off either
  end of the panel goes through `tabOut` so it lands beside the swatch rather than at the end
  of `<body>`.
- **A press on the panel's own padding is not a press outside.** Dismissal listens to
  `pointerdown` outside the anchor and to `focusin` on a real element; focus landing on
  `document.body` (which is what clicking a gap does) is ignored, or the panel would close
  every time somebody clicks between two controls.
- **`touch-action: none` on the square and the rails.** Here the drag IS the control, which is
  the opposite of the marquee's case, where the same declaration steals the page scroll.

**The swatch is not in the chunk, and that is the point of `color-swatch.tsx`.** The picker is
imported on demand, so a swatch living inside it does not exist until that request lands: the
field renders as a bare text box, the only affordance it has appears late and shifts the row,
and every press in that window reaches nothing. Reported as "the picker freezes for a couple
of seconds before it activates", which is exactly what a chunk fetch looks like from the
outside. So the swatch renders with the field (`Suspense` fallback), it is painted by handing
the raw value to the browser - no parser in the base chunk - and it carries the handful of
declarations that make it a swatch inline, because the panel's stylesheet is in the chunk too.
A press during the wait sets `openOnMount`, and the panel opens the moment its code arrives
rather than asking for a second press.

**The readout is the row the browser's own picker has**, and leaving it out was the same class
of loss as the menu's Copy: a picker that prints no code cannot be read from, pasted into, or
checked against a hex somebody sent you. The button cycles HEX / RGB / HSL and changes what is
PRINTED and nothing else - `format` is the caller's contract with their column, so a hex field
stays hex however the panel is being read. Typing is applied as soon as it parses (so a pasted
value moves the square immediately) and reverts to the canonical spelling on blur, which is the
same rule the field itself follows.

A 2D slider has no ARIA role. The square is `role="slider"` with saturation as `aria-valuenow`
and an `aria-valuetext` that says saturation, brightness and the resulting colour, because the
number alone announces half the control. The arrows drive both axes, the hue rail wraps at
360, and the corners of the square are unreachable by pointer - it is rounded, so the last few
pixels of a corner are outside its own shape.

Vanilla has the maths and not the picker: `createInput` does not grow a colour panel, so a
non-React page imports `parseColor` and friends from the package root and draws its own. Said
here rather than discovered - it is the same "no adapter yet" as Vue and Svelte.

## palette

The Ctrl/Cmd+K panel. A DIALOG, which is why it is its own component rather than a prop on
the search field: a palette is a trigger, an overlay, a focus trap, a listbox and a footer,
and what makes those usable together is composition. `SearchPalette.Root` and its parts are
the anatomy; `<SearchPalette>` is those parts in the order they belong in.

The design is generalised from the Polaris command palette, which is where the decisions
below were paid for once already:

- **One flat keyboard sequence across every group.** `groupRows` keeps each row's flat
  position, so a group boundary is invisible to the arrow keys. A renderer that grouped into
  separate arrays would have to reconstruct that sequence, which is where an off-by-one makes
  Enter open the row above the highlighted one.
- **The highlight wraps.** In a short list the row after the last one is the first, and an
  arrow key that does nothing at the end reads as a frozen panel.
- **A shorter list pulls the highlight back.** Otherwise it sits past the end and Enter opens
  nothing, which is the single most common palette bug.
- **The caret stays in the field.** The arrows move a highlight somewhere else, so the row is
  announced through `aria-activedescendant`; focus never leaves, and without that attribute a
  screen reader hears nothing move.
- **The pointer moves the SAME highlight.** Two highlights on screen is what makes a palette
  feel unpredictable, because Enter then opens the row the mouse is not on.
- **Opening clears the query.** A palette that comes back holding the last search is one you
  have to empty before using, and it hides what an empty query is for - the recents, which are
  the shortcut on the second visit.
- **Closing hands focus back to the trigger**, or dismissing with Escape drops the visitor at
  the top of the document. The scroll lock compensates for the scrollbar width, since hiding
  it without that shifts the whole page.
- **Recents are guarded end to end** (`core/palette.ts`): storage throws in a private window,
  when the quota is full, and on a file URL, and a palette that cannot remember is still a
  working palette. They are read on OPEN rather than on mount, because another tab may have
  written since.

## select

A listbox that replaces `<select>`, because the native one cannot hold an icon, a second
line, a checkbox or a tag, and its popup is drawn by the OS - unstylable and different on
every platform. `core/select.ts` is the arithmetic (selection, filter, highlight),
`react/select/` is the rendering, and `<Select>` is the parts in the order they belong in.

What it costs to replace the native element is everything the platform was doing for free,
so all of it is deliberate here:

- **The filter is the search core**, with `empty: "all"` and `debounce: 0` - the opposite of
  a search field on both counts. An empty query in a select means every row, and the data is
  already in memory, so a debounce is only the list lagging behind the field. It reads the
  label, the description, the group and `keywords`, and Fuse arrives the same way it does
  everywhere else: a constructor the caller passes, never a dependency.
- **`searchable="auto"` is a count** (`SEARCHABLE_FROM = 8`). Filtering a list of three is a
  bigger panel for nothing; filtering a list of two hundred is the only way to use it.
- **A disabled row is listed, announced and unreachable** - `enabledIndex` walks past it at
  most once around the list, so every-row-disabled leaves the highlight at -1 rather than
  spinning, and `select()` refuses the value even when a click gets through.
- **Typeahead**: one letter walks through the rows that start with it, a longer buffer
  refines instead of jumping. Six hundred ms, then the buffer resets. Without it a select
  with no filter is slower than the native one it replaced.
- **The value is a list internally**, and `multiple` decides what is reported outwards. That
  is what makes one state machine serve both modes; the React layer narrows the types per
  mode so a call site never widens them back by hand.
- **`name` renders a hidden input per value.** A select that only exists in React state
  cannot be submitted by the form it sits in, and that is where it usually sits.
- **The panel measures before it opens.** `data-side="top"` when the space below is smaller
  than the panel and the space above is larger - near the bottom of the window the list is
  otherwise unreachable. Whichever side wins, the panel is capped to the room it has and the
  LIST shrinks and scrolls (the panel is a flex column, the list `min-height: 0`).

### Floating panels: portaled, fixed, one layer

The select's list, the colour picker and the context menu all float, and all three go through
`core/floating.ts` (`placeFloating`: pure rectangle arithmetic) and `react/floating.ts`
(`useFloating`, `floatingContainer`, `measureFrame`, `tabOut`). The select and the picker used
to be `position: absolute` children of their trigger and accepted clipping by any
`overflow: hidden` ancestor as the price of needing no portal. That price was paid exactly
where they are used: enigma's own guardrails (`fe-select-hand-rolled`,
`fe-native-select-over-primitive`) push agents onto this Select, and it then opened half-cut
inside every dialog and card. So:

- **Portaled, `position: fixed`, measured from the trigger.** Below it, flipped above only when
  there is more room there, horizontally start-aligned and flipped to end-aligned at the right
  edge, and capped with `max-height` to the room on the chosen side. The placement is written
  onto the element in a layout effect, not kept in state, so it lands before paint AND before
  the panel's children's effects - the select's search field focuses itself in an effect, and
  a panel waiting on a state round-trip would take focus while off-screen.
- **Measured at natural size.** `max-height` is cleared before measuring; otherwise the cap
  from the last placement is read back as the panel's height and a panel that shrank once
  never grows again.
- **Width comes from `--enigma-anchor-width`.** `min-width: 100%` meant "the trigger" while the
  panel sat in the root; fixed, it means the window. The select's panel is also
  `width: min-content`, or a fixed panel's shrink-to-fit width is the whole window and a long
  "Nothing matches" stretches it to `max-width`.
- **Into `<body>`, except inside a dialog.** `floatingContainer` portals into the nearest
  `dialog[open]`, `[popover]`, `[role=dialog]`, `[role=alertdialog]` or `[aria-modal=true]`.
  A modal `<dialog>` makes everything outside it inert, and script dialogs trap focus and
  treat a press outside as dismissal - in `<body>` the panel would be visible and dead. Inside
  the dialog it is still fixed, which escapes every scroll region in it.
- **`measureFrame` probes what `left: 0` means.** A `transform`, `filter` or `contain` on an
  ancestor (the usual centring transform on a dialog) makes `fixed` resolve against that
  ancestor, so viewport coordinates land offset. A zero-size fixed probe in the container
  gives the origin; when the container is that containing block and clips, its visible box
  becomes the boundary the panel flips and shrinks inside.
- **Kept in place while things move.** Captured `scroll` (a container's scroll does not
  bubble), `resize` and a ResizeObserver on trigger and panel re-place it, rAF-throttled -
  the observer callback never resizes synchronously, or Chromium reports a ResizeObserver
  loop. The context menu instead closes on scroll, as before.
- **"Inside" is the root OR the panel.** Outside-press dismissal and the "focus was in the
  panel, return it to the trigger" check both test the portaled panel explicitly.
- **Tab parity.** `tabOut`: Shift+Tab off the first control focuses the trigger; Tab off the
  last focuses the trigger and lets the key continue, which is where Tab went when the panel
  was the trigger's next sibling.
- **One layer, `--enigma-floating-z: 10000`.** Declared with the same value in the select,
  colour and context-menu sheets (sheets are extracted verbatim by `sync-recipes.mjs`, so a
  shared TS constant cannot be interpolated), `--enigma-menu-z` now points at it. Above the
  lightbox (9999), because a popup is opened from whatever is on top. There is no dialog
  primitive; a native modal dialog is in the top layer and needs no number, which is why the
  container rule above matters more than the z-index.
- **The video settings menu stays in the player.** It is inside the element that goes
  fullscreen, and only that subtree is rendered in fullscreen - portaled out, it would vanish.
  Its bound is handled in the player (`max-height`, see the video section).
- **SSR.** The container is null until a client layout effect, so the server render and the
  hydration render both render no panel.

`test/floating.spec.ts` holds the browser proof: the panel's parent is `<body>` for a select
in an overflow-hidden card, it flips near the bottom, caps and scrolls in a short window,
follows a page scroll, keeps Tab order, and lands inside a modal `<dialog>` where it can be
pressed.

Two defects that are easy to reintroduce, both fixed with a comment in place:

- **The open flag is React's; the instance follows it.** Comparing the two directly reads
  the one render where React has opened and the core has not caught up, and closes the panel
  a frame after it opened. Only the TRANSITION counts (`wasOpen`), and `setOpen` drives the
  instance synchronously so that whatever the same handler does next - a typeahead, a move -
  runs against a panel that is already open.
- **The options effect compares CONTENT, not identity.** `options={[{ ... }]}` is a new array
  of new objects on every render: pushing it in on identity emits a new state, renders again,
  and never stops. The signature is `JSON.stringify` of the data fields; React nodes are
  excluded because an icon element is never equal to the one before it. Same for `value`,
  which is an array literal in `multiple` mode. There is a browser test for the loop.

**The caret and the × share one slot.** `[data-enigma-select-indicator]` is a grid cell
holding both, swapped on hover and focus (`:focus`, not `:focus-visible` - a tap focuses the
button and a touch screen has no hover). Side by side they are two targets a pixel apart,
one of which discards the selection, and the pair changes the trigger's width the moment a
value appears. The caret is `pointer-events: none`: its rotation gives it a stacking context,
which paints it over the × sharing the cell and swallows the click. `data-clearable` on the
trigger scopes the swap, or hovering a select with nothing to clear would hide its caret and
leave an empty slot.

**An empty string is nothing chosen** (`toList` filters it out). `value=""` is how React
writes an empty controlled field and how HTML writes a placeholder option; kept as a value it
leaves the select showing its placeholder while holding something - a clear button for
nothing, and an empty entry posted with the form.

**What the empty state quotes is cut** (`shortenQuery`, 32 characters). Every empty state
puts the query back on screen and a pasted string with no spaces has no break opportunity at
all, so it stretches the panel and keeps stretching it. Cut in the TEXT and not only in CSS,
because `text-overflow` needs a bounded box and the box is what the string is stretching -
the panel's `max-width` and `overflow-wrap: anywhere` are the second half of the same fix.

**A long list is rendered a window at a time** (`SelectList`, `chunk = 40`). A select of
every country is 250 rows and 250 flags for the seven anybody sees, which is what made the
panel slow to open. The window grows on scroll through an IntersectionObserver sentinel, and
immediately to `active + OVERSCAN`, because the keyboard reaches row 200 without scrolling
at all. No observer -> render everything: slower to open beats unreachable rows.

**It ships a theme**, like the toast and for the same reason: an unstyled popup is not a
plain-looking control, it is transparent text lying on top of the page. The sheet lives in
`react/select/styles.ts`, is injected once and PREPENDED to `<head>`, and is generated into
`recipes/select/styles.css` by `scripts/sync-recipes.mjs` (checked in CI, so the two cannot
drift). `styles={false}` opts out; every colour and distance is a `--enigma-select-*`
property, and the docs site maps them onto its own palette in `global.css`.

`className` on `<Select>` goes to the ROOT, not the trigger: the root is the element with a
size and the trigger fills it. `triggerProps` dresses the button.

### Remote options (`load`)

A picker over data users create without limit (projects, users, customers) cannot be
filled by fetching everything: every option held to fill one dropdown, and the user scrolls a
menu for a name they could type. `load(query, cursor, signal) -> { options, next }` turns the
select into a server search:

- **The field is always on** (`isSearchable` is forced), whatever the option count.
- **Opening asks at once, typing waits** `loadDebounce` (200 ms). A newer request aborts the
  older and only the request that is still `pending` may write - the "slow answer to `pro`
  lands on top of `project`" race, with a unit test.
- **The server filtered, so the client does not.** `refilter` in remote mode shows the rows
  as returned; matching them again would hide rows matched on a field the client cannot see.
- **Pages append** as the list nears its end: the chunk sentinel doubles as the page
  sentinel once every loaded row is rendered, and the keyboard asks too (`active` within
  `OVERSCAN` of the end), because ArrowDown reaches the last row without scrolling.
- **Bounded at `maxLoaded` (500).** Past it the panel stops and says "keep typing to narrow it
  down" (`truncated`). Nobody scrolls a picker to row 2,000, and holding it costs a phone.
- **The chosen option is kept apart** (`chosen` map, bounded by the selection), so the trigger
  keeps its label after the page it came from is replaced. `options` in remote mode are the
  rows shown before the first page AND where a value chosen earlier finds its label.
- **First pages are cached per query** (20, oldest out), so retyping a query or reopening
  paints at once and revalidates.
- `empty` is never true while a page is on its way or failed; the panel shows a status row
  (loading, failure with "Try again", truncated) instead of "Nothing matches".
- Guardrail: `fe-picker-without-server-search` blocks `options={remoteCollection}` on a picker
  with no `load`, and a native `<option>` map over one.

## virtual-list

A list over data that grows without limit, held to a fixed cost by three windows (see the
header of `core/virtual-list.ts`): the DOM (rows in view + `overscan`, default one viewport),
the memory (`maxPages` pages, default 8) and the network (one cursor request per page, only
when the viewport nears it).

- **Pages, not rows, are the unit of memory.** A dropped page keeps `{ cursor, next, count,
  size }` and its rows' measured sizes are deleted. It is drawn as one gap of its remembered
  height, so the scrollbar does not shrink, and fetched again by its own cursor when the
  viewport reaches it. On arrival its rows are laid out at `size / count` each until measured,
  so the total does not move and nothing below jumps.
- **Heights are measured** by one ResizeObserver per component (made before any row exists,
  each row unobserving itself on unmount - a detached node left observed is retained). A row
  that changes size ABOVE the viewport is returned by `takeScrollAdjust()` and applied in a
  layout effect before paint; `overflow-anchor: none` on the scroller, or the browser's own
  scroll anchoring corrects the same change twice.
- **Restore by row, not by pixel.** `restoreKey` saves a snapshot to sessionStorage on scroll
  (throttled; a phone kills background tabs without `pagehide`) and on unmount. The pixel
  `scrollTop` alone landed one row off in the browser test, because the rows above are laid
  out at estimated heights again; the snapshot's `anchor` (first visible key + offset into
  it) is aligned once its row is placed. The restored top is held in `pendingTop` until the
  spacer is tall enough: set on mount, the browser clamps it to 0.
- **Built in a layout effect, not during render**, so StrictMode's double effect does not
  leave a destroyed instance; `resetKey` builds a fresh one (new filter, sort or query).
- Rows are `role="listitem"` with `aria-posinset` and `aria-setsize` (-1 until the end is
  known). Footer states: loading more, failure with retry, empty, end.
- Measured in `test/virtual-list.spec.ts` against a million rows of four heights: 80 scrolls
  to the end leave <= 6 pages / 300 items held and < 40 rows in the DOM; scrolling back
  refetches page one by cursor with the row under the reader moving < 2 px; unmount and
  remount lands on the same row.
## search

The recipe kills WebKit's `::-webkit-search-cancel-button`. `<Input type="search">` renders
its own clear button, so the platform's is a SECOND cross - drawn by no other engine, which
makes it a control half the visitors see and the other half never do. The same reset is in
`apps/web/src/styles/global.css` and in the dashboard, where it was on one class and is now
on every search field.

`createSearch(options)`. Debounce, ranking, cancellation and the field wiring; the
matching is pluggable in three layers:

- nothing -> built-in accent-insensitive substring matcher, zero dependencies. `"cafe"`
  finds `"Café"`, and a title hit outranks a body hit.
- `fuse` -> pass Fuse.js's CONSTRUCTOR and get fuzzy matching. `fuseOptions` is forwarded
  verbatim, so every Fuse option behaves exactly as its own docs say.
- `matcher` -> replaces the engine entirely and wins over `fuse`.

**Fuzzy is the default, through a second entry point.** `@enigmax/primitives/search`
statically imports Fuse and pre-fills the `fuse` option; the main entry stays
dependency-free so the marquee and the input never drag a search engine into a bundle.
That split is deliberate: a dynamic import inside the core would either fail to resolve
at build when Fuse is absent, or fail to bundle when it is present, and there is no
version of it that behaves in both a Node consumer and a browser one. A separate,
statically analysable subpath has neither problem.

`enigma add search` installs `fuse.js` alongside the package. Registry items may declare
`dependencies`, and both the dependency and the copy paths install what is missing - a
copied recipe imports its engine, so the dependency has to travel with the source.
`--no-deps` adds the primitive alone, for a project that wants the substring matcher and
no engine.

**Installs run through the PROJECT's package manager, never a hardcoded npm.**
`detectPackageManager()` reads the corepack `packageManager` field first (a declaration
beats a trace), then searches upwards for a lockfile so a workspace package finds the one
at the monorepo root. The verb differs too: npm uses `install`, pnpm/yarn/bun use `add`.
Running npm inside a pnpm or bun project writes a second lockfile and leaves the tree in
a state the project's own tooling disagrees with, which is the bug the first version
shipped with.

Fuse is an OPTIONAL peer dependency, never a real one: the package's zero-dependency core
is what lets the marquee and the input be installed without dragging a search engine in.
The constructor is passed rather than imported so nothing is bundled unless it is used.

Fuse indexes on construction, so the engine is rebuilt in `setItems`/`update` and never
per keystroke. `limit` applies to the empty-query branch too - a caller asking for 10 rows
means 10 rows, and "show everything" is the longest list of them all.

## flags

**The emoji flag is what this replaces, and the reason is not taste.** A flag emoji is a
pair of regional-indicator code points, and Windows has never shipped a glyph for that pair
in Segoe UI Emoji - it renders as the two bare letters ("ES") for the largest desktop
platform there is, and every platform that does draw one draws a different one. There is no
font stack that fixes it, so the fix is an image. The guardrail `ui-no-flag-emoji` is the
enforcement half; this is the thing it points at.

Three sets, all SVG, all served by ENIGMA itself over a CDN (`assets/flags/<shape>/<code>.svg`
in this repo, refreshed by `scripts/vendor-flags.mjs`, 948 files and 4.1 MB). The artwork was
vendored for one reason: a component whose default source is somebody else's repository
breaks when that repository moves, renames a branch, or goes away, and enigma cannot promise
anything about a URL it does not control. Provenance lives in the vendor script and in
`assets/flags/NOTICE`, which is where a licence notice belongs - not in the API, the docs or
the URLs.

- **The source is one decision, taken once.** `configureFlags({ source: "local" })` at
  startup moves every flag on the site off the CDN; no call site mentions where an image
  comes from. `source` takes `"cdn"`, `"local"` or a base URL, and the local layout
  (`<base>/<shape>/<code>.<format>`) is exactly what the downloader writes, so a mirror of
  your own is the same string with a different host.
- **`png`/`webp` cannot come from the CDN**, because the artwork is stored as SVG. Asking
  for one is downgraded to SVG with a single dev warning rather than a 404 - one warning per
  process, not one per flag, or a list of 200 prints 200 times. The raster formats are for a
  LOCAL set, where `enigma add flags --flags local --flag-formats webp` rasterises what it
  downloaded.
- **The accessible name is AUTOMATIC**, from `Intl.DisplayNames`: the country's own name in
  the reader's language, with no table of 250 names to ship and none to go stale. `label`
  replaces it, `decorative` drops it. Nothing is invented - a subdivision such as `gb-eng` is
  England, and falling back to its region would announce "United Kingdom", so it renders as
  decoration instead. The React component sets `suppressHydrationWarning` for the same reason
  the relative timestamp does: the name is written in the runtime's language, and a server
  and a browser can legitimately disagree about which one that is.
- **A BCP 47 tag is read by its casing, before anything is lowercased.** `es-ES` is a locale
  and means the flag `es`; `es-ct` is a subdivision both sets publish and means the file
  `es-ct`. Lowercase first and those two are the same string, and then one of them is always
  wrong. An emoji flag is accepted as a `code` and converted, which is what makes migrating
  an existing picker a rename of the component.
- **An unresolvable code renders nothing, never a broken image.** A 404 with no alt beside a
  country name is worse than no flag.
- **`label` has no default and no fallback.** Without one the flag is decorative (empty alt,
  `aria-hidden`), which is right beside a country name that is already on screen. A name is
  never derived from the code: "ES" in a screen reader is not a country, and a name guessed
  in the reader's wrong language is worse than silence.

### The downloader (`enigma-cli/src/flag-assets.ts`)

Runs from `enigma add flags` when the answer is `local`, and only then - the primitive needs
none of it. The codes come from `assets/flags/index.json`, shipped beside the artwork, rather
than from a list in the source: a hardcoded country set goes stale the first time a
subdivision is added, and a stale list is invisible, because the download simply never
fetches the flag nobody noticed was missing. A fixed pool of 12 workers rather than a `Promise.all` over a thousand fetches,
which opens a thousand sockets and gets rate-limited into failing. `sharp` is resolved from
the PROJECT and never installed behind the user: without it the SVGs are still written and
the shortfall is reported, because a silent half of what was asked for is the worst outcome.

## cache and notifications

`cache`: the in-flight dedupe matters more than the TTL. Rejections are never
cached; a storage quota error never breaks the read path. Prefix invalidation is
`invalidate("user:*")`.

`notifications`: timers HOLD on pause rather than run, and a hidden tab pauses
automatically - otherwise every queued message fires the instant the visitor
comes back and none of them is read. Eviction never removes a sticky error.

Both guard `typeof document === "undefined"`: `document?.x` still throws a
ReferenceError under SSR, which is how the first version broke in Node.

## Styling: the primitive has none, the recipe does

The core primitives ship **no styles and never will**. Putting Tailwind classes inside the
engine would break every project without Tailwind and tie a behaviour package to a CSS
framework's major version; being styleless is what makes them usable in any design.

The styling lives one layer up, in `recipes/`, and only ever reaches a project through
`enigma add --copy`:

```
recipes/<name>.tailwind.tsx   a complete styled component, utility classes
recipes/<name>.css.tsx        the same component against class names
recipes/<name>.css            the stylesheet it imports
```

A registry file entry with no `style` is the headless part and is always written; one that
names a style is written only for that style. `--style tailwind|css|none` forces it, and
the default comes from `detectStyle()`, which reads the project: `tailwindcss`,
`@tailwindcss/vite` or `@tailwindcss/postcss` in the manifest means Tailwind, anything
else means plain CSS. **Tailwind is the default only where the project has it** - writing
utility classes into a project without Tailwind produces a component styled by nothing,
which is worse than the CSS variant.

`cache` has no recipe on purpose: it renders nothing, so there is nothing to style.

### The Tailwind v4 trap the marquee recipe warns about

Tailwind v4 writes `translate-*` to the CSS `translate` property, which **composes with**
`transform` rather than replacing it. The marquee engine drives the track's `transform`
every frame, so a `translate-x-*` utility on that element does not override it - the two
add up and the row drifts. Anything that needs offsetting goes on the lane or on an inner
element, never on the moved one. Both marquee recipes carry that warning at the top of the
file, where someone editing the classes will actually read it.

## toast

**Vendored, not written here.** `src/react/toast/` is the toast from a sibling product (itself a
Sonner derivative), kept as close to verbatim as a library can keep it, with its NOTICE
beside it. The reason is not laziness: a second toast that merely resembled the first would
be a different thing on every screen these projects put in front of somebody, and "looks
about right" is exactly the failure that gets reported and never reproduced.

Three mechanical changes, and they are the only ones: `@/utils/cn` became a local two-line
file (a package cannot resolve a consumer's path alias), `import "./styles.css"` became an
injected string (a package cannot assume a CSS-capable bundler), and `JSX.Element` became
`React.JSX.Element`, which is where React 19's types put it. Refresh from upstream rather
than editing in place.

**It is one of two components here that ship a look** (select is the other). Everywhere
else a missing stylesheet gives you something unstyled you can see and fix; a toast renders
at the edge of the screen, stacked and animated, so the same omission gives you a pile of
text in a corner - and "remember to import the CSS" is a footgun for something that appears
once every few minutes.
The sheet is injected once and PREPENDED to `<head>`, so anything the document already has
outranks it by source order without a single `!important`. `styles={false}` opts out, and
`@enigmax/primitives/toast.css` is the same sheet, generated from the same module by
`scripts/sync-recipes.mjs` and checked in CI, so the injected and the imported one cannot
drift.

**The queue still works.** `useNotifications().notify()` predates the vendored component, so
`<Toaster>` subscribes to the queue and forwards each item into it, keeping one stack rather
than two competing ones. The forwarded toast is given `duration: Infinity` on purpose: the
queue owns the countdown, and leaving both timers running would let the shorter of the two
win at random. `queue={null}` unsubscribes for anyone who only wants `toast()`.

## network

`createNetworkMonitor()` / `useNetworkState()` in utils, not primitives: connection state
is the environment, not an interaction.

The part worth having in a package is the **transition**, not the raw readings. "You are
back online" has to know the connection had dropped, and every implementation of that ends
up as a stray `wasOffline` boolean beside the effect - re-derived per screen, and wrong on
a page that loads offline. `recovered` is tracked in the monitor and is false on a first
load, so a page that opens online never announces a comeback that never happened. `slow`
is the other derived signal: 2g or slower, or data saver on.

Three details the naive version misses: the Network Information API is still prefixed in
some browsers and absent in Safari, so the connection object is looked up three ways and
may be null throughout; the `change` event fires for readings that did not change, so the
snapshot is shallow-compared before any subscriber is told; and a server render must
report ONLINE, because assuming offline flashes a warning on every page.

Deliberately no toast. The monitor reports state and the notification queue renders it -
binding them inside the primitive would make it useless to anyone with their own toaster.

## button

**React gets `<Button>`, same as input.** `<Button onPress={save}>Save</Button>` is the whole
call site. The hook shipped first and it was the wrong thing to lead with: rendering an
ordinary button through it means six lines of hook, spread and state juggling at every call
site, which is exactly how they drift apart. `useButton` stays for markup that is not a
button - a card, a table row - and the component is what the docs open with. The element is
still reported rather than chosen.

**Links: the import path is the configuration.** `@enigmax/primitives/next` re-exports
everything with `Button` bound to `next/link`, so an href is a client navigation with
nothing at the call site and nothing to register. A subpath is only ever resolved by a
project that has Next, which is what makes it safe: a static `import Link from "next/link"`
in the main entry is a build error for every consumer on Vite, Astro, Remix or plain React.
`@enigmax/primitives/react-router` is the same thing for React Router, and it also
translates `href` to that router's `to`, so a call site writes `href` whatever is underneath.
A new router is a new entry, which is the only shape that costs the consumer nothing.

React Aria solves it the other way - a `RouterProvider` taking the router's `navigate`,
which covers every router with one mechanism and always renders a real anchor, at the cost
of a line of setup. `setLinkComponent` is this package's version of that, for a router with
no entry yet; `as` is the per-link escape. Neither is what a Next or React Router app should
be writing.

The Next entry is exercised end to end in the browser suite by aliasing `next/link` to a
stub at bundle time, so the wiring is tested without a Next runtime in a Playwright page. `type="button"` is the default, so an action button never posts the form it
sits in.

The lesson generalises and had to be applied twice before it stuck: a headless package
shipping only hooks pushes the same boilerplate into every consumer. Ship the component, and
keep the hook for the cases the component cannot cover.

Disabled, loading and a cooldown are three reasons for ONE state, so they collapse into
`available` rather than three flags every call site has to combine correctly. The element
is REPORTED (`"a"` when there is an href, else `"button"`), never chosen: a
framework-agnostic package cannot import `next/link`, so the recipe picks `Link` or `<a>`
from what the primitive says.

Decisions worth keeping:

- **The cooldown starts when async work FINISHES**, not when it was requested. Starting it
  at request time lets a slow call eat its own cooldown and the button is free the instant
  it returns.
- **A keyed cooldown persists**, because without it a refresh is a free retry - which is
  the entire thing a cooldown exists to prevent. A stored time in the past is finished,
  not pending.
- **A shortcut is refused while typing** (input/textarea/select/contenteditable) and
  whenever any modifier is held, so it never steals a real shortcut or types into a field.
- **`onClick` is an alias of `onPress`, not a second handler.** React's name had been
  omitted from the props, so in TypeScript it was an error and in plain JS it landed in the
  rest spread AFTER the component's own handler - replacing the one place a press is refused
  while loading, disabled or cooling down, and taking the behaviour with it silently. The
  click event is now passed through to the handler too; `press()` used to be called bare.
- **An anchor cannot be `disabled`**, only `aria-disabled`, which is advisory - so the
  click handler refuses the press itself rather than trusting the attribute.

## toast

`<Toaster />` in utils, over the notification queue that was already there. Deliberately NOT
a dependency on sonner or a vendored fork of one: the queue owns ordering, dedupe by key,
sticky errors and timers that hold while the tab is hidden, and pairing it with a second
library's store would mean two things deciding when a message disappears.

The renderer adds the four things a queue cannot express:

- **A toast that is leaving is still on screen.** The queue drops an item the moment it is
  dismissed, so the component keeps its own list and holds the node for `exitDuration`
  before removing it. Without that the stack jumps and nothing can animate out.
- **A pointer resting on the stack stops every clock** (and focus does too), so a message
  cannot expire while it is being read.
- **A swipe follows the finger before it decides anything**, only towards the edge the stack
  is pinned to, and springs back under the threshold. `--enigma-toast-swipe` is published as
  a custom property so the transform stays the stylesheet's decision - and the transition is
  dropped mid-drag, because a lagging toast reads as a broken gesture.
- **An error interrupts; everything else waits its turn.** `role="alert"`/`assertive` for
  errors, `role="status"`/`polite` otherwise.

The stack is seeded from the queue rather than from an empty list, so a `notify()` that
happened before the Toaster mounted - during a redirect, or from a module that runs early -
is not invisible for a frame.

`promise()` and `update()` went into the core for this. One async action is ONE toast that
travels from loading to its outcome in the same slot; the alternative is three stacking up.
`promise()` rethrows, because swallowing the rejection would turn a failed call into a
silent success for everything after the await. `update()` patches in place rather than going
through `notify()`, which dedupes by KEY - a notification raised without one would be
appended as a second toast instead of replaced.

The default theme is called **Ember** and is entirely in `recipes/toast/styles.css`: custom
properties at the top are the whole API, and overriding them on `:root` is a new theme
without touching a selector. `loading` is sticky by definition, since it ends when the work
does.

## password-breach

`checkPasswordBreach(password)` in utils. Have I Been Pwned's range API is k-anonymous: the
password is hashed with SHA-1 in the browser, the FIRST FIVE hex characters of that hash are
sent, and the service returns every suffix it knows under that prefix. The match happens
locally. The password and its full hash never leave the machine, so the service cannot know
which one was asked about. SHA-1 is protecting nothing here - it is the index the corpus is
published under.

- `Add-Padding: true` by default: without it the response SIZE narrows down which prefix was
  requested, which is the one thing the k-anonymity model still leaks.
- **A padded response carries decoy entries with a count of 0**, indistinguishable from a
  real line except by that zero. Matching on the suffix alone reports every padded response
  as a breach.
- Range responses are cached for five minutes, so typing costs one request per distinct
  prefix rather than one per keystroke.
- **A failure throws.** Rounding a failed check down to "safe" is the one outcome that must
  not happen quietly. An abort stays an `AbortError`, so a component cancelling on the next
  keystroke does not surface a network error.
- No WebCrypto (an http:// page) throws `insecure-context` rather than hashing in
  JavaScript, which would be slower and no more private.

## The server entry: safe-fetch and safe-upload

`@enigmax/utils/server` (`src/server/`), Node only, no dependencies. The first utilities
that are not about the browser: they exist because an audit of agent-written code
(guardrails.md, "THE AUDIT CLASSES") found SSRF, uploads served as script and path
traversal hand-rolled wrong in one product, several times each. A separate entry, not the
main one, so a browser bundle never pulls `node:http` in. Registry targets are all five:
the target is the project's UI framework, and a Next or Astro project is where these run.

**TypeScript only.** Python (FastAPI/Flask/Django) and Go would need ports of both
modules; until then the guardrail messages give the per-language recipe and
security-policy says to implement it once per project and route every call through it.

### safe-fetch

`safeFetch(url, options)` resolves to a standard `Response` (body read into memory,
capped). The decisions, each covered by `test/safe-fetch.test.mjs`:

- **The address is vetted inside the socket's `lookup`**, passed to `http.request`. The
  check and the connect share one resolution, so DNS rebinding (public on the check,
  private on the connect) has nothing to slip between. This is the bug polaris shipped:
  `dns.lookup` + `isPrivate` + `fetch(hostname)`. The rebinding test proves one
  resolution per connection and that the socket reached the vetted address.
- **The whole answer is refused when ANY record is private** - a name answering public
  and private at once is an attack, not a choice.
- **`lookup` honours `options.all`.** Node's happy-eyeballs connect asks for every
  address; answering it with one broke polaris's first fix for every fetch.
- **No undici.** polaris's second breakage: the runtime's fetch refuses an `Agent` built
  by a second copy of undici. `node:http` has no such seam.
- **IP literals never reach `lookup`**, so they are vetted before the request - in every
  spelling the URL parser normalises (`2130706433`, `0x7f.0.0.1`, `[::ffff:127.0.0.1]`).
- `isPublicAddress` is an ALLOWLIST for IPv6 (only `2000::/3`, minus Teredo, 6to4 and
  documentation) and follows mapped, NAT64 and 6to4 forms to the IPv4 they carry.
- Every redirect hop is a new request through the same gate; `authorization`, `cookie`
  and `proxy-authorization` are dropped when a hop leaves the origin; 303 (and 301/302
  after POST) becomes GET, as browsers do.
- `accept-encoding: identity` is forced: the client does not decompress, and a
  compressed body would slip past `maxBytes`.
- `allowAddress` widens the policy for an internal service a feature is meant to reach;
  it never replaces it. `resolve` swaps the resolver for tests and custom DNS.

### safe-upload

Four functions, one per decision an upload gets wrong:

- `inspectUpload(bytes, { allow, maxBytes })` - the type comes from the magic bytes,
  never the name or the claimed Content-Type; there is no default allowlist. SVG is
  recognised as SVG (a document, not an image) so an allowlist of raster types refuses
  it; text is "html" when it opens with an HTML tag or carries `<script>`, which is what
  a sniffing browser would render.
- `storageName(kind)` - a random UUID plus the extension the bytes earned; the
  uploader's name never reaches the disk.
- `resolveInside(root, ...segments)` - lexical containment (`path.relative`), refusing
  `..`, absolute segments, drive letters, NUL and the root itself. Symlinks inside the
  root are not followed, so uploads must not create them.
- `downloadHeaders({ name, type, inline })` - `nosniff` always; `default-src 'none';
  sandbox` on everything but PDF (a sandboxed PDF does not render in Chromium's viewer,
  which runs no page script anyway); `attachment` unless inline was asked for AND the
  type is passive; an unknown type goes out as octet-stream; the file name is stripped
  of controls and quotes for `filename=` and percent-encoded for `filename*`.

The guardrails `sec-ssrf-fetch-from-input`, `sec-ssrf-dns-recheck`,
`sec-untrusted-file-inline` and `sec-path-join-from-input` name these exports, and
`sec-untrusted-file-inline` is cleared by a `downloadHeaders(` call in the file.

## relative-time

`<RelativeTime date={...} />` from utils. The rendering is
`@github/relative-time-element`, a registry `dependency` so `enigma add relative-time`
installs it the way `search` installs Fuse - it already owns `Intl.RelativeTimeFormat` per
locale and the re-render schedule that slows down as a date ages, and none of that is worth
re-implementing.

What the package adds is the part every wrapper writes badly:

- **A timestamp with no zone is UTC.** `2026-08-13 22:41:00` out of a date column has no
  offset, `new Date()` reads it as LOCAL, and every reader east or west of the server sees
  a time hours out - silently, because a wrong time is still a valid one. A date with NO
  clock is left alone: `YYYY-MM-DD` is already UTC per spec, and `YYYY-MM-DDZ` is outside
  the spec's grammar, so appending a zone drops a correct value into each engine's legacy
  parser. (V8 accepts it. That is not a guarantee.)
- **The absolute date is the element's child.** A custom element cannot upgrade during a
  server render and never upgrades with scripting off, so a bare `<relative-time>` is an
  empty box until hydration. The formatted date is rendered inside it; once the element
  upgrades it renders into a SHADOW ROOT and the child stops being shown.
- **The shadow root is why the capitalize hooks look odd.** `text-transform` is inherited,
  so it crosses the boundary from the host and reaches text no outer selector can match -
  but `::first-letter` only applies to a block container, and the element is inline. The
  `capitalizeFirst` hook was doing NOTHING until the host was made inline-block for it, and
  nothing caught that because it is a paint-only effect: it is absent from textContent, from
  the server markup and from every assertion that reads either.
- **`prefix` is set through the DOM, never as a React prop.** `Element.prototype.prefix` is
  a read-only accessor, and React sets a known property rather than an attribute - so
  passing it through throws and takes the whole tree down. Server-render tests could not see
  it: they never touch a DOM.
- **The element is imported on the client only**, and a failed import is swallowed. Its
  class extends `HTMLElement` at module scope, so importing it where there is no DOM throws
  before any component runs; and if it never arrives, the label above is already correct.
- **`numericBeyondThreshold` reads the threshold.** The version this came from approximated
  it with a hardcoded 3-to-90-day window, which disagrees with the `threshold` prop the
  moment anyone sets one. The ISO 8601 duration is parsed and compared instead.
- **The locale is not hardcoded.** Undefined lets the element read the closest `lang`,
  which is what a translated page wants; `locale` overrides it.
- `now` is a parameter throughout, so a test can pin the instant and a server render can
  hand its hydration the same one. Where it cannot, `suppressHydrationWarning` covers the
  one difference React has an escape hatch for rather than a bug.

`capitalize` / `capitalizeFirst` are data attributes, which means they need
`@enigmax/utils/relative-time.css` - the element writes its own text content, so nothing
JavaScript-side can transform it.

Agents should reach for this instead of formatting a date difference by hand, which is the
habit the GitHub skills encourage.

## The docs playground

The controls are the package's own components: a `type: "select"` control renders `<Select>`
and not `<select>`, so the docs are the first place a component has to hold up. The site
themes it through `--enigma-select-*` in `global.css` rather than by writing selectors.

`apps/web/src/components/playground/`. Every component page opens with a Customize panel
beside a live preview, and the code below is generated from the SAME state object that drove
the preview - one source, two outputs, so the sample and the thing you just used cannot
disagree. Modelled on appica.dev, which does the same.

Three decisions hold it up:

- **The preview is the real component**, imported from the package. That is why the site
  now depends on `packages/*` BY PATH rather than by version: it was pinned to a published
  0.5.0, four versions behind, so a live preview would have rendered something that no
  longer existed. The link immediately exposed two stale imports the pin had been hiding.
- **`client:only`, not `client:load`.** An interactive panel holding a `new Date()` cannot
  render identically on a server and in a browser, and the hydration mismatch was real.
- **The generated code carries only non-default props**, so it reads like something a person
  would have written rather than a dump of every option.

An engine that indexes on construction (search) is remounted by a `key` when an option
shapes it, with the query held outside and replayed - mutating the options would leave the
preview disagreeing with the panel.

Building it is also what put these components in a browser for the first time, which is how
the relative-time shadow-root bugs surfaced. A server-render test cannot see a crash that
needs a DOM, or a `::first-letter` rule that needs paint.

## enigma add

`packages/enigma-cli/src/components.ts`, wired in `cli.ts` as `add` (alias
`components`).

```
enigma add                     list the catalogue
enigma add --list <query>      search it
enigma add marquee             add as a dependency
enigma add marquee --copy      vendor the source in, shadcn style
enigma add --all               everything
  -p --path <dir>   where copies land
  -o --overwrite    replace files that are already there
  -c --cwd <dir>    run against another project
  -s --silent       failures only
  --target          vanilla | react | astro | vue | svelte (auto-detected)
  --style           tailwind | css | none (auto-detected)
  --no-deps         skip the packages an item declares
  --dry-run         report without writing
```

**Deliberately close to shadcn's CLI**, because that is the muscle memory people have: the
same short flags (`-a -o -c -p -s -y`), the same `--dry-run`, and `--list <query>` where it
has `search`. Two differences are on purpose:

- **A copy never overwrites without `-o`.** The point of copy mode is that the source
  becomes yours to edit, so a second `enigma add` that silently discarded those edits would
  be indistinguishable from one that worked. Existing files are kept and NAMED, because
  "left 3 files alone" is only actionable if you know which three.
- **A shadcn `components.json` is read, never written.** A project that has one has already
  said where components live and whether it uses Tailwind, so copies land beside the
  components shadcn writes instead of in a second folder of enigma's own. Writing to it
  would mean editing a file another tool owns. enigma's own preferences (`target`, `style`,
  `dest`) go under `components` in `.enigma.json`.

No `init`: there is nothing to scaffold, since the primitives bring no CSS variables and no
`cn`. No `build`: the registry is written by hand and copied into the CLI assets by
`npm run seal`.

**The registry is read from the package installed in the project first**, then a
monorepo checkout, then the copy bundled in the CLI assets. That order is the
whole point: an agent is shown the API the project actually compiles against, not
a catalogue frozen into a skill that drifts on the first upgrade. The bundled
copy is discovery-only, for listing before anything is installed, and is
refreshed by `scripts/sync-registry.mjs` (run by `npm run seal`).

Copy mode rewrites the `@/core/x` specifiers to relative ones using the `rewrite`
map in the registry entry, and refuses to run when the package source is not on
disk rather than inventing it.

The replacement is literal, so an import a core file gains AFTER its entry was
written is copied out untouched and resolves to nothing in the reader's project -
invisible here, where everything compiles against the alias. `test/registry.test.mjs`
walks every entry and fails on an `@/` specifier that is not rewritten, or rewritten
to a file the entry does not ship. Adding an import to a shared core means adding it
to every entry that copies that file.

## keys

`core/keys.ts` is shortcuts as data - parse, match, format - and it exists because two
components need the same three things: the context menu PRINTS a shortcut, the selection list
LISTENS for one. Split, they drift, and the drift is silent: a menu row that says `Ctrl+A` over
a list bound to `Meta+A`.

- **`Mod` is the whole point of a spec being a string.** Command on an Apple keyboard, Control
  everywhere else, resolved at match time and at render time. Ctrl+A on a Mac is the terminal's
  start-of-line, so a list that answered to it would be the thing at fault.
- **Every modifier is checked, including the ones the shortcut did not ask for.** `Delete` must
  not fire on `Shift+Delete`, which means "for good" in every file manager there is. The
  selection list then picks the most SPECIFIC binding when two match.
- **`normalizeKey` does not trim**, and that one line has its own comment: the space bar
  reports its key as `" "`, so trimming turns `Mod+Space` into `Mod+nothing` and the binding
  silently never fires. It cost a red test to find.
- **The split is `/[+-](?!$)/`**: `Ctrl-A` reads like `Ctrl+A`, but `Ctrl++` and `Ctrl+-` keep
  the separator as their key.
- `typeaheadStep` moved here too, from the select's private copy. Same buffer, same 600 ms, and
  one rule the select did not have: a REPEATED letter cycles rather than refines, because "rrr"
  is not a word anybody is typing, it is someone walking through the Rs.

## context-menu

The right-click menu. `core/context-menu.ts` is the arithmetic, `react/context-menu/` is the
rendering, and the difference from the select is that a menu is a TREE: everything is keyed by
a PATH (the ids from the root down to the open submenu), not by an index.

What it copies is the Windows behaviour, and most of the file is the parts people leave out:

- **The press that opens it must not also choose.** The menu appears under the pointer on
  `contextmenu`, and the RELEASE of that same press lands on whatever row is now beneath it.
  Rows commit on `pointerup`, and on the PRIMARY button only: a right-click inside a panel
  deliberately leaves the menu open, so its release over a row would otherwise invoke that row.
  There are browser tests for both.
- **One close timer, held by the Root.** A timer owned by the panel the pointer LEFT outlives
  the row it came back to: the row reopens the branch and the orphaned timer shuts it a beat
  later, with no `pointerenter` left to reopen it. `cancelClose` / `scheduleClose` on the
  context are the one timer, cancelled by whatever the pointer arrives at.
- **A submenu closes on a delay, and that number is the feature.** The way OUT of a submenu
  passes over its siblings, so closing on the first crossing makes a nested menu impossible to
  reach diagonally. 140 ms to open, 260 ms to close, and the core deliberately does NOT close
  deeper levels in `setActive` - the renderer owns that timing.
- **Nothing to show means nothing opens.** `open()` returns a boolean, and the trigger prevents
  the default only when it opened - so a menu with no rows leaves the press to the browser,
  whose own menu is more use than an empty box. Furniture does not count as a row, and
  `items: []` on a row is not a submenu.
- **A `title` names what the rows act on** - the file that was right-clicked, or "12 items
  selected". It is also the panel's accessible name. Taken from Polaris, where the drive
  explorer had already paid for the idea.
- **Furniture only survives if it still divides something.** A filter that empties a block
  would otherwise leave a rule with nothing on either side of it and a caption over nothing;
  `trimFurniture` holds furniture back until a row arrives to justify it.
- **A fetched submenu is three states, and each is real**: cached rows appear immediately, a
  cold fetch says it is loading rather than looking empty, and a rejection says so rather than
  looking empty. One request per path (`pending` is shared), the cache survives a close - that
  is what makes it a cache - and a failure is deliberately NOT cached, so the retry is the next
  hover. A late answer for a branch that is no longer open is dropped on screen and kept in the
  cache.
- **The highlight inside a submenu belongs to the keyboard.** Hovering a parent row opens the
  branch with nothing highlighted; Enter, Right or a click on that row opens it with its first
  row highlighted. A row that looks hovered before the pointer has reached it reads as the menu
  having chosen for you. The decision is made when the branch is ASKED for, not when it
  answers, so `pushSubmenu` records it per path in `wantsFocus` and `settle` reads it back - a
  fetched branch arrives long after nobody knows which opened it.
- **Re-asking for the branch already open is a no-op**, beyond the highlight the keyboard adds.
  Rebuilding it would throw away the submenu's filter, its deeper levels and its highlight, and
  put an answered fetch back into loading - which is what a 140 ms hover timer firing after the
  row was clicked, or the pointer passing back over the parent, would otherwise do.
- **Every panel is portaled and `position: fixed`.** It is placed in viewport coordinates
  because that is what a pointer event reports; left in the tree it inherits an ancestor's
  `overflow: hidden`, its `transform` (which re-parents `fixed`) and its stacking context.
  The root panel's placement is the shared `placeFloating` with the pointer as a zero-size
  anchor, and the portal target is the shared `floatingContainer` (into a dialog when opened
  from one) - see "Floating panels" under the select.
- **Placement flips rather than clamps.** Dragging the left edge back to fit would put the
  panel under the pointer, and the release would choose its first row.

Two defects found by the browser tests, both fixed with a comment in place:

- **`focus()` on a `visibility: hidden` element does nothing, silently.** The panel is hidden
  until it has been placed (so it is never seen at 0,0 for a frame), and the focus effect ran
  before that - so every arrow key went to the trigger and the menu looked like it was ignoring
  the keyboard. Focus now waits for `data-placed`.
- **Closing a submenu unmounts the element holding focus**, which leaves it on the body and the
  next Escape reaching nothing. Each panel refocuses when it becomes the DEEPEST one again, not
  only when it mounts.

### Copy, Cut and Paste, on by default

A custom context menu REPLACES the browser's, and the browser's has these three. Leaving them
out is not a smaller menu, it is a menu that cannot copy - and nobody decides that, they
discover it. So `clipboard` defaults to on, `clipboard={false}` turns it off, and an object
turns off one of the three or renames them. `core/clipboard-menu.ts` holds the whole thing:
what a selection is, whether a field takes writes, and how text goes back in are DOM questions,
so a menu drawn by something that is not React gets the same rows.

Which rows appear is decided from what was RIGHT-CLICKED, at the moment of the press:

- **Copy**, where there is selected text under the pointer.
- **Cut**, where that selection is also in something writable.
- **Paste**, in anything writable, greyed when the clipboard is known to be empty.

They go in FRONT of the caller's rows with a separator after them, because they act on the
selection rather than on the thing the menu was opened over, and because that is where every
desktop menu puts them. The ids are namespaced (`enigma:clipboard:copy`), so they cannot collide
with a caller's own, and they are still reported through `onSelect` after being performed - a
caller may want to log the copy or undo it.

The details, each with the case behind it:

- **The target is read at open time, not derived from a render.** The selection and the caret
  belong to the DOM at the instant of the press; a render later they are gone, because choosing
  a row moves focus into the panel. The rows are pushed into the instance SYNCHRONOUSLY for the
  same reason - state would arrive a render late and the menu's first paint would lack them.
- **The caret is put back before anything happens.** By the time the action runs the field is
  not focused and its selection is gone, so Cut would delete nothing and Paste would insert at
  position zero.
- **`selectionStart` throws on the wrong input type.** The selection API is only defined for
  `text`, `search`, `url`, `tel` and `password` - reading it on `number`, `date`, `email` or
  `color` is an `InvalidStateError`. An allowlist, not a try/catch that hides which is which.
- **A password field is never copied out of**, only pasted into. The clipboard is shared with
  every application on the machine and is not cleared; the browser's own menu refuses too.
- **A selection elsewhere on the page does not count.** The range has to intersect the element
  clicked on, or a right-click away from a selection offers to copy something the visitor is not
  pointing at.
- **Insertion goes through `execCommand("insertText")` first**, deprecated as it is: it is the
  only path that joins the browser's undo stack, so Ctrl+Z after a paste undoes a paste. The
  fallback writes through the element's OWN prototype setter and dispatches an `input` event -
  a textarea's setter is not an input's - which is what makes a controlled React field see it.
- **Whether the clipboard has anything in it is usually unknowable.** Reading it needs
  permission, and asking would put a browser prompt on screen to decide how to draw a row. So
  the permission is READ and never requested: where it is already granted the answer is real and
  Paste greys out on an empty clipboard; everywhere else the row stays enabled and a paste with
  nothing to paste does nothing. Greyed rather than dropped - a row that disappears between two
  opens reads as an unreliable menu.

### Three things the menu got wrong by being reasonable

**A filter from eight rows.** Eight is a menu you can still READ: the field was chrome, a focus
stop and a taller panel in exchange for nothing, and the video player's own menu grew one at
nine rows. `SEARCHABLE_FROM` is 12. The other half of that fix is that the ROOT level could not
be told either way - only an item carried `searchable`, and the root has no item - so a menu
whose rows arrive from somewhere could not ask for a field before it had rows to grow one with.
`ContextMenuOptions.searchable` is that switch.

**The tick column belongs to the LEVEL, not the row.** A checkable row carries a check and
usually an icon; its neighbours carry only the icon, so the ticked row's label sat a whole
column further right and the menu read as broken. Every desktop menu reserves the column for
the level, which is what `reserveCheck` does - computed from `entries` rather than from what is
visible, so filtering cannot shift the rows sideways.

**A menu opened inside a dialog painted underneath it.** The panel was `z-index: 60` and the
image viewer is `9999`, and both portal to the same body: the lightbox's own three-dot menu
opened behind the backdrop, where its rows could be neither read nor pressed. It had shipped
that way. A menu is opened FROM whatever is on top, so it is the topmost transient surface by
definition - `--enigma-menu-z: 10000` (now `var(--enigma-floating-z)`, the layer every popup
shares), in `:root` and not in the light-scheme block, or half
the readers get an invalid z-index and no stacking at all.

## tooltip

Reported in a sibling desktop product: every `title` drew the browser's grey box instead of
the product's tooltip. The class is "a native tooltip anywhere", and the usual fix - wrap each
trigger in a tooltip component - is a change at every call site that the next call site
forgets. So the primitive is a LAYER, not a wrapper: `createTooltips()` (or `<Tooltips />`) once
at the root, and every title in the document, present and future, renders through it. The
frontend policy keeps asking for `aria-label` + `title` on icon buttons; nothing at the call
site changes.

- **How the native box is kept away.** On `pointerover` the title moves to
  `data-enigma-tooltip-title` and comes back on leave. The browser only draws a title the
  element still has when its own timer fires, so it never gets to. jQuery UI's tooltip has done
  the same for a decade. While the styled one is open the trigger gets `aria-describedby`, so the
  description the title gave a screen reader is not lost in the meantime.
- **The title is never handed back under a resting pointer.** Escape, a press and a scroll only
  HIDE; the title stays stashed until the pointer leaves. Giving it back while the pointer rests
  on the element would let the browser draw its box right there - the exact defect. The same
  holds when keyboard focus moves the tooltip to another trigger while the mouse stays put: the
  old trigger is PARKED (still stashed) and gets its title back on its own `pointerleave`.
- **A framework re-render is expected, not a bug.** React writes `title` again whenever the prop
  changes. A MutationObserver on the current trigger re-stashes it and updates an open tooltip,
  and `unstash` never overwrites a title the page wrote meanwhile. Two browser tests cover it.
- **A press closes it, but a press that changes `data-enigma-tooltip` reopens it.** Closing on
  press keeps it off the menu the press opened; the reopen is what makes "Copy" -> "Copied"
  readable. A changing TITLE does not reopen - that is a re-render, not an answer.
- **Top layer, inside the dialog.** First version: a fixed element portaled with
  `floatingContainer`. The browser test caught it clipped inside a transformed modal dialog -
  the dialog's UA `overflow: auto` cuts anything fixed inside a containing block, and a tooltip
  over a dialog's close button is the common case, not the edge. Now it is `popover="manual"`,
  which draws it in the top layer, and it is still appended INSIDE the open dialog, because
  everything outside a modal dialog is inert and an inert tooltip cannot be hovered. In the top
  layer `fixed` means the viewport, so the frame probe is skipped. Without the Popover API it
  falls back to the fixed element and `measureFrame`. `@starting-style` animates the entry from
  `display: none`.
- **Hoverable gap.** The tooltip sits 6px off the trigger; crossing that gap fires a pointerout
  to nothing, so the close waits `hideDelay` and a pointerover onto the tooltip calls it off.
  The first version lacked the call-off and the browser test caught it.
- **Only when it adds something (2026-12-11).** Agents put a `title` on everything, so the
  layer turned every labelled button into a tooltip repeating its own label. `show()` now skips
  a tooltip whose text the trigger already shows in full: the `innerText` of the trigger or of
  one of its first 200 descendants equals it (whitespace and case ignored; a title that is only
  part of the text, "Saved" on "Not saved", is new information) and nothing is cut. "Cut" is
  measured, not guessed: the trigger, or for an inline trigger the first block it sits in (that
  is where `text-overflow` applies), plus up to 200 descendants walked lazily, with
  `scrollWidth > clientWidth` or `scrollHeight > clientHeight`; when the rounded widths are
  equal, a Range over the contents is compared with the fractional content box, because an
  overflow under a pixel still draws an ellipsis.
  That covers ellipsis, line clamp and an `sr-only` span (1px box) - so a truncated value keeps
  its tooltip and an icon button named by hidden text keeps it too. The title is still stashed
  while skipped, so the browser does not draw the repeat instead. An overflow the measurement
  cannot tell from a cut errs toward showing. Rule for authors: frontend-policy, Icon Actions.
- Keyboard focus opens at once, but only `:focus-visible` - a click that focuses must not.
  Never on touch. A removed trigger is checked every 250ms while open, since removal fires no
  pointerout. Reference-counted, so `<Tooltips />` and any `<Tooltip>` share one layer, and a
  `data-enigma-tooltips` mark on `<html>` stops a second copy of the package starting another.
- `floatingContainer` and `measureFrame` moved to `core/floating.ts` for this (the layer has no
  framework); `react/floating.ts` re-exports them.
- Not covered: an SVG `<title>` CHILD also draws a native tooltip, and the only way to stop it
  is removing the element that names the icon. Icons here are `aria-hidden` with the name on the
  button, so it does not arise.

Enforcement: the guardrail `fe-native-title-tooltip` (`guardrails.md`). Mounted in the
dashboard (`EnigmaPrimitives.createTooltips()`) and in the website's `Base.astro`.

## selection

The file-manager selection model, headless. `core/selection.ts` is the set arithmetic,
`react/selection/use-selection.ts` is the prop getters, and `<SelectionList>` is those getters
with a container and rows around them. Generalised from the Polaris drive explorer, which had
already paid for every rule in it.

- **Anchor and cursor are different things.** Shift+click measures from the ANCHOR every time,
  so dragging the shift-click grows and shrinks one range instead of leaving a trail of rows -
  which is the single most common defect in a hand-rolled version.
- **Ctrl+Shift adds that range to what was already there**, with the base captured once per RUN
  (`rangeBase`), or extending the range folds the previous extension into the base and strands
  rows behind it.
- **The commands are DATA.** Each has a default binding; `false` removes one, `shortcuts={false}`
  removes them all, a string rebinds, and a name that is not a built-in is matched and reported
  anyway. `keyDown` returns whether the press was TAKEN - the list performed it, or an
  `onCommand` was there to hear it - so the caller prevents the browser's own meaning only then.
  `q` still types where the list has not claimed it, and a list with no handler leaves Ctrl+C
  alone rather than swallowing the copy and doing nothing with it.
- **The list performs the moves and reports everything.** Delete, rename, open, copy, cut and
  paste are the caller's; `preventDefault()` on the event stops the ones the list owns. With
  nothing selected a command applies to the row under the cursor, which is the file-manager rule
  that makes Delete work on the row you just arrowed onto.
- **The cursor clamps where a menu wraps.** A list is long, and an arrow key that jumps from the
  last row to the first loses the reader's place.
- **`targets(index)`** is the bridge to the context menu: a row inside the selection acts on all
  of it, one outside acts on itself. The React layer applies the same rule to the selection on a
  right-click, so what the menu acts on is what is highlighted.
- **The rubber band is measured from the ROWS**, not from an assumed row height, so it works for
  a grid and for cards of different sizes. `marqueeTo` compares before it applies, because a
  drag fires on every pixel.
- **Ids that are gone are dropped** on `update`, or the selection reports a count nobody can see
  and hands a delete the ids of things that are already gone.
- It ships **no stylesheet at all**. The one style the component sets is `position: relative` on
  the container, which the band is positioned against.

## image

`<Image>` is the picture in the page plus the lightbox a press opens: a fitted frame, zoom on
the wheel around the cursor, a drag to pan, a pinch on touch, and the keyboard driving all of
it. The rest - the arrows and counter of a set, the strip of previews, a three-dot menu, and a
discard action - is OFF until a prop asks for it. That default is the API's whole shape: an
image in a page is expected to enlarge when pressed, and everything past that is a decision
about the page it sits in.

**The chunk split follows the colour picker's lesson, one step further.** `react/image/index`
is the `<img>` and the press; `react/image/viewer` is the lightbox; `react/image/menu` is the
menu and the context-menu component it composes. So a page of images nobody enlarges downloads
one small module, and a viewer nobody gives a menu to downloads two. The viewer is prefetched
on INTENT - `pointerenter` or `focus` on the picture - so the press usually lands on code that
is already here, and a press that beats it opens the viewer when it arrives rather than being
dropped. The affordance itself is never in the chunk, which is the rule the picker's swatch
established.

**Portalled, unlike the picker's panel.** A lightbox covers the window: left in the page it is
clipped by the first ancestor with `overflow: hidden` and stacked under anything the page gave
a `z-index`. So it goes to `document.body`, at `--enigma-image-z: 9999` - above the page's own
chrome rather than merely above its content, which a sticky header with a z-index of its own
would otherwise paint over.

The arithmetic is `core/image-viewer.ts`, and every function in it is a defect somebody ships:

- **`zoomAt` keeps the point under the pointer.** Scaling around the frame's centre slides what
  the visitor was aiming at out from under them, so zooming into a face means hunting for it
  again.
- **`wheelFactor` reads `deltaMode`.** Firefox reports a wheel in LINES and a page scroll in
  PAGES; treating every delta as pixels makes the same gesture a hundred times stronger in one
  browser. The exponential keeps a notch proportional, so 1x to 8x and back take the same turns.
- **`clampPan` bounds the offset by what actually hangs outside the frame**, measured on the
  DRAWN size (`fittedSize`), not the natural one. Without it a drag strands the picture off
  screen and the only way back is closing the viewer.
- **`nextIndex` skips what was discarded** and answers -1 when nothing is left, which is the
  viewer's cue to close rather than sit over an empty frame. It walks at most one full pass, so
  a set that is entirely discarded terminates.
- **`downloadFile` fetches the bytes and hands over a blob.** `<a download>` is honoured only
  same-origin: on a CDN the browser ignores the attribute and opens the picture in a tab, which
  is not what the row said. The plain anchor is the fallback for a refused CORS fetch.

Four smaller things, all found by driving the real page:

- **The wheel listener is bound by hand, `{ passive: false }`.** React's `onWheel` is passive
  and cannot `preventDefault`, so every notch would zoom the image AND scroll the article
  behind the backdrop.
- **`grid-template-rows: auto minmax(0, 1fr) auto`.** A plain `1fr` is `minmax(auto, 1fr)`, and
  that automatic minimum is the content's min-content size - so a picture taller than the frame
  GREW the row and had its bottom clipped instead of being fitted. The same family as the
  `min-width: 0` trap in `text-overflow.md`.
- **The trigger is a real box, never `display: contents`.** An element with no box cannot be
  focused in Chromium, so closing with Escape handed focus to the body and the next Tab started
  at the top of the page.
- **A press on the dark area beside the picture closes it.** Answering only the few pixels
  outside the frame is the same as not answering at all; a drag that merely ENDS there does
  not, which is what the 4px of slop is for.

The strip uses `justify-content: safe center`: a short row is centred, and a long one starts at
its beginning rather than putting its first thumbnail off the left edge where no scroll can
reach it.

The discard set is a SESSION, held by the viewer while it is open. The list belongs to the
caller - `onDiscard` is how they drop it from their own state - and a set that outlived the
dialog would fight whatever they did with it.

### The flight, and the three ways it silently does not happen

The picture grows out of the thumbnail and settles home on close - the move
react-medium-image-zoom made standard, done without the dependency. `flightFrom(from, to)` in
the core is the whole maths: one scale (both boxes are the same picture) and a centre-to-centre
offset, because `translate(x, y) scale(s)` scales about the element's own centre first.

FLIP, in that order: lay the full-size picture out where it belongs, MEASURE it, then draw it
back on the thumbnail and release. The reverse would need the destination size before layout
has produced it. Each of the three failures below leaves a viewer that just appears, with no
error anywhere:

1. **Release two frames later, not one.** A layout effect commits its own state change before
   the browser paints, and a callback booked from there runs at the START of the next frame -
   still before that paint. Releasing there means the picture is never once drawn on the
   thumbnail, the browser sees identity to identity, and there is no transition at all.
2. **The transition is on only while it is MOVING.** Putting the picture on the thumbnail is
   itself a transform change, so a transition scoped to "the whole flight"
   (`[data-flying]` rather than `[data-flying="moving"]`) animated that placement too, behind a
   hidden element - and by the time anything was visible the flight was 90% over. Measured: the
   first visible frame sat 28px from the landing spot on a 232px trip.
3. **"Not measured yet" and "released" cannot be the same state.** Written as `flight === null`
   they were, so the picture was hidden for the entire animation. The phases are four -
   `measuring`, `flying`, `open`, `closing` - and the theme only ever sees three, because
   `measuring` and `flying` are one thing to a stylesheet.

The untransformed box comes from `offsetLeft`/`offsetWidth` against the frame's own rect:
`getBoundingClientRect` on the picture reports the zoomed, panned box, which is useless for
computing a transform that has to land somewhere. `origin` is a GETTER for the same reason -
the page may have scrolled by the time the viewer closes - and it returns null once the reader
has moved through a set, because this component knows where its own picture is and nothing
about anyone else's.

The duration lives in CSS (`--enigma-image-flight`) and the component reads it back off the
element (`flightMs`) for its fallback timer: a `transitionend` that never fires - a transform
equal to the one already there - would otherwise leave a lightbox that never goes away.

**The sheet is injected by the picture in the page, not by the viewer's chunk.** It used to be
the viewer's, so `cursor: zoom-in` on the thumbnail and the focus ring around it did not exist
until somebody had opened a lightbox - the affordance arrived after the interaction it was
advertising. `injectImageStyles` lives in `styles.ts` so both halves call the same one.

Three cursors, because a press means three things: `zoom-in` on the picture, `zoom-out` on the
dark area beside it (which is the backdrop, and closes), `grab`/`grabbing` once there is
somewhere to pan to.

The menu offers Download and **Open in a new tab**, and the second is not `window.open` and a
shrug: Chromium refuses a top-level navigation to a `data:` URL, which is what every generated
placeholder and every inlined thumbnail is, so the row did nothing and said nothing. Those go
through `dataUrlToBlob` - synchronous on purpose, because a window opened after an `await` is a
popup with no gesture behind it and gets blocked as well.

## video

`<Video>` is a player shaped after Plyr: the same control set, the same shortcuts, the same bar
that fades while playing. What differs is what it is made of - React markup with `data-*`
attributes rather than a template string a library parses - so it is themed the way every other
primitive here is.

**The element is the source of truth.** Every control reads the video back through its own
events (`play`, `pause`, `timeupdate`, `progress`, `volumechange`, `ratechange`, `waiting`)
instead of keeping a second copy of what is playing. Anything else that changes playback - the
media keys, picture in picture, the operating system, the caller's own ref - would otherwise
desynchronise the bar, and a player that believes its own state says "playing" over a video the
browser refused to autoplay. `play()` returns a promise that REJECTS for exactly that reason,
and the rejection is handled rather than left in a console.

`core/player.ts` holds what is not rendering, and the cases are the visible ones:

- **`formatTime(seconds, duration)` is sized by the LONGEST time it will show.** A 1h04m video
  passing ten minutes would otherwise go `9:59` -> `10:00` -> `1:00:00` and shove every control
  along with it.
- **`bufferedAhead` reports the range UNDER the playhead**, not the largest one: a viewer who
  seeks past the buffer should see a bar that says nothing is loaded, because nothing is.
- **`commandFor` is the platform's map** - space/K, J/L, arrows, M, F, C, P, digits - and
  `isTypingTarget` is what keeps a space bar in a comment box from pausing the video.
- **`toggleFullscreen` has the iOS branch.** Safari on iPhone has no Fullscreen API for an
  arbitrary element; the only thing that can fill the screen is the video, through
  `webkitEnterFullscreen`. Without it the button does nothing at all where most video is
  watched.

`react/video/rail.tsx` is ONE control used by the scrubber and the volume: a fraction set by a
press, dragged with the pointer captured so it keeps following outside the box, and driven by
the arrows with `role="slider"`. It stops the arrow keys from bubbling, or setting the volume
would also seek the video.

The bar hides after `autoHideDelay` of playing and comes back on a pointer move, a KEY press,
focus or pause. Three things suspend it, and the second was a real complaint about fullscreen:
the settings menu being open (a bar that vanishes under the pointer takes the panel being read
with it), **the pointer resting on the bar itself** (the controls went away under the cursor
that was travelling towards them - fullscreen is where that trip is longest), and the video not
playing. A key waking it matters for the same screen: seeking from the keyboard with the bar
gone shows no clock, no scrubber, and no sign the press did anything.

Fullscreen needs no CSS of its own beyond the corner. The UA stylesheet pins the fullscreen
element to the screen with `!important`, which outranks anything a page or this sheet can say,
and a `<video>` already fits itself with `object-fit: contain`. Rules that restate it are dead
weight that reads like a fix.

### The settings panel is bounded, because the player clips

The panel opens UPWARD from a button on the bottom edge, inside a box with `overflow: hidden` -
which it must have, or a rounded corner is not rounded. So a panel taller than the picture is a
panel with its top cut off, and seven speeds plus a language list is taller than any player
under about 300px. The room is MEASURED when it opens (the distance from the top of the player
to the top of the button) and set inline, and what does not fit scrolls. `box-sizing:
border-box` on it is not cosmetic: `max-height` is the content box, so the panel overflowed by
exactly its own 8px of padding.

### Subtitles are read off the element

`textTracks`, never a flag of the component's own. A `<track default>` is SHOWING before
anything is pressed, so a player holding its own `captions` boolean said "off" over a picture
with subtitles on it and took two presses to turn them off. A page can also add a track after
mount, or write `<track>` children the component was never told about. `captionTracks` filters
to `subtitles`/`captions` - chapters and metadata draw nothing over the picture - and the
toggle returns to the language that was CHOSEN rather than to the first in the list.

### Casting is the browser's, not a script

`supportsRemote`/`watchRemote`/`promptRemote` wrap the Remote Playback API with Safari's older
AirPlay picker behind it, so a Chromecast or an Apple TV works with no CDN dependency. The
device list belongs to the platform: nothing in a page can enumerate the screens on a network.
Two details. `watchAvailability` REJECTS with NotSupportedError on platforms that can still
`prompt()`, so a rejection is treated as "available" - a button that opens an empty picker is a
smaller loss than a missing one. And `disableRemotePlayback` on the element is honoured: a page
that asked for the control to be gone does not get one drawn over its video.

### The right-click menu is the context-menu component

`react/video/menu.tsx` has no trigger part at all: the player opens the menu itself, at the
point of the press, and what the module renders into the tree is nothing (the panel is
portalled). It publishes its opener upward, which doubles as the signal that the menu is
READY - the player carries `data-menu` then, and until then a right-click is deliberately left
to the browser rather than swallowed by a handler that cannot answer it.

Its chunk is mounted the first time a pointer reaches the player rather than on render, which
is the `<Image>` prefetch-on-intent rule with the mount attached to it. It is a SIBLING of the
`<video>`, never a wrapper: swapping a wrapper in when the pointer arrives would remount the
media element and restart playback.

The rows are YouTube's - play, loop, speed, subtitles, copy the link, copy the link at this
second (`#t=`, the media fragment a plain file understands) - built in the player because only
the player knows what is playing.

The icons are on one 24x24 grid and inside it. The gear used to carry absolute `V21`/`H4`
commands, which drew a shape half again the size of the box hanging off the bottom of its
button: an icon that leaves the viewBox cannot be centred by the button holding it. Their size
is `--enigma-video-icon-size`, not an `em` of the bar's label - `1.25em` of 13px is a 16px
icon, and the same markup in a project with larger type was silently a different player.

### A source's type is read, never guessed

`sourceType` maps a file extension to a MIME type for `<source>`, and the map is deliberately
short. A source with NO type makes the browser fetch and sniff, which costs a request and
always works; a source with the WRONG type is skipped without being tried, and a video whose
sources are all skipped does not play. So the guess is the expensive direction, and only
extensions that mean exactly one thing are in the table. It reads the URL's PATH, so
`/clip.mp4?token=...` is still an mp4 and `/download?file=x.webm` is not a webm.

The docs playground ships no media on purpose: a file big enough to be worth playing is a file
every reader downloads to look at a control bar. It plays whatever the reader points it at,
read locally through an object URL and never uploaded.

## radio-group

`src/react/radio-group/` (React only; the sheet works on plain markup through its data
attributes). `<RadioGroup options>` is `RadioGroup.Root` plus one `RadioGroup.Item` per
option; the parts exist for items that are not a flat list.

**Native inputs, restyled, no core.** Every item is an `<input type="radio">` sharing one
`name`, drawn with `appearance: none`. The browser then does what a `role="radio"` widget has
to rebuild and usually gets wrong: one Tab stop that lands on the checked item (or the first),
arrows that move AND select, wrap and skip disabled items, the value a plain form posts,
`required`, and the "2 of 3" announcement. With the platform owning the behaviour there is no
arithmetic left for a framework-agnostic core, so there is none - a vanilla page uses native
radios and the stylesheet.

Decisions worth keeping:

- **Each input is named by its label line alone** (`aria-labelledby`). The wrapping `<label>`
  would otherwise name it with the description too ("Paused Kept, but skipped..."); the
  description is `aria-describedby`. The spec caught this - the accessible-name assertion
  failed on the first run.
- **A form reset is followed by hand.** `reset` fires BEFORE the browser restores
  `defaultChecked`, so the handler waits a task, puts the uncontrolled state back to
  `defaultValue` and writes every input's `checked` from the state - otherwise the dots and
  the value disagree until the next render.
- **The name is generated per group** (`useId`), so two groups on a page never merge into one
  radio set by sharing a default name.
- **It injects its theme** like the select: the operating system's dot cannot be themed, so
  an unstyled group is the one control on a designed page that is not. `styles={false}` turns
  it off; `recipes/radio-group/styles.css` is generated from `styles.ts`.
- **Horizontal wraps** (`flex-wrap`), and the text column has `min-width: 0` and
  `overflow-wrap: anywhere`, so a long or unbroken label wraps inside its row.

Guardrail: `fe-radio-hand-rolled` - a `role="radio"` with its own `aria-checked` anywhere a
radio library is not in the file, or a bare native radio where the project already ships the
primitive (import in the file, or a runtime dependency).

Tests: `test/radio-group.spec.ts` over `test/fixture/radio-group-react.tsx` - names and
descriptions, click, disabled, the full keyboard path, controlled `null`, required + post +
reset, unique names, the injected look, the error, and a narrow column measured for overflow.

## Adding a primitive

1. `src/core/<name>.ts`, plus an adapter per target it supports.
2. An entry in the package's `registry.json` - `files`, `rewrite`, `exports`,
   `themeHooks`, `docs`.
3. Tests that measure the real thing, not the engine's opinion of it.
4. A guardrail rule that catches the hand-rolled version and names the export.
5. `npm run sync:registry`, then a section here.
