# Migrating graphs

Breaking changes to the graph format, newest first, and how to move a graph across each one. `flowgraph migrate <file>` prints what it would change; `flowgraph migrate <file> --write` applies the rewrites it can make and lists the rest as manual items (see [09 §6](./09-cli.md#6-flowgraph-migrate--shipped)).

## Round 2 engine fixes

These change behaviour without a format change. No rewrite is needed.

- **A subgraph's `fail` reaches the caller's `on.error: route:`.** Before, a `type: fail` inside a subgraph always ended the whole run. Now a subgraph node with `on.error: route:<node>` sends the child's failure to `<node>`, with `FLOW_FAILED` as the error code in `{{ lastError }}`. `on.error: continue`, `node:error` hooks and retries still cannot turn a `fail` into success, and a `fail` node outside a subgraph still ends the run. See [03 §subgraph](./03-node-types.md).
- **`compileGraph` rejects an undeclared subgraph `with.entry`** for a `uses:` file as well as an inline `spec:`, with `SUBGRAPH_ENTRY_INVALID`. Before, a file child failed only when the node ran.
- **New warning `SCHEMA_REQUIRED_UNTYPED`** for a required field in a node's `with.schema` that has no `type` (or `enum`, `const`, `$ref`, `anyOf`, `oneOf`, `allOf`). Such a field accepts any value.

## Data contracts (PLAT-438)

| Removed or changed | Use instead | `flowgraph migrate` |
|---|---|---|
| `with.input` on `function`, `script` and `shell` | The node's own `input:`. It takes any value, renders templates at every depth and is read as `{{ input }}`. | Moves it. A node with both `input` and `with.input` is a manual item. |
| Channel `items` / `properties` | Channel `schema:` (draft-07) | Rewrites it. |
| Top-level `input:` seed values | `default` on the matching `inputs` entry | Rewrites it. |
| Input `label`, input `type: text` | `ui.label`; `type: string` with `ui: { widget: textarea }` | Rewrites it. |
| Map `{{ item.<as> }}` | `{{ <as> }}` (and `{{ index }}` for the position) | Rewrites it, including inside the map body. |
| Map-level `with.output` | `with.collect` | Manual item. |
| Subgraph `stateMap.out` together with `output` | One of them | Manual item. |

Behaviour that changed with no rewrite: typed channels reject writes of the wrong type; undeclared run input keys fail instead of warning; a node used as a tool takes the model's arguments as its input; a node's `input` and `when` render without `secret` in scope (`SECRET_OUT_OF_SCOPE`); subgraph files that declare `outputs` return only those keys.

## Pre-v1 names

`flowgraph migrate` rewrites these: `apiVersion` to `flowgraph/v1`, `kind: Subgraph` to `kind: Graph`, node types `code` to `function` and `intelligent` to `agent`, hook events `intelligent:*ToolCall` to `agent:*ToolCall`, `runtime.store` to `runtime.memory`, `SKILL.md` `kind_of` to `kindOf`, and `type: webhook` to `type: http` with `once: true`.
