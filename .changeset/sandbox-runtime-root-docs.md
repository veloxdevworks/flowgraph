---
"@flowgraph/core": patch
---

Document, with a test, that a sandbox profile's relative roots follow the node's templated `workspace`, so `workspace: "{{ state.worktree.path }}"` with `read: [.]` / `write: [.]` confines a node to a run-time path. No behaviour change.
