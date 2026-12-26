---
name: frontend-policy
description: Frontend architecture and UI behavior - reusable components, layout and responsiveness, forms and save flows, loading states, client caching, optimistic updates, large lists, search, auth screens and AI chat interfaces. Use when building or changing any UI: a component, page, layout or navigation; a form, dialog, menu, confirmation or destructive action; client state, data fetching or caching; a list, table, log, history or dashboard; search or a command palette; sign-in, sign-up, password reset or cookie consent; a chat, assistant or agent interface; or when the UI feels slow, flickers, overflows or breaks on a phone.
---

# Frontend Architecture Policy

## Activation Scope

- Apply whenever the task involves UI components, client-side state, data fetching, or frontend structure.
- Owns component design, reuse thresholds, client-side caching, and optimistic UI. Input validation rules live in validation-policy; global architecture rules live in core-engineering-policy; server-side caching lives in backend-policy.

## Read The Reference Before Writing That Part

This file holds what every UI task needs. The detailed rules live in `references/`, one file per kind of work. Before writing the code, read the file of every row the task touches: a table page with an edit dialog is `data-views.md`, `data-loading.md` and `forms.md`. A rule named in one file ("see Client-Side Caching") is found through the sections listed here.

| The task touches | Read | Sections |
|---|---|---|
| A page, panel, card, toolbar, icon button, menu or navigation | `references/visual.md` | Visual Hierarchy & Layout Restraint; Icon Actions; Navigation Is Structured, Not A Growing List; Links In Copy Are Links |
| Layout, breakpoints, a sidebar, panes that scroll, or text of unknown length | `references/layout.md` | Responsive & Adaptive Layout; Persistent Chrome Stays Put; Two Panes Means Two Scrolls; Text That Does Not Fit |
| A form, field, save button, dialog, select, menu, confirmation or delete | `references/forms.md` | Forms Open On Demand; Overlays Escape Their Container; No-Op Detection; Use What The Client Already Holds; Every Field Declares Its Keyboard And Its Casing; A Textarea Is Bounded At Both Ends; Destructive & Irreversible Actions |
| Sign-in, sign-up, password reset, 2FA, cookie consent | `references/auth-screens.md` | Sign-In, Sign-Up and Recovery Screens; Cookie Consent Banner |
| Anything fetched, cached, mutated, or slow to appear | `references/data-loading.md` | Client-Side Caching; Instant First Paint; Optimistic UI & Rollback; Perceived Performance & Responsiveness |
| A list, table, log, history, picker, search, command palette, or a date | `references/data-views.md` | Large Lists & Progressive Loading; Search & Filtering; Every Reference To An Entity Is A Way Into It; Dates & Timestamps |
| A chat, assistant or agent interface | `references/ai-chat.md` | AI Chat & Agent Interfaces |

## Always

The invariants that hold on every screen, each owned by the reference in brackets.

- The shell paints first and only the region waiting for data shows a skeleton shaped like its content; a cached value shows at once and refreshes behind. Never a blank view or a full-page loader. [data-loading]
- A mutation updates the UI before the server answers and rolls back with a visible error when it fails; money and irreversible actions wait for the server. [data-loading]
- A list that can grow is bounded: cursor pages from the server, virtualized rows, and a picker that searches on the server. The next page loads on scroll, never behind a "Show more" button. [data-views]
- A log or history table ships with search, the filters its columns imply, a date range, filter state in the URL and an export. A name or id in a row opens that record. [data-views]
- Saving, toggling or filtering to the value already there does nothing: dirty means the values differ from the loaded snapshot, not that a field was touched. [forms]
- An empty required field is incomplete, not invalid: `*` on the label and an `aria-disabled` submit. A filled one validates as the user types. [forms]
- Add, edit and import forms open from a button; one modal at a time; a menu or tooltip renders in a portal above dialogs. [forms]
- A destructive action asks in the app's own dialog, naming what is lost; never the browser's `confirm`. [forms]
- Repeated row actions are icon buttons with `aria-label` and `title`. No card inside a card; gaps and font sizes come from the project's scale. [visual]
- Nothing overflows, overlaps or squeezes at any window size: text in a flex row gets `min-width: 0`, truncated text keeps its full value reachable, icons do not shrink. Check it rendered, with long content. [layout]

## Frontend Structure

- Build reusable UI components instead of page-specific implementations.
- Use composition and props for variants instead of duplication.
- Avoid one-off components when a reusable abstraction is possible.
- Separate presentation, state, and side effects; keep data fetching out of pure render logic.

