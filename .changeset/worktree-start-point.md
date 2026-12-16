---
"@flowgraph/node-worktree": minor
---

`worktree` `action: add` accepts an optional `startPoint` (branch, tag or sha; templates allowed) to branch from instead of the repo's HEAD. It is resolved with `git rev-parse --verify <ref>^{commit}`, unsafe values (leading `-`, white space, `..`, `@{`) are refused, and the worktree is created from the resolved sha.
