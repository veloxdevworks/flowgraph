---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/provider-codex": minor
---

The Codex provider now finds its binary without requiring the SDK's bundled
one: `codexPathOverride` (spec `codexPath`), then the `@openai/codex` binary if
it resolves, then `codex` on PATH. With none, a run fails before any turn with
`PROVIDER_BINARY_MISSING` (not retryable) and `validate()` warns. Core exports
`detectLocalCliSync` for synchronous PATH checks.
