---
"@flowgraph/core": patch
---

Node error handling now follows one path for plain nodes and map items:

- When a `node:error` hook asks for a `retry` and the retry fails too, the error goes to the node's `on.error` policy instead of failing the run. `on.error: route:<node>` reaches the recovery node (with the retry's error as `{{ lastError }}`), and `continue` swallows it. Hooks are not asked a second time.
- A `node:error` hook `retry` now re-runs a failed map item, as it does for a plain node. Before, map items ignored it.
- When several map items fail and route to different nodes, the route of the lowest item index wins, whatever order the items finish in.

**What to change:** nothing.
