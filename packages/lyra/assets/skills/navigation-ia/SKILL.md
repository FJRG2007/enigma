---
name: navigation-ia
description: Make every destination findable at a glance - sidebar and menu structure, grouping, order, icons, active state, breadcrumbs, command palette - measured by how long a user hunts for each daily screen. Use when a sidebar has grown into a long flat list, when users "can not find anything", or when adding screens to an app's navigation.
---

# Navigation and information architecture

A sidebar gets one more entry per feature and nobody reorganizes it, so it ends as a flat column
of a dozen similar words that has to be read top to bottom every time. That is uncomfortable and
overwhelming, and it is the defect this skill exists for.

## Check

1. List every destination in the nav, in the order it appears, with the role that sees it.
2. For each daily task, find its screen as a first-time user would and note how long the eye
   hunts and how many entries it has to read.
3. Then check the structure against the rules below.

## Rules

- **Group past about seven entries.** Labelled sections of related destinations, grouped by what
  the user is doing at the time (for example: daily work, reports, setup). The label is a quiet
  muted or uppercase heading, not another bordered box.
- **Order by use, never alphabetically.** The daily destinations first, inside the first group.
  Account, billing and sign out sit apart at the bottom.
- **Every entry has an icon and its label.** One icon set, one size, aligned so labels line up.
  The glyph names what the destination IS.
- **The active entry is marked with more than color**: a filled background or a leading bar, plus
  `aria-current="page"`. The group holding it stays expanded.
- **Collapsible groups remember their state** per user.
- **The nav follows permissions.** An entry the role can not use is hidden or disabled with the
  reason, never offered and then answered with an error.
- **Past about a dozen destinations, add a command palette** (Ctrl/Cmd K) with a clickable search
  field showing the shortcut, searching screens and records.
- **Deep screens show where you are**: a breadcrumb or a page title that names the section.
- **On a phone** the sidebar is a full-screen sheet with the same groups.

## Report

| Destination or group | Problem | Evidence (screenshot, hunt time) | Fix (proposed structure) |

When you propose a regrouping, show the whole new nav as a list of groups with their entries, so
it can be judged at a glance.
