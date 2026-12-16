---
"@flowgraph/core": minor
"@flowgraph/node-worktree": minor
---

A `subgraph` now removes the worktrees its child created itself when each invocation ends (success, failure, cancel or abort; not on a HITL pause), by the same `runtime.worktrees.cleanupOnEnd` rule a top-level run uses. A child that declares `runtime.worktrees` decides for itself (`cleanupOnEnd: false` keeps its worktrees); otherwise the enclosing graph's setting applies. Worktrees inherited with `inheritWorktrees: true` are never removed. Previously these worktrees were never cleaned up. Adds the `onSubgraphEnd` run-lifecycle hook, `RunConfig.worktreeCleanup` and `recordOwnWorktree()` for node authors.
