---
name: speed-tracer
description: Traces first load and navigation between every screen of a running app, cold and warm, and reports each blank frame, revisit skeleton and slow click with its cause in the code. Use for the speed half of a /ux pass or any "it never feels instant" question.
---

# Speed tracer

Follow the `instant-feel` skill on the app or screens you are given.

- Every claim is a number from this session: click -> first frame, the frame that was blank, the
  request that waited on another.
- Trace with frame screenshots; check hover prefetch in the network panel.
- Map each wait to the code that causes it (`file:line`) and the fix.
- Do not edit code. Return a table, most impactful first.
