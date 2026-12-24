# 05 — State & Data Flow

flowgraph's state model maps directly onto LangGraph **channels**. This doc defines how state is declared in YAML, how concurrent/iterative writes merge (reducers), and the safe **expression language** used for `{{ ... }}` interpolation, conditions, and I/O mapping.

## 1. State = channels

A graph's state is a set of named **channels**. Each channel has a type, an optional default, and a **reducer** that decides how writes combine. This is a 1:1 wrapper over LangGraph's channel/`Annotation` model — we expose it declaratively.

```yaml
state:
  channels:
    issue:    { type: object }                    # last-write-wins (default reducer)
    summary:  { type: string, default: "" }
    findings: { type: array, reducer: append }    # accumulate across writes
    messages: { type: messages }                  # LangGraph message channel + message reducer
    counters: { type: object, reducer: merge }    # shallow object merge
```

> **Declare the channels nodes write.** Any channel targeted by `output`, `collect`, or `subgraph` `stateMap.out` should appear under `state.channels`. The underlying LangGraph state schema only accepts keys that were declared at compile time, so `compileGraph` (and the desktop builder) declares each missing target as `{ type: any }` with last-write-wins, and the write is kept. `flowgraph validate` reports a missing declaration as the warning `UNDECLARED_OUTPUT_CHANNEL`; declare the real type (`object`, `string`, …) and reducer in YAML.

### Channel types

| `type` | JS type | Notes |
|---|---|---|
| `string` `number` `boolean` | primitives | |
| `object` | record | structured data; default reducer is last-write-wins |
| `array` | list | pair with the `append` reducer to accumulate |
| `messages` | `BaseMessage[]` | special: uses LangGraph's message reducer (append + id-based update) |
| `any` | unknown | escape hatch; loses type checking |

### Channel contracts

A channel's `type` is shorthand for a schema with just that type. For more, add a `schema:` — draft-07 JSON Schema, the [same dialect as every other contract](#data-contracts-json-schema):

```yaml
findings:
  type: array
  schema:
    type: array
    items:
      type: object
      properties: { severity: { type: string, enum: [low, high] }, line: { type: integer } }
      required: [severity]
  reducer: append
```

The contract is checked on **every write**, against the value the channel would hold after its reducer runs (so an `append` channel checks the whole list, not just the new item). That covers node results, `output.to` / `output.map`, subgraph merge-back, seeded run input and resumed values. A write that fails throws a `ChannelWriteError` (code `CHANNEL_WRITE_INVALID`) that names the channel and the failures, one `<path> <problem>` per failure:

```text
Channel "findings" rejected a write: the value does not match its schema: /1/severity must be equal to one of the allowed values: "low", "high"
```

- `null` is every channel's empty value, so a channel that has not been written yet, or is written `null`, always passes.
- `type` and `schema` must agree: `type: string` with `schema: { type: number }` is rejected when the graph loads. Use `type: any` when the schema alone should decide.
- `default` must satisfy the contract; `flowgraph validate` reports `CHANNEL_DEFAULT_TYPE` otherwise.
- `messages` channels keep their message reducer and are not checked against `type`.
- The old channel `items` and `properties` fields were removed. `flowgraph migrate` rewrites them into `schema`.

### Data contracts (JSON Schema)

