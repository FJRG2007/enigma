---
name: instant-feel
description: Make an app feel instant - first paint, navigation between screens, revisits and every click - measured from real traces and frame screenshots, with the cause of each wait in the code. Use when an app "is not slow but never feels instant", when a skeleton or a blank flashes between screens, or before shipping a dashboard.
---

# Instant feel

The target is the app where the user practically never sees a skeleton: the next screen is on
screen in the frame after the click, and a screen already seen comes back with its data at once.
Four waits sit between a click and that frame - the code, the server, the data, the render - and
each one is removed, not hidden.

## Measure

Run the production build when possible. With a performance trace and frame screenshots running:

1. **First load**, cold (storage cleared) and warm. The shell (nav, title, filters, table chrome)
   must be in the first frame; only the values that wait are placeholders.
2. **Every nav entry**, cold, then again warm. Read click -> first frame of the new screen.
   Any frame where the content area is blank (old screen gone, new one not drawn) is a finding.
3. **Hover before click.** In the network panel, does the screen's code and first query start on
   hover/focus of the link, before the click?
4. **Revisit and reload.** Coming back to a screen, or reloading it, shows the last data at once.
   A skeleton on a warm revisit is a finding.
5. **Every click.** Something visible changes within 100 ms (pressed state, optimistic change).

Targets: next screen's frame within ~100 ms of the click on a warm app, no blank content frame
ever, no skeleton on a revisit, LCP 2.5 s and INP 200 ms on a cold load.

6. **At scale.** Point the app at the largest account available, or seed one (tens of thousands
   of rows in every list a user can grow), and repeat 1-5 against an empty account. Then, on a
   throttled mobile profile (4x CPU), scroll each such list for a minute and take a heap snapshot
   before and after: DOM nodes in the list must stay flat (only the rows in view rendered) and the
   heap must plateau, not climb with every page. Open every picker over that data and type: it
   must have a search field, the results must come from the server a page at a time, and the
   chosen value must still show its label. Go into a record and back: same row, same filters, no
   refetch from page one. "Select all" and export on the big account must run as a job, not hang.

Targets: next screen's frame within ~100 ms of the click on a warm app, no blank content frame
ever, no skeleton on a revisit, the same timings and frame rate on the largest account as on an
empty one, LCP 2.5 s and INP 200 ms on a cold load.

## Usual causes and their fix

- **A lazy screen with an empty fallback** (`<Suspense fallback={null}>`, `dynamic(..., { loading:
  () => null })`, a hand-rolled `import().then(setModule)` + `if (!Module) return null`). The
  fallback draws the screen's frame instead.
- **One bundle for a whole area** instead of a chunk per screen. Split by route.
- **No prefetch.** Use the router's own (Next `<Link>` prefetch / `router.prefetch`, TanStack
  Router `preload="intent"`, React Router `prefetch="intent"`) plus `queryClient.prefetchQuery`
  for the screen's first query, both on hover/focus.
- **Chunk, then fetch.** The data request starts only after the code loaded and mounted. Start it
  with the navigation (route loader, prefetch).
- **The server in the way of every click.** A layout forced dynamic (`force-dynamic`,
  `revalidate = 0`), session and permission checks awaited one after another, a database lookup
  per check. Checks in parallel (`Promise.all`), deduplicated per request (`React.cache`), from
  a signed session cookie; the screen fetches its own data from the client.
- **The layout remounts** on navigation, so every effect and cache restarts. Keep sidebar,
  header and providers in a persistent layout.
- **The cache dies.** No persisted client cache (TanStack Query persister, SWR provider), so a
  reload or revisit skeletons again. Never persist money, auth or security reads.
- **The skeleton flashes.** A placeholder that shows for 50 ms reads as flicker. Keep the old
  screen with a transition (`useTransition`) and show the fallback only past ~150-200 ms.
- **The list grows with the session.** Every fetched page stays rendered and in memory, so an
  hour of scrolling is thousands of nodes and a dead tab on a phone. Virtualize from the first
  render and keep a window of pages (`virtual-list` primitive, or TanStack Query `maxPages` with
  previous/next page params), refetching dropped pages by cursor on the way back.
- **A picker with no search**, or one that loads every option and filters in the client. Use the
  `select` primitive's remote mode (`load`): server search, paged, stale requests cancelled.
- **Assets re-downloaded.** Hashed filenames with `Cache-Control: public, max-age=31536000,
  immutable`.

## Report

| Where (route / action) | Measured | Target | Cause (`file:line`) | Fix | Measured after |
