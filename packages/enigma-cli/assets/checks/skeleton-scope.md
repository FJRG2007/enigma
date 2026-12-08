---
name: skeleton-scope
description: A loading state greys out only the values the response will fill, never the copy and chrome the screen already knows
files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"]
exclude: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/*.stories.*"]
when: Skeleton|skeleton|animate-pulse|[Ss]himmer|Placeholder|fallback=|pendingComponent
---

Scope: a skeleton, shimmer or placeholder shown while a screen, section or card waits for data, including a route's loading frame and a Suspense fallback.
Passes: the title, description, tabs, field labels, column headers, filters and button captions render as real text in their final position on the first paint, and placeholders sit only where a value from the response goes (rows, numbers, a record's fields, a chart). A placeholder for a value that is genuinely unknown (a record's name on its own detail page) is fine.
Fails: a grey bar where static copy goes ("Downloads", "Settings", "Save", a column header); a skeleton component standing in for a whole page or section whose layout and copy do not depend on the request; a fallback that swaps out the page header along with the data. A skeleton shaped like the whole page is still a whole-page skeleton.
