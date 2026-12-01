---
name: visual-polish
description: Check that every screen holds up visually at real sizes and with real data - overflow, clipping, spacing, hierarchy, responsive layouts, focus and contrast - and that nothing reads as a generated template. Use for a visual or design pass, after building UI, or when a screen "looks off".
---

# Visual polish

Look at screenshots, not code. Take them at a phone width, a laptop and a very wide screen.

## Holds at real sizes

- Long and translated text, the longest real name, a huge number, an unbroken URL: nothing
  overflows, overlaps or gets clipped. Truncated text shows the full value on hover or focus.
- No sideways scroll of the page. Menus, selects and tooltips are never cut by a container.
- The sidebar and header stay put while the content scrolls.

## Hierarchy

- One primary action per screen; the rest are secondary or icons.
- One surface level: no card inside a card.
- Spacing from one scale; aligned edges; headings that read in order.

## Accessible

- Visible focus on every control, logical tab order, dialogs that trap focus and close on Escape.
- Contrast on text, placeholders and the focus ring; state never carried by color alone.
- Icon-only buttons have a label that names the action and its object.

## Not a template

Grade A to F: A is clearly designed for this product; F is the template (gradient hero, three
icon cards, gradient text, generic copy, "powered by X"). Each tell is a finding with its
screenshot. A deliberate direction the repo records is not a tell.

## Report

| Screen | Viewport | Problem | Screenshot | Fix |
