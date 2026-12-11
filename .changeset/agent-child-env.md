---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/provider-claude": minor
"@flowgraph/cli": minor
---

Agent processes no longer inherit the whole host environment. Claude Code (`kind: claude`) and `kind: cli` agents (Claude Code, Codex, Cursor Agent, Grok Build), fallbacks included, start from an allowlist: `PATH`, `HOME`, locale, user and terminal identity, proxy and CA settings, `OTEL_*` except headers, and the vendor's own variables (`ANTHROPIC_*`/`CLAUDE_CODE_*`, `OPENAI_*`/`CODEX_*`, `CURSOR_*`, `XAI_*`/`GROK_*`). An agent's shell tool can no longer print graph secrets or other host credentials, which a prompt injection could otherwise send out.

- New `inheritEnv` on `kind: claude` and `kind: cli` providers (and the `inheritEnv` option of `createClaudeProvider` / `createCliProvider`) adds named variables.
- New `agentChildEnv(vendor, { inheritEnv })` and `AGENT_INHERITED_ENV` in `@flowgraph/core`.
- Claude: the SDK `env` is now always set. With no configured key, ambient `ANTHROPIC_*` and `CLAUDE_CODE_*` credentials still pass through.

**What to change:** if an agent's shell commands need a host variable outside the allowlist (for example `GH_TOKEN` for `gh`, or `AWS_PROFILE` for the AWS CLI), list it under the provider's `inheritEnv`.