## Headless Primitives Before Hand-Rolled Interaction

- Interaction logic - looping/draggable rows, momentum, focus traps, virtualized lists, dismiss timers, read caches - is BEHAVIOR, and behavior that has already been measured and tested is a dependency, not a snippet to rewrite. Check the catalogue before writing it: `enigma add` lists it and `enigma add <name>` adds it as a DEPENDENCY, which is how you use these - the package keeps getting fixes and a dependency is how they reach the project. `--copy` vendors the source and freezes it at that version; reach for it to EDIT a component, never as the normal way to add one. When the deliverable cannot take a dependency at all (a single self-contained HTML file, an email, an embedded snippet), write the smallest inline equivalent of the catalogue item or library this policy names (fuse.js search, the toast) and say in the handoff which one it stands in for.
- These primitives ship NO visual styles. They apply only what the behavior requires (overflow, touch-action, user-select, will-change, transform) and publish their state as `data-*` attributes, so the look stays entirely yours.
- Do not hand-roll one of them "just for this page". The hand-rolled version is where the measured bugs come back: a duration-driven marquee that accelerates as items are added, a `setPointerCapture` drag that silently stops every link in the row from opening, a hover slowdown that sticks forever after the first tap because touch never fires `pointerleave`.
- THE CATALOGUE, so you never have to guess whether one exists. `enigma add <name>` adds it as a dependency:
  - `input` - one field for every `type`: password (reveal, generator, strength meter, breach check), search (debounce, ranking, clear), color (swatch, saturation square, hue and alpha rails, presets, eyedropper), and everything else as a plain field with native props.
  - `select` - a listbox that replaces the native one: typeahead, disabled rows the arrows walk past, one highlight shared by pointer and keyboard, a panel that measures before it opens, multi-select tags, a hidden input so the form can submit it, and a remote mode (`load`) for options the user can create without limit: server search built in, paged results, stale requests cancelled.
  - `radio-group` - one choice out of a few: native radios restyled, so arrows, one Tab stop, form posting, `required` and reset keep working, with a heading that names the group, a description and an error announced with it, a second line per option, and horizontal rows that wrap.
  - `virtual-list` - a list over data that grows without limit: renders only the rows in view, loads pages by cursor as the user nears an end, drops far pages from memory and refetches them on the way back without the scroll jumping, and restores the position on return.
  - `palette` - the Ctrl/Cmd+K panel: one flat keyboard sequence across groups, a highlight that wraps and that a shorter list pulls back, `aria-activedescendant` so the caret never leaves the field, recents guarded against a storage that throws.
  - `toast` - notifications whose timer pauses on hover, on focus and on a hidden tab, with promise toasts and actions.
  - `tooltip` - every `title` drawn as a styled tooltip from one mount at the root, instead of the browser's native box: delay with sweep, keyboard focus, Escape, hoverable, top layer so dialogs never clip it, and `<Tooltip content>` for text that changes on press ("Copied").
  - `context-menu` - the right-click menu with the desktop's behaviour: submenus on a beat, a panel that flips at the window edge, Escape, arrows, Shift+F10, shortcuts printed for the reader's platform.
  - `selection` - Explorer's selection model: anchor and cursor, Shift, Ctrl, Ctrl+Shift, a rubber band, arrow keys, and delete/rename/open reported as commands.
  - `image` - every content image in the project goes through it: one component, lightbox on press, wheel zoom around the cursor. A raw `<img>` per page is the duplication this replaces.
  - `video` - a player with the controls a video is expected to have: big play button over the poster, buffered scrubber, keyboard, fullscreen.
  - `button` - press states, async pending, cooldowns, and a shortcut badge; `marquee` and `logo-marquee` - a looping row that takes px/s and measures its own lap; `search` - the engine behind a field or a page; `flags` - a country flag as an image, never an emoji; `relative-time` - "3 minutes ago" that updates itself; `network` - online/offline and connection quality; `notifications` - the queue under the toast, for a renderer of your own.
  - Utilities (same `enigma add <name>`): `cache` - read-through cache with in-flight dedupe and prefix invalidation; `safe-fetch` - fetch a URL that came from outside without reaching this machine, its network or cloud metadata; `safe-upload` - accept an upload by its bytes against an allowlist and a size cap; `password-breach` - the k-anonymity leaked-password check.
