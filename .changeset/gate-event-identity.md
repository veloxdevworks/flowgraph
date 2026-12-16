---
"@flowgraph/core": patch
---

Gate events name their gate. `interrupt.raised` carries `scope.nodeId` when the stop is at one node (it was only in `payload.data.__nodeId`). `interrupt.resumed` carries `interruptId`, `nodeId`, `decision` and `feedback` for the gate the answer resolved, with `scope.nodeId`, and an `answers` list of those fields when one answer resolved several gates. Feedback on the event is cut at 2048 characters; the gate history keeps all of it.
