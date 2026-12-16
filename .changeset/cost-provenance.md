---
"@flowgraph/core": patch
"@flowgraph/provider-claude": patch
---

A usage receipt says where its cost came from. `TokenUsage` (and so `agent.usage` events and the receipts) has optional `costSource` and `sdkVersion`. The Claude provider sets `costSource: "sdk-estimate"` on a reported `costUSD`, because `total_cost_usd` is the Agent SDK's own estimate and not a bill, and sets `sdkVersion` to the installed `@anthropic-ai/claude-agent-sdk` version when it can read it. Costs filled in from `runtime.budget.prices` carry neither field.
