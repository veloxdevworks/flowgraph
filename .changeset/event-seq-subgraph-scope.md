---
"@flowgraph/core": patch
---

Events from inside a `subgraph` node (and a background child run) no longer leave gaps in `seq`. The child's bus numbered each event and the parent's bus numbered the forwarded copy, so every forwarded event used two numbers and only one reached `--json`. A forwarded event now keeps its original `seq`. Events from inside a subgraph carry `scope.parentNodeId` (the hosting subgraph node) and `scope.subgraph` (the chain of subgraph node ids, outermost first, joined with `/`). `log` events written by a node (for example the shell node's `shell exec`) now carry that node's `scope.nodeId` and `nodeType`.

Sequence numbers still come from one counter per process, so events of runs that overlap in one process interleave.
