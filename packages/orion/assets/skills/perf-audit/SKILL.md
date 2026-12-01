---
name: perf-audit
description: Measure and fix load and runtime speed where users feel it - Core Web Vitals from a real trace, request waterfalls, oversized bundles and payloads, N+1 queries, render-blocking work, slow interactions. Use when a page or flow feels slow, before shipping a heavy view, or for any performance or optimisation pass.
---

# Performance audit

Speed findings are numbers from this session, never impressions.

## Measure first

1. Run the app as it ships (production build when possible) and open the page in the browser.
2. Record a performance trace of the page load and of the heaviest interaction. Read LCP, INP,
   CLS and total blocking time from it, and run Lighthouse on the page.
3. List the network requests: count, sizes, which ones block render, which wait on another
   (waterfalls), which repeat.
4. On the server side, time the endpoints behind the slow parts and look at the queries they
   run (count per request, and the plan of the slowest).

5. Time navigation, not only the first load. With a trace running, click through every nav
   entry cold, then again warm, and read click -> first frame of the new screen from the
   frame screenshots. Hover a link first and watch whether its code and data start loading
   before the click.

Thresholds to judge against: LCP 2.5 s, INP 200 ms, CLS 0.1 (web.dev "good"); an API call a
user waits on should answer well under a second. A navigation shows the new screen's frame in
the next frame after the click, never a blank content area, and a warm revisit shows no
skeleton at all.

## Usual causes

- Data fetched one request at a time when one call would do (waterfall), or the same data
  fetched again on every render.
- N+1 queries: a query per row of a list. One query with a join or an `IN (...)` instead.
- Whole tables or whole objects sent when the view shows three fields.
- The page blocked on data instead of rendering its shell first.
- Large libraries shipped for one function; images not sized or compressed; no caching headers.
- Expensive work on every keystroke or render instead of memoized or debounced.
- A blank gap between screens: a lazy boundary whose fallback is `null` (a `Suspense`, a
  `dynamic()` loader, a hand-rolled `import()` mount) while the screen's code downloads, or one
  bundle for a whole area instead of a chunk per screen. Fix: a fallback that draws the
  screen's frame, route-level splitting, code and data prefetched together on hover.
- Every navigation waits on the server: a layout forced dynamic, session and permission checks
  awaited one after another, data fetched only after the chunk mounts. Checks in parallel,
  client navigation inside a persistent layout, data started with the navigation.
- The client cache lost on reload or on revisit, so a screen already seen skeletons again.

## Report

| Metric or symptom | Measured | Target | Cause (`file:line`) | Fix | Measured after |

A fix is reported with the number after it, measured the same way.
