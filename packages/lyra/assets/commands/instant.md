---
description: Measure how instant the app feels - first paint, every navigation cold and warm, revisits, clicks - and find the cause of each wait. Usage: /instant [screen or area]
---

# /instant

Run the `instant-feel` skill on the screens in the arguments (default: every screen in the nav).

1. Trace the cold and warm first load, then click through every nav entry cold and warm with
   frame screenshots running.
2. Report click -> first frame per screen, every blank content frame, every skeleton on a
   revisit, and whether code and data start loading on hover.
3. For each wait, name the cause in the code and the fix. If you apply a fix, measure again the
   same way and report both numbers.
