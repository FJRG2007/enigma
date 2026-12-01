---
name: ux-states
description: Check what every screen says and offers in each state - empty, loading, error, partial failure, success - and every value a user will want to act on, so nothing is a dead end. Counts the steps of the daily tasks and removes the ones the app could do itself. Use for a UX pass over a feature or a whole app.
---

# UX states and dead ends

## Every async region owes these states

- **Loading**: the region's own placeholder, shaped like its content; the rest of the screen is
  already real. Never a full-page spinner or a blank page.
- **Empty**, both kinds: "nothing yet" (why, and the action that fills it) and "nothing matches
  your filters" (and how to clear them).
- **Error**: per region, saying what to do about it, never a stack trace, an internal code or a
  bare "something went wrong". One failing widget does not blank the others.
- **Success**: a visible result for every action; a failed action says it failed and rolls back.

## Dead ends

Go value by value and ask what the user wants to do NEXT:

- A name or id the app knows about (a user, order, record) leads somewhere: a link, a hover card,
  or at least copy and "filter to this".
- A machine value (enum, code, JSON) has a human label.
- A list that accumulates can be searched, filtered, sorted and exported, and keeps those in the
  URL.
- A screen you can enter you can also leave; Back returns where you were, with your filters.

## The daily task, counted

Pick the two or three tasks done most and count clicks, waits and re-typing of things the app
already knows. Propose what removes a step: a sensible default, a remembered filter, a shortcut,
a bulk action. Report the count before and after.

## Report

| Screen / region | State or value | What the user sees | What they should see | Fix |
