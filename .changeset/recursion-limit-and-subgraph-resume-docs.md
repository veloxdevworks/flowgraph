---
"@flowgraph/spec": patch
---

Docs only, no runtime change: `runtime.recursionLimit` defaults to 1,000 (set in `buildInvokeConfig`), not 25, and resume starts a new counter. The subgraph resume guarantee is now documented and covered by a side-effect counter test.
