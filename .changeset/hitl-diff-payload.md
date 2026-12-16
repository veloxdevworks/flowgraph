---
"@flowgraph/core": patch
---

A `hitl` review gate no longer puts a serialized `undefined` in its `diff` payload. `diff.base` is left out when no base is known, and a review without a `diff:` block carries no `diff` at all unless the workspace actually has changes to show.
