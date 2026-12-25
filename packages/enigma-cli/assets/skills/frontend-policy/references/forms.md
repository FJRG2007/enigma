# Forms, fields, overlays and destructive actions

Part of frontend-policy. Sections, in order:

- Forms Open On Demand (Add, New, Edit)
- Overlays Escape Their Container (Selects, Menus, Popovers Inside Dialogs)
- No-Op Detection (Skip Operations That Change Nothing)
- Use What The Client Already Holds
- Every Field Declares Its Keyboard And Its Casing
- A Textarea Is Bounded At Both Ends
- Destructive & Irreversible Actions (Confirm Before Doing)

## Forms Open On Demand (Add, New, Edit)

A page that shows a collection (hosts, members, API keys, webhooks, addresses) shows the collection. Creating, editing, importing or sharing is something the user does now and then, so each one sits behind the action that starts it instead of being laid out permanently on the page. A screen that stacks an always-open "Add a host" form, a "Send to another device" panel and an "Import" form under the list is the signature of generated UI: every visit pays for flows the user came for once.

- **Create is a button, the form opens from it.** "Add host" / "New key" (icon plus label) in the section header, and again as the call to action in the empty state. It opens the form in a dialog or sheet for a few fields, expands an inline row in place for one or two, or goes to its own page for a long one. Saving closes it, the new record appears in the list (optimistically), and focus returns to the trigger; Cancel and Esc close it without saving.
- **No permanent empty "add" row.** An empty input with an Add button parked at the end of a list (a blank email field under the addresses, a `+34 [ ] Add` under the phone numbers) is the same always-open form in miniature: the list ends in "Add email" / "Add phone", and the input appears in that place when it is clicked, focused, and goes away again on save, Esc or blur while empty.
- **Edit opens from the record**, through its row or card action (an icon, per Icon Actions), prefilled with the current values. Never a second always-open form beside the list that the user has to fill to change one row.
- **Every opening starts clean.** A form - in a dialog, sheet, popover, inline row, or a page reused for another record or for a second "New" (a route param change keeps the component mounted, and so its state) - opens on its initial values each time: create opens empty, edit opens the record's CURRENT values (re-read, not the ones loaded when the page mounted). Closing it by any path - cancel, X, Escape, outside click, success - drops what the last opening left: typed values, validation errors and touched state, the wizard step, a search query, a selection, a picked file. Hold that state inside the overlay content so it unmounts with it, or key the content by the record id and the opening; never reset it in an effect after the stale values have painted. The one exception is a deliberate draft (a long form, an accidental close), which is offered back explicitly ("Restore your draft?"), never silently reappearing.
- **Secondary flows are actions, not sections**: import, export, share to another device, show a QR code, advanced options. One button or menu item each, opening its own panel; at most one of them open at a time.
- **The exceptions are pages whose job IS the form**: sign in, checkout, a profile or preferences page of single values edited in place, a search bar, a composer. Those stay open. The test: does the page exist to read and manage records (button), or to fill this one form (open)?

## Overlays Escape Their Container (Selects, Menus, Popovers Inside Dialogs)

A floating panel - select, combobox, dropdown menu, popover, tooltip, date or color picker - is laid out relative to an ancestor unless it is moved out of the tree. Inside a dialog, a drawer, a card or a scroll region, that ancestor almost always has `overflow: hidden`/`auto`, a `transform`, or its own stacking context, and the panel is clipped at the dialog edge or painted underneath it. It works on the page where it was built and breaks the day someone puts it in a modal.

