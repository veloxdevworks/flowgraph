---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/provider-claude": minor
"@flowgraph/cli": patch
---

Bump `@anthropic-ai/claude-agent-sdk` from 0.1.77 to 0.3.337 and add named Claude reasoning controls to `with.thinking` and `providers.<claude>.thinking`:

- `effort: low | medium | high | xhigh | max` maps to the SDK `effort` option.
- `mode: adaptive | enabled | disabled` maps to the SDK `thinking` object. `budgetTokens` now becomes `thinking: { type: "enabled", budgetTokens }` (`0` becomes `{ type: "disabled" }`) instead of the deprecated `maxThinkingTokens`, which is no longer sent. `mode: enabled` needs a budget above 0; `adaptive` or `disabled` with a budget fails validation. A node's `mode`/`budgetTokens` replace the provider defaults as a pair; `effort` is overridden on its own.

The adapter now pins `settingSources: []`, because SDK 0.3 otherwise loads `~/.claude` and project settings, hooks and `CLAUDE.md`. It gives the SDK a real `AbortController` linked to the run's signal, and fails the node when the SDK reports an API error as a `success` result with `is_error: true` instead of returning the error text as output.

**What to change:** `@flowgraph/provider-claude` now needs `@anthropic-ai/claude-agent-sdk@^0.3.337` and `zod@^4` as peers, plus the SDK's own peers `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk`. The SDK ships Claude Code as a native binary in a platform-specific optional dependency, so installs must not skip optional dependencies. A model that does not support adaptive thinking or a given effort level is rejected by the API, not by flowgraph.
