# Lists, tables, search and dates

Part of frontend-policy. Sections, in order:

- Large Lists & Progressive Loading
- Search & Filtering
- Every Reference To An Entity Is A Way Into It
- Dates & Timestamps

## Large Lists & Progressive Loading

Never render an unbounded or large dataset in one shot (no fetch-everything then map over thousands of rows). Lists of products, feeds, search results, logs, etc. must load incrementally and keep the rendered DOM bounded.

**The invariant: a view over data the user can create without limit (users, projects, orders, messages, files, logs) costs the same with one record or fifty billion** - the same first paint, the same scroll smoothness, the same memory after an hour of scrolling, on a low-end phone as on a desktop. Every layer is built for that from the first version: a cursor endpoint over an indexed query (backend-policy, database-expert), a client that holds a window of the data, a DOM that holds a window of the rows, and controls that never assume the set fits on screen. "We only have 40 projects today" is not a bound; a cap the product enforces is.

### Choose a load strategy per case

- Infinite scroll (the default - feeds, large or unknown-size sets, exploratory browsing, and most data views): fetch one page at a time as the user nears the end, using keyset/cursor paging (per backend-policy / database-expert), not offset for deep lists.
  - It MUST be virtualized/windowed: render only the viewport plus a small overscan and recycle offscreen rows, so a long session (a user scrolling for an hour) does not accumulate thousands of nodes and lag. Drop far-offscreen items from the DOM and restore them on scroll-back, preserving scroll position (the TikTok model: only a handful of items live in the DOM at once).
  - When to virtualize, by measurement rather than taste: Lighthouse warns past ~800 DOM nodes in the page and errors past ~1,400, and a real row (avatar, two lines, a badge, an action menu) is 15-30 nodes - so 40-60 rendered rows already cost more than a whole lean page, and every extra node is style, layout and memory on each scroll frame, worst on a phone. Hence: a list the user can grow without limit is virtualized from the FIRST render, not once it "gets big" (the switch would land in production, untested, on the account that grew); a bounded list is virtualized once it can exceed ~50 rows or ~800 nodes; a short bounded list just renders.
  - The client's MEMORY is windowed too, not only the DOM. Holding every fetched page means an hour of scrolling keeps tens of thousands of records alive and the tab dies on a phone. Keep a window of pages around the viewport (TanStack Query's `maxPages` with both `getNextPageParam` and `getPreviousPageParam`; ~5-10 pages, at most ~1,000 rows held), drop the pages beyond it, keep each dropped page's cursor and measured height so the scrollbar and the scroll position do not jump, and refetch a page by its cursor when the user scrolls back to it.
  - Use the catalogue's `virtual-list` primitive (`enigma add virtual-list`) instead of writing the windowing, the page window and the scroll anchoring by hand; it is where the measured bugs (rows that jump when a height is measured, a scrollbar that shrinks when pages are dropped, a restored position that lands on the wrong row) are already fixed.
