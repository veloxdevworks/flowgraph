---
"@flowgraph/core": patch
---

Sandboxed Claude agents with an output `schema` can finish again: the Claude Agent SDK's `StructuredOutput` tool, which only carries the result back, is no longer refused as an unknown provider tool.
