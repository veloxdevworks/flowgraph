# Cursor agent example

Demonstrates the Cursor SDK adapter for local agent runs (`runtime: local`).

## Setup

```bash
pnpm install
export CURSOR_API_KEY=...
```

Install the Cursor provider and SDK if not already present:

```bash
pnpm add @flowgraph/provider-cursor @cursor/sdk
```

## Run

```bash
pnpm run run
```

## Custom tools

Expose skills/nodes/functions via `with.tools`; the adapter maps them to `local.customTools` and runs each call through flowgraph's tool gate (`permission`, `agent:beforeToolCall` / `agent:afterToolCall` hooks) once.

## Limitations

The Cursor SDK has no per-call permission callback for its **native** tools (shell, file edits, search), so flowgraph cannot ask a human before they run, and the adapter gives Cursor's local agent no tool allow-list, so they run whatever the node lists. A node with `permission: ask`, or an `agent:beforeToolCall` hook not scoped with `where.tool` to one of its custom tools, is refused (`APPROVAL_UNSUPPORTED`), even when it lists only function tools. A hook scoped to a custom tool is enforced. For approved operations, use a provider that routes every tool through flowgraph (such as `langchain`). `permission: ask` is not mapped onto Cursor's model-based `autoReview`.