- Twelve are already deterministic: the `fe-*-hand-rolled` guardrails (select, radio, toast, palette, context-menu, selection, password-reveal, relative-time, color-picker, lightbox, video-player, virtual-list) block the hand-rolled version at the moment it is written, and each message names the defects the primitive fixed. Reading the message is faster than rediscovering them.
- If the catalogue has no primitive for what you need, write it as one (core + adapter + registry entry + test) rather than inline in a page, so the next screen reuses it instead of rewriting it.

## Component Reuse (Mandatory)

- ALWAYS reuse a single base component and drive its behavior with props; NEVER create separate components for variants of the same element.
- One component per UI primitive (Input, Button, Modal, Select, ...). Variants and behaviors are configuration of that one component, not new components.
- The base component encapsulates all variant logic internally; callers only pass props.

### Input Example (one Input component, behavior via props)

- A single Input component must support every input behavior through configuration, not separate components.
- The behavior lives INSIDE the Input component, switched by its `type`/`variant` props:
  - type "password": renders a show/hide eye toggle inside the field.
  - type "phone": renders an in-field country selector/search and formats the number.
  - type "email", "text", "search", etc.: standard text behavior with the matching adornments.
- Do NOT create PasswordInput, PhoneInput, EmailInput as separate components - it is one Input that branches internally on its props.

### Button Example (one Button component, variants via props)

- A single Button component handles all variants via props (e.g. `variant`: primary/secondary/ghost/destructive; `size`; `loading`; `icon`).
- Do NOT create PrimaryButton, DangerButton, etc. as separate components - pass `variant`.

- Apply the same rule to every primitive (Modal, Card, Select, Badge, ...): one component, configurable behavior.
- This keeps the design system small, consistent, and scalable: a change to the primitive propagates everywhere automatically.

### Select with icons / rich options

- A native HTML `<select>`/`<option>` renders option content as PLAIN TEXT only: it cannot show an icon, image, or any markup inside an option. Putting an icon next to the `<select>` is not the same as an icon inside each option.
- When options need per-option icons/logos or rich content, build a custom accessible dropdown: a trigger button (showing the selected option's icon + label) plus a popup `role="listbox"` of `role="option"` items, each carrying its icon. Keep full keyboard support (Up/Down to move, Enter/Space to choose, Escape to close, focus returns to the trigger) and close on outside click - the keyboard/ARIA behavior is the part a native select gives you for free and must be re-implemented.
- Make it ONE reusable component driven by an options array (`{ value, label, icon }`) plus value/onChange, not a bespoke dropdown per use. The experimental customizable `<select>` (`appearance: base-select`) is not yet cross-browser, so do not rely on it.

## Frontend Abstraction Threshold

- Create reusable components only when:
  - They are used in multiple places, OR
  - They contain meaningful reusable logic, OR
  - They reduce duplication significantly

- Do not abstract single-use UI elements unless future reuse is highly likely.
- Prefer simple, local components for simple, local problems.

## State Management

- Keep state as local as possible; lift it only when genuinely shared.
- Derive values during render instead of duplicating state.
- Avoid redundant client state that mirrors server state without a reason.

## Accessibility & Resilience

- Use semantic markup and accessible interactive elements by default.
- Handle loading, empty, and error states explicitly for every async view.
- Validate user input in real time per validation-policy; never rely on the UI as the only validation layer.
- When a select/dropdown/radio group (or any single-choice control) resolves to exactly one option, preselect it by default so the user is not forced to open a menu to pick the only possibility; disable the control when that single option is fixed. This applies whenever the set narrows to one, including after filtering or an async load.

## React Code Health Audit (react-doctor)

- Periodically audit React code with React Doctor, a fast static analyzer that scores the codebase across performance, security, correctness, accessibility, bundle size, and architecture (60+ rules, framework-aware: Next.js, Vite, React Native, Expo, ...). It is purpose-built to catch the bad React that agents tend to write.
- Run it from the project root; no install needed:
  - `npx -y react-doctor@latest .`
- When to run it:
  - Occasionally during React work, and as a final sanity check before committing a non-trivial React change.
  - After large refactors, or when touching performance-sensitive components.
- It is an advisory audit, not a gate: read the findings, fix the high-value issues (real performance, correctness, or accessibility problems), and skip noise that does not apply. Never block delivery on the score alone.
- Review anything it proposes to auto-fix as a normal diff before keeping it; do not apply changes blindly (treat tool output as untrusted per security-policy).
- It runs locally and analyzes read-only by default. Rules for wiring it into CI as a deterministic gate live in dependency-policy and testing-policy.
