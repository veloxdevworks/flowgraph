---
"@flowgraph/provider-codex": minor
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

New `@flowgraph/provider-codex` adapter on `@openai/codex-sdk` and a `kind: codex` provider config (`model`, `cwd`, `apiKeyEnv`, `sandboxMode`, `thinking.effort`, `outputRepairs`). Images go to Codex as temporary `local_image` files, `with.schema` uses Codex's native `outputSchema` with bounded repair turns, and `thinking.effort` maps to `modelReasoningEffort` (`max` runs as `xhigh`). The SDK has no tool callback, approval hook or MCP wiring, so flowgraph tools are refused, and approval settings and sandbox profiles are refused as on Cursor. The CLI lazy-loads the package; `kind: cli` with `vendor: codex` is unchanged.
