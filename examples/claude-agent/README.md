# Claude agent example

Demonstrates the Claude Agent SDK adapter with flowgraph file tools (`@flowgraph/tools-fs` through `localTools.fs`) and per-call human approval (`permission: ask`).

## Setup

```bash
pnpm install
export ANTHROPIC_API_KEY=...
```

Install the Claude provider and SDK if not already present:

```bash
pnpm add @flowgraph/provider-claude @anthropic-ai/claude-agent-sdk @anthropic-ai/sdk @modelcontextprotocol/sdk zod@^4
```

## Run

Auto-approve tool interrupts (CI-friendly):

```bash
pnpm run run
```

Prompt for each tool call:

```bash
pnpm run run:prompt
```

## What it does

1. Uses `provider: claude` with the function tools `fs_read`, `fs_list`, `fs_write` and `fs_edit`, which `localTools.fs` registers inside `./workspace`.
2. The adapter hands them to Claude as an in-process MCP server; every call goes through flowgraph's tool gate (`permission`, `runtime.hooks`, sandbox profile).
3. `permission: ask` pauses the run before each call until it is approved.

Claude's native builtins (`tools: [{ builtin: [Read, Edit, Bash] }]`) are pre-approved inside the SDK and never reach that gate, so `permission: ask` or an `agent:beforeToolCall` hook next to them is refused (`APPROVAL_UNSUPPORTED`). Use them only on nodes that run without per-call approval. A builtin whose `@flowgraph/tools-fs` counterpart is registered (`Read` → `fs_read`, `Edit` → `fs_edit`, `Write` → `fs_write`, `Glob` → `fs_list`) runs as that flowgraph tool instead and is gated.

The same tools work on LangChain — see [examples/fs-agent](../fs-agent/).
