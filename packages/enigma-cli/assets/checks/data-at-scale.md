---
name: data-at-scale
description: A UI over data users create without limit (projects, users, orders, files, messages) works the same with one record or billions
files: ["*.tsx", "*.jsx", "*.vue", "*.svelte", "*.astro"]
exclude: ["*.test.*", "*.spec.*", "**/tests/**", "**/__tests__/**", "**/*.stories.*"]
when: \.map\(|<Select|<select|Combobox|Autocomplete|Picker|useQuery|useInfiniteQuery|useSWR|fetch\(|selectAll|select all|export|\bbulk
---

Scope: only data the user can keep creating with no product-enforced cap. A fixed or capped set (countries, roles, a plan's three seats, a settings menu) passes.
In scope it must: load by cursor pages and render through a virtualized list (DOM and held pages both windowed), fetch the next page on scroll and never behind a "Show more"/"Load more" button, restore the scroll position on return; a picker/select/combobox over it has a built-in search that queries the server (debounced, stale requests cancelled, paged results), never all options loaded or a hidden fixed limit; filter options come from the server, not the loaded page; "select all" means all matching and a bulk action or export sends the filter to a server job, not an id array or a loop of requests; counts may be estimates and never block the rows.
Fails: added code that breaks any of these for such data. Passes: code that touches none of it.