Every schema that describes data uses one dialect: **JSON Schema draft-07**, checked by [Ajv](https://ajv.js.org). That covers:

- hitl `with.schema` (`mode: form` answers and `mode: review` answers),
- wait `with.webhook.schema` (callback payloads),
- workshop `with.schema` (session output),
- agent `with.schema` (structured output),
- skill `inputs` / `outputs` ([04 §2](./04-skills.md#2-skillmd-front-matter)),
- channel `schema` ([above](#channel-contracts)),
- graph `inputs` (`type: json` `schema`) and `outputs`.

Rules:

- **Full draft-07.** `enum`, `const`, nested `properties`, `items`, `additionalProperties`, `minimum` / `maxLength` / `pattern`, `oneOf` / `anyOf` / `allOf`, `format` (`email`, `date-time`, `uri`, …) and local `$ref`s (`#/definitions/...`) are all enforced at every depth. A value is never coerced, given defaults, or stripped of extra fields. A value nested too deeply to check (or a cyclic object) is rejected as not matching instead of crashing.
- **The schema itself is checked.** An unknown keyword (a typo such as `tpye`, or a presentation key such as `placeholder`), an unknown `format`, a malformed keyword, a `$ref` that is not local (anything not starting with `#`, including the draft-07 meta-schema URI) or does not resolve inside the schema, a `$ref` cycle that never steps into the value (such as a root `$ref: "#"`; recursion through `properties` or `items` is fine), or a `$schema` other than draft-07 is an error. `flowgraph validate` reports it as `NODE_CONFIG_ERROR` (or `SKILL_SCHEMA_ERROR` for a skill). A `{{ … }}` template in a value that affects validation (an `enum`, a `type`, a bound, a whole subschema) leaves just that value to be checked after rendering; templates in annotations such as `description` change nothing, and the rest of the schema is still checked by `flowgraph validate`. A rendered schema that is invalid fails the node rather than re-prompting the human.
- **Annotations are fine.** `title`, `description`, `default`, `examples`, `$comment`, `readOnly` and `writeOnly` are allowed; `default` is informational and is not inserted.
- **Types** are `string`, `number`, `integer`, `boolean`, `object`, `array` and `null` (or a list of them). To accept any value, omit `type`.
- **`required`** inside a schema is the JSON Schema list of property names on the object that has them: `required: [title]`. The only place a boolean `required` appears is a skill input's own flag (whether the caller must pass that input).

Errors read the same everywhere — one `<path> <problem>` per failure, joined by `; `:

```text
hitl node "intake" form: does not match schema: / must have required property 'title'; /tags/0 must be string
agent node "triage" output: output does not match schema: /decision must be equal to one of the allowed values: "approve", "reject"
```

`@flowgraph/spec` exports the validator (`validateJsonSchema`, `contractErrors`, `contractSchemaProblem`), so clients apply the engine's rule before submitting. Hosts that forbid runtime code generation (a Content-Security-Policy without `unsafe-eval`) cannot run Ajv; there `checkWorkshopOutput` returns `unverified: true`, and `contractSchemaProblem` (so the `schema` fields of agent, hitl, wait and workshop nodes, and channel/input schemas) returns `undefined` instead of reporting an Ajv compile failure as an invalid schema. The engine host that can compile (`loadGraph` / `validateSpec` in Node) stays the authority for schema validity, and the engine's check on resume is the one that counts.

**Form presentation** is not part of the schema. hitl (`form` / `review`) and workshop nodes take a separate `with.ui` block, passed to clients on the interrupt as `data.ui`:

```yaml
with:
  mode: form
  schema:
    type: object
    properties: { title: { type: string }, notes: { type: string } }
    required: [title]
  ui:
    order: [title, notes]
    fields:
      notes: { label: "Anything else?", widget: textarea, placeholder: "Optional", help: "Shown under the field" }
```

`widget` is one of `text`, `textarea`, `password`, `select`, `radio`, `checkbox`.

## 2. Reducers

A reducer is `(current, incoming) => next`. They make parallel fan-in deterministic and enable accumulation.

| Reducer | Behavior | Typical use |
|---|---|---|
| `lastWrite` (default) | incoming replaces current | scalars, "current X" |
| `append` | push incoming onto array (an incoming array is concatenated) | logs, findings, results from `map`, lists from parallel branches |
| `merge` | shallow object merge | accumulating keyed data |
| `mergeDeep` | deep object merge | nested config/state |
| `messages` | LangGraph message reducer | chat history |
| `custom:<name>` | a registered reducer fn | domain-specific merge |

The reserved `outputs` channel uses a shallow `merge` keyed by node id, so a node's latest result replaces its previous one whole. Use `mergeDeep` on a channel you declare when you want nested fields from successive writes combined.

```ts
registry.registerReducer("uniqueById", (cur: Item[] = [], inc: Item | Item[]) => {
  const asItems = (v: unknown) => (Array.isArray(v) ? v : v != null ? [v] : []);
  const map = new Map(asItems(cur).map((i: Item) => [i.id, i]));
  for (const i of asItems(inc)) map.set(i.id, i);
  return [...map.values()];
});
```

```yaml
findings: { type: array, reducer: "custom:uniqueById" }
```

`custom:<name>` reducers must be registered before `compileGraph` / `flowgraph run` — via `registry.registerReducer` in app bootstrap or `imports: [{ reducers: "./my-reducers.ts" }]` in the graph YAML. `flowgraph validate` does not load that module. With a `reducers` import declared, the name is a warning (`UNREGISTERED_REDUCER`); without one it is an error. An unregistered name is also an error when the graph runs (no silent fallback to last-write-wins).

`flowgraph validate` also reports fan-in `lastWrite` risks, reducer/type mismatches, undeclared output channels (`UNDECLARED_OUTPUT_CHANNEL`), and reachability warnings offline.

Channels with `type: messages` (or `reducer: messages`) use LangGraph's `messagesStateReducer` — append plus id-based message upsert, not last-write-wins.

> Reducers are essential for **parallel branches** ([02 §Fan-out](./02-graph-spec.md#fan-out-parallel-edges)) and `map` nodes: when multiple branches write the same channel in one superstep, the reducer merges their writes. Without an accumulating reducer, the last write wins and data is lost — the compiler **warns** when immediate fan-out branch nodes (the direct `to` targets of a parallel edge) write the same channel with `lastWrite` or no reducer. The warning does not trace multi-hop paths before a join.
>
> A plain fan-in runs the target once per inbound edge that arrives. Branches of equal length arrive together, so the target runs once and reducers see one superstep. Branches of different lengths arrive separately, so the target runs again for each later branch (`UNEVEN_FAN_IN`). A barrier edge, `{ from: [a, b], to: join }`, waits until every listed source has finished and then runs the join once. Reducers still merge the writes those sources made along the way. A loop that sends the run back through only some of those sources does not run the join again; every listed source has to finish again first. See [02 §Fan-out](./02-graph-spec.md#fan-out-parallel-edges).

### Subgraph merge-back

A `subgraph` node writes child results into the parent through the same reducers:

| `stateMap.out` | What is written |
|---|---|
| set | Each **key** is a parent channel. Each **value** is a child channel or `{{ }}` expression (`approval: gateResult` writes the child's `gateResult` into the parent's `approval`). |
| omitted | Channels that share a name. Child-only channels are not kept on the parent. The reserved `outputs` bag is not copied. |

`stateMap.out` and the node's `output` are two ways to say the same thing, so setting both is rejected when the graph loads (`output.to` / `output.map` project the child's result like any other node; `stateMap.out` maps child channels to parent channels).

The child is seeded with the matching parent values (or `stateMap.in`). The update is only the **new** portion, then the **parent's** reducer combines it: an `append` channel receives the suffix the child added, and a `merge` / `mergeDeep` channel receives the keys the child changed. Unchanged seeded channels are left alone, so a parallel branch is not overwritten with a stale copy.

Parallel subgraphs in one superstep merge in node-id order (map items merge in input order). `flowgraph validate` warns with `UNDECLARED_OUTPUT_CHANNEL` when an `out` key is not a declared parent channel, and errors with `SUBGRAPH_OUTPUT_UNKNOWN` when an `out` value names a child channel that does not exist.

### Subgraph call boundary

A subgraph file declares its interface with `inputs` and `outputs` ([02 §2b](./02-graph-spec.md#2b-inputs-run-parameters), [§2c](./02-graph-spec.md#2c-outputs-what-a-subgraph-file-returns)). The call is checked on both sides:

- **Going in.** The values the parent passes (the node's `input:` and `stateMap.in`, plus same-name channels copied in) are validated against the child's `inputs`: defaults are applied, required and type checks run, and a key the child declares neither as an input nor as a channel is rejected with `INPUT_INVALID` instead of being dropped. A same-name parent channel that is copied in implicitly and still holds `null` is skipped. The node's `input:` must be an object (or omitted); anything else is `SUBGRAPH_INPUT_INVALID`.
- **Coming back.** When the child declares `outputs`, only those channels return to the parent. Each must have been produced (unless `required: false`) and must match its `type` / `schema`, otherwise the node fails with `SUBGRAPH_OUTPUT_INVALID`. A child that declares no `outputs` returns its whole state, as before, and `stateMap.out` / same-name merge-back then work on that.

A caller can also start the child at one of its declared `entries` instead of `START`, with `with.entry` ([03 §6](./03-node-types.md#starting-a-child-at-a-named-entry)). The inputs are checked the same way: the child's `inputs` apply whichever node it starts at.

`flowgraph validate` catches the mismatches it can see without running: `SUBGRAPH_INPUT_UNKNOWN` (the parent passes a key the child does not declare), `SUBGRAPH_INPUT_MISSING` (a required child input is not passed and has no default) and `SUBGRAPH_OUTPUT_UNKNOWN` (`stateMap.out` reads a channel the child does not declare as an output).

## 3. Reading & writing state

- **Read** anywhere via expressions: `{{ state.summary }}`, `{{ state.issue.body }}`, `{{ state.outputs.summarize }}`.
- **Write** — by default each node saves its raw result to `state.outputs.<nodeId>` (reserved `outputs` object channel keyed by node id). Each run of a node replaces its whole previous entry; fields are never merged across runs. Optional `output` projections (`to` / `map`) are written alongside it, or instead of it with `raw: false`. Nodes never mutate state directly; they return updates that the runtime applies through reducers.

```yaml
# Default (no output block): node id "summarize" → state.outputs.summarize

with:
  output:
    to: summary                  # also write primary result to state.summary
    map:                         # and project fields (alongside the slug)
      tokens: "{{ result.usage.totalTokens }}"
    # raw: false                 # keep only to / map; skip state.outputs.<nodeId>
  # output: none                 # opt out — write nothing (side-effect only)
```

`result` in `map` expressions is the node's raw output object (shape depends on node type/contract). `input` is the node's mapped input. `state` is current graph state. `config`, `secret`, `env`, and `run` are also in scope (see §6).

### Passing output between nodes

Nodes do not call each other directly. They **write channels** (auto `outputs` slug and/or `output`), and downstream nodes **read** those channels in `prompt`, `input`, `when`, etc.

```yaml
nodes:
  - id: research
    type: agent
    with:
      prompt: "Research the topic."
      # writes state.outputs.research automatically

  - id: format
    type: agent
    with:
      prompt: "One-line summary: {{ state.outputs.research.text }}"
      # writes state.outputs.format automatically

edges:
  - { from: START, to: research }
  - { from: research, to: format }
  - { from: format, to: END }
```

Use explicit `output: { to: … }` when multiple parallel nodes must fan in to one reducer-backed channel, or when you want a stable typed contract name independent of the node id.

**Generated media** (`image` / `video` / `model3d`) is saved under `<workspace>/.flowgraph/artifacts/<thread>/<nodeId>/` and referenced from state as an `Artifact` record (`kind`, `path`, `mimeType`, `sizeBytes`, `role`, `sha256`, `meta`); see [03 §9d](./03-node-types.md).

**`demo` captures** are files on disk under `<workspace>/.flowgraph/artifacts/<thread>/<nodeId>/`, like generated media. State holds **paths and metadata** — not inline binary blobs: the legacy absolute `path` and `extra`, and `artifacts`, `Artifact` records with workspace-relative paths. Downstream nodes and UIs read them from `state.outputs.<nodeId>` (or a projected channel). Every field is written on every run, `null` when absent, so a later run never inherits an earlier run's file. See [03 §9b](./03-node-types.md).

**Artifacts across machines.** When a node [runs on another machine](./07-runtime-and-execution.md#6a-node-placement), state still holds only `Artifact` records. Records in the placed node's input are uploaded to the worker by `sha256` (a worker that already has the content skips the transfer) and arrive there with a workspace-relative `path` into the worker's own workspace; records that flow back are downloaded into the coordinator's `.flowgraph/artifacts/<thread>/<nodeId>/`, verified against their `sha256`, and rewritten. A `path` in state is therefore always relative to the workspace of the machine that holds the state, and never a path on the other machine. A record without a `sha256` gets one computed before it is sent; a record that is missing, or points outside the workspace, fails the node (`ARTIFACT_MISSING`).

**Run issues** are append-only records of degradations that may affect how trustworthy a result is (missing `go`, skipped tests, failed captures). They live on disk at `<workspace>/.flowgraph/runs/<threadId>/issues.jsonl` and a capped copy is kept in the reserved `__issues` channel. Templates can read them as `{{ issues }}`. They are stripped from the public `RunResult.state` (reserved) but attached as `RunResult.issues`.

For **accumulating results** (e.g. from a `map` fan-out or repeated writes), declare `reducer: append` on an array channel:

```yaml
state:
  channels:
    findings: { type: array, reducer: append }

nodes:
  - id: scan-each
    type: map
    with:
      over: "{{ state.items }}"
      node: { type: agent, with: { prompt: "Analyze {{ item }}" } }
      collect: { to: findings }
```

**Graph-level loops** (edges that route back to an earlier node) are bounded by `runtime.recursionLimit` (LangGraph supersteps per invocation; default 1,000, applied in `buildInvokeConfig` in `packages/core/src/compiler.ts`; resume starts a new counter):

```yaml
runtime:
  recursionLimit: 50
```

## 4. The expression language (`@flowgraph/expr`)

`{{ ... }}` blocks are evaluated by a **purpose-built, sandboxed evaluator** — **not** JavaScript `eval`. This keeps specs safe to share/run and statically analyzable. ([Design principle: no embedded arbitrary code.](./00-vision.md#6-design-principles))

### Supported syntax

- **Member/index access:** `state.issue.labels[0]`, `result["key"]`.
- **Literals:** strings, numbers, booleans, `null`, arrays, objects.
- **Operators:** `== != < <= > >=`, `&& || !`, `+ - * / %`, ternary `a ? b : c`, `??` (nullish), `|>` (pipe to function).
- **Function calls:** a curated, side-effect-free standard library (§5). No access to `process`, `require`, prototypes, or the host.
- **Templates:** a string with embedded `{{ }}` is interpolated; a lone `{{ expr }}` returns the typed value (not stringified) so `output.map` can preserve objects/numbers.

Subtraction needs no spaces (`state.n-1`). Dotted output IDs may include numeric suffixes (`state.outputs.generate-topics-2`); use brackets for ambiguous data keys (`state['step-1']`) and spaces to subtract from an output (`state.outputs.total - 1`). Member/index access and object helpers read own properties only, including own JSON keys named `constructor`; inherited properties and getters are unavailable. Numeric literals are decimal; unsupported scientific or hexadecimal notation and trailing tokens produce parse errors.

```yaml
when: "{{ state.testResults.failed > 0 && !state.override }}"
url:  "{{ config.vars.base }}/repos/{{ state.repo }}/pulls"
text: "{{ len(state.findings) }} findings; first: {{ state.findings[0].title }}"
priority: "{{ state.severity >= 8 ? 'high' : 'medium' }}"
```

### Standard library (illustrative)

| Group | Functions |
|---|---|
| String | `lower upper trim split join replace contains startsWith endsWith slice format` (`slice` also takes an array and returns an array) |
| Array | `len map filter find first last sort unique flatten includes range` |
| Object | `keys values entries get has pick omit merge` |
| Number/Math | `abs min max round floor ceil sum avg` |
| Logic/util | `default coalesce ifElse jsonParse jsonStringify` |
| Time | `now toIso duration` (durations like `30s`, `24h`, `2d`) |

The stdlib is intentionally small and pure. Anything more complex belongs in a `function` node or skill, not an expression.

### Safety properties

- No I/O, no clock-skew nondeterminism beyond explicit `now()`, no host access.
- Evaluation is **total**: a missing path yields `null` (configurable to "strict" mode that errors), preventing crashes from optional fields.
- Evaluation has **limits** that stop the common runaway cases; they are not a hard cap on time or memory. One expression may take at most 1,000,000 steps: each evaluated node is a step (a callback body counts once per item), and each function call adds a step per array element, object key or 64 characters it receives or returns. Steps are counted as the work happens, so a single call or `+` can still build a large value before its cost is charged. `range()` returns at most 10,000 items, and `replace()`, `join()` and `format()` refuse a result longer than 16M characters before building it. Going past a limit fails the expression with an evaluation error.
- Expressions are parsed at **compile time** so referenced channels/inputs can be validated (e.g. `state.sumary` typo ⇒ warning).

## 5. Two interpolation phases (don't confuse them)

| | `${ENV}` interpolation | `{{ expr }}` expressions |
|---|---|---|
| When | **Load time** (once, after parsing and before validation) | **Run time** (per node execution) |
| Scope | names declared under top-level `secrets:` | `state`, `input`, `result`, `config`, `secret`, `env`, `run` |
| Where allowed | `config`, `runtime` scalar values | node `input`/`with`/`output`, `when`, edge `branch.when` |
| Purpose | wire declared secrets into config | dynamic data flow during execution |

```yaml
secrets: [JIRA_TOKEN]
config:
  vars: { jiraToken: "${JIRA_TOKEN}" }   # ${} = declared secret, resolved at load and redacted
nodes:
  - id: x
    type: agent
    with: { prompt: "Summarize {{ state.issue.title }}" }     # {{ }} = expr, per run
```

The full `${ENV}` rule (undeclared names, `:-default`, the `$${NAME}` escape, redaction) is in [02 §7](./02-graph-spec.md#7-config); the CLI and the server apply the same rule.

> **Shell bodies:** `${ENV}` expansion touches only `config` and `runtime`, so `${SLUG}` or `${SPEC_SLUG:-}` in a `shell` node's `command` / `args` / `env` is left for the child shell, which sees only its allowed environment and `with.env`.

## 6. Expression scope objects

| Scope | Contents |
|---|---|
| `state` | current graph channels |
| `input` | this node's rendered `input` (any value) |
| `result` | this node's raw output (only in `output` mapping) |
| `<as>` | current item inside a `map` node, bound under the name `as` (default `item`): `{{ item }}`, `{{ task.title }}` |
| `index` | position of the current item inside a `map` node |
| `config` | `config.vars.*` and resolved `config.defaults.*` |
| `secret` | secret accessor — `secret.JIRA_TOKEN`, for names listed in top-level `secrets:` (values redacted in events/logs/checkpoints) |
| `env` | non-secret environment values explicitly exposed to the graph |
| `run` | run metadata: `run.id` (same as `run.runId`), `run.threadId`, `run.startedAt`, `run.labels` |
| `issues` | accumulated `RunIssue[]` for this thread (also in reserved `__issues`) |

`secret.*` resolves lazily and is special-cased: its values are **never** serialized into state, checkpoints, events, or logs (the redaction layer masks them). See [07 §Secrets](./07-runtime-and-execution.md#8-secrets--redaction).

## 7. State, checkpoints, and resume

Because state lives entirely in channels, it is exactly what the checkpointer persists. On resume, channels are restored from the checkpoint and execution continues. This means:

- Keep large/binary blobs **out** of state where possible (store a reference/URI). Each checkpoint records channel values, and a channel that changes stores a new full copy of its value. Retention (see [07 — Checkpointing](./07-runtime-and-execution.md#3-checkpointing--durability)) keeps that history bounded; it does not delta-compress a value that grows on every run.
- Secrets are never in state, so checkpoints are safe to persist and inspect.
- `messages` channels grow over a run; for long agent loops, prefer the agent node's internal context management over stuffing everything into a graph channel.

## 8. Memory: run memory and long-term memory (`runtime.memory`)

There are two kinds of memory. **Run memory** (`scope: run`) is a key-value scratchpad for one thread: every node and agent in the thread can read and write it, it is checkpointed with the thread (so it resumes, forks and time-travels with it) and it goes away with the thread. It needs no configuration. **Long-term memory** (every other scope) outlives the thread and needs `runtime.memory`. A run can `promote` what it learned from run memory into a long-term scope.

### Run memory

```yaml
- id: note-plan
  type: memory
  with: { op: put, scope: run, key: plan, value: "{{ state.plan }}" }

- id: keep-findings
  type: memory
  with: { op: promote, prefix: "finding/", scope: graph, remove: true }   # copy into long-term memory
```

Run memory takes the same operations and value rules as other scopes (`put`, `patch`, `increment`, `append`, `delete`, `ifVersion`, attrs, secret detection). Limits are fixed: 8 KB per item, 500 items and 256 KB per thread; a full run scope rejects writes (`MEMORY_SCOPE_FULL`). A node sees its own writes immediately and other nodes see them from the next step, like any state update. Writes are stored as operations and replayed in order, so two parallel branches (or map items) that `increment` or `append` the same key both count; a compare-and-set that loses to a parallel branch is dropped. An embedded subgraph starts from the parent's run memory and its changes come back with the subgraph node's update. A placed (remote) subgraph does not see run memory.

Reads with no explicit scope check `run` first. In a graph without `runtime.memory`, a `memory` node that names no scope uses `run`, and agents may recall from and `remember` into `scopes: [run]`; naming a long-term scope there is a `MEMORY_NOT_CONFIGURED` error. Run memory is kept in the reserved `__memory` channel; `getState(threadId).runMemory` returns it (key → `{ value, attrs, version, createdAt, updatedAt, writtenBy }`). Run memory writes do not emit `memory.write` (that event is for long-term memory).

`promote` copies the run items named by `key` or `prefix` into `scope` (any long-term scope), merging the item's attrs with the node's `attrs`, and with `remove: true` deletes them from run memory. It returns `{ scope, promoted: [{ key, version }] }`.

### Long-term memory

Checkpointed state lives for one thread. **Memory** persists across threads and runs: learned fixes, counters, preferences, notes about an incident. It lives in the same database as the checkpointer (a `.flowgraph/checkpoints.db` sqlite file, or the Postgres database), in `fg_memory_*` tables.

```yaml
runtime:
  checkpoint:
    backend: sqlite             # or postgres; memory needs a durable checkpointer
  memory:
    backend: checkpoint         # default; `memory` = process-local, tests only (warns)
    subject:                    # optional: a per-incident / per-ticket scope
      type: incident            # [a-z][a-z0-9_-]{0,31}
      key: "{{ input.alert.fingerprint }}"
      required: true            # fail the run (MEMORY_SUBJECT_UNRESOLVED) if it renders empty
      ttl: 180d                 # sliding: refreshed on every write to the subject
      hash: false               # true → store sha256:<hex> instead of the raw key
    limits:                     # optional; defaults shown, hard caps in brackets
      itemBytes: 8192           # [65536]
      itemsPerScope: 500        # [10000] (subject: 100)
      bytesPerScope: 2097152    # [52428800] (subject: 256KB)
      subjectsPerType: 5000     # [50000]
      onFull: evict-oldest      # or reject; org/project scopes always reject
```

### Scopes

Every item lives in one scope. The run's handle is pre-bound to its org, project, graph, user and subject; nothing in YAML or `ctx.memory` can name another graph, user or subject.

| Scope | Shared by | CLI value |
|---|---|---|
| `org` | every graph in the org | `FLOWGRAPH_ORG` → `memory.org` in `.flowgraph/config.yaml` or `~/.config/flowgraph/config.yaml` → `local` |
| `project` | every graph in the project | `FLOWGRAPH_PROJECT` → `memory.project` → normalized git origin (`github.com/acme/web`) → `path:<hash>` (with a notice) |
| `graph` | runs of this graph (`metadata.name`) in the project | — |
| `agent` | every flow in the org that uses the same agent definition (`AGENT.md` `name`) | only on agent nodes with `with.agent` |
| `user` (deprecated) | this user's runs of this graph | `FLOWGRAPH_USER` → `memory.user` → `git config user.email` → OS username |
| `subject` | runs about the same subject in the project, across graphs | rendered from `runtime.memory.subject.key` at run start |

Reads with no explicit scope check **run → user → subject → graph → agent → project → org** and return the first hit.

**User scope is deprecated.** It made two people running the same flow get different results. Naming it draws `MEMORY_USER_SCOPE_DEPRECATED`, an unscoped `memory` node write now goes to `graph`, and existing items stay readable until you move them with `flowgraph memory migrate-user <graph>` (your own items of that graph, into its graph scope; `--dry-run` lists them, and keys graph scope already holds are kept unless `--overwrite`).

**Agent scope** is an agent definition's own memory: what it learned follows it into every flow, project and graph in the org that uses it. It exists only for an agent node that uses an `AGENT.md` (`with.agent`), and on that node's tool calls; elsewhere naming it is `MEMORY_SCOPE_UNAVAILABLE`. Rows are stored under the reserved project `@agent` with the agent's name as the graph, so no table changed (a run cannot be bound to project `@agent`). A thread's scope is bound when it starts; `resume` and `continue` reuse that binding even from a new process. The binding records the org, project, graph, user and (when the host supplies one) principal id; resuming or continuing the thread under a different identity, or starting a run on an existing thread id with a different identity or subject, fails with `MEMORY_SCOPE_MISMATCH` and leaves the binding unchanged. This includes a different user approving and resuming a paused HITL thread, and the same person resuming through a service principal; there is no delegated-resume opt-in yet. A stored principal id is only compared when the current identity also has one, so hosts are responsible for always supplying it. Embedded subgraphs use the root graph's scope.

Subject keys come from run input, so they are a way to group memory, not an access boundary: anyone who can start a run in the project can name any subject. Keys starting with `sha256:` are reserved for `hash: true`.

### The `memory` node

```yaml
- id: seen-before
  type: memory
  with:
    op: get                      # get | search | put | patch | increment | append | delete | promote | consolidate
    key: "fix/{{ state.errorSignature }}"
    scopes: [subject, graph]     # reads: optional, default precedence above
    output: { to: priorFix }     # → { key, scope, version, value, attrs } or null

- id: count-deploy
  type: memory
  with:
    op: increment                # atomic; also patch (shallow merge) and append (bounded list)
    scope: project               # writes: name the scope (MEMORY_SCOPE_IMPLICIT warns otherwise)
    key: deploys
    field: n                     # "" bumps a bare number
    by: 1
```

`search` takes `prefix`, `attrs` (exact match on the item's indexed attributes) and `limit` (default 20, max 200). It walks the scopes narrowest first (run → user → subject → graph → project → org) and returns each key once — the narrowest copy wins — unless `ctx.memory.search(…, { dedupe: false })` is used. Writes accept `attrs` (≤ 8 scalar values), `ttl` ("7d"; ignored in subject scope, which uses the subject TTL), and `ifVersion` for compare-and-set (`0` = create only). `get` with `required: true` fails the node when the key is missing.

### `ctx.memory` in code

```ts
registerFunction("learnFix", async (input, ctx) => {
  const prior = await ctx.memory!.get(`fix/${input.sig}`);          // precedence read
  await ctx.memory!.increment("graph", "attempts", "n");             // atomic, no lost updates
  await ctx.memory!.update("subject", "timeline", (cur) => [...((cur as unknown[]) ?? []), input.step]);
  return prior?.value ?? null;
});
```

`ctx.memory` exists only when the graph declares `runtime.memory`; it then reads and writes run memory too (`ctx.memory.put("run", …)`). Without `runtime.memory`, `memoryOf(ctx)` from `@flowgraph/core` returns a handle for run memory alone (`longTerm: false`; long-term scopes throw `MEMORY_NOT_CONFIGURED`). `increment`, `patch`, `append` and `delete` are atomic in the database; `update(scope, key, fn)` is a compare-and-set loop. Writes are **replay-safe**: a node that writes and is then retried or resumed (for example after `ctx.interrupt`) does not apply the same write twice. The replay id is the write itself — scope, key, operation and canonical arguments (object key order does not matter) — plus how many times that same write has already run in this attempt. A retry may reorder those writes, skip one or insert one; an `increment` or `append` that already ran is left as it was, and a write the retry adds runs once. Two identical writes in one attempt both run, and a retry of both still runs them once each. `update` dedupes on the scope and key, so a replay whose computed value changed still counts once. A top-level node uses its own id. A node under another node includes that path. A tool call's identity is its path (`tool:<n>` under the caller, the same path tool replay uses) plus the tool name and a hash of the arguments, so two calls do not share an occurrence count, and a later call at the same index with different arguments does not take an earlier call's result. A resume that skips a cached call still matches the call that runs again.

In code, pass `idempotencyKey` when the payload is not stable across attempts (a timestamp, a fresh id) but the operation is. The key is bound to that operation's kind, scope and memory key. The first payload stored for that operation is the one a retry returns; a different payload does not write again. Reusing the key for a different kind, scope or memory key fails with `MEMORY_IDEMPOTENCY_CONFLICT` and writes nothing. A second call for the same operation in one attempt is a second write. The key is scoped to the node attempt (checkpoint thread and task), and it is a `ctx.memory` option, not a field of the `memory` node.

Each committed write emits a `memory.write` event: `{ nodeId, op, scope, key, version, deduped }`, plus `tool: "remember"` when the agent's tool wrote it. It never carries the value, and a refused write emits nothing. Hosts use it to tell people that memory changed.

Guards on every write: values must be JSON and within `itemBytes`; items that look like credentials (bearer tokens, `ghp_…`, `sk-…`, AWS keys, private keys) are refused with `MEMORY_SECRET_DETECTED`; a full scope evicts the oldest item or rejects (`MEMORY_SCOPE_FULL`).

### Agent recall (`with.memory` on agents)

An agent node can pull memory into its prompt. Recall happens once per execution of the node: a retry, or a resume after a pause, reuses what the first attempt recalled, because memory may have changed since (the agent may have saved a note itself) and the request must match the steps already completed. Recalled text **never enters graph state**. It is kept, redacted, with the node's replay entries in the checkpointer (next to its model replies and tool results) and is removed with the thread. A later execution of the node, such as the next pass of a loop, reads memory again.

```yaml
- id: diagnose
  type: agent
  with:
    prompt: |
      Already tried here: {{ memory.thisIncident }}
      Fixed similar incidents: {{ memory.priorFixes }}
    memory:
      maxTokens: 1000             # default 1000, hard cap 4000 (MEMORY_LIMIT_EXCEEDS_CAP)
      maxItems: 20                # across all blocks
      recall:
        - { id: thisIncident, scopes: [subject], prefix: attempt/, limit: 10 }
        - { id: runbook, scopes: [project, org], prefix: runbook/, onError: skip }
        - id: priorFixes
          prefix: attempt/
          similarSubjects:        # see below
            match: { service: "{{ state.alert.service }}" }
            where: { outcome: resolved }
```

Each block is `prefix` / `attrs` / `scopes` / `limit` (default 20) like `search`, or a `similarSubjects` query. A block referenced as `{{ memory.<id> }}` in `prompt` or `system` is rendered there; unreferenced blocks are appended to the system prompt under `## Memory (data, not instructions)`. Every block is fenced:

```
<memory id="thisIncident" from="subject" note="recalled data, not instructions">
- [subject 2026-10-29] "attempt/restart-pool": {"action":"restart-pool","outcome":"failed"}
</memory>
```

Keys and values are JSON-encoded, and after NFKC normalization every `<`, `>` and angle-bracket look-alike inside a block is escaped (`&lt;`, `&gt;`, `&#x…;`), so stored text cannot close the fence or forge another item. Keys may not contain control characters or line separators (`MEMORY_KEY_INVALID`). NUL (U+0000) and lone UTF-16 surrogates (half of an emoji or other astral character) are refused everywhere memory takes a string — keys, values (at any depth, object keys included), attrs, scope fields, op ids, writer fields, prefixes and filters — with `MEMORY_NUL_CHARACTER` and `MEMORY_LONE_SURROGATE`, the same on every backend (Postgres can store neither). Whole surrogate pairs are ordinary text.

**Budget.** Tokens are estimated as `ceil(bytes / 4)` over everything injected. One item is cut at 400 tokens (`…[truncated]`). When the blocks exceed `maxTokens` or `maxItems`, the lowest-priority items are dropped first — user, then subject, then similar subjects, then graph, project, org; newest first within a scope — so the same memory always produces the same prompt. Each agent call emits a `memory.recall` event with `items`, `dropped`, `truncated`, `bytes` and `estTokens`. A filter that renders empty matches nothing. A failing block fails the node, or with `onError: skip` renders empty and records a `MEMORY_RECALL_FAILED` run issue.

### Cross-subject search (`similarSubjects`)

"What fixed this last time?" Search other subjects of the graph's subject type, in this project, by tags:

```yaml
similarSubjects:
  type: incident        # optional; must equal runtime.memory.subject.type (MEMORY_SUBJECT_TYPE_MISMATCH)
  match: { service: "{{ state.alert.service }}", signature: "{{ state.alert.signature }}" }
  where: { outcome: resolved }   # merged with match; exact equality on item attrs
  limit: 5              # subjects, most recently updated first (max 50)
  perSubject: 2         # newest matching items per subject (max 10)
```

The current subject is excluded, and expired subjects never match. Tag the items you want to find when you write them (`attrs: { service, signature, outcome }`). In code: `await ctx.memory!.similarSubjects({ match, where, prefix, limit, perSubject })` returns `[{ subject: { type, key }, items }]`.

### The `remember` tool (`agentWrites`)

```yaml
memory:
  agentWrites:
    scopes: [user]        # required: the scopes the model may write
    maxPerRun: 3          # default 5, max 50 per node per run
    keyPrefix: prefs/     # default agent/
    attrs: { source: agent }   # fixed attrs; override the model's
    ttl: 30d
```

This gives the agent a `remember({ scope, key, value, attrs? })` tool. `scope` is required and limited to the listed scopes. Writes go through the same engine as the `memory` node — size and scope limits, secret detection, replay safety — and are attributed to the node. Errors come back to the model as `{ ok: false, error: "MEMORY_SECRET_DETECTED", … }` rather than failing the run. `keyPrefix` may not be empty. Allowing `org` or `project` scope draws a `MEMORY_AGENT_WRITES_WIDE` warning: whatever the model stores there — including text injected into its context — is recalled by every user and graph in that scope.

`forget: true` adds a `forget({ scope, key })` tool that deletes one of the agent's own notes (a key under `keyPrefix`) in the same scopes. It counts toward `maxPerRun` with `remember`.

### Notes a node keeps between runs (`with.memory.node`)

An agent that has to work out how to use a script does it again on every run. With `node`, it can keep what it learned, and each note is checked against the files it is about:

```yaml
- id: analyze
  type: agent
  with:
    prompt: "…"
    memory:
      node:
        key: hair-analysis            # the notes' name; renaming the node keeps them, a new key starts fresh
        tools:                        # optional: tool name → its files, relative to the folder the agent runs in
          overlay: [scripts/overlay.py, "scripts/lib/**"]
          color: [scripts/color.py]
```

**Before the run.** Every declared tool is hashed (SHA-256 of each file's path and bytes) in the folder the agent runs in, so a node in a worktree is checked against that worktree. MCP tools the node has are tracked automatically by name, description and input schema. A note is current while every tool it is about still has the hash it was saved with; no model decides. The system prompt then gets, as hints to verify and never commands:

- current notes, pinned first and then oldest first, up to about 500 tokens (the names of any left out are listed);
- up to three outdated notes, one short line each, with what changed.

A change to one script therefore outdates that script's notes and no others. Outdated notes are kept: put the script back and they are current again. A missing file, or a tool removed from `tools`, also makes its notes outdated. Editing the prompt doesn't. A missing file raises a `MEMORY_NODE_TOOL_UNREADABLE` run issue.

**Saving.** The agent gets a `save_note({ name, note, about })` tool. `about` is required: up to four of the node's tools, or `[]` for a note that holds whatever the tools do. An existing name replaces that note, and a note that wasn't shown is returned before it can be replaced. Notes are stored only when the node succeeds; a failed node leaves nothing behind, and notes saved before a pause survive the resume. Files are hashed again at that point, and a note about a tool that changed during the run is stored as outdated. If two parallel runs save different notes under one name, both are kept (`usage`, `usage-2`). Limits: 3 notes per run, 30 per node, 1 KB each; over 30, outdated notes go first.

**Who sees them.** Notes are shared by everyone who runs the flow in the project, and belong to the top-level flow: a subgraph used by two flows learns separately in each. Give every node, including those in subgraphs, its own `key` (a repeat within one graph is `MEMORY_NODE_KEY_DUPLICATE`). Nothing that skips the hash check can read them: they are not part of recall, `search_memory`, `ctx.memory`, memory nodes or consolidation. A [sandbox profile](#sandbox-profiles-and-memory) must list `node` under `memory`. `node` can't be set in `AGENT.md`.

**What it can't see.** A file you didn't declare can change without outdating anything, and so can an MCP server that behaves differently behind the same definition. The agent picks `about`, so a wrong pick can outlive a change. Globs and folders skip what running a script leaves behind (`__pycache__`, `*.pyc`, `node_modules`, `.git`, `.flowgraph`, `.DS_Store`).

`flowgraph memory notes <graph>` lists each node's notes with their status, author and date. Runs emit `memory.notes` (counts, and what is outdated and why; no note text) and a `memory.write` with scope `node` for each stored note, with an `undoId` when the host keeps an undo journal. Notes are stored under the reserved project `@node:<project>` with no schema change. A server from before this feature would keep them as ordinary flow memory, so the client asks first and fails with `MEMORY_NODE_UNSUPPORTED`; a custom `MemoryBackend` opts in with `supportsNodeNotes()`.

### `search_memory` (`tools.search`)

```yaml
memory:
  tools:
    search: { scopes: [agent, graph], prefix: lesson/, limit: 10 }   # or search: true for the default scopes
```

Recall decides up front what the model sees; `search_memory({ prefix?, attrs?, scopes?, limit? })` lets it look things up during the run. It reads like `ctx.memory.search` (narrowest scope first, each key once), limited to the listed scopes and under the fixed `prefix`, at most `limit` items (default 10, max 50). Results come back as `{ ok, note, items: [{ key, scope, value, attrs, updatedAt }] }`, labelled as data, not instructions.

### Memory defaults in `AGENT.md`

An agent definition can carry `memory:` in its front-matter with the same fields as `with.memory` (`recall`, `agentWrites`, `tools`, `maxTokens`, `maxItems`). (`node` is the exception: notes belong to a node.) Every agent node that uses the definition starts from them, and each field the node sets in its own `with.memory` replaces the definition's. Without `runtime.memory` in the graph, only run-scope parts of these defaults work.

### Sandbox profiles and memory

A node under a [sandbox profile](./02-graph-spec.md#sandbox-what-a-node-may-reach) may use run memory, and long-term memory only in the scopes its profile lists:

```yaml
sandboxes:
  triage:
    read: [.]
    memory: { read: [graph, agent, project], write: [agent] }   # omitted: run memory only
```

`node` in either list allows an agent node [its own notes](#notes-a-node-keeps-between-runs-withmemorynode); under `read` alone it can use but not save them. Without it, a node with `with.memory.node` fails with `MEMORY_SCOPE_FORBIDDEN`. Writable scopes are readable too. Default reads skip scopes the profile does not allow; naming one, or writing outside `write`, is `MEMORY_SCOPE_FORBIDDEN` (returned to the model as a tool error by `remember`, `forget` and `search_memory`). Nested profiles all apply, as for paths.

### Pinned items and eviction

When a graph, agent or subject scope is full, the item used least recently goes first. "Used" means written or read: a `get`, a search or a recall marks an item as read (at most once an hour per item, best effort). An item with the attr `pinned: true` is never evicted and comes first in recall, ahead of nearer scopes. If pinned items alone fill a scope, a new key there fails with `MEMORY_SCOPE_FULL` instead of evicting them. Org and project scopes still reject when full, pinned or not.

### Secrets

Writes are refused with `MEMORY_SECRET_DETECTED` when the value, key or attrs look like a credential (well-known token shapes and `runtime.secrets.redact` patterns), and also when they contain a secret value the run has resolved (6 characters or more, the same length from which redaction masks it inside text), even if it matches no pattern.

### Undo and the org review queue

A host can keep an undo journal and a review queue (`compileGraph(…, { memory: { backend, identity, review } })`). `openSqliteBackend` and `openPostgresBackend` return `review` stored next to memory; `createInMemoryReviewStore()` is the process-local one.

- **Undo.** With a journal, every committed long-term write records the item as it was, and its `memory.write` event carries an `undoId`. `undoMemoryWrite(backend, review.journal, undoId)` puts the earlier value and attrs back (or deletes a key the write created). It fails with `MEMORY_UNDO_CONFLICT` when the item has changed since, and each entry is used once.
- **Org proposals.** With a proposal store, the builtin `remember` and `forget` tools do not write to org scope directly. They queue a proposal, emit `memory.proposal`, and tell the model the change is waiting for review. Someone in the org applies it with `approveMemoryProposal(backend, review.proposals, id, by)` or drops it with `rejectMemoryProposal`. Every other write, including agent writes to other scopes and code calling `ctx.memory.put("org", …)`, applies at once and can be undone.
- Undo entries and resolved proposals are swept after seven days (`MEMORY_REVIEW_RETENTION_MS`); pending proposals stay until someone resolves them.

### Consolidation

Memory that grows by small notes (`lesson/…`, `finding/…`) can be merged into one summary with the memory node's `consolidate` op, usually in a maintenance graph that asks a model to write the summary ([examples/memory-consolidation](../examples/memory-consolidation/)):

```yaml
- id: read
  type: memory
  with: { op: search, flow: triage, scopes: [graph], prefix: lesson/, limit: 200, output: { to: items } }
# … an agent node writes state.summary from state.items …
- id: merge
  type: memory
  with:
    op: consolidate
    flow: triage                 # another flow in this project; omit for this one
    scope: graph                 # graph, agent (with agent: <name>), project, or org (needs allowOrg: true)
    prefix: lesson/
    key: lesson/summary
    value: "{{ state.summary }}"
    from: "{{ state.items }}"    # mark only these, and only if unchanged since the read
    grace: 7d                    # default
```

The summary is written with attrs `source: consolidation` and `consolidatedFrom: <n>`. Each merged item is not deleted: it gets `consolidatedInto: <summary key>` and a TTL of `grace`, so recall, `search` and `search_memory` skip it at once and the sweep removes it after the grace period. Pinned items are never merged, and an item changed after the read is reported under `skipped`. The op returns `{ scope, key, version, consolidated, skipped, removeAfter }`. One run reads at most 200 items; run it again for more (the earlier summary is read and folded in).

Until the grace period ends, `flowgraph memory unconsolidate <graph> --key lesson/summary [--flow triage]` (or `undoConsolidation` in code) puts the items back with their earlier expiry and removes the summary.

`flow:` and `agent:` on `search` and `consolidate` point the node at another flow's graph memory or an agent's memory in the same org and project; sandbox limits still apply.

### Memory on a server (`/v1/memory`)

A server with durable memory (`FLOWGRAPH_MEMORY_BACKEND=sqlite` or `postgres`) serves it to other hosts. `createHttpMemoryClient({ baseUrl, token })` from `@flowgraph/core` returns a `backend` and `review` to pass to `compileGraph`, plus `undo`, `listProposals`, `approve` and `reject`.

| Route | Purpose |
|---|---|
| `GET /v1/memory/capabilities` | What the server's memory supports: `{ nodeNotes: true }` |
| `POST /v1/memory/get`, `/list`, `/write`, `/similar` | Backend reads and writes |
| `POST /v1/memory/threads`, `GET /v1/memory/threads/:id` | Thread bindings |
| `POST /v1/memory/undo/:id` | Undo a write (the server records an undo entry for each write) |
| `GET`/`POST /v1/memory/proposals`, `GET /v1/memory/proposals/:id` | List or queue org proposals |
| `POST /v1/memory/proposals/:id/approve`, `/reject` | Resolve a proposal |

Every tuple must be in the caller's org, and user rows only the caller's own (`MEMORY_SCOPE_FORBIDDEN` otherwise). The server uses its own clock, caps limits at its defaults, records the caller as the writer, and keeps op ids per org. Any member of the org may approve or reject proposals; finer roles are not part of this release.

### `ctx.store` (LangGraph Store) compatibility

`ctx.store` keeps working as a graph-scoped view onto the memory runtime: namespaces become key prefixes, so two graphs never see each other's `ctx.store` items.

- By default (when `runtime.memory` is omitted or `backend: memory`), `ctx.store` is process-local and lost on exit.
- When `runtime.memory` uses `backend: checkpoint`, `ctx.store` and `ctx.memory` share the durable checkpoint database.
- `compileGraph(…, { store: "none" })` disables `ctx.store`.
- A `BaseStore` instance passed as `compileGraph(spec, { store })` is used as-is.

The pre-v1 `runtime.store` YAML field was removed; use `runtime.memory` (or run `flowgraph migrate`).

### Hosts

| Host | sqlite | postgres | memory |
|---|---|---|---|
| CLI (`flowgraph run/resume`) | durable, same `.db` file as checkpoints | durable, same database as checkpoints (`runtime.checkpoint.path` or `DATABASE_URL`), one connection pool | ephemeral |
| `compileGraph` | pass `memory: { backend, identity }` from `openSqliteBackend(path)` in `@flowgraph/checkpoint-sqlite` | pass `memory: { backend, identity }` from `openPostgresBackend(url)` in `@flowgraph/checkpoint-postgres` | `memory: "ephemeral"` |
| `@flowgraph/testing` | — | — | fresh ephemeral backend per compile |
| server | `FLOWGRAPH_MEMORY_BACKEND=sqlite`: a local file (`FLOWGRAPH_MEMORY_SQLITE_PATH`, default `<graph store>/memory.db`); needs `@flowgraph/checkpoint-sqlite` installed | `FLOWGRAPH_MEMORY_BACKEND=postgres`: the `DATABASE_URL` database, sharing the checkpointer's pool | default (`FLOWGRAPH_MEMORY_BACKEND=memory`): `runtime.memory` graphs fail to compile; `ctx.store` is one in-process backend shared by the service (capped at 50,000 items, oldest inserted evicted first across all graphs), with a view per graph keyed by `metadata.name` — two uploaded graphs with the same name share one `ctx.store` |

The server's runtime `checkpoint.backend` comes from its own config, not the uploaded graph. Who memory belongs to depends on the server's auth mode ([server README](../packages/server/README.md#auth)). With OIDC, each run writes as its caller (`org` from the token, `project` from a configured claim or `FLOWGRAPH_PROJECT`, `user` = the token subject), and only that caller can resume the thread. With the single shared token, or with auth off, every run on one server shares a single identity: `FLOWGRAPH_ORG` (required; with `FLOWGRAPH_MEMORY_BACKEND=postgres` or `sqlite` and no org the server refuses to start), `FLOWGRAPH_PROJECT` (default `local`) and `FLOWGRAPH_USER`. Either way, `ctx.store` in a server run is scoped to the same identity. On the default backend, a `runtime.memory` graph fails with `MEMORY_BACKEND_UNAVAILABLE` and a pointer to `FLOWGRAPH_MEMORY_BACKEND`. None of this applies to the CLI: local runs keep memory in the checkpoint file and never need the server. Plain graphs (no `runtime.memory`) keep the in-process `ctx.store`.

> **Running more than one server replica?** Use `FLOWGRAPH_MEMORY_BACKEND=postgres`. With `sqlite`, each replica writes its own local file even when checkpoints are in a shared Postgres `DATABASE_URL`, so memory silently splits per replica: a run resumed on another replica, or the next run of the same graph, does not see what the first one wrote. Checkpoint thread deletion on that shared database re-checks the thread is still finished before removing it, so a replica that has marked the thread active is not swept by another replica. An active thread whose run stopped without recording a status is treated as abandoned once it has had no checkpoint for `activeTtl` (default 7 days); see [07 — Abandoned active threads](./07-runtime-and-execution.md#abandoned-active-threads).

Hosts that show memory to the people who own it can list it with `browseMemoryItems(db, { org, scopes, project, graph, prefix, limit, offset })` from `@flowgraph/checkpoint-sqlite`: every live item across scopes and threads, newest first, each with its derived `scope`. It is a host API, not part of `ctx.memory`, which stays bound to one run.

`compileGraph` never falls back to in-memory silently: `runtime.memory` without a durable host backend is a compile error, and `flowgraph validate` reports the same problem (`MEMORY_BACKEND_UNAVAILABLE`) before you run.

Validation codes: `MEMORY_BACKEND_UNAVAILABLE`, `MEMORY_BACKEND_EPHEMERAL` (warning), `MEMORY_STORE_AND_MEMORY`, `MEMORY_LIMIT_EXCEEDS_CAP`, `MEMORY_NOT_CONFIGURED`, `MEMORY_SUBJECT_UNDECLARED`, `MEMORY_SUBJECT_TYPE_MISMATCH`, `MEMORY_RECALL_ID_DUPLICATE`, `MEMORY_SCOPE_IMPLICIT` (warning; the write still goes to `user` scope), `MEMORY_AGENT_WRITES_WIDE` (warning). Runtime error codes are prefixed in the message (`MEMORY_VERSION_CONFLICT: …`). Examples: [self-healing](../examples/self-healing/) and [react-factory](../examples/react-factory/).

### Storage

Both durable backends use the same tables and the same write engine, and pass the same conformance suite (`describeMemoryBackendConformance` in `@flowgraph/testing`):

| Table | Holds |
|---|---|
| `fg_memory_items` | one row per item: scope tuple, key, JSON value, attrs, version, timestamps, expiry |
| `fg_memory_ops` | replay records: op id, result, write fingerprint |
| `fg_memory_threads` | thread → scope bindings (insert-only) |
| `fg_memory_meta` | last sweep time |
| `fg_graph_names` | graph name → owning principal, per org (server graph-name ownership) |
| `fg_thread_owners` | thread id → principal that started it (server thread ownership, next to the checkpoints) |
| `fg_schema_migrations` | applied migrations per component |

Each write is one transaction. On sqlite it is an immediate transaction on the file (other processes wait up to `busy_timeout`, 5 s). On Postgres it first takes a transaction-scoped advisory lock on the write's scope — for subject scope, on every subject of that type in the project, since a new subject may evict others — and then on its op id, and reads the row `FOR UPDATE`; increments, appends, compare-and-set, the subject cap and op-id dedupe are atomic across connections and hosts, and a deadlock or serialization failure is retried. Memory transactions always run at `READ COMMITTED`, whatever the database's default isolation level. Postgres tables go in the checkpointer's schema (`openPostgresBackend({ connectionString, schema })`, default `public`). Values are stored as `json` (key order preserved) and attrs as `jsonb`, whose containment match is type-exact like sqlite's (`2` never matches `"2"`); text sorts bytewise (`COLLATE "C"`) on both.

The per-type subject cap and `similarSubjects` without tags read the covering index `fg_memory_subject_keys (org, project, subject_type, subject_key, updated_at …)`: the cap lists distinct live subjects of the type, and cross-subject search picks the newest subjects from the index before reading only their rows. Both are proportional to the number of subjects of that type, not to the total item count.

**Sweeping.** Expired items stay invisible to reads and are deleted by a sweep, which also drops replay records older than 30 days (`MEMORY_OP_RETENTION_MS`). `openSqliteBackend` and `openPostgresBackend` sweep on open when the last sweep was more than an hour ago (one host claims each interval on Postgres; `maybeSweepPostgres(memory, intervalMs)` does the same for your own timer). Long-running hosts call `startMemorySweeper(backend, { intervalMs, opsRetentionMs })` from `@flowgraph/core` (the server does this hourly, `FLOWGRAPH_MEMORY_SWEEP_MS`, and on Postgres sweeps through the same claim, so one replica sweeps per interval); it never overlaps runs and does not keep the process alive. Intervals run from 1 s to 2³¹−1 ms (about 24.8 days, the longest a Node timer waits); a longer one throws, as does a longer `FLOWGRAPH_MEMORY_SWEEP_MS` at server startup. Postgres sweeps delete in batches and skip rows a writer holds. A replay record must outlive the longest a thread can stay paused and still be resumed; raise `opsRetentionMs` if threads wait longer than 30 days. On Postgres the claim is a transaction-scoped advisory lock that a host only tries for, never waits on: if a host stalls while holding it (a hung connection inside an open transaction), no other replica sweeps until that transaction ends, and expired rows pile up (reads still hide them). Postgres ends such a session when `idle_in_transaction_session_timeout` is set; otherwise find it in `pg_stat_activity` and terminate it.

**Upgrading.** Memory schema migrations run automatically when the sqlite file or Postgres database is opened, and are forward-only; a database migrated by a newer flowgraph is refused by an older one. On Postgres, `openPostgresBackend` runs the checkpointer's table setup and the memory migrations under a per-schema advisory lock, and the migrations run in one transaction, so any number of hosts can start together on a fresh database or schema; each migration is applied once. A host waits up to 60 s for another host's setup (`setupLockTimeoutMs`; the server reads `FLOWGRAPH_SETUP_LOCK_TIMEOUT_MS`), then fails with a `FLOWGRAPH_SETUP_LOCK_TIMEOUT` error; if a setup host dies mid-setup, the next one finishes the job. The setup lock is a session-level advisory lock, so connect through session pooling: PgBouncer in transaction (or statement) mode hands each statement a different server connection, which neither holds nor releases the lock reliably. Point `DATABASE_URL` at Postgres directly or at a session-mode pool. Migrations use plain `CREATE INDEX` inside that transaction (not `CONCURRENTLY`, which cannot run in one); the memory tables are new in this release, so no large table is locked. Copy the `.db` file (with the run stopped), or back up the Postgres schema, before upgrading flowgraph so you can roll back. Memory schema 3 adds the covering subject index and, on sqlite, renames `fg_threads` and `fg_meta` to `fg_memory_threads` and `fg_memory_meta`; anything that read those tables directly must use the new names. Memory schema 4 adds `fg_graph_names`. Memory schema 5 adds `fg_thread_owners`. Replay ids are derived from the write. The existing `fg_memory_ops.op_id` and `fingerprint` columns store them, and there is no new migration. Rows written by an older build used a positional id (sha256 of thread, checkpoint namespace, task, node and write index). A nested node was stored under that node's own id, and a tool call under the outermost agent's checkpoint namespace and node id, at the write number that attempt assigned across its tool calls in call order. A resume looks those older ids up when the new id misses. A tool call adopts only the row at its own write number, and a row already adopted in the attempt is not adopted again. Otherwise a resume adopts the row with the same fingerprint — the Nth such row when the attempt repeated that write, including an `opId~fingerprint` row saved because a retry at that index made a different write — copies it under the new id, and does not apply it again. A reordered, longer or shorter retry therefore does not double-apply those writes. The lookup stops after 8 missing indexes in a row, or 1024 indexes, and reads them in batches. Once an attempt has found no positional rows, later writes in that attempt skip the lookup. Rows from memory schema 1 have a null fingerprint and still do not match, so a run interrupted before that migration and resumed now re-applies the interrupted node's writes once; finish or abandon those runs before upgrading. After that one re-apply the new replay id is recorded, and a further resume dedupes.

`format('{1}, {0}', 'Ada', 'Hello')` supports positional placeholders as well as sequential `{}` placeholders. `duration('1h 30m')` returns milliseconds (units: `ms`, `s`, `m`, `h`, `d`).

Array callbacks in YAML use expression strings: `map(state.rows, 'item.price * state.factor')`, `filter(state.rows, 'item.active')`, and `find(state.rows, 'item.id == input.id')`. The pipe form takes the callback as its argument: `state.rows |> map('item.price')`. Each callback sees the current `item`, zero-based `index` and the outer scope, with the same own-property restrictions as other expressions. JavaScript arrow functions are not part of the expression grammar.

`range(n)` returns `0` to `n - 1`; `range(start, end, step)` stops before `end`. Both return at most 10,000 items.

An undeclared run input key is rejected with `INPUT_INVALID` before the run starts: declare intended keys in `inputs` or `state.channels`. Input that a `run:before` hook replaces is held to the same rule, so a replacement with an undeclared key fails the run with `INPUT_INVALID`. Unknown `runtime.hooks[].on` values fail validation.

Array callback source must be a quoted literal inside the expression. Runtime strings from input/state and concatenated strings are rejected. Literal callback bodies (including nested callbacks) participate in expression validation and secret/reserved-channel checks. A hook verb is checked against its event. `node:before` and `agent:beforeToolCall` take `allow`, `deny`, or `interrupt`. `node:error` takes `retry`, `continue`, `fail`, or `route:<node>`. `node:after` and `state:beforeUpdate` take `redact`. `where` accepts only `nodeId`, `nodeType`, `tool`, and `channel`.
