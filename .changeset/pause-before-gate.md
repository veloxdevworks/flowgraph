---
"@flowgraph/core": patch
---

Continuing a paused run no longer answers an approval gate in the node it resumes. LangGraph hands resume values to a node's interrupts by position, so the `true` sent to clear the pause reached the gate as its answer and the gate passed unasked. Continue (and resume on a paused thread) now sends a value only the pause consumes, and the gate waits for a real decision.
