# @flowgraph/provider-codex

OpenAI Codex SDK (`@openai/codex-sdk`) adapter for flowgraph agent nodes. The SDK drives the `codex` CLI over JSONL.

```bash
pnpm add @flowgraph/provider-codex @openai/codex-sdk
```

```yaml
providers:
  codex:
    kind: codex
    model: gpt-5-codex
    sandboxMode: read-only   # default; or workspace-write | danger-full-access
```

Auth: `apiKeyEnv`, else `CODEX_API_KEY`, then `OPENAI_API_KEY`; with no key the Codex CLI's own login (`codex login`) is used.

## Limitations

The Codex SDK exposes no tool callback, no approval hook and no per-thread MCP configuration. Therefore:

- Flowgraph tools (`function`, `skill`, `node`, `mcp` in `with.tools`) cannot be offered to Codex. `validate()` reports an error and the node is refused at run time (`PROVIDER_TOOLS_UNSUPPORTED`).
- Codex runs its own shell, file edits and search, bounded only by `sandboxMode`. They do not pass `agent:beforeToolCall` hooks or `permission: ask`, so nodes that ask for approval are refused (`APPROVAL_UNSUPPORTED`). Sandbox profiles are refused too.
- `with.thinking.effort` maps to `modelReasoningEffort` (`max` runs as `xhigh`); other thinking fields are refused.
- There is no system-prompt option: `system` is prepended to the prompt.

Use `provider: claude` or `langchain` where tools must go through flowgraph's gate. Full mapping: [docs/08-providers.md](../../docs/08-providers.md#4a-adapter-codex-flowgraphprovider-codex).

## Binary

`codexPathOverride` (spec: `codexPath`), else the binary bundled with `@openai/codex`, else `codex` on PATH. If none exists a run fails with `PROVIDER_BINARY_MISSING` before any turn: run `npm i -g @openai/codex` or `brew install codex`, or set the path.
