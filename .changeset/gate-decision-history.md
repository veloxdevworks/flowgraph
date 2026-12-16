---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

Gate answers now have provenance and history. `flowgraph resume --actor <name>` (and `ResumeOptions.actor` / `RunOptions.actor`) records who answered, and each `hitl` answer is appended with its time to an append-only `__gateHistory` channel (node, interrupt id, decision, feedback, actor, `resumedAt`, round) so a `revise` followed by an `approve` no longer loses the first. `flowgraph thread inspect` prints it as `gateHistory`, `inspectGateHistory()` reads it programmatically, and `interrupt.resumed` events carry `resumedAt` and `actor`.
