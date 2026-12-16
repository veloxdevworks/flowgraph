---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/node-check": minor
"@flowgraph/node-demo": minor
"@flowgraph/node-worktree": minor
---

`subgraph` accepts `inheritWorktrees: true` so a child can use (as a `cwd` for `check`, as a `demo` file source) the worktrees its parent thread created, without being able to remove them; the default is unchanged (a child sees none). Adds the reserved `__inheritedWorktrees` channel, `usableWorktreePaths()` and `NodeRunContext.artifactRoot`. A `check` report is now written under the run's workspace, not a subgraph's own workspace, so the parent can resolve the artifact path. The `worktree` node refuses to remove an inherited worktree.
