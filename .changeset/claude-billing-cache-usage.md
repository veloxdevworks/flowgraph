---
"@flowgraph/core": minor
"@flowgraph/provider-claude": minor
---

Usage says what paid for a call and counts the prompt cache. A Claude call that receives `rate_limit_event` ran on a claude.ai subscription (quota, not a bill), even when the SDK's `apiKeySource` names `ANTHROPIC_API_KEY`; the usage event now carries `billing`, `apiKeySource` and the last `rateLimit`, and run totals gain `cacheReadInputTokens`, `cacheCreationInputTokens` and `subscriptionCalls`.
