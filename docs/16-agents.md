# 16 — Agent Definitions

A reusable **agent definition** is a named system prompt stored as an `AGENT.md` file (YAML front-matter + Markdown body). Agent nodes reference it via `with.agent`, and the body becomes the node's system prompt at run time — similar to how skill nodes resolve `uses:` to a `SKILL.md`.

Unlike skills, agent definitions are **prompt-only** in v1: they do not declare handlers, tools, models, or inputs. Model, tools, and permission stay on the agent **node**.

## 1. Anatomy

```
agents/
└── code-reviewer/
    └── AGENT.md            # required — front-matter + body (system prompt)
```

## 2. `AGENT.md` front-matter

Front matter is YAML only. The opening fence is `---`, or `---yaml` / `---yml`. Any other engine, including `---js`, is rejected when the file is loaded (`AGENT_FRONT_MATTER_ERROR`) and is not evaluated.

````markdown
---
apiVersion: flowgraph/v1
kind: Agent
name: code-reviewer
description: Reviews diffs for bugs, clarity, and regressions.
---

You are a careful code reviewer.
Focus on correctness, edge cases, and clear feedback.
Prefer concrete suggestions over vague praise.
````

| Field | Required | Notes |
|-------|----------|-------|
| `name` | yes | Stable identifier shown in UIs |
| `description` | no | Short summary for library listings |
| `apiVersion` / `kind` | no | Optional metadata (`flowgraph/v1`, `Agent`) |
| `memory` | no | Memory defaults for nodes that use this agent: `recall`, `agentWrites`, `tools`, `maxTokens`, `maxItems` (same shape as an agent node's `with.memory`; the node's own fields win). See [05 — Memory](./05-state-and-data.md#memory-defaults-in-agentmd) |
| `input` | no | What the agent expects as input, in a sentence or two. Shown in the library; not sent to the model |
| `provider` | no | Default provider (a `providers:` name). The node's `provider` wins |
| `model` | no | Default model. The node's `model` wins; it beats the provider's own model, like a node model. Used only when the node runs on the agent's `provider` (or neither names one), never on a provider the node picks instead |
| `thinking` | no | Default `with.thinking`. A node's `with.thinking` replaces it as a whole. Same provider rule as `model` |
| `tools` | no | Default `with.tools`. A node's `with.tools` replaces the list (`tools: []` turns them off) |
| `schema` | no | Default output schema (`with.schema`). The node's output is validated against it, and a node `with.schema` replaces it |
| `sandbox` | no | A graph `sandboxes` name this agent must run under. Lint requires every node using the agent to set `sandbox` to it (`AGENT_SANDBOX_REQUIRED`). It is a requirement, not a default, because a node's sandbox is fixed before the agent loads |

```markdown
---
name: ticket-classifier
description: Labels a support ticket.
input: A support ticket's subject and body.
provider: fast
model: grok-4-fast
thinking: { effort: low }
schema:
  type: object
  properties: { label: { enum: [bug, billing, question] } }
  required: [label]
sandbox: readonly
---
Label the ticket. Answer with JSON only.
```

A value in one of these fields that does not have the flowgraph shape (for example Claude Code's `tools: Read, Grep`) is ignored with an `AGENT_FIELD_IGNORED` warning, and the agent still loads.

Defaults are read when the node runs. Preflight also runs the graph checks with each node's default `tools` and `schema` applied, so an MCP server a default tool needs that the node's sandbox denies is reported, marked "from the agent's AGENT.md defaults". The CLI's host checks see the same view: `flowgraph validate` and `run` count a default tool's MCP server as a use (`MCP_SERVER_UNKNOWN` when it is not declared), and skill preflight covers default skill tools. Hosts get that view from `graphWithAgentDefaults(spec, { cwd })`. Checks on provider capabilities (such as thinking support) still see only the node's own fields; a `thinking` default the provider cannot honor fails the node at run time with `PROVIDER_THINKING_UNSUPPORTED`.

An agent definition also has its own long-term memory, **agent scope**, keyed by `name` and shared by every flow in the org that uses it. Rename an agent and it starts with empty agent memory.

The Markdown body **is** the system prompt. It supports the same expression templating as inline `system` / `prompt` (`{{ state.* }}`, `{{ input.* }}`, etc.).

## 3. Referencing from an agent node

```yaml
nodes:
  - id: review
    type: agent
    provider: claude
    with:
      agent: ./agents/code-reviewer   # path, bare path, alias, or package
      system: "Keep feedback under 10 bullets."  # optional; appended after AGENT.md body
      prompt: "Review this diff:\n{{ state.diff }}"
```

When both `agent` and `system` are set, the effective system prompt is:

```
<AGENT.md body>

<node-level system>
```

## 4. Resolution order

Same algorithm as skills ([04 — Skills](./04-skills.md)):

1. **Alias** from `imports: [{ agent: ..., as: ... }]` or programmatic `RunConfig.agents`
2. **Relative / absolute path** (`./agents/foo`, `/abs/path`, `agents/foo`)
3. **npm package** (`@scope/agent-foo`) if the path does not resolve

```yaml
imports:
  - agent: ./agents/code-reviewer
    as: reviewer

nodes:
  - id: review
    type: agent
    with:
      agent: reviewer
      prompt: "..."
```

## 5. Preflight

`flowgraph validate --preflight` and `flowgraph run` resolve every top-level `with.agent` reference and fail early if `AGENT.md` is missing or its front-matter is invalid. They also check each node against its agent: `AGENT_SANDBOX_REQUIRED` (error) when the node does not run under the agent's `sandbox`, `AGENT_SANDBOX_UNKNOWN` (error) when the graph does not define that sandbox, and `AGENT_PROVIDER_UNKNOWN` (warning) when the agent's default `provider` is neither declared under `providers:`, a built-in name (`mock`, `langchain`, `claude`, `cursor`) nor one the host registers (`preflightGraphAgents(spec, { providerNames })`), and the node sets none.
