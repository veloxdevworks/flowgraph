---
"@flowgraph/core": patch
---

Every run issue now reaches all three sinks: the `run.issue` event, the `__issues` state channel and `.flowgraph/runs/<thread>/issues.jsonl`. Before, an issue raised in a `subgraph` was logged and emitted but never reached the parent's `__issues` (the child's engine channels are stripped), and the log was written under the raising node's own `workspace:` (or an embedded graph's workspace), away from the file the run result and `thread inspect` read. The log now always lives in the run's workspace, and a subgraph's issues join the parent's `__issues`. The wait-timeout admission issue is logged too.

`run.end` carries `issues: { total, bySeverity, byCode }`, counted over the thread's issue log so a resumed run counts the earlier segments.

A node that raises an issue and then fails still does not add it to `__issues`: its state write is not committed. The event and the log have it.
