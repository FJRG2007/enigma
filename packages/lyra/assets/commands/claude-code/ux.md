---
description: Full Lyra pass over the app in a real browser - instant feel, navigation, states and visual polish - with evidence for every finding. Usage: /ux [area]
---

# /ux

Run a complete UX pass over the app, or over the area named in the arguments.

1. Find how to run the app (README, package scripts) and start it. Ask only if it truly cannot be
   started.
2. List the screens and the two or three tasks done most.
3. Run `instant-feel` on first load and on navigation between every screen (delegate to
   `speed-tracer`).
4. Run `navigation-ia` on the app's nav and menus.
5. Run `ux-states` and `visual-polish` over the daily screens, delegating independent screens to
   `screen-walker` in parallel.
6. Merge everything into one report, most severe first, with what held and what stays unverified.

Fix only when the user asks; report first.
