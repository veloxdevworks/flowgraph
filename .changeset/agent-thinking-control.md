---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/provider-claude": minor
"@flowgraph/provider-cursor": minor
---

Add per-node reasoning control, `with.thinking`, with provider-level
`thinking` defaults. `budgetTokens` maps to the Claude SDK's
`maxThinkingTokens`; `modelParams` maps to Cursor `model.params` and accepts
only ids and values that `Cursor.models.list()` names. Providers declare the
fields they honor in `capabilities.thinking`; any other field fails validation
and the node instead of being ignored.

Breaking: `providers.<claude|cursor>.options` now accepts only `models`. The
bag was spread into the adapter, so a key such as `apiKey` or `permissionMode`
could override the typed fields; such keys now fail validation. Cursor
`outputRepairs` is a typed provider field.