- Going back restores the view: returning from a record to the list lands on the same row with the same filters, the cached pages painting instantly (Client-Side Caching), never at the top refetching from page one. Keep the anchor (the first visible row's key and offset) in history state or the cache, not only a pixel `scrollTop` that a re-measured row invalidates.
- Pagination (when users need to jump to or deep-link a specific page, the set is bounded, totals/position matter, or results must be SEO-indexable): classic page controls backed by efficient server paging.
- **Infinite scroll is the preferred default; pagination is the deliberate exception.** Continuous scrolling is what most lists want and what most users now expect, so reach for it first and switch to pages only when one of the reasons above genuinely applies, when the design has nowhere to scroll (a fixed-height panel, a print or export layout, a table meant to be read position by position), or when the user asks for pages. The design and the user's request outrank the default; what does not is skipping the choice and rendering the whole set.
- **More content never waits behind a click.** No "Show more" / "Load more" / "See older" button as the way to the next rows: the next page loads by itself as the end comes near, in every surface that holds a list (a page, a panel, a card, a menu, a dialog - each scrolls its own container). A button is only the retry after a page fails, or a fallback beside the automatic trigger. Long text in a card scrolls in place or links to its full page. The guardrail `fe-load-more-button` blocks the button; mark a page the user must stop on (a footer they have to reach) with `enigma:allow-load-more - <reason>`.
- Do not infinite-scroll a 30-row admin table or paginate a social feed. A short, bounded list needs neither - just render it (anti-overengineering-policy).
- A guardrail enforces the part of this that a file can prove: a collection bound from a query or a fetch and then mapped whole, with nothing in the file bounding its size, is blocked (`fe-unbounded-remote-list`). When the collection genuinely is bounded by construction, say so on the line - `enigma:allow-unbounded-list - at most three payment methods per account` - rather than adding paging you do not need. The rule only sees a fetch and a render in the SAME file; a list arriving through a custom hook or a prop is invisible to it and stays your call.

### Controls over unbounded data (pickers, bulk actions, totals, export)

The rows are not the only part that has to scale. Every control that touches the set must work when the set is far bigger than anything loaded:

- **A picker over unbounded data has a search field built in, and the search runs on the server.** A project, user, customer, repository or channel selector with no search is unusable at a few hundred entries and broken at a few thousand: the user scrolls a menu to find a name they could have typed. Use the `select` primitive's remote mode (`load(query, cursor, signal)`): the field is always shown, typing is debounced (~200 ms) and cancels the stale request, results arrive a page at a time as the panel scrolls, recent queries answer from cache, the chosen value keeps its label even when it is not in the current page, and past the panel's bound it says "keep typing to narrow down" instead of loading forever. Recently used and pinned entries can open the panel before any query. Never load every option to filter them in the client, and never let a hardcoded `limit: 100` silently hide the 101st project. A guardrail blocks the shape a file can prove (`fe-picker-without-server-search`: a server collection handed whole to a picker, or mapped into native `<option>`s); mark a set the product caps with `enigma:allow-unbounded-picker - <what caps it>`.
- **Filter options come from the server**, as facets with counts over the whole filtered set, never derived from the page that happens to be loaded (they are wrong past page one). A facet with many values is itself a searchable picker, per the rule above.
- **"Select all" means "all N that match"**, not "the rows rendered". Selecting the visible page offers "Select all 12,408 matching" as an explicit second step; the selection is then the FILTER plus the excluded ids, never an array of every id held in the client. A bulk action on it is sent as that filter and runs as a server job with progress, cancel and a result summary (backend-policy), with the UI staying usable meanwhile - never N requests from the browser, never a loop that dies when the tab closes.
- **Totals that are cheap to be right about.** Show an exact count only when it is cheap or genuinely part of the product; otherwise an abbreviated or lower-bound figure ("1.2M", "10,000+") from an estimate or a maintained counter (database-expert), and never block the rows on computing it. Formatting follows the locale.
- **Export and heavy operations scale with the set.** Export the filtered set; when it is bigger than the client holds, the server streams it or builds it as a background job and the user is notified with a download link when it is ready - never a request that times out, and never the whole set pulled into the browser to build a file. Bulk delete and bulk edit follow the same path, with the destructive-action confirmation naming the real count.
- **Nothing in the layout assumes a small set**: a tab bar, a sidebar section or a chip row listing user-created entities overflows into "more" or a searchable menu instead of growing without end (see Navigation Is Structured), and a count badge caps at "99+".

### Skeletons while loading

- Show skeleton placeholders that mirror the final layout while data loads, not bare spinners for content areas, and reserve the space so content does not shift in (avoid layout shift / CLS).
- Empty and error states are still handled explicitly for every async view (see Accessibility & Resilience).
- To avoid hand-drawing and re-maintaining skeleton markup, you can generate skeletons automatically from the real rendered UI with `boneyard-js` (supports React, Preact, React Native, Svelte, Vue, Angular). Wrap only the data-dependent region in its `<Skeleton name="..." loading={...}>` component - never a whole page or route, which captures the static title and labels as bones too - run `npx boneyard-js build` once to capture the live DOM into responsive JSON "bones" (committed under `src/bones/`), and import the generated registry at the app entry. It produces pixel-perfect, zero-CLS placeholders with a small runtime (~7.5KB for React) and stays in sync with the layout via re-builds - preferable to bespoke skeleton components when a view's markup changes often. A hand-built skeleton is still fine for a one-off or tiny placeholder (anti-overengineering-policy); reach for the generator when there are many regions or the layout churns.

### Progressive / parallel rendering

- Never block the whole view on one slow aggregate request. Fetch independent sections in parallel and render each the moment its own data arrives (per-section skeletons; streaming/Suspense where the framework supports it), so the page becomes useful incrementally instead of waiting on the slowest query. Splitting the server work is owned by backend-policy.
- A view costs the same with one record or a million. The chart and the totals read a rollup (database-expert), never the raw rows; the list is one bounded page from an indexed, windowed query; the filter options (codes, features, statuses) come from the server, never from the page that happens to be loaded; and jumping to page N is one request, not N.

### Short-TTL caching for fetched pages

- Cache fetched lists/pages briefly so quick navigations, the back button, and tab switches do not refetch. Tune the TTL to how fast the data changes - on the order of ~30s for typical lists, longer for stable catalogs, near-zero for fast-moving or correctness-critical data. Use the Client-Side Caching rules above (explicit TTL, stale-while-revalidate, invalidate on mutation, never serve stale money/security/correctness reads).

## Search & Filtering

For a user-facing search box or finder over a list, use fuse.js (fuzzy search) rather than a hand-rolled `.toLowerCase().includes()` filter. Fuzzy matching tolerates typos and partial or transposed input and ranks results by relevance - which is what users expect from a search field; a raw substring filter misses "usnig" for "using" and cannot rank. Apply it by default without being asked whenever the input is a free-text search.

- Configure it where the data is: `keys` naming every field the user would expect to search (a row's name AND its id, owner, tag), `threshold` around 0.3 as the starting point, and `ignoreLocation` on so a match late in a long string still counts.
- **A search must be able to say "No results".** fuse.js defaults `threshold` to 0.6, and with `ignoreLocation` on that matches nearly everything: measured over 30 settings items searched by title and description, "zebra" returned all 30. So the strict threshold is not optional, it is never raised to make results appear, `minMatchCharLength: 2` keeps one stray letter from matching, the title outweighs long description text (`keys: [{ name: "title", weight: 2 }, "description"]`), and with `includeScore` a result far worse than the best one is dropped. An empty result renders an empty state that names the query ("No results for \"zebra\""), never the full list.
- Verify a search with three queries before calling it done: an exact item (first result), a one-letter typo of it (still found), and a word that appears nowhere (nothing). The third is the one a happy-path check never runs.
- Run it over the data already in memory, re-matching per keystroke. Debouncing belongs to the request that fetches the data, not to the match itself - an in-memory search of a loaded page is instant, and delaying it only makes the field feel broken.
- The exception is a filter over values the user PICKS rather than types - an id, a status, a tag, a date range, a facet from a dropdown. There the exact value is the requirement and fuzzy matching would be wrong; a plain comparison is correct, and it is not the case this rule is about.
- Server-backed search is the other half: once the list outgrows what the client holds, the query goes to the server (which does its own matching) and fuse.js narrows only what came back. Reuse the loaded list first (per Client-Side Caching) before falling back to a server query, and say which one is running, so an empty result reads as "no matches" and not as a broken field.

### A Data View Ships Its Own Search, Filters And Export

A list, table, log or history view is not finished when the rows render. Anything the user comes back to - expenses, activity logs, HTTP requests, transactions, audit trails, sessions, runs - is something they will need to find one row in, narrow to a slice of, and take away. Build those affordances WITH the view, by default and without being asked; shipping a bare table of a few hundred rows leaves the user scrolling and reading.

**Read the affordances off the data.** Each column kind implies its own control, so pick them from what the view actually shows rather than adding a generic search box and stopping:

- Free text (message, path, description, merchant, user agent): one fuse.js box over the meaningful text columns, not one per column.
- Bounded set (status, level, method, category, account, tag): multi-select filters listing the values actually present with a count each, not a hardcoded enum.
- Numeric, currency or duration (amount, latency, size): a min/max range plus whatever presets the domain reads by.
- Timestamp: a date range with relative presets (today, 7 days, 30 days, this month) and a custom range. A view whose data accumulates is read through this filter first, so it is the one that must exist.
- Identifier (IP, request id, hash, user id): exact match, never fuzzy - half an IP address means nothing.

An HTTP log table therefore gets: search over path and user agent, filters for status code, method and host, a date range, a duration range, and an export. An expense list gets: search over merchant and description, filters for category and account, an amount range, a date range, and an export.

**The rest of the contract:**

- Filters compose - AND across kinds, OR within one kind - and stack with the search rather than replacing it.
- The active filter set is visible and individually removable: a row of chips with a "Clear all", never state that only exists inside a closed dropdown.
- Keep the search, filters, sort and page in the URL query string. That is what makes a filtered view shareable, bookmarkable, and able to survive a reload and the back button, so "look at yesterday's failing requests" is one link instead of a screenshot.
- Show what is displayed against the total ("128 of 4,391"), and give the filtered-to-nothing case its own empty state that names the active filters and offers to clear them - not the same empty state as "no data yet".
- Sort by the columns that have a natural order (time, amount, duration, status) with the sensible default already applied: newest first for a log, not insertion order.
- Filter and sort over the loaded rows with no request while the client holds the whole set; move both server-side once it outgrows that (per Large Lists above), keeping the same URL contract.
- The rows themselves load incrementally - infinite scroll by default, pagination where the design or the user calls for it (Large Lists above). A view like this accumulates, so it never renders the full set in one shot.
- Export what is currently filtered, not the whole table, and label it so. CSV covers the spreadsheet case; add JSON where rows are nested or machine-read. Name the file for the view and its range (`http-logs-2026-07-01_2026-07-31.csv`). Generate it client-side from the loaded rows, and hand it to the server only when the filtered set is bigger than the client holds.

**Scale it to the view.** A settings screen with six rows, or a list read once and abandoned, needs none of this (anti-overengineering-policy). The trigger is a view that grows unbounded or that the user returns to. When unsure, ask whether the data accumulates over time: if it does, it needs at least the date range and the export.

### Ctrl+K Opens A Command Palette Once There Is Enough To Hunt For

When an app has more destinations and records than fit comfortably in the nav - roughly a dozen sidebar entries, or any list the user scrolls to find a known item - the fastest path stops being pointing and becomes typing. Ship the palette then, by default and without being asked. Before that, a three-screen app does not need one (anti-overengineering-policy).

- **The shortcut is Cmd+K on macOS and Ctrl+K elsewhere**, bound once on the document and `preventDefault`ed (Ctrl+K focuses the browser's own search bar otherwise). The same handler answers `/` where the app has no text input focused, and Escape always closes.
- **It must also be clickable.** A shortcut nobody discovers is not an entry point: put the search field in the header or at the top of the sidebar showing the shortcut hint inside it ("Search  Ctrl K"), and open the palette when it is clicked. Detect the platform for the hint rather than printing both.
- **It opens centred over the page as a modal dialog**, near the top third so the results grow downwards without moving the input. It is a real dialog: `role="dialog"` with `aria-modal`, focus into the field, focus trapped while open, focus restored to the trigger on close, page scroll locked. Reuse the project's Modal - the palette is a variant of it, not a second dialog implementation (Component Reuse above).
- **Search the data the client already holds**, fuzzy-matched with fuse.js in TS/JS, re-run on every keystroke - the in-memory pass is cheap and debouncing it only adds lag. Debounce only the part that reaches the server (~200-300ms) and abort the in-flight request when the query changes.
- **Index everything the user thinks of as a thing**, not just pages: navigation destinations, records (projects, accounts, files), and actions ("Create project", "Sign out", "Toggle theme"). Group the results by kind with a heading per group, and show the destination path or a second line so two similarly named records are distinguishable.
- **Empty query is not an empty panel.** Show recent items and the handful of most likely destinations, so opening it is useful before anything is typed.
- **Full keyboard contract**: Up/Down move through results across group boundaries, Enter opens the highlighted one, Cmd/Ctrl+Enter opens it in a new tab where that makes sense, and the highlighted row is tracked with `aria-activedescendant` on a `role="listbox"`. The mouse hovering a row moves the highlight so the two never disagree.
- **A no-results state names the query** and offers the nearest useful action ("No match for 'billling' - search all records"), rather than rendering nothing.

## Every Reference To An Entity Is A Way Into It

A table, log, activity feed or detail panel is full of values that NAME something the app already knows about: the user who performed the action, the project it happened in, the run it belongs to, the file it touched, the account it was billed to. Rendered as inert text, each one is a dead end - the reader now knows a name and can do nothing with it, so they go hunting through the nav for that same record by hand. That is precisely the work the screen existed to save. Wire the affordance while building the view; waiting to be asked for it costs the user a round trip for something that was always obviously needed.

- **If the app has a page for it, the value is a link to that page.** An actor column showing a person's name opens that user; a project name opens the project; a run id opens the run; a file path opens the file.
- **If there is no page but there is more to know, reveal it in place**: a hover card or popover with the essentials (full name, avatar, role, last seen), a click-to-expand row for the underlying payload, a tooltip carrying the full value behind a truncated one. Not every reference deserves a route, but none deserves to be inert.
- **If there is genuinely nothing behind it, make it operable anyway**: a copy button on an id, hash, IP or path, and a click that filters the view to that value ("everything this user did"), which is where this meets the filters above.
- **Translate machine values.** A code like `enrollment.cancel` or `runner.pool.delete` gets a human label, and a raw JSON payload is rendered as fields or collapsed behind a toggle - never dumped as a blob into a cell where it wrecks the row height and tells the reader nothing.
- **A timestamp is both forms**: relative for reading ("2 hours ago") with the exact localized value available on hover, per Dates & Timestamps above.

The check to run while building, not afterwards: go column by column and ask what the reader wants to do NEXT with that value. If the answer is "find out more about that thing" or "see the others like it", the cell needs an affordance now.

## Dates & Timestamps

Render dates and timestamps as localized, auto-updating values. Do not hand-roll formatting (`new Date().toLocaleString`, ad-hoc "X ago" math) scattered across components, and do not pull in a heavy date library just to display a time.

- On the web, use the `<relative-time>` element (`@github/relative-time-element`, MIT, dependency-light): `<relative-time datetime="<ISO-8601>">fallback text</relative-time>`. It renders relative phrasing that updates itself ("3 minutes ago" -> "4 minutes ago"), localizes to the user's timezone and locale via `Intl`, is accessible, and works server-rendered with a graceful no-JS fallback (the slotted text is what the server caches). Switch relative vs. absolute with `format`, `tense`, `precision`, and `threshold`, and style it through `::part(root)`.
- Keep the raw ISO-8601 / UTC value in data and state; localize only at the render boundary. Never store or compare pre-formatted date strings.
- Where a custom element is not available (React Native, non-web surfaces), centralize formatting in one shared helper built on the platform `Intl` APIs rather than repeating format calls, and keep the same "store UTC, localize at render" rule.
