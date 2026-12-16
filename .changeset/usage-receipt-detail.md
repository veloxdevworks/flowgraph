---
"@flowgraph/core": minor
"@flowgraph/provider-claude": minor
---

Usage receipts now keep the detail needed to reconcile tokens with cost. Each finished paid call is stored in the usage record (`completed`, shown by `flowgraph usage inspect`) with its node id, start and finish time, and the provider's `cacheReadInputTokens`, `cacheCreationInputTokens`, `model`, `durationMs` and `numTurns`. The Claude provider fills these from the SDK result; `TokenUsage` gains the same optional fields. Records written by older builds still load.
