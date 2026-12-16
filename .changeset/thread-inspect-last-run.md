---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

`flowgraph thread inspect` now prints `lastRun: { status: "failed", error }` for a thread whose newest checkpoint carries an unrecovered node error (`inspectThreadLastRun()` in core), instead of leaving a failed run indistinguishable from a paused one.