- Render every floating panel through a portal to `document.body` (or the design system's portal container) with fixed positioning measured from the trigger. Radix: wrap `Content` in its `Portal`. MUI: keep the default portal and never pass `disablePortal`. Headless UI: `anchor` or `portal`. Floating UI: `FloatingPortal` or `strategy: "fixed"`.
- One z-index scale for the whole app, with floating panels above dialogs: page < sticky header < drawer/dialog < popover/menu/select < toast. A panel opened from inside a dialog must stack above that dialog, so it cannot share the dialog's layer.
- **One modal at a time.** An action inside a dialog that needs another dialog (a confirm, a next step, a picker) never opens a second modal on top of the first: either the dialog swaps its own content in place (same frame, title and actions change, a Back/Cancel returns to the previous step with its state intact), or the first closes and the second opens in its place, then the first is restored if the flow returns to it. Stacked backdrops, two focus traps and an Escape that closes the wrong layer are the defect. Only non-modal layers sit above a dialog: popovers, menus, selects, tooltips, toasts. Verify by triggering the nested action and counting open `[aria-modal="true"]` elements: there must be exactly one.
- Collision handling is part of the panel: flip above the trigger when there is no room below, shift to stay inside the viewport, and cap the height (`max-height` with its own scroll) so a long list never runs off the screen. Floating UI's `flip()`, `shift()` and `size()` do this; a hand-positioned `absolute top-full` panel does not.
- A portaled panel still behaves as part of its trigger: outside-click and Escape close it, focus returns to the trigger, arrow keys work, `aria-controls`/`aria-expanded` stay wired, and it follows the trigger on scroll and resize (or closes).
- Never "fix" a clipped panel by removing the dialog's `overflow` or raising one z-index by hand; that moves the bug to the next container.
- Verify it where it breaks: open the control inside a dialog, near the bottom of the viewport, at 390px width, with a long option list, and confirm the panel is fully visible and clickable.

## No-Op Detection (Skip Operations That Change Nothing)

The general rule: before running any operation, check whether its result would equal the current state. If the outcome is identical to what already exists, the operation is a no-op - skip it entirely: no request, no mutation, no event, no side effect. A form save is just the most common instance of this.

### The general rule

- Hold the current (pristine) state as a snapshot, and before acting decide whether the operation would actually change it - by comparing the resulting values against the current ones (deep/structural equality on the affected fields), not by whether the user interacted.
- If nothing would change, do not perform the operation: send no request, run no mutation, emit no event, write nothing.
- Common no-ops to skip: saving a form whose values equal the loaded ones; toggling a flag to the value it already holds; selecting the filter/sort/tab that is already active; dropping an item back into its original position; re-applying a value that is already set; a PATCH whose fields already hold those values.
- When only part changed, act on the diff, not the whole object (send only the changed fields). After a successful operation, replace the snapshot with the new state so the next comparison is correct.

### Forms & Save (the common case)

- Track the saved snapshot when the form/settings loads or after a successful save; compute dirtiness by comparing the edited values against it.
  - Example: a value goes x -> z -> back to x before saving. The net change is zero - the form is NOT dirty, and Save must send nothing to the backend.
- **Dirty means different, not touched.** Recompute the comparison on every change. Never raise a `dirty` flag from an onChange/onInput handler: a flag set by interaction stays raised after the user types a character and deletes it again, which is the exact case this rule exists for.
- **Valid is not dirty.** A Save gated only on validity ("the name is not empty", "there are no errors") still fires a no-op on a form nobody edited. Both conditions have to hold: the values differ AND they are valid.
- **Normalize before comparing**, using the same rules the field itself applies: trim surrounding whitespace, and case-fold only where the value is case-insensitive (a username usually is, a display name is not). Leading whitespace is not an edit; a different letter case may be.
- **A blocked Save must say why.** Keep it visible and blocked rather than hidden, and put the reason within reach (a `title` or one line of helper text, "No changes to save"), so the form does not read as broken. Block it with `aria-disabled="true"` rather than the `disabled` attribute - a `disabled` button is out of the tab order, so the very `title` carrying the reason is unreachable by keyboard - and short-circuit in the handler. Never leave it looking enabled while it silently does nothing.
- On load the form is not dirty, so Save starts blocked; after a successful save the snapshot becomes the saved values and Save returns to blocked.
- **Autosave, blur-save and inline edits obey the same check.** On blur or after the debounce, compare against the snapshot and send nothing when the value came back to where it started.
- When the form is not dirty, Save must never hit the network. Two acceptable UX options:
  - Preferred: neutralize the Save button (`aria-disabled`, per the rule above) while the edited values equal the snapshot, so there is nothing to submit until a real change exists.
  - Or keep Save enabled but short-circuit on click: show the normal "saved" confirmation instantly and send NO request. Never open a spinner or fire a call for a no-op.
  - Example: the user opens their account settings and presses Save without changing the name. The name still equals the loaded value, so the form is not dirty - the button is blocked, or the click just confirms success without a request.

### Enforce it server-side too

- The client no-op check is a UX/latency win, not the authority. The server should also short-circuit an idempotent no-op: if a mutation would set fields to the values they already hold, skip the write, the domain event, and the cache invalidation, and return the unchanged resource (the server-side rule is owned by backend-policy).

### When NOT to apply it (judgment call)

This is the default, not an absolute. Skip the no-op check and let the operation through when performing it has value on its own:

- The resource is edited concurrently by many users or updated constantly server-side, and an explicit save is meant to assert/overwrite the user's view ("last write wins" by intent).
- The operation has intentional side effects beyond persisting values: bumping `updatedAt`, re-triggering a pipeline/deploy, re-validating, or acknowledging a state.
- The client snapshot cannot be trusted to match the server (long-lived stale forms) and the save doubles as a sync.

Decide per case which mode fits; when in doubt for simple single-user forms and settings panels, apply the no-op check.

## Use What The Client Already Holds

Before adding a request, check what the page already has in memory: the members of the chat or workspace it rendered, the list on screen, the record open beside it, the current user. That data answers first, and the server is asked only for what it cannot answer. Agents keep missing this because they build each feature as if it started from nothing.

- Mentions, assignee and member pickers, autocomplete: typing `@` lists and fuzzy-matches the users the page already loaded (the participants of this conversation, the workspace members) on the first keystroke, with no request and no spinner. Only when the loaded set cannot cover the query (a large directory loaded in pages) does a debounced server search fill in the rest, merged under the local matches, never replacing them.
- Counts, filters, sorts, totals and "is it empty" of a fully loaded set are computed from it, not fetched again.
- A record already in a list opens its detail view with the row's fields painted instantly while the full record loads.
- Prevalidation against loaded data (the duplicate name below, a slug, a member already added) is a UX and request-saving check. The server always validates again; when the set is only partly loaded, the client check covers the loaded part and the server decides the rest.

### Real-Time Uniqueness Against Loaded Data

When the user edits a value that must be unique within a set the client already holds in memory (the list of names, slugs, tags, emails it just rendered), validate uniqueness against that loaded data on every change instead of waiting for a server round-trip to report "already taken". The set is already loaded - reuse it (per Client-Side Caching): the user gets instant inline feedback as they type, and a redundant request (and its downstream DB query) is skipped. This is a default to apply without being asked, not a feature to wait for the user to request.

- Apply whenever duplicates are disallowed (unique names, slugs, one-per-parent constraints, "already in use", reserved values). Skip it when repeats are legitimate - never gate a value the model has no basis to treat as unique.
- Check on every change/blur and block submission while a conflict stands; surface the conflict inline, not only on submit.
- The cross-record rule itself - mirror the server's exact check (trim, case-fold, scope, reserved values), exclude the edited record's own value, and keep the server as the authority since client data can be stale - is owned by validation-policy. This client check is a UX and request-saving accelerator, never the sole validation layer.

## Every Field Declares Its Keyboard And Its Casing

A text input is not generic. What it holds decides the keyboard a phone opens, whether the first letter arrives capitalized, and whether autocorrect rewrites it. Left unset, the mobile defaults produce "juan perez" in a name field and a spell-checked handle in the next one.

- Person name (full name, first, last): `autocapitalize="words"`, the matching `autocomplete` token (`name`, `given-name`, `family-name`), `spellcheck="false"`, `autocorrect="off"`. Phone keyboards capitalize SENTENCES by default, which capitalizes only the first word of the name.
- Email: `type="email"`, `autocomplete="email"`, `inputmode="email"`, `autocapitalize="none"`, `spellcheck="false"`.
- Username, handle, slug, coupon, licence key: `autocapitalize="none"`, `autocorrect="off"`, `spellcheck="false"`.
- URL or profile link: `inputmode="url"`, `autocapitalize="none"`, `autocorrect="off"`.
- Phone: `type="tel"`, `inputmode="tel"`, `autocomplete="tel"`. Numeric code: `inputmode="numeric"`, `autocomplete="one-time-code"`.
- Free prose (bio, message, description): `autocapitalize="sentences"` with spellcheck left on.
- Set `enterkeyhint` where the key does something specific (`search`, `send`, `done`), and mark the search field `type="search"`.
- `type="search"` brings a clear cross that only WebKit draws. Kill it (`::-webkit-search-cancel-button { appearance: none; }`) in the shared stylesheet and render your own clear button if you want one: left in, Safari and Chrome users get two crosses side by side and everyone else gets one, which is a control that exists on some machines and not others.

Where this lives and when it runs:

- Put the whole matrix in the shared Input/TextField component, chosen by one prop (`kind="name" | "email" | "handle" | ...`), so a new form gets it by construction. A form that spells out attributes per field will forget them; that is how the defect ships.
- The attribute only shapes what the keyboard offers. Normalize the value as well - trim, collapse inner spaces, capitalize each word of a name, lowercase an email - using the shared normalizer from validation-policy, and let the server apply the same one.
- Normalize on BLUR and before save, never on every keystroke: rewriting the value under the caret moves the cursor and breaks IME composition mid-word. While the field has focus, show what the user typed; on blur, show what will be stored.
- Validate the normalized value, so a trailing space the user has not finished typing never renders as an error.
- Show the error inline as the user types, from the first blur onward, on EVERY field that has a rule, and keep Save blocked while any field is invalid. Validating the email and leaving the link, the phone and the handle next to it silent is the usual half-built form.
- An EMPTY field is incomplete, not invalid: clearing an input drops its error instead of turning it into "Email is not valid". Requiredness is shown structurally - a `*` on the label, a legend for the marker, and a submit that refuses to send until the required fields hold a value (`aria-disabled`, not the `disabled` attribute, so it keeps its place in the tab order and can announce what is missing; the type-to-confirm step of an irreversible destroy is the one exception and stays on native `disabled`, per the destructive-action tiers below) - and the format error appears only once there is a value to be wrong. The states, the transitions and the schema shape behind them are validation-policy's "Empty is not invalid".

## A Textarea Is Bounded At Both Ends

A textarea is the only input the user can resize, so it is the only one whose size can break a layout after the page has rendered. Give every textarea a floor and a ceiling; the `fe-textarea-size-bounds` guardrail blocks a new one that has neither.

- Floor: `rows` (or a `min-height`) so it never collapses to a line and a half. A bare `<textarea>` defaults to about two rows and can be dragged smaller than the text it holds.
- Ceiling: a `max-height`, so dragging the handle cannot push the rest of the page off the screen. Past the ceiling the textarea scrolls its own content; the page does not grow.
- Prefer `resize: vertical` over free resize: horizontal dragging escapes the column and breaks a form grid that everything else respects. `resize: none` is acceptable only when the size is genuinely fixed, and it removes an affordance the user expects, so do not reach for it first.
- An autosizing textarea (`field-sizing: content`, a `scrollHeight` assignment, an autosize package) MUST carry the ceiling: growing with content is exactly the case where a long paste otherwise pushes the submit button out of reach.
- Put the bounds on the shared Textarea component or one base rule, not on each usage. A per-usage fix is one component away from being forgotten, and the rule is cleared by any bound in the file precisely so the base fix is the one that scales.
- The exceptions, and they are real: a surface that owns its viewport (a full-page editor, a code or log pane sized to its container) and any case the design deliberately calls otherwise. Mark that line `enigma:allow-unbounded-textarea` so the intent is recorded rather than re-litigated.

## Destructive & Irreversible Actions (Confirm Before Doing)

Guard every destructive action behind friction proportional to how bad an accidental trigger would be. Never wire a permanent destroy straight to a button's `onClick` with no confirmation - a one-click "delete forever" is a footgun.

- Reversible / low-stakes destroy (remove a row, delete a draft, clear a field): prefer acting immediately with an Undo affordance over a confirmation prompt - soft-delete and show a "Deleted - Undo" toast (optimistic, with rollback per Optimistic UI). The common case gets zero friction and a mistake is one click to recover. Reach for undo before a confirm whenever the delete can actually be reversed.
- Standard destructive action (delete an item, remove a member, revoke a key): show a confirmation dialog that NAMES the exact thing being deleted ("Delete project 'Acme'?"), states the consequence, and uses a destructive-styled confirm button. It must be a real dialog/modal component, never the native `confirm()` (see the No-Op / native-dialog rules and the `fe-no-native-dialog` guardrail); default focus to Cancel and let Escape dismiss. Raised from inside another dialog, it replaces that dialog instead of stacking on it (One modal at a time, under Overlays).
- Critical / irreversible action (delete a repository, organization, account, or workspace; drop a database; transfer ownership; wipe production data): require a type-to-confirm step. The user must type the exact resource identifier (the repo/org name, or an explicit phrase like "delete my account") into an input, and the confirm button stays blocked until the typed value matches EXACTLY (trimmed, case-sensitive comparison against the real name). This tier is the one place in this policy that blocks with the native `disabled` attribute instead of `aria-disabled`, and it keeps the handler guard as well - both, not either. The a11y cost that motivates `aria-disabled` elsewhere is not paid here: the reason the button is blocked is already carried by the confirm input's own label and helper text ("Type `acme-prod` to confirm"), not by a `title` on the button, so nothing becomes unreachable by taking it out of the tab order. Against an unrecoverable destroy, a browser-level block that holds whatever the JS state is worth more than a handler guard that a race, a re-render, or a mis-wired condition can defeat. This is the GitHub / Vercel / Stripe "danger zone" pattern: it forces the user to read what they are about to destroy and makes an accidental click impossible.

Scale the friction to the blast radius: do NOT make a trivial single-item delete demand typing a name (that is needless friction, anti-overengineering-policy), and NEVER leave an account-, repo-, or data-destroying action behind a single unconfirmed click. A named confirmation dialog is the floor; type-to-confirm is the ceiling for the truly unrecoverable. When in doubt about which tier applies, ask how recoverable the action is: recoverable -> undo, destructive-but-scoped -> confirm dialog, irreversible/high-blast-radius -> type-to-confirm.
