---
"@flowgraph/node-check": patch
---

The `check` node now removes its `.check-base` baseline directory when it is empty after the check, instead of leaving an empty directory behind (outside the workspace when `runtime.worktrees.root` points there). The docs now say so.
