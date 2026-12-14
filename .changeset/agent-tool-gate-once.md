---
"@flowgraph/provider-claude": patch
"@flowgraph/provider-cursor": patch
---

Flowgraph tools on `provider: claude` and `provider: cursor` pass the permission gate once per call: `agent:beforeToolCall` and `agent:afterToolCall` hooks and the `agent.tool.call` / `agent.tool.result` events no longer run twice. An approval request (`with.permission: ask`, or a hook that interrupts) raised during a tool call now suspends the node instead of reaching the model as a tool error or a denied tool.
