# 03 — Node Types

A node is a unit of work. Every node resolves through the **Node Registry** ([Architecture §3](./01-architecture.md#3-the-node-registry)) from its `type` string to a `NodeFactory`. This doc specifies the built-in node types and the contract for custom ones.

## 0. Common node contract

Regardless of type, every node:

- has a unique `id`, optional `name`/`description`, and optional `notes` (freeform markdown for authors; ignored by the engine);
- may declare an `input` (any value; `{{ … }}` templates render at every depth) as its one input path, and a `when` guard;
- **auto-saves its result to `state.outputs.<nodeId>`** unless `with.output` is `none` (see [02 §8](./02-graph-spec.md#8-input--output-mapping)); optional `output.to` / `output.map` are projections for shared/typed channels, written alongside the raw result unless `raw: false`; each run replaces the node's previous `state.outputs.<nodeId>`;
- may set `retry`, `timeout`, and `on.error` behavior;
- is wrapped by the runtime middleware (events, hooks, OTel, retry/timeout — see [01 §4](./01-architecture.md#4-runtime-composition));
- returns a **NodeResult**: either a partial state update, or a `Command` (control-flow directive: go to node X, update state, or interrupt).

```ts
type NodeResult =
  | { update?: Partial<GraphState> }                       // merge into channels (via reducers)
  | { command: { goto?: string | string[]; update?: Partial<GraphState> } }
  | { interrupt: { reason: string; payload: unknown } };   // pause for HITL
```

Node **capabilities** are declared by the factory so the compiler/runtime can reason about them:

```ts
interface NodeCapabilities {
  sideEffecting?: boolean;   // mutates the outside world (affects retry/replay safety)
  streaming?: boolean;       // emits incremental output events
  interruptible?: boolean;   // may raise HITL interrupts
  routing?: boolean;         // returns control-flow commands
  terminal?: boolean;        // deliberately ends execution
}
```

---

## Failure endings — `fail`

Use a `fail` terminal to end an invocation as failed with a reason. Routing to
`END` declares successful completion, including when a gate's rejection route
points there. Route a rejected decision to a failure terminal explicitly:

```yaml
apiVersion: flowgraph/v1
kind: Graph
metadata: { name: review-outcome }
nodes:
  - id: review
    type: hitl
    with:
      mode: approve
      message: Ship this result?
      routes: { approved: END, rejected: reject }
  - id: reject
    type: fail
    with:
      reason: Review rejected by owner
edges:
  - { from: START, to: review }
```

`with.reason` is required and supports templates against the node's state and
input. A failure terminal needs no outgoing edge. It returns status `error` with
`error.code: FLOW_FAILED` and the rendered reason as its message. The CLI exits
`1`; JSON/stream clients receive the same code and reason in `run.error`.

Intentional failure endings bypass node retries and error recovery, including
`on.error: continue`, error routing on the `fail` node itself and hook vetoes.
They propagate through map items, agent tools and workers. Successful branches
still use `END` and exit `0`. Programmatic handlers can use the same ending by
throwing the exported `FlowFailureError(reason)`.

**Returning a failure to the caller.** A `fail` inside a subgraph ends the child
run. When the calling `subgraph` node (or a map body that is a subgraph) declares
`on.error: route:<node>`, the run goes to `<node>` instead of ending, and
`{{ lastError }}` there holds the subgraph node's id, `code: FLOW_FAILED` and the
child's reason. That is the supported way for a subgraph to hand a failure back.
Without a route, under `on.error: continue`, or through a `node:error` hook, the
child's `fail` still ends the whole run.

```yaml
- id: design
  type: subgraph
  uses: ./design.graph.yaml        # ends with type: fail when its lint fails
  on: { error: route:needs-attention }
- id: needs-attention
  type: http
  with:
    url: "{{ secret.TEAMS_WEBHOOK_URL }}"
    body: { text: "{{ lastError.nodeId }} needs attention: {{ lastError.message }}" }
```

---

## 1. `agent` — LLM agent node (hub & spoke)

An LLM-driven agent that runs a tool-calling loop. **This is the hub in hub-and-spoke**: other nodes and skills are exposed to it as callable tools (spokes). It decides which to call, loops until done, then writes its result back to state. Backed by a pluggable **provider** (see [08 — Providers](./08-providers.md)).

```yaml
- id: implement
  type: agent
  provider: claude                 # claude | cursor | langchain | <registered>  (defaults from config)
  model: claude-sonnet-4.5         # optional; provider-specific
  input:
    task: "{{ state.currentTask }}"
  with:
    # Reusable agent definition (AGENT.md) — body becomes the system prompt.
    # Optional; see [16 — Agents](./16-agents.md). Node-level `system` is appended after it.
    agent: ./agents/code-reviewer   # or an imports alias
    system: "Also prefer short answers."   # optional extra instructions
    prompt: "Task:\n{{ input.task }}"

    # --- hub & spoke: expose tools the agent may call ---
    tools:
      - skill: run-tests           # a skill becomes a tool
      - skill: search-codebase
      - node: open-pr              # another graph node exposed as a tool
      - builtin: [Read, Edit, Bash]  # provider-native tools (e.g. Claude Agent SDK tools)
      - mcp: "@acme/mcp-jira"      # an MCP server's tools

    # --- structured output contract (optional) ---
    schema:                        # JSON Schema draft-07 data contract (docs/05); enforced on the result
      type: object
      properties:
        filesChanged: { type: array, items: { type: string } }
        summary:      { type: string }
      required: [summary]

    outputRepairs: 2               # re-prompt with the validation errors up to 2 times (0–5, default 0)

    # --- agent loop controls ---
    maxSteps: 25                   # tool-call iterations before forced stop
    maxTokens: 200000
    permission: auto               # auto | ask | deny  (tool-use approval policy; "ask" ⇒ HITL)
    thinking:                      # optional reasoning control; see docs/08 §3–4
      effort: high                 # Claude: low | medium | high | xhigh | max
      mode: adaptive               # Claude: adaptive | enabled | disabled
      # budgetTokens: 8000         # Claude: fixed budget (mode: enabled); 0 = off
      # modelParams: { reasoning: high }   # Cursor: model.params from Cursor.models.list()

    # output omitted → writes state.outputs.implement automatically
    # output: { to: implementation }   # optional shared/typed channel (additive)
    # output: none                     # side-effect only; write nothing
```

### Hub & spoke semantics

- The agent runs **inside a single graph node**. Its internal tool-calls do **not** create graph edges; they are intra-node steps. This keeps the graph topology readable while allowing rich agent behavior.
- A tool that is a **skill** or **node** is invoked through flowgraph's runtime, so tool-calls still emit events/traces (nested spans under the agent span) and respect contracts.
- A `node` tool may be any node type except `map` (a map is expanded into the graph when it is compiled; put it in a `subgraph` and expose that instead). The model's arguments become the node's input. An interrupt anywhere below a node tool (an asking agent, a `hitl` node, a node inside a subgraph or map item it runs, or a node tool it calls in turn) saves the replay entries of the whole top-level node, so on resume every model turn and tool result already produced is reused and only the approved call runs. A reused tool result must have been recorded for the same tool name and arguments; if the model asks for a different call at that point the run fails with `REPLAY_MISMATCH` rather than reusing it.
- `permission: ask` raises a **HITL interrupt before every tool call** on that node. `permission: deny` blocks all tool calls. `permission: auto` allows tools unless a hook vetoes or interrupts. A node without `permission` uses the host's default (`runConfig.permission` in `compileGraph`, inherited by embedded subgraphs), which is `auto` unless the host sets `ask` or `deny`. The host value is only a default, not a ceiling: a node that sets `permission: auto`, or a Claude provider with `permissionMode` such as `bypassPermissions`, still runs tools without asking. Gate untrusted graphs with `runtime.hooks`, a node policy, or by rejecting those settings before compiling.
- Approval (`permission: ask`, or an `agent:beforeToolCall` hook that applies to the node) only covers tools that pass flowgraph's tool gate: function, skill, node and MCP tools on every provider, and every tool on LangChain and Deep Agents. A node that asks for approval while its provider runs tools the gate never sees is refused, by `flowgraph validate` and compile and again by the node before any call, with `APPROVAL_UNSUPPORTED`: on Claude when it lists native builtins (`tools: [{ builtin: [...] }]` that are not mapped onto a registered `@flowgraph/tools-fs` tool); on Cursor whatever tools it lists, since Cursor's own shell, edits and search always run, unless the only approval is an `agent:beforeToolCall` hook scoped with `where.tool` to one of the node's flowgraph tools; and on a local CLI provider always, even a best-effort one. On Claude, give such a node flowgraph function tools (for files, `@flowgraph/tools-fs`); otherwise use a provider that routes every tool through flowgraph.
- `thinking` sets reasoning per node and overrides the provider's `thinking` field by field (Cursor `modelParams` merge key by key). Each field maps onto one SDK option: `mode` and `budgetTokens` onto Claude's `thinking` object (as a pair: a node that sets either replaces both provider defaults), `effort` onto Claude's `effort`, and `modelParams` onto Cursor's `model.params`. A provider that cannot honor a field fails `flowgraph validate` and compile with `PROVIDER_CONFIG_ERROR`, and the node fails with `PROVIDER_THINKING_UNSUPPORTED` before any call, rather than ignoring it. The LangChain adapter supports none of these fields; use `providers.<name>.options` there. See [08 — Providers](./08-providers.md).
- `outputRepairs` (0–5, default 0) applies when the reply does not match `with.schema`, with any provider. The node sends the provider another turn whose prompt repeats the task, shows the rejected reply and lists the validation errors, with no tools. It checks the new reply and repeats up to `outputRepairs` times; if the last reply still fails, the node fails with `AGENT_OUTPUT_INVALID`. A provider that checks its own output and throws `AGENT_OUTPUT_INVALID` gets the same repairs. Each repair is a model call, counted in usage and budgets, and emits an `agent.step` event with `type: "output.repair"`, the attempt number and the errors. Repair turns are kept for replay, so a resumed node does not repeat them. The Cursor adapter's own `outputRepairs` (default 2) runs first, inside each call. An invalid schema (`AGENT_SCHEMA_INVALID`) is never repaired.
- Per-tool gates use `runtime.hooks` on `agent:beforeToolCall` (e.g. require approval only for `fs_write`). See [11 — Local Tools](./11-local-tools.md).
- In CI, interrupt behavior is governed by the host: `--on-interrupt`, or `onInterrupt` in run options (default `fail`).
- When a richer, *visible-in-the-graph* decomposition is wanted, use a `router` + explicit nodes or a `subgraph` instead of (or in addition to) agent tools. The two compose.

### Provider mapping

`provider: claude` ⇒ `@anthropic-ai/claude-agent-sdk` `query()` loop; `provider: cursor` ⇒ `@cursor/sdk`; `provider: langchain` ⇒ a bound `ChatModel` with tool-calling. Provider-specific knobs are namespaced (see [08](./08-providers.md)). Built-in tool names like `Read/Edit/Bash` are provider-native and validated against the chosen provider's capabilities at compile time.

### Image inputs

The stock LangChain adapter can send images to a vision-capable model without a
custom provider. `with.images` accepts workspace paths, HTTP(S) URLs, base64 data
URLs, or Artifact records. A template may resolve to an Artifact or a list:

```yaml
- id: inspect-capture
  type: agent
  provider: langchain
  model: your-vision-model
  with:
    prompt: Check this screenshot for layout defects.
    images: "{{ state.outputs.capture.artifacts }}"
```

For per-image controls, use an object such as
`{ path: screenshots/result.png, detail: high, estimatedTokens: 2048 }`.
`detail` is `auto` (default), `low` or `high`. Context fitting reserves 1,024 tokens
per image by default; set `estimatedTokens` for your chosen model and image size.
These are estimates; actual usage comes from the provider.

Images are resolved at agent start and copied into immutable, checksummed
workspace snapshots. History and replay retain Artifact references, not base64;
the adapter materializes bytes into user-message image blocks for model calls.
History trimming drops image inputs together with their turns. To inspect an
artifact produced during a tool loop, route to a subsequent agent node with that
artifact in `with.images`. Snapshot cleanup follows workspace file cleanup,
independently of checkpoint retention.

PNG, JPEG, GIF and WebP inputs are supported. Each file is limited to 20 MiB;
a model call can retain at most 16 images and 50 MiB in total. File paths must
stay inside the workspace, including after resolving symlinks. URLs are fetched
through the host's outbound HTTP policy, including redirect and size checks.
Untrusted server graphs use inline image data or HTTP sources; local file inputs
are refused, while resumed history can read its own thread's image snapshots.

Adapters advertise `capabilities.imageInput`. Unsupported adapters fail before
invocation instead of silently dropping images. Select a model that supports
vision on the chosen adapter; provider-specific model limits still apply.

The LangChain, Claude and Cursor adapters support image input. Only LangChain
sends history as real chat turns (`capabilities.contextMessages`). Claude and
Cursor receive history as a text transcript, so they take images on the current
prompt only: a node whose `with.context.history` holds images from earlier turns
fails with `PROVIDER_IMAGE_INPUT_UNSUPPORTED` on those adapters instead of
dropping the older images. See [08 — Providers](./08-providers.md).

---

## 2. `skill` — invoke a declared skill

Runs a **skill**: a portable, contract-bearing unit defined by a `SKILL.md` file (front-matter + body). The skill declares its inputs/outputs and environment dependencies; flowgraph validates the contract and runs a **preflight** to confirm the env can execute it. Full spec: [04 — Skills](./04-skills.md).

```yaml
- id: file-bug
  type: skill
  uses: ./skills/create-jira-bug      # path | imported alias | published package
  input:
    project: "{{ config.vars.jiraProject }}"
    summary: "{{ state.summary }}"
  with:
    output: { to: ticket }            # map skill's declared outputs into state
```

- `uses` resolves to a skill (by alias from `imports`, relative path, or package).
- The skill's declared **input contract** is validated against the provided `input`.
- The skill's declared **output contract** (`outputs`) is validated against what it returns (failing with `SKILL_OUTPUT_INVALID` on mismatch) and mapped via `output`.
- If the skill's `env` requirements are unmet, compilation/preflight fails with a precise "missing `JIRA_TOKEN`" / "requires `git` on PATH" message ([04 §Preflight](./04-skills.md#5-preflight--environment-checks)).
- Skills are either **executable** (a TS/JS handler) or **command-based** (spawn a CLI) — see [04 §Skill kinds](./04-skills.md#3-skill-kinds).

---

## 3. `router` — intelligent / rule-based routing

A node whose job is to **choose the next node(s)** based on state/output. Routing can be rule-based (expressions) or model-based (an LLM picks among labeled routes). The router's `with.routes` is the source of truth: at runtime it returns a `Command{ goto }` that jumps to the matched target. You do **not** need a duplicate `branch` edge in `edges` for the router to work (and any static fan-out from a router is ignored so it cannot race the decision).

```yaml
nodes:
  - id: route-by-result
    type: router
    with:
      mode: rules                    # rules | model
      input: "{{ state.testResults }}"
      routes:
        - name: passed
          when: "{{ state.testResults.failed == 0 }}"
          to: open-pr
        - name: failed
          when: "{{ state.testResults.failed > 0 }}"
          to: fix-loop
        - name: flaky
          when: "{{ state.testResults.flaky }}"
          to: rerun-tests
        - name: default
          default: true
          to: needs-human

edges:
  - { from: START, to: route-by-result }
  # No outgoing edge from route-by-result — destinations come from with.routes.
  - { from: open-pr, to: END }
  - { from: fix-loop, to: END }
  - { from: rerun-tests, to: END }
  - { from: needs-human, to: END }
```

Model-based routing:

```yaml
- id: classify-intent
  type: router
  provider: claude
  with:
    mode: model
    input: "{{ state.userMessage }}"
    instruction: "Pick the route that best matches the user's intent."
    routes:
      - name: billing
        description: "Questions about invoices/payments"
        to: billing-flow
      - name: technical
        description: "Bug reports / how-to"
        to: tech-flow
      - name: default
        default: true
        to: fallback
```

- `routes` is an ordered list. Each rules entry has exactly one of `when` or `default: true`. The first matching `when` wins; a throwing `when` fails the run. No match and no default fails with `NO_MATCH`. Model entries need a unique `name` and do not take `when`.
- A route's `to` is a node id or `END`. A route to `START` is rejected by `flowgraph validate` and `compileGraph` (`ROUTE_TO_START`); route to the first node instead.
- `with.match: firstMatch` (default) selects the first matching route. `with.match: allMatches` fans out to every matching destination, deduplicates destinations, and writes an array of chosen route keys as the router output. The default route is used only when no condition matches. `allMatches` is only valid with `mode: rules`. A router with `mode: model` and `match: allMatches` is rejected; model routers select one route.
- Model-based routers receive every declared route key and description, including the default as an explicit "none of the above" choice (enforced via structured output).
- `mode: model` requires `with.input`, the text the model routes on. The model sees that rendered text, the instruction and the routes, never the whole state.
- Routers are `routing: true` capability; they return a `Command{ goto }` rather than a state update.
- In the desktop builder, dragging from a router node adds a route (not a parallel edge), and the canvas draws dashed edges from `with.routes`.

---

## 4. `http` / `mcp` — network & integration I/O

Deterministic network and integration nodes.

### `mcp` — deterministic MCP tool or resource call

Calls a tool or reads a resource on a server declared in the graph's top-level `mcpServers` block. No model in the loop — use this for imperative, durable orchestration over vendor MCP servers (Jira, Notion, GitHub, etc.).

```yaml
mcpServers:
  mock:
    transport: stdio
    command: node
    args: ["./server/mock-mcp-server.js"]

nodes:
  - id: echo
    type: mcp
    with:
      server: mock
      tool: echo
      arguments:
        message: "{{ state.message }}"
      output: { to: echoed }
```

- `server` must match a key in `mcpServers`.
- Specify **one of** `tool` (with optional `arguments`) or `resource` (URI string, supports `{{ }}`).
- Emits `mcp.tool.call` / `mcp.tool.result` or `mcp.resource.read` events.
- Requires an `McpHub` at run time (CLI builds it automatically from `mcpServers`; programmatic runs pass `compileGraph({ mcp })`).

See `examples/mcp/` for a runnable walkthrough.

### `http` — make an outbound request

```yaml
- id: fetch-prs
  type: http
  retry: { maxAttempts: 3, retryOn: [429, 502, 503] }   # on the node, not under with
  timeout: 30s                                          # on the node; overrides runtime.timeoutDefault
  with:
    method: GET
    url: "https://api.github.com/repos/{{ config.vars.repo }}/pulls?state=closed"
    headers:
      Authorization: "Bearer {{ secret.GITHUB_TOKEN }}"   # GITHUB_TOKEN listed in top-level secrets: (value redacted)
    query: { per_page: 100 }
    # body: { ... }          # for POST/PUT/PATCH; supports {{ }} interpolation
    expect: { status: [200] }            # assert; non-match ⇒ node error
    output:
      map: { prs: "{{ result.body }}" }   # parse JSON by default; result.body/status/headers
```

The `node.output` event and the debug log show the request URL with credentials and sensitive query parameters masked. In the event, request headers that are sensitive or listed in `runtime.secrets.redact.headers` show as `[REDACTED]`, and so do response headers that are sensitive, listed there, or auth/token-like by name (`Set-Cookie`, `X-Auth-Token`, `X-Session-Id`, …). The event's response body also masks those headers' values and each `Set-Cookie`'s `name=value` and credential-like bare value (described below). This masking applies to the event only: `result.headers`, the response body and the node's output keep the real values, so a later node can forward a session cookie, for example `Cookie: "{{ split(state.login.headers['set-cookie'], ';')[0] }}"`.

`retry` and `timeout` belong on the node (or as graph defaults in `runtime.retry` / `runtime.timeoutDefault`). `with.timeout` on `http`, `shell`, `script`, and media is rejected, with an error that names the node `timeout`. `http`, `shell`, `script`, `skill`, `mcp`, and `service` stop when that timeout aborts. An `mcp` node passes that abort signal into `callTool` / `readResource`, and the hub cancels the client request so a retry does not overlap it. Media uses the node `timeout` or `runtime.timeoutDefault` as the job deadline (otherwise the per-type default), keeps the vendor job on a node timeout so a retry can re-attach, and still cancels it when the run itself is cancelled. `demo` keeps its own capture timing. Shell and script with neither a node `timeout` nor `runtime.timeoutDefault` are unbounded.

### Outbound notifications (`http` with `once: true`)

```yaml
- id: notify-slack
  type: http
  with:
    url: "https://hooks.example.com/notify"
    method: POST
    once: true
    body: { event: "started", runId: "{{ run.runId }}" }
    output: { to: notifyResult }
```

Setting `once: true` on an `http` node makes the outbound request idempotent across checkpoint replay via `ctx.once`. A `{{ secret.X }}` in an `http` node needs `X` in the graph's top-level `secrets:`. When `once: true` is set, sensitive response headers such as `Set-Cookie` show as `[REDACTED]` in `result.headers`, and their values are redacted elsewhere too. For each `Set-Cookie`, the cookie's `name=value` is redacted as well. Its bare value is redacted on its own only when it is at least 16 characters, or at least 8 under a credential-like cookie name. A name is credential-like when one of its words, split on `-`, `_`, `.` and case changes, is `sess`, `session`, `sid`, `token`, `auth`, `jwt`, `secret`, `key`, `csrf`, `xsrf`, `login`, `remember` or `refresh`, or one of the compounds `sessionid`, `sessid`, `phpsessid`, `jsessionid`, `csrftoken` and `apikey`: `session_id`, `auth-token`, `XSRF-TOKEN`, `refreshToken`, `PHPSESSID` and `csrftoken` qualify, `monkey` and `Access-Mode` do not. A body that echoes only a session token is masked, while values such as `default` from `theme=default` or `true` from `consent=true` stay readable elsewhere in the run. Only these well-known names are recognized: add any custom token header (for example `X-Service-Token`) to `runtime.secrets.redact.headers` so its value is redacted as well; a listed header shows as `[REDACTED]` in `result.headers`, the same as a built-in one. For **inbound** waits (pause until an external system POSTs a payload), use `wait` with `webhook: true` (see §9).

---

## 5. `shell` — run a local command

The primary escape hatch for custom logic: run any CLI, script, or shell pipeline without registering TypeScript. Prefer this over `function` for new graphs.

**Two modes:**

| Config | How it runs | Use when |
|---|---|---|
| default | `execFile(command, args)` — no shell; `command` names one program | You have a discrete binary + arguments |
| `shell: true` | OS shell (`/bin/sh -c` / `cmd.exe`) runs `command` as a command line | You need pipes, `&&`, globs, or shell builtins |

`command` is never a template: a `{{ }}` in it is a config error in both modes, so run data cannot become shell syntax. Without `shell: true`, a `command` that contains whitespace needs `args` (use `args: []` for a program path with spaces); otherwise the graph fails validation and asks for `shell: true`. `args` cannot be combined with `shell: true`.

Each argument is one argv value. Whole-argument templates preserve their value until conversion: objects and arrays become JSON, while scalar values become text. Literal arguments in YAML must be strings. Use argv mode to pass structured data without shell quoting. Rendered `args` and `env` values reach the child exactly as rendered.

```yaml
# Argv mode (default)
- id: greet
  type: shell
  input: { name: "{{ state.name }}" }
  with:
    command: echo
    args: ["Hello, {{ input.name }}!"]
    output: { to: message }

# Shell mode (pipes / chaining)
- id: build
  type: shell
  timeout: 5m
  with:
    shell: true
    command: "npm run build && npm test"
    cwd: "{{ state.repoDir }}"
    env: { CI: "1" }
    expect: { exitCode: [0] }
    output:
      map:
        log: "{{ result.stdout }}"
```

**Result shape** written via `output`:

```ts
{ stdout: string; stderr: string; exitCode: number; json?: unknown }
```

`json` is set when `stdout` parses as JSON.

**Input:** the node's `input` (or, when the node is exposed as a tool, the model's tool arguments) is JSON-stringified into the `FLOWGRAPH_INPUT` env var and also written to the child's stdin — same convention as skill `kindOf: command` handlers. `input` accepts any value and is rendered at every depth. `with.input` was removed from `shell`; use the node's `input:`. When the node has no `input`, `FLOWGRAPH_INPUT` is not set and stdin is left empty.

**Environment:** shell children receive a small default allowlist from the host: `PATH`, `HOME`, `TMPDIR` (plus `TEMP`/`TMP` on Windows), `LANG`, `LC_ALL`, and on Windows `SystemRoot`/`WINDIR`. `USER` and `SHELL` are not included. Pass other host variables by name with `with.inheritEnv: [CI]`, or set explicit `with.env` values such as `TOKEN: "{{ secret.MY_TOKEN }}"` (with `MY_TOKEN` in the graph's top-level `secrets:`). An `inheritEnv` name that is a secret (a provider key, a name ending in `_KEY`/`_TOKEN`/`_SECRET` or containing `PASSWORD`/`CREDENTIAL`, or one the host resolved as a secret) must be in this graph's own `secrets:`, or the node fails with `SECRET_UNDECLARED` (at validate when the name alone shows it), and its value is redacted from outputs and events; see [02 §7a](./02-graph-spec.md#7a-secrets-declared-credentials). Explicit `env` values override inherited names. Shell and script secret templates follow the host's secret policy; the rest of the host environment is not inherited.

**Defaults:** with no node `timeout` and no `runtime.timeoutDefault`, a shell command is unbounded. `maxBuffer` 10MB, allowed exit codes `[0]`. Non-matching exit codes fail the node (include the code in `expect.exitCode` to allow it).

Declare toolchains with `requires` so missing binaries are caught at preflight and (optionally) skipped instead of failing the run:

```yaml
- id: verify
  type: shell
  with:
    command: go
    args: [test, ./...]
    requires: [{ bin: go, version: ">=1.22" }]
    onMissingTool: skip     # fail (default) | skip
```

`onMissingTool: skip` returns `{ ok: false, skipped: true }` and records a `TOOL_NOT_FOUND` run issue so later agents can see that verification never ran. Even in `fail` mode, a missing binary (ENOENT / exit 127) is reported as `TOOL_NOT_FOUND` rather than a raw spawn error.

Argv mode keeps data out of the shell, but the program still parses its own options: a value such as `--output=/etc/passwd` or `-rf` is read as a flag. When a program accepts `--` to end its options, put it before data-supplied arguments:

```yaml
- id: grep-term
  type: shell
  with:
    command: grep
    args: ["-n", "--", "{{ state.term }}", "notes.txt"]
```

**Run data in shell mode:** pass values through `env` and quote them in the command (`"$NAME"`), so the shell treats them as data. Typographic quotes (`“ ” ‘ ’`) in the authored command line are converted to ASCII quotes; rendered values are not touched. On Windows, `cmd.exe` expands `%NAME%` before it parses the line, so an env value can still change a `cmd.exe` command line — use argv mode there when values come from external input.

**Shell environment:** `${MY_VAR}` / `${MY_VAR:-default}` in node bodies are preserved until the child shell runs, using its allowed environment. Load-time interpolation applies only to `config` / `runtime` scalar values, and only for names declared under `secrets:`. In argv mode there is no shell expansion; use a `{{ ... }}` template in `args` or `env` to supply a value.

```yaml
- id: materialize
  type: shell
  with:
    shell: true
    env:
      SLUG: "{{ state.specsDraft.slug }}"
    # $SLUG and ${SLUG} both expand when the child shell runs
    command: |
      BRANCH="plan/$SLUG"
      git worktree add -b "$BRANCH" ".worktrees/$SLUG"
```

See [05 — State & Data §Two interpolation phases](./05-state-and-data.md#5-two-interpolation-phases-dont-confuse-them).

---

## 5a. `service` — long-running background process

Start (and later stop) a long-running local process that **persists across multiple graph nodes** within a run — e.g. a Vite frontend, API server, or local database. Unlike `shell` (which blocks until the command exits), `service` returns once the process is spawned and (optionally) ready, so downstream nodes can use it.

```yaml
nodes:
  - id: start-vite
    type: service
    with:
      name: vite                    # stable id within the run/thread
      command: npx
      args: ["vite", "--port", "5173"]
      cwd: "{{ state.appDir }}"
      ready: { port: 5173 }         # or { url: "http://127.0.0.1:5173/" } or { log: "ready" }
      readyTimeout: 30s
      # keepAlive: true             # skip auto-stop at run end for this service

  - id: prove-ui
    type: demo
    with:
      screenshot:
        url: "http://localhost:{{ state.outputs.start-vite.port }}/"

  - id: stop-vite                   # optional explicit stop mid-graph
    type: service
    with:
      name: vite
      action: stop                  # start | stop | restart | status (default: start)

runtime:
  services:
    terminateOnEnd: true            # default — stop non-keepAlive services on completed/error
```

**Environment:** a service receives the same default host allowlist as `shell` (`PATH`, `HOME`, temp and locale variables) plus its `with.env`. Nothing else from the host environment is inherited; pass a credential explicitly, for example `env: { DATABASE_URL: "{{ secret.DATABASE_URL }}" }` with the name declared under `secrets:`.

### Lifecycle

| Event | Behavior |
|---|---|
| `action: start` | Spawn the process. Same `(threadId, name)` already running → **no-op** (idempotent). |
| `action: stop` / `restart` / `status` | Operate on the named service for this thread. |
| HITL interrupt / pause | Services **keep running** (so an approver can still hit the UI). |
| Run `completed` or `error` | Auto-stop every non-`keepAlive` service when `runtime.services.terminateOnEnd` is true (default). |
| Host process exit (Ctrl-C) | Best-effort `SIGKILL` of still-tracked children. |

Services are **process-scoped** (like the embedded webhook server): a process restart loses the registry. Prefer an explicit `action: stop` (or rely on auto-cleanup) rather than assuming durability across host restarts.

### Readiness (`with.ready`)

Exactly one of:

| Probe | Ready when |
|---|---|
| `{ port: N }` | TCP connect to `127.0.0.1:N` succeeds |
| `{ url: "…", status?: [200] }` | GET returns an allowed status (default `[200,201,202,204]`) |
| `{ log: "regex" }` | Combined stdout+stderr matches the regex |

Defaults: `readyTimeout` `30s`, `readyInterval` `300ms`. Failure kills the child and fails the node.

### Result shape

```ts
{
  name: string;
  action: "start" | "stop" | "restart" | "status";
  status: "running" | "stopped" | "not_found";
  keepAlive: boolean;
  pid?: number;
  port?: number;
  url?: string;
  startedAt?: string;
  stoppedAt?: string;
  exitCode?: number | null;
}
```

**vs `shell`:** use `shell` for commands that finish; use `service` when the process must stay up for later nodes (and be cleaned up at run end).

---

## 5a2. `port` — allocate a free TCP port at runtime

Avoid hardcoding ports that may already be in use. The node probes the OS for free TCP port(s), returns them into state, then releases the probe listeners so a downstream `service` (or anything else) can bind.

```yaml
- id: alloc-ports
  type: port
  with:
    count: 2
    preferred: [5173, 4000]   # try these first; fall back to OS-assigned if taken
    # host: "127.0.0.1"       # default
    output: { to: ports }

- id: start-vite
  type: service
  with:
    name: vite
    command: npx
    args: ["vite", "--port", "{{ state.ports.ports[0] }}"]
    ready: { port: "{{ state.ports.ports[0] }}" }   # string templates are coerced to numbers
```

### Result shape

```ts
{ port: number; ports: number[]; host: string }   // `port` === ports[0]
```

**Caveat (TOCTOU):** this is probe-and-release. Between the node returning and the real process binding, another process could theoretically grab the port. In practice this is rare on a dedicated run machine; prefer `preferred` when you care about a specific port and accept the fallback when it is taken.

---

## 5b. `function` — registered TypeScript (legacy)

Legacy escape hatch for programmatic embedders — prefer [`shell`](#5-shell--run-a-local-command) for new graphs; see [14 — Programmatic API](./14-programmatic-api.md). References a **registered** TS function by name (not embedded source — keeps YAML safe and analyzable, per [Vision §Design principles](./00-vision.md#6-design-principles)).

```yaml
- id: dedupe-findings
  type: function
  input: { findings: "{{ state.findings }}" }
  with:
    fn: "dedupeFindings"          # resolved from the registered function table
    output: { to: findings }
```

```ts
// registered at compile time
import { registerFunction } from "@flowgraph/core";

registerFunction("dedupeFindings", (input, ctx) => {
  const seen = new Set<string>();
  return { findings: input.findings.filter(f => !seen.has(f.id) && seen.add(f.id)) };
});
```

The handler's first argument is the node's `input` (rendered at every depth, any value), or the model's tool arguments when the node is exposed as a tool. `with.input` was removed: set `input:` on the node. `flowgraph migrate` moves it.

For substantial reusable logic, prefer a **skill** (portable, contract + env declared) over a `function` node.

---

## 5c. `script` — sandboxed Node.js

Run inline or file-based Node.js (ESM) source without registering TypeScript or dropping into a shell. Prefer this over `shell` when the logic is pure JS data transformation / Node-builtin I/O and you want a real editor (Monaco) + sandbox rather than a shell string.

The script **must** `export default` an async (or sync) function:

```js
export default async function (input, ctx) {
  // input  — the node's rendered input (or the model's tool arguments)
  // ctx    — { nodeId, runId, threadId }
  return { greeting: `Hello, ${input.name}!` };
}
```

```yaml
- id: greet
  type: script
  timeout: 30s
  input:
    name: "{{ state.name }}"
  with:
    code: |
      export default async function (input) {
        return { greeting: `Hello, ${input.name}!` };
      }
    # Optional: widen the sandbox (denied by default)
    # permissions:
    #   fsRead: ["/path/to/data"]
    #   fsWrite: ["/path/to/out"]
    #   childProcess: false
    #   workerThreads: false
    # env:
    #   MARK: "1"                 # opt-in; only a small default allowlist is inherited
    output: { to: greeting }
```

### How it runs

`with.code` is never rendered as a template, so `{{` in source (JSX `style={{ color: "red" }}`, an object literal in a template string) is code and `flowgraph validate` does not parse it as an expression. Pass run data through the node's `input`, which is rendered. Inside a `map` body the map renders the body's `with` with the item, code included, so there `{{` in code is still checked; use `with.file` for such source.

Choose exactly one of `with.code` or `with.file`. A file path is static and resolves
relative to the graph file declaring the node, independently of `runtime.workspace`.
The file must contain the same default-export function as inline code:

```yaml
- id: summarize
  type: script
  input:
    report:
      title: "{{ state.title }}"
      findings: "{{ state.findings }}"
    options: { compact: true, limit: 10 }
  with:
    file: ./scripts/summarize.mjs
```

When a script is exposed as a node tool, the model's tool arguments are its input and the node's own `input:` is not used.

The node's `input` accepts nested objects, arrays, strings, numbers, booleans and null. Templates
render recursively: a whole-value expression preserves its result's type, while
embedded text remains a string. Missing or empty source files name the node and
resolved path in the error. Hosts can set `NodePolicy.blockScriptFiles` to refuse
file sources; untrusted server uploads retain their script restrictions.

1. The engine reads the selected source and writes it to a temp `script.mjs` plus a thin `entry.mjs` wrapper.
2. It spawns `node --permission … entry.mjs` in that temp directory (no `node_modules` on the resolution path).
3. The wrapper calls your default export with the rendered `input` and writes the JSON-serialized return value to a result file, which is mapped via `output`.

**Defaults:** with no node `timeout` and no `runtime.timeoutDefault`, a script is unbounded. Stdout and stderr are capped at 10MB. Non-zero exit, a node timeout, or a missing/invalid result file fail the node (stderr excerpt included). A timeout or abort stops the script process group. If the direct child is still running, the group gets SIGKILL about 2 seconds after SIGTERM. If the direct child has already exited, the group is SIGKILLed immediately.

File sources remain self-contained modules: their contents run in the same temp
sandbox as inline code. Loading a source file grants the child no access to its
original directory. Use `node:*` builtins; sibling imports and npm dependencies
remain unsupported.

### Sandbox (Node permission model)

| Capability | Default | Opt-in |
|---|---|---|
| Read/write the temp sandbox dir | Allowed (needed to load the script + write the result) | — |
| `fs` read outside sandbox | Denied | `permissions.fsRead: [paths]` |
| `fs` write outside sandbox | Denied | `permissions.fsWrite: [paths]` |
| `child_process` | Denied | `permissions.childProcess: true` |
| `worker_threads` | Denied | `permissions.workerThreads: true` |
| Third-party npm packages | Unreachable (no `node_modules`) | Not supported |
| `node:*` builtins | Available (subject to the rows above) | — |

A grant covers only the path it names, and never its parent. A path that already exists is granted as what it is: a directory covers everything under it, a file only itself. A path that does not exist yet is classified by its last name alone:

- A name ending in a dot and letters or digits (`report.json`, `data.v2`) is an **exact-file** grant. The script may write that path but nothing under it, so `fsWrite: [data.v2]` cannot be used to fill a `data.v2` folder.
- Any other name (`out`, `Makefile`) is a **directory** grant: the script may create that path, as a folder or a file, and anything under it. `fsWrite: [Makefile]` therefore also allows `Makefile/anything`.
- A trailing `/` always means a directory: write `data.v2/` to grant a new folder whose name contains a dot.

A new file in a folder that does not exist yet needs a grant on the folder (`fsWrite: [out]`, not `fsWrite: [out/report.json]`). Script children receive the same default host allowlist as `shell` (`PATH`, `HOME`, `TMPDIR`, `TEMP`/`TMP`, `LANG`, `LC_ALL`, and on Windows `SystemRoot`/`WINDIR`). The rest of the host environment is **not** inherited; pass other values explicitly via `with.env` (including secrets via `{{ secret.X }}` templates).

**Network caveat:** Node's permission model has **no** `--allow-net` flag. Scripts can open sockets / `fetch` unless the host environment (container network policy, OS firewall) blocks them. Treat network restriction as a deploy-time concern, same class of trust as `shell`.

**vs `shell` / `function`:** use `script` for self-contained JS with a sandbox and a real editor; use `shell` for CLIs, pipes, and language-agnostic tools; use `function` only when embedding a pre-registered TypeScript handler in a programmatic host.

---

## 6. `subgraph` — embed another graph

Composes a child graph as a single node. Enables modular libraries of graphs and the "fan out per task" software-factory pattern.

```yaml
- id: run-tests
  type: subgraph
  uses: tests                    # imported via imports[].subgraph
  input: { repo: "{{ state.repo }}", sha: "{{ state.sha }}" }
  with:
    # state mapping between parent/child channels (destination ← source):
    stateMap:
      in:                        # child channel ← parent channel
        repo: repo
        sha: sha
      out:                       # parent channel ← child channel
        summary: testResults
```

Provide **exactly one** of:

- `uses:` — path or `imports[].subgraph` alias (resolved from the graph's working directory at run time)
- `spec:` — an inline child `GraphSpec` (produced by `bundleGraphForRemote` for remote portability; the engine compiles it via `compileGraphForEmbedding` without reading the filesystem)

The child graph runs with its own channels. `stateMap.in` seeds the child (omit it and channels that share a name are copied in). `stateMap.out` writes back: **keys are parent channels, values are child channels** or `{{ }}` expressions. Omit `stateMap.out` and channels that share a name merge. Either way the **parent's reducer** combines the write — an `append` channel receives only the items the child added, and a `merge` channel receives only the keys the child changed. Child-only channels and the child's `outputs` bag stay in the child unless `stateMap.out` names them.

`output: none` writes nothing. `output.to` / `output.map` is the ordinary node projection of the whole child state. `output` and `stateMap.out` are alternatives: a node that sets both is rejected when the graph loads.

**The call interface.** A subgraph file declares what it takes and returns with top-level `inputs:` and `outputs:` ([02 §2b](./02-graph-spec.md#2b-inputs-run-parameters), [§2c](./02-graph-spec.md#2c-outputs-what-a-subgraph-file-returns)). The parent's `input:` and `stateMap.in` are validated against the child's `inputs` when it is called (defaults, required, types; a key the child does not declare is an error, not a silent drop), and when the child declares `outputs` only those channels come back, each checked against its contract (`SUBGRAPH_OUTPUT_INVALID`). The node's `input:` must be an object. See [05 — Subgraph call boundary](./05-state-and-data.md#subgraph-call-boundary).

A delta is applied only when the parent channel being written is the same channel that seeded the child. `in: { draft: "{{ state.input }}" }` and `out: { result: draft }` still copies `draft` into `result` when the child does not change it. Message channels keep edits to an existing id. A missing id becomes a removal only when the **child** channel uses the messages reducer (the child already applied that removal). A child channel that is `array`, `append`, or undeclared and returns only its reply does not wipe the parent thread; an explicit `RemoveMessage` in that reply is still applied. A second removal of an id that is already gone is ignored, so two parallel subgraphs can remove the same id. When one sibling removes an id and another edits it, writes apply in node-id order and the later sibling wins: an edit after a removal appends the message again, and a removal after an edit deletes it.

**Limits.** `append` cannot delete: a child that shortens a list leaves the missing items on the parent, and items it still contains are not appended again. A `custom:` reducer receives the child's full value, so an additive reducer counts a seeded value twice (`5` seeded, child stores `8`, parent becomes `13`). Return only the delta from the child, or write a last-write channel. A `custom:` reducer that wraps the messages reducer does not get subgraph removals either: a missing id is turned into a `RemoveMessage` only when the child channel is `type: messages` or `reducer: messages`. An unchanged last-write value is not written back, so a parallel sibling that does write that channel wins. Anywhere in a graph, a `RemoveMessage` for an id that is not in the channel does nothing (it used to throw) and emits a warning log.

Inside `map`, the subgraph's update is the per-item value (`collect` merges those in input order). A single changed channel, or a single `stateMap.out` entry, becomes that item; several changed channels become one object.

Child events are nested under the parent's span. The parent must use checkpointing (`runtime.checkpoint`) for nested HITL inside the child to pause and resume correctly — the child inherits the parent's LangGraph checkpointer. The merge into the parent happens when the child finishes, so a resume sees the seeded parent value plus everything the child produced, once.

**Resume guarantee.** Resume continues the child at the node that interrupted; it does not restart the child at `START`. Child nodes that already finished are not re-run, so their side effects do not repeat. Two things do re-enter: the parent `subgraph` node (recomputing `stateMap.in`), and the child node that called `interrupt()`, which runs again from its top until `interrupt()` returns the resume value. Use `ctx.once()` for side effects in the `subgraph` wrapper's inputs and for side effects inside the interrupting node before it pauses (same pattern as top-level HITL nodes). A regression test in `packages/core/src/subgraph-merge.test.ts` counts side effects across a nested gate. This holds because the child is invoked with the parent's checkpointer config; compiling the child with its own checkpointer would break it.

### Starting a child at a named entry

A fresh call starts the child at its `START` edges. When the child declares top-level `entries` ([02 §2d](./02-graph-spec.md#2d-entries-where-a-caller-may-start-a-subgraph)), the caller can start it at one of them instead:

```yaml
# child: review.graph.yaml
entries: [review]
nodes: [ { id: intake, ... }, { id: draft, ... }, { id: review, ... } ]
edges:
  - { from: START, to: intake }
  - { from: intake, to: draft }
  - { from: draft, to: review }
  - { from: review, to: END }

# parent
- id: re-review
  type: subgraph
  uses: ./review.graph.yaml
  with:
    entry: review                # skip intake and draft on this call
```

- `entry` replaces the child's `START` edges (static and `branch`) for that call only. Every node after the entry runs as usual, including edges that loop back to nodes before it.
- Nodes before the entry do not run, so channels only they would write keep their seeded or default values. Pass what the entry needs through `input` or `stateMap.in`.
- `entry` must be one of the child's declared `entries`. `flowgraph validate` and `compileGraph` reject an entry the child does not declare, a node it does not have, and `START` or `END` (`SUBGRAPH_ENTRY_INVALID`) for an inline `spec` and for a map body subgraph. A `uses:` file is checked by `loadGraph` (so by `flowgraph validate` and `flowgraph run`); a graph compiled without loading it fails the node with `SUBGRAPH_ENTRY_INVALID` before the child starts.
- `entry` applies to a **fresh call only**. On resume the child continues at the node that interrupted, not at its entry and not at `START`, and child nodes that already finished do not run again. Calling the subgraph node again later (a loop in the parent, or the next map item) is a fresh call and starts at the entry again.
- `entry` is a fixed node id, not a template. To choose the start from run data, keep the older pattern: pass a mode through `input` or `stateMap.in` and put a `router` (or a `branch` edge) right after the child's `START`.
- A placed subgraph (`runsOn`) cannot set `entry` yet (`SUBGRAPH_ENTRY_PLACED`): the worker compiles the child as sent and starts it at `START`.

`flowgraph validate` warns when an `out` key is not a declared parent channel (`UNDECLARED_OUTPUT_CHANNEL`; compile declares it as `type: any`) and errors when an `out` value names a child channel that does not exist, or is not one of the child's declared `outputs` (`SUBGRAPH_OUTPUT_UNKNOWN`). It also errors when the parent passes a key the child does not declare (`SUBGRAPH_INPUT_UNKNOWN`) and when a required child input is neither passed nor defaulted (`SUBGRAPH_INPUT_MISSING`). An inline `spec` is validated like a top-level graph, and so is a `uses:` file when the graph is loaded ([02 §11](./02-graph-spec.md#11-validation--diagnostics)).

### Using the parent's worktrees in a child

A child starts from its own engine channels, so it does not see the worktrees its parent created: a `check` (or `demo` file capture) in the child whose `cwd` is the parent's worktree is refused ("must be inside the run workspace or a worktree this thread created"). That is deliberate, not an omission: reserved `__` channels are written only by the engine, and `__worktrees` is what `runtime.worktrees.cleanupOnEnd` force-removes and what `check` trusts as a working directory, so it never crosses the subgraph boundary in either direction. To opt in:

```yaml
- id: gates
  type: subgraph
  uses: ./gates.graph.yaml
  with:
    inheritWorktrees: true       # default false
```

- The child may **use** the worktrees this thread can use (its own plus any it inherited itself) as a `cwd` and as an attachable source. It cannot **remove** them: a `worktree` `remove` of an inherited path fails, and the end-of-run cleanup only ever sees the top graph's own list.
- Worktrees the child creates are the child's own, kept apart from the inherited ones. They do not flow back to the parent (so the parent's end-of-run cleanup never sees them); the subgraph removes them itself when the invocation ends, see [Worktrees a subgraph creates](#worktrees-a-subgraph-creates).
- It is one level per opt-in: a grandchild sees them only if the child's subgraph node also sets `inheritWorktrees: true`.
- Not supported on a placed subgraph (`runsOn`, `SUBGRAPH_INHERIT_WORKTREES_PLACED`): the paths are on this host.

### Worktrees a subgraph creates

A `worktree` node inside a subgraph records its worktree on the **child's** own `__worktrees`, which never reaches the parent. So the subgraph removes those worktrees itself when each invocation ends, by the same rule a top-level run uses: `runtime.worktrees.cleanupOnEnd` (a graph-level setting, not a per-node one; default `false`), force-removing only what the child's own `worktree` nodes created.

- **Which setting applies.** A child that declares `runtime.worktrees` decides for itself; a child that declares none takes the enclosing graph's setting, level by level. So a parent with `cleanupOnEnd: true` cleans up after its subgraphs with no change to them, and a child can opt in (`true`) or out (`false`) on its own.
- **To keep a child's worktree** (it must outlive the subgraph, e.g. the parent reads or merges it afterwards): set `runtime.worktrees.cleanupOnEnd: false` in the **child** graph. Note that declaring `runtime.worktrees` at all (even only `root`) makes the child decide for itself, and the default for an omitted `cleanupOnEnd` there is `false`. A kept worktree is then outside every run-end cleanup, including the parent's: remove it with a `worktree` `remove` node, or leave it. Only the path travels back (through `output`/`stateMap.out`, if you map it); the removal is not tracked by the parent.
- **When.** On success, and on failure, cancel or abort of the child. Not when the child pauses for a human (HITL): its worktrees stay for the resume and are released when that invocation ends. A retry of the subgraph node counts as a new invocation, so a failed attempt's worktrees are gone before the next attempt starts.
- **Never inherited ones.** Worktrees the parent handed down with `inheritWorktrees: true` are not in the child's own list and are never removed here; the parent's own cleanup is unchanged.
- **Best effort.** A removal that fails (already removed, repo gone) is ignored and never fails or masks the run. Needs `worktree` host execution, like top-level `cleanupOnEnd`. A placed subgraph (`runsOn`) runs on a worker with its own run end; nothing is cleaned here.
- **Anything that outlives the invocation must be copied out first.** Once the subgraph ends the directory is gone, so results the parent needs (a patch, commit sha, files) must be returned as outputs, or the child's `cleanupOnEnd: false` used.

Artifacts written by a `check` in a child go under the **run's** workspace (`<workspace>/.flowgraph/artifacts/...`, the top graph's), whatever the child's own workspace is, so the `report` record's `path` resolves against the same root in the parent. (`ctx.artifactRoot` carries that root for node authors.)

### Committee preset

Use Committee to get independent perspectives on a question, compare options, or review a draft. Each member receives the prompt and context. A supervisor synthesizes the replies into a recommendation and records material disagreements. To request an adversarial review, supply the draft as context and ask members to identify weaknesses in the rubric.

The `@flowgraph/spec` package exports `createCommitteeGraph`. It returns an ordinary child graph you can embed as `spec` or save as a graph file and reference with `uses`. For example, this parent node accepts a question and a proposal from upstream nodes and writes the committee's result to the parent's `recommendation` channel. The provider and model references come from the host's configured catalog.

```ts
import { createCommitteeGraph, type CommitteeConfig } from "@flowgraph/spec";

function reviewProposal(
  candidates: CommitteeConfig["candidates"],
  supervisor: CommitteeConfig["supervisor"],
) {
  return {
    id: "review-proposal",
    type: "subgraph",
    spec: createCommitteeGraph({
      prompt: "Evaluate the proposal.",
      rubric: "Weigh time to deliver, ongoing cost, and reversibility.",
      candidates,
      supervisor,
      selection: "auto",
    }),
    with: {
      stateMap: {
        in: { prompt: "question", context: "proposal" },
        out: { recommendation: "result" },
      },
    },
  };
}
```

With `selection: "auto"`, pinned members take their seats first. The preset then takes candidates in list order, giving each unrepresented model family a seat before filling the remaining places. The optional `family` field defaults to the provider name. With `"supervisor"`, the supervisor chooses the unpinned seats at run time and records its rationale. With `"manual"`, every listed candidate participates. Each candidate can have a `role` to guide its assessment.

Automatic and supervisor selection default to three members when available, or enough seats for all pinned members. Set `size` to choose a different panel size. By default, every selected reviewer must respond. Set `minimumResponses` to allow partial results with at least two responses.

Reviewer nodes run in parallel. The child writes `result.answer`, `result.status` (`resolved` or `unresolved`), and `result.disagreements`. It also records the selected panel, each successful assessment, and any missing members. Open the child graph to inspect or customize the individual steps.

---

## 6b. `spawn` / `await` — background child runs

A human gate pauses the whole thread: LangGraph stops at the end of the superstep, and no later node of any branch runs until the gate is answered. When one branch has long work that should keep going while a human looks at something else, start that work as a separate run with `spawn`, and take its result later with `await`. This also applies to gates on parallel branches: gates that open in the same step can each be answered on its own, but the branch behind an answered gate waits until every gate in that step is answered, because the engine finishes a step as a whole. `flowgraph validate` warns `PARALLEL_GATES_WAIT` when one node fans out to two or more `hitl` or `workshop` gates. To let each branch continue as soon as its own gate is answered, put each gated branch in a subgraph, start it with `spawn`, and collect the results with `await`.

```yaml
nodes:
  - id: research
    type: spawn
    uses: ./research.graph.yaml      # path or imports[].subgraph alias, as for subgraph
    input: { topic: "{{ state.topic }}" }
    with:
      stateMap: { in: { brief: brief } }   # optional, as for subgraph
      output: { to: researchRun }          # the handle (optional)
  - id: approve-outline
    type: hitl
    with: { mode: approve, message: "Approve the outline?", output: { to: outlineOk } }
  - id: collect
    type: await
    with:
      spawn: research                      # the spawn node's id
      output: { map: { findings: "{{ [result.summary] }}" } }
edges:
  - { from: START, to: research }
  - { from: research, to: approve-outline }
  - { from: approve-outline, to: collect }
  - { from: collect, to: END }
```

**`spawn`** starts the child graph on its own thread and returns as soon as the child's first node has started. The child is seeded exactly as a `subgraph` child is (`input`, `stateMap.in`, same-name channels, checked against the child's `inputs`). The node's result is a handle:

```yaml
{ childThreadId: "<parentThread>/research/1", uses: ./research.graph.yaml, startedAt: "…", spawn: research, status: started }
```

`status` is `started` for a new child and `attached` when the child already existed (see below). Write it with `output` like any node result; `await` does not read it from there.

**`await`** waits for the child named by `with.spawn` and returns the child's final state (only its declared `outputs` when it declares any, checked as for a subgraph). Project it with `output.to` / `output.map`; `{{ result.<channel> }}` reads the child's values. With `cancel: true` it stops the child instead of waiting and returns `{ childThreadId, cancelled: true }`.

- **Child gates.** A `hitl`, `workshop` or `wait` in the child pauses only the child's thread. It is answered on that thread (`resume` with `threadId: <childThreadId>`, using the child graph). When `await` reaches a child that is waiting on a human, the parent interrupts too, with `kind: custom` and `data: { spawn, childThreadId, interrupts }` listing the child's pending gates. Any resume of the parent checks the child again: it continues once the child has finished, and interrupts again while the child still waits. The answer to that parent interrupt is not forwarded to the child.
- **Exactly once.** The child's result is applied when the `await` node completes, in the same write as the node's record that it joined that child. A re-run of the `await` node (resume of its superstep, a loop back to it) writes nothing more, so an `append` channel receives the child's result once.
- **Child errors.** A child run that fails fails the `await` node with `SPAWN_CHILD_FAILED` (with the child's message). `retry` and `on.error` apply as usual; a retried `await` continues the child from its last checkpoint, so the failed step runs again.
- **Cancel.** `await` with `cancel: true` stops a running child and records the cancellation in the parent's state. A later `await` of that child fails with `SPAWN_CHILD_CANCELLED`, and the child is never continued again by this parent. Aborting the parent run (its `signal`) also stops a child that is running in the process, and so does `cancelBackgroundRun(checkpointer, childThreadId)` from `@flowgraph/core`; an `await` waiting on it fails with `SPAWN_CHILD_CANCELLED`. Those two are aborts: the child keeps its checkpoint like any aborted run, and an `await` that reaches it later continues it.
- **One child per spawn node and parent thread.** A loop back to a `spawn` attaches to the same child instead of starting another.

Ownership, restart and the shared child identity are described in [07 — Runtime §6b](./07-runtime-and-execution.md#6b-background-child-runs-spawn--await).

`flowgraph validate` errors when an `await` names a node that does not exist or is not a `spawn` (`AWAIT_UNKNOWN_SPAWN`), when a `spawn` has no `uses` or sets an inline `spec` (`SPAWN_REF_MISSING`), and when either node sets `runsOn` (`SPAWN_PLACEMENT_UNSUPPORTED`). It warns when no `await` takes a spawn's result (`SPAWN_NOT_AWAITED`). A run without a checkpointer fails at the `spawn` with `SPAWN_NEEDS_CHECKPOINTER`.

## 7. `map` — fan-out over a collection

Run a node/subgraph once per item in a collection, concurrently, then fan-in. (Sugar over LangGraph's parallel branches + reducers.)

`with.concurrency` limits active items in that map. `runtime.concurrency` limits active node executions across the invocation, including map workers; dispatch and join bookkeeping do not consume slots. A limit of 1 serializes work without dropping it. Queued work can be cancelled, and unrelated branches do not inherit a map's cap.

Each entry into a map has a separate collection round, in input order. Looping back replaces the internal collection bag; an explicitly append-reduced destination channel still follows its declared reducer. Inner `output.map` expressions run after execution with both `item` and `result` in scope. Inner retry/timeout settings override the map/default policy. Item IDs such as `views[0]` are stable across resume and are used by media journals and artifact writers. Older array-format collection checkpoints remain readable.

An inner `output.map` always collects one object containing exactly its declared keys per item: `{value: "{{ result }}"}` produces `[{value: ...}, ...]`. Adding another key preserves that shape; the internal `outputs` wrapper is omitted. Inner `output.to` alone still collects the bare result. These item projections do not write separate parent channels; `collect` chooses the parent destination.

The map renders the inner node's `with` and `input` once per item, with `state`, `input`, `config`, `run`, the item and its `index` in scope. The item is bound directly under the name `as` (default `item`), so `as: task` is read as `{{ task }}` or `{{ task.title }}`, and `{{ index }}` is its zero-based position in `over`. The old `{{ item.<as> }}` form (`item.task`) is gone: with `as: task` it now reads a field called `task` on a non-existent `item`, and `flowgraph validate` reports `MAP_ITEM_REF_REMOVED`; `flowgraph migrate` rewrites it. `as` must be an identifier and cannot be a name templates already bind (`index`, `state`, `input`, `config`, `run`, `secret`, `secrets`, `issues`, `memory`, `result`). Item data is never rendered a second time: an item whose text contains `{{ ... }}` reaches the inner node as that literal text, so it cannot evaluate expressions or read secrets. Map bodies have no `secret` scope.

```yaml
- id: implement-all
  type: map
  with:
    over: "{{ state.tasks }}"       # array
    as: task                        # each item bound as {{ task }}; {{ index }} is its position
    concurrency: 3                  # max parallel
    node:                           # the per-item node (any type, incl. subgraph)
      type: subgraph
      uses: implement-task
      input: { task: "{{ task }}", position: "{{ index }}" }
    collect:
      to: results                   # results array written via append reducer
```

An inner `when` is honoured per item, with the item and `index` in scope: an item whose `when` is false is skipped (a `node.skipped` event is emitted) and contributes nothing to the collected results. The map's own `with.output` is rejected rather than silently ignored; write the collected results with `with.collect`, or project each item with the inner node's own `with.output`.

`with.node` is a node spec with the same fields as a graph node, except that `id` is optional (each item runs as `<map>[<index>]`). `flowgraph validate` and `compileGraph` check it like any node: an unknown key, a missing `type`, an unregistered type, or a `with` that does not match the body type's schema (for example a `shell` body without `command`) is an error before the run starts. A body's inline subgraph `spec` is validated like a top-level graph.

Set `with.memoize: true` to reuse completed per-item results when a loop returns to this map. The cache belongs to the thread/map checkpoint; it survives resume with a durable checkpointer and never crosses threads. Reordering items preserves reuse. Failed/unfinished work is not cached, and duplicates in the same dispatch may execute independently. Hits skip execution and side effects, then apply the current inner output projection and collection order.

Keys include the item, inner request/configuration, rendered inputs, graph configuration and workspace. This is opt-in: pass all dependencies through rendered inputs, or supply `memoize: { key: "{{ state.sourceRevision }}", version: "v2" }` for implicit state, code or external data dependencies. Include the item index in an explicit input/key if work depends on position. With `dependsOn`, the key does not include the wave or the order: an item that reads a dependency's output (for example a file it built) must include that output in its rendered inputs or `memoize.key`, such as a content hash, or it can reuse a result computed from stale output. Unchanged file paths do not imply unchanged file contents. Use a new version when external dependencies change.

The default FIFO cache retains at most 128 JSON-compatible results / 16 MiB per map. Configure `maxEntries` (up to 10,000) and `maxBytes` (up to 64 MiB); oversized or non-JSON results execute normally without caching. Evicted items execute again. Cached Artifact references must still exist within the workspace with matching size/checksum when supplied; missing/changed artifacts fail explicitly instead of silently repeating potentially paid work. Disable memoization to clear a map's saved cache.

### Dependencies between items: `dependsOn`

Set `with.dependsOn` to run items in dependency order. It is a template rendered once per item, with the item (under `as`) and `index` in scope, before any item starts. It renders the items this item waits for: one value, an array, or `null` / empty for none. An integer is an item index in `over`. A string is an item id, which needs `with.id`: a template rendering each item's id, which must be a non-empty string unique in the collection. Without `with.id`, only indexes are accepted. `with.id` without `dependsOn` is allowed and ignored. Both must be templates; a constant is a schema error.

```yaml
- id: build-packages
  type: map
  with:
    over: "{{ state.packages }}"    # [{ name: util }, { name: lib, deps: [util] }, { name: app, deps: [lib, util] }]
    as: pkg
    id: "{{ pkg.name }}"
    dependsOn: "{{ pkg.deps }}"     # ids; or indexes such as [0, 2]
    concurrency: 2
    node:
      type: shell
      with: { command: "pnpm --filter {{ pkg.name }} build" }
    collect: { to: builds }
```

The map runs in waves: each wave starts every item whose dependencies all finished, under the same `concurrency` limit, and the next wave starts when the whole wave has finished. `collect` stays in input order, not wave order. Before any item starts, the map fails with `MAP_DEPENDENCY_CYCLE` (a cycle or self-dependency), `MAP_DEPENDENCY_UNKNOWN` (an id no item has, an index outside `over`, a string with no `with.id`, or a value that is neither), `MAP_ITEM_ID_DUPLICATE` or `MAP_ITEM_ID_INVALID`. A failing item fails the map as without `dependsOn`, and its dependents never start; under `on.error: continue` the independent items still run, under a `route:` policy no further wave starts, and each item that never started emits `node.skipped`. An item skipped by its body `when` counts as finished. An item that interrupts (for example a `hitl` body) holds back the next wave: finished items keep their results and do not re-run on resume, and its dependents start after it completes. Item results reach `collect` only when the whole map joins, but each item sees its finished dependencies' results as `{{ deps }}`: an object keyed by the dependency's id (`with.id`), or by its index as a string without ids. Each value is that item's collected result (after the body's `with.output`, if any). An item with no dependencies gets `{}`. An item bound under `as: deps` keeps that name and hides `{{ deps }}`. With `memoize`, put the parts of `{{ deps }}` an item uses in its rendered inputs so the memo key changes with them.

---

## 8. `hitl` — human gates (approve / question / choice)

Deterministic pause points for human input. Unlike `wait` (deadline/signal/condition), `hitl` is for explicit operator interaction with a typed resume value.

```yaml
- id: approve-deploy
  type: hitl
  with:
    mode: approve                    # approve | question | choice | form | review
    message: "Deploy {{ state.version }} to production?"
    output: { to: approval }

- id: clarify-repo
  type: hitl
  with:
    mode: question
    message: "Which repository should we target?"
    output: { to: repoAnswer }

- id: pick-strategy
  type: hitl
  with:
    mode: choice
    message: "How should we proceed?"
    choices: ["retry", "skip", "abort"]
    output: { to: strategy }
```

Each mode sets an interrupt **kind** (`approval`, `question`, `choice`, `form`, `review`) so the CLI and external GUIs know how to prompt and parse the resume value.

### Routing on the answer (`routes`)

For `approve`, `choice` and `review`, the human's answer *is* the routing decision, so a `router` after the gate only repeats it. Give the gate `routes` instead and it goes straight to the matching node:

```yaml
- id: pick-strategy
  type: hitl
  with:
    mode: choice
    message: "How should we proceed?"
    choices: [retry, skip, abort]
    routes:
      retry: run-again
      skip: next-step
      abort: END
    output: { to: strategy }     # still written, so later nodes can read the answer
```

- Keys are the outcomes: `approved` / `rejected` for `approve`, each entry of `choices` for `choice`, each decision for `review` (`approve` / `request-changes` unless `decision` lists others). A value is a node id, or `{ to, description }`.
- A `default` route catches any outcome without its own. It is required when `choices` are templated, since the answers are only known at run time. An answer with no route and no `default` fails the run.
- Lint (`validateSpec` / `flowgraph validate`) errors on a literal outcome with no route (`HITL_ROUTE_MISSING`), on routes for `question` / `form` (`HITL_ROUTES_MODE`) and on unknown targets, and warns about routes that never match. These lints apply the same way to a gate in an inline subgraph `spec`, and `compileGraph` does not check them at any level. A route to `START` is an error in validate and compile (`ROUTE_TO_START`).
- Like a router, a gate with `routes` is the source of truth: edges leaving it that aren't route targets are ignored, and the decision is reported as a `router.decision` event (`mode: "hitl"`). You don't need a `branch` edge, and the desktop canvas draws one cell per route on the node.
- For logic over state or model-based choices, keep using a [`router`](#3-router--intelligent--rule-based-routing).
- A `router` right after a gate that only compares the gate's answer is flagged by lint as `HITL_ROUTER_MERGEABLE` (an `info` recommendation). Fold it in by moving its routes onto the gate — the desktop Builder does this with **Merge into HITL** (node right-click menu, or the Lint tab). Routers that test anything beyond the answer, take several routes, or write state are left alone.

### Deadlines and reminders (`timeout`, `remind`)

A gate can say how long it may stay open and when to nudge someone:

```yaml
- id: approve-deploy
  type: hitl
  with:
    mode: approve
    message: "Deploy {{ state.version }}?"
    timeout: 24h              # the gate expires 24 hours after it opens
    remind: [4h, 20h]         # reminders, measured from when it opens
    routes:
      timeout: page-oncall    # only an expiry goes here; answers follow the edges
    output: { to: approval }
```

- The interrupt carries `deadlineAt` and `remindAt` (ISO times), and so does `InterruptInfo` from `run()`, `resume()` and `getState()`. They are fixed when the gate first opens: a re-prompt after an invalid answer, or a process restart, keeps them. A gate opened again by a loop gets new ones.
- **The host owns the clock.** The engine keeps no timer for `hitl` or `workshop` gates. A host (Desktop, a server sweeper, a cron job) calls `compiled.sweepGates(threadId, { now, since })` on its own schedule. See [07 — Gate deadlines and reminders](./07-runtime-and-execution.md#gate-deadlines-and-reminders). `getState()` and `resume()` also expire an overdue gate, as they do for `wait`.
- **On expiry** only that gate is answered, with `{ timedOut: true }`. It is not an answer to validate, so it never re-prompts. The node writes `{ timedOut: true }` to its output, plus `approved: false` in `approve` and `review` mode, so a later check on `approved` treats an expiry as a refusal.
- **Routing an expiry.** A `routes` block with only a `timeout` key works in every mode, including `question` and `form`: an expired gate goes to that node and every answer follows the node's ordinary edges. In a gate that already routes on its answers, `timeout` is one more outcome. It falls back to `default` like any other, and lint reports `HITL_ROUTE_MISSING` when it has neither.
- A reminder at or after the deadline never fires (`GATE_REMIND_AFTER_TIMEOUT`, a warning). A `timeout` route without `timeout` is an error (`GATE_TIMEOUT_ROUTE_WITHOUT_TIMEOUT`).

`with.schema` is a [data contract](./05-state-and-data.md#data-contracts-json-schema) (JSON Schema draft-07, enforced at every depth). Labels, placeholders, widgets and field order go in `with.ui`, not in the schema.

**Invalid answers re-prompt.** If a resume value fails validation (unknown choice, unknown review decision, or a `form`/`review` answer that fails `with.schema`), the node re-issues its interrupt with `validationError`, `attempt` and `maxAttempts` attached instead of failing. After `with.maxResumeAttempts` rejected answers (default `3`) the run reports `status: "error"` (`ResumeAttemptsExhaustedError`) but the interrupt stays pending, so the thread can still be inspected and resumed with a valid answer. See [07 — Invalid answers](./07-runtime-and-execution.md#invalid-answers-re-prompt-dont-brick).

```yaml
- id: intake
  type: hitl
  with:
    mode: form
    message: "Describe the request"
    schema: { type: object, required: [title], properties: { title: { type: string } } }
    ui: { fields: { title: { label: "Title", placeholder: "One line" } } }   # optional presentation hints
    maxResumeAttempts: 5            # default 3
    output: { to: intakeResult }
```

### Reviewing generated assets (`artifacts`, `select`, `round`)

`approve`, `choice` and `review` can show the human files and let them pick. `with.artifacts` is a list of templates; each may render to an Artifact, an array of Artifacts, a media node's whole output (`{ artifact, artifacts }`), a workspace-relative path, a demo-manifest ref, or an array of those. The gate flattens them, normalises paths and de-duplicates by path, keeping order.

The interrupt payload (`payload.data`) then carries:

- `artifacts` — full `Artifact` records. A path string that is a file inside the run workspace (after symlink resolution) becomes a record (size, MIME type and role from the extension). A path that is missing or outside the workspace does not, and is never an error.
- `artifactRefs` — the record paths plus any string that could not become a record (for example a demo-manifest ref). For older clients; never `[object Object]`.
- `captureFailures` — only when a `demo` output in `with.artifacts` has `ok: false`: `{ reason, kind?, label?, path? }` for each. The same failures are appended to the gate's message, so every client shows them. A `demo` output's `extra` files are presented too.
- `select` — `"one"` / `"many"` when `with.select` asks for a pick.

Never file bytes: the payload is checkpointed.

`with.select: none | one | many` (default `none`) lets the human choose from what was shown. The answer carries `selected` — a path, `{ path }`, or an array of those — and only artifacts **presented at this gate** are accepted; anything else is an invalid answer and re-prompts, so a client cannot inject an arbitrary path downstream. The node outputs `selected` as the matching `Artifact` (`one`) or `Artifact[]` (`many`); with `select: none` a client-sent `selected` is dropped. A selection is required on an approving answer (`approved: true` / review `approve`) and on every `choice` answer; a rejection may omit it, and then `selected` is `null` (`one`) or `[]` (`many`) so the result always says what this round picked. With `select: one` and exactly one artifact shown, an approving answer without `selected` picks it.

Every gate output also has `round`: `1` for the first accepted answer at this gate in a thread, `+1` each time it is answered again (for example when a route loops back to it). Rejected answers re-prompt and do not count. `round` is read back from the node's previous `state.outputs.<id>.round`, so it survives checkpoint and resume; `output: none` and `raw: false` opt out of that storage, and `round` is then always `1`.

A worked loop: generate two images, pick one, or regenerate with a new vendor job (see `variant` under [`image` / `video`…](#9d-image--video--model3d--audio--generative-media)).

```yaml
state:
  channels:
    check: { type: object }          # a channel cannot share a node's id, so the gate below is `review`

nodes:
  - id: concept
    type: image
    provider: art
    with:
      prompt: "a small lighthouse, painterly"
      count: 2
      variant: "{{ state.check.round }}"      # unset on the first pass: same fingerprint as no variant

  - id: review
    type: hitl
    with:
      mode: review
      message: "Pick the concept to turn into 3D"
      artifacts: ["{{ state.outputs.concept }}"]
      select: one
      decision: [approve, request-changes, regenerate]
      routes: { approve: mesh, request-changes: concept, regenerate: concept }
      output: { to: check }

  - id: mesh
    type: model3d
    provider: art
    with: { input: "{{ state.check.selected }}", format: glb }
```

A `select` of `one`/`many` without `artifacts` is flagged by lint as `HITL_SELECT_NO_ARTIFACTS` (a warning). In the CLI, answer with JSON, for example `{ "decision": "approve", "selected": "<path>" }`. The runnable version is `examples/media-mock/media-review.graph.yaml`.

### `ask_human` tool (agent nodes)

Agents can ask clarifying questions mid-loop by opting into the built-in tool:

```yaml
- id: planner
  type: agent
  with:
    prompt: "{{ state.task }}"
    tools:
      - function: ask_human
```

For an agent-initiated question, supply `question` and a short `justification`. Include `choices` for a multiple-choice question. Check the available context first. Explain what information is missing or conflicting and which decision depends on the answer.

```json
{
  "question": "Which environment should the release plan cover?",
  "justification": "The brief names staging and the checklist includes production. The target determines which verification steps I include.",
  "choices": ["Staging only", "Staging and production"]
}
```

The tool raises a `question` or `choice` interrupt and returns the human's response to the agent as `{ answer: "..." }`. The interrupt carries the justification in `payload.data.justification`. A run viewer can display it with the question or use it to identify a recurring gap in the graph's inputs.

### Service tools (agent nodes)

Agents can discover **and** start/stop background services in the current run/thread. Services started via tools share the same process-scoped registry as the `service` node. Identical starts reuse the same process; changing a running service's command, arguments, working directory, environment or lifecycle options returns `SERVICE_START_CONFLICT`. Use `restart_service` to apply changes. Services survive HITL pauses and auto-stop on run `completed`/`error` unless `keepAlive` or `runtime.services.terminateOnEnd: false`.

Stopping a service signals its process tree, waits for shutdown, and escalates to a forced kill after `stopTimeout`. A successful stop reports `stopped` only after the owned process has closed; cleanup failures retain the registry entry and return `SERVICE_STOP_FAILED`.

```yaml
- id: planner
  type: agent
  with:
    prompt: "Spin up a local preview if needed, then continue."
    tools:
      - function: list_services
      - function: service_status
      - function: start_service
      - function: stop_service
      # - function: restart_service
```

| Tool | Args | Returns |
|---|---|---|
| `list_services` | (none) | `{ services: ServiceInfo[], count: number }` for this thread |
| `service_status` | `{ name }` | One `ServiceInfo` (`status` is `running` \| `stopped` \| `not_found`) |
| `start_service` | `{ name, command, args?, cwd?, env?, ready?, readyTimeout?, readyInterval?, stopSignal?, stopTimeout?, keepAlive? }` | `ServiceInfo` for the started (or already-running) service |
| `stop_service` | `{ name }` | `ServiceInfo` (`stopped` or `not_found`) |
| `restart_service` | same as `start_service` | `ServiceInfo` after stop+start |

**Governance:** spawning arbitrary commands via `start_service` is the same trust boundary as the `shell` / `service` nodes. Gate it with `permission: ask` or a `runtime.hooks` entry on `agent:beforeToolCall` (e.g. `where: { tool: start_service }`, `do: interrupt`) — see [08 — Providers](./08-providers.md).

---

## 8a. `workshop` — facilitated agenda session

A specialized HITL node for a **bounded conversation** that produces a structured deliverable. Unlike `hitl` (one question, one resume), `workshop` raises a single interrupt whose payload is a **session contract**: agenda, output schema, primed context, facilitator prompt, and optional voice hints. The client (CLI, desktop, or a phone web app) facilitates the conversation and resumes once with:

```ts
{ output, transcript, coverage, endedReason }
```

`output` is validated against `with.schema` (a [data contract](./05-state-and-data.md#data-contracts-json-schema); presentation hints for the fallback form go in `with.ui`) before the node completes. An invalid output re-issues the workshop interrupt with `validationError` / `attempt` / `maxAttempts` so the client can show the error and try again; after `with.maxResumeAttempts` rejections (default `3`) the run fails with `ResumeAttemptsExhaustedError` while the interrupt stays pending and resumable (see [07](./07-runtime-and-execution.md#invalid-answers-re-prompt-dont-brick)). Voice, text chat, and a plain JSON form are all valid facilitators of the same contract — that is what keeps CI honest.

```yaml
- id: feature-workshop
  type: workshop
  with:
    message: "Workshop {{ state.packet.title }}"
    agenda:
      - scope
      - risks
      - { id: gtm, title: "Go-to-market", description: "Who ships this and when?" }
    schema:
      type: object
      properties:
        title: { type: string }
        acceptance: { type: array, items: { type: string } }
      required: [title]
    context: "{{ state.packet }}"
    facilitator: "Cover every agenda item. Do not invent requirements."
    facilitatorModel:              # which text model a client should use for the chat; optional
      provider: anthropic          # anthropic | openai | xai (not the voice provider)
      model: <model-id>
    voice:
      provider: xai
      model: grok-voice-latest
      voice: eve
    fallback: form                 # form | text | json
    allowPartial: false            # accept an unfinished output when the session ends early
    requireCoverage: false         # reject a finished session while an agenda item is uncovered
    transcript: keep               # keep | omit: omit leaves the transcript out of state and events
    limits: { maxMinutes: 30 }
    maxResumeAttempts: 3           # invalid outputs re-prompt this many times (default 3)
    output: { to: brief }
```

**Templated agenda.** `agenda` may also be one whole-value template that renders to the list, for example `agenda: "{{ state.questions }}"` when a prepare node produced the questions. After rendering it must be a non-empty array of strings or `{ id?, title, description? }` objects; anything else (a string, an empty array, a number item) fails the node with an error naming it, instead of becoming an empty agenda. Text around the braces, such as `"Questions: {{ state.questions }}"`, is rejected when the graph is validated, because that renders a string. `requireCoverage` applies to the rendered list, and the interrupt carries the rendered agenda. Ids come from the titles, so keep titles stable between the interrupt and the resume. Strings inside a literal array are still templates (`agenda: ["{{ state.topic }} scope"]`).

**Facilitator model.** `facilitatorModel: { provider, model }` names the text model a client should use to run the facilitator chat. The engine only copies it onto the interrupt payload (`payload.data.facilitatorModel`) and never calls it, so it is not the same thing as `voice` (speech hints) or `facilitator` (the system prompt). It carries no key: the client reads the vendor's key from its own environment or settings. The CLI uses it when `FLOWGRAPH_WORKSHOP_MODEL` is unset, and that variable stays the override. A vendor the client cannot call, or a missing key, is reported and the session falls back to the form.

The node writes `{ output, transcript, coverage, endedReason, complete }`, so the deliverable above is `state.brief.output`. `complete` says whether `output` satisfies the whole schema.

**Sessions that end early.** By default every accepted output satisfies `with.schema`, however the session ended, so later nodes can rely on it. A client should not submit an output that would be rejected: `checkWorkshopOutput` in `@flowgraph/spec` is the same rule the engine applies. The `finish` facilitator tool uses it and stays open with an error naming what is missing, and the desktop opens the form prefilled with the draft when the human ends early or time runs out.

With `allowPartial: true`, an output with `endedReason` of `human_ended`, `timeout` or `skipped` may omit required fields at any depth (every other rule in the schema is still checked). The node then writes `complete: false`, so route on it instead of assuming a finished deliverable:

```yaml
edges:
  - from: feature-workshop
    branch:
      - { when: "{{ state.brief.complete }}", to: post }
      - { default: true, to: follow-up }
```

`allowPartial` never excuses a session reported as `completed` or `form`.

**Requiring coverage.** With `requireCoverage: true`, a session that is not an allowed early end must report every agenda item as covered (`coverage[<agenda id>]` truthy); otherwise the engine re-prompts with a `validationError` naming the uncovered items, like a schema failure. The flag is advertised on the contract (`requireCoverage`) and checked by `checkWorkshopOutput`, so clients can apply the same rule before ending a session. An early end accepted by `allowPartial` is exempt. Non-object `coverage` is still an error, and keys that are not agenda ids pass through unchanged.

**Dropping the transcript.** With `transcript: omit` the node writes `{ output, coverage, endedReason, complete }` without `transcript`, and the `node.output` event omits it too. Use it when the transcript is large or sensitive and nothing downstream reads it. The default (`keep`) is unchanged.

**Client side.** The `WorkshopController` in `@flowgraph/workshop-session` is the client-side counterpart that runs the facilitated session and builds this resume value; see [ADR-0021](./adr/0021-workshop-controller-and-facilitators.md). For a headless run, see `examples/workshop-intake`.

**In the terminal.** `flowgraph run|resume --on-interrupt prompt` on an interactive terminal runs a real session for a `workshop` interrupt, built on `WorkshopController`. It first shows any `validationError`, then asks how to take part:

- `chat`: a text facilitator (`TextFacilitator`). Offered only when `FLOWGRAPH_WORKSHOP_MODEL=<vendor>:<model>` is set, or, when it is unset, the node declares `facilitatorModel` (`anthropic` with `ANTHROPIC_API_KEY`, `openai` with `OPENAI_API_KEY`, `xai` with `XAI_API_KEY` or `GROK_API_KEY`). After each turn it prints the agenda with coverage marks and what is still missing. Commands: `/status`, `/draft`, `/form` (switch, keeping the draft), `/end` (end as `human_ended`; only accepted when the contract allows it), `/json`, `/help`. Ctrl-C or end of input ends as `human_ended` when allowed, otherwise aborts the prompt.
- `form`: confirm or annotate each agenda item, then fill each top-level schema property (parsed by declared type; arrays take one item per line or a JSON array; objects take JSON; Enter skips an optional field). If the engine's rule rejects the result, only the failing fields are asked again; with `allowPartial` you may end early.
- `json`: paste the resume value, as before.

The default is `chat` when a model is configured, otherwise `form`, or `json` when the contract's `fallback` is `json`. Without a TTY (piped stdin, CI) nothing changes: the prompt asks for pasted JSON. API keys are read from the environment and never printed.

**Where a client opens.** A node that declares `voice` asks for a voice session. Without it, `fallback` is the starting mode, and voice is a click away. A client falls back to the form when voice cannot start.

The interrupt payload (`payload.data`) is typed as `WorkshopContract` in `@flowgraph/node-workshop` (re-exported by `@flowgraph/workshop-session`): `mode`, `agenda`, `fallback`, optional `schema` / `allowPartial` / `context` / `facilitator` / `facilitatorModel` / `voice` / `limits`, `artifactRefs` (rendered `with.artifacts`), and `diff` / `diffStat`. A git diff failure is reported on `diff.error` (no `diffStat`); patches over 256 KiB are cut and marked `diff.truncated: true`.

**Deadlines.** `timeout`, `remind` and `routes.timeout` work as they do on [`hitl`](#deadlines-and-reminders-timeout-remind): the contract carries `timeout`, `deadlineAt` and `remindAt`, and the host's `sweepGates()` enforces them. `timeout` bounds how long the gate waits for a session at all. It is not `limits.maxMinutes`, which only times a session a client has open. An expired workshop is a partial session: the node writes `{ output: {}, transcript: [], coverage: {}, endedReason: "timeout", complete: false, timedOut: true }` without checking the schema or `requireCoverage`, and never re-prompts. That result is accepted only when the author said what an unfinished session means:

- `allowPartial: true`: the node follows its ordinary edges (or `routes.timeout`), and a `branch` on `complete` sees `false`.
- `routes.timeout: <node>`: the expiry goes there, even without `allowPartial`. A finished session still follows the ordinary edges.
- Neither: the node fails with `WORKSHOP_TIMED_OUT` (not retryable), and lint warns with `WORKSHOP_TIMEOUT_UNHANDLED`. Use `on.error: route:<node>` to handle that instead.

```yaml
- id: plan-session
  type: workshop
  with:
    agenda: [scope, risks]
    timeout: 2d
    remind: [1d]
    allowPartial: true
    routes: { timeout: ask-async }
```

`limits` are enforced by the client, not the engine (the node is a single interrupt): `WorkshopSession` closes the session and fires `onTimeLimit` after `limits.maxMinutes` (default 30). `maxTurns` is advisory. The facilitator tools are `update_draft`, `cover_agenda_item`, `add_risk`, and `finish`; `read_artifact` is only advertised when the client opts in with `READ_ARTIFACT_TOOL` and serves it in `onToolCall`.

The node is **interrupt-and-map only** — no side effects. Research belongs in a prior `prepare` agent node; writing plans/tickets belongs in a later `post` node. Headless: `--on-interrupt fail` then `flowgraph resume` with the output JSON, or paste the output object at the CLI prompt.

`voice` is a hint for the client. When a client asks `@flowgraph/server` for a voice token (`POST /voice/client-secrets`), the server only mints for models in its allowlist (`FLOWGRAPH_VOICE_ALLOWED_MODELS`, default each provider's default model) and refuses while REST auth is off unless `FLOWGRAPH_VOICE_ALLOW_UNAUTHENTICATED=1` is set. See the [server README](../packages/server/README.md#voice-tokens-post-voiceclient-secrets).

`voice.provider: claude` (or `cascaded`) asks for voice without a realtime API: the host runs `VoiceFacilitator` from `@flowgraph/workshop-session` (speech-to-text, a text model such as Claude, text-to-speech) and mints no token. `isCascadedVoice(contract.voice)` detects it; `voice.model` and `voice.voice` are then read by the host when it builds its transcriber and synthesizer. The engine does not validate the provider value.

Prefer cheap `hitl` `approve` / `review` when a single decision is enough. Use `workshop` when the human and facilitator need to think together against an agenda.

---

## 9. `wait` / `delay` — time & external gates

```yaml
- id: cool-down
  type: wait
  with:
    deadline: 30s                   # fixed delay (in-process sleep; not durable)
    # or: until: "{{ state.ready }}"  (durable interrupt until condition is true on resume)
    # or: signal: deploy-finished    (durable interrupt; resume with that signal name)
    # or: webhook: true              (durable interrupt; embedded HTTP listener resumes)
    # optional on until/signal/webhook:
    timeout: 24h                    # deadline; overdue waits resume with { timedOut: true } (see below)
```

Inbound webhook example:

```yaml
- id: await-approval
  type: wait
  with:
    webhook: true
    # or: webhook: { schema: { type: object, required: [approved], properties: { approved: { type: boolean } } } }
    timeout: 24h
    output: { to: approval }
```

When a `webhook` wait interrupts, the runtime starts (or reuses) an embedded HTTP server and attaches a generated URL on the interrupt payload as `data.webhookUrl` (e.g. `http://127.0.0.1:8878/webhooks/<threadId>/<nodeId>/<interruptId>`). `POST` a JSON object to that exact URL to resume the intended interrupt; `GET` returns `{ waiting: true, threadId, nodeId, interruptId }`. Configure host/port via `runtime.webhookServer` (default `127.0.0.1:8878`; on `EADDRINUSE` falls back to an ephemeral port). Optional per-graph `runtime.webhookServer.token` guards GET/POST via `Authorization: Bearer <token>` or `x-flowgraph-token`. Routes are in memory: after restart, compile with the same durable checkpointer and call `compiled.getState(threadId)` to restore the thread's unanswered webhook routes and discover their current URLs. Compilation alone does not restore listeners.

`with.webhook.schema` is a [data contract](./05-state-and-data.md#data-contracts-json-schema): full JSON Schema draft-07, enforced at every depth by the same validator as hitl, workshop and agent output. HTTP callbacks are validated before the route is claimed or a resume value is saved. A rejected payload returns HTTP 422 with `error: "invalid_payload"` and `status: "interrupted"`; the route, pending waiter, checkpoint, and original deadline remain usable. POST a corrected value to the same URL to complete the wait. This also works after restoring the interrupted thread from a durable checkpoint. Scalars and arrays retain their existing `{ value: payload }` normalization before validation. Malformed JSON returns HTTP 400 without consuming the route. This preflight contract applies to the embedded HTTP ingress; direct API/CLI resumes still pass through the wait node's validation.

Parallel gates have independent routes and resume values, including equally named gates inside different subgraphs. Answering one leaves its siblings and any human gates pending; the response is HTTP 200 with `status: interrupted` until the remaining gates finish. Callbacks within one thread are serialized in-process to preserve checkpoint progress. State inspection and restart recovery do not recreate answered gates. Legacy `/webhooks/<threadId>/<nodeId>` URLs still work for a single matching registration; ambiguous node-only URLs return HTTP 409/`ambiguous_interrupt`. Prefer the exact generated URLs. The CLI prints all pending callback URLs and keeps listening after a partial answer.

Malformed percent-encoded paths return HTTP 400. Each route registration is claimed once after the JSON body passes validation; overlapping POSTs for that registration get one resume and HTTP 404 for the others. Requests whose route was cancelled or replaced while their body was being read also get HTTP 404. This claim and serialization are process-local; durable event deduplication and coordination between hosts still require additional ingress support. Restrict this ingress to trusted local use pending hardening. See the [verified behavior and follow-on decisions](./spikes/PLAT-278-webhook-resume.md) and [runnable examples](../examples/webhook-resume/README.md).

### Modes

| Mode | Behavior | Survives process restart? |
|---|---|---|
| `deadline` | In-process sleep for the given duration | No — same as any in-flight node |
| `until` | Interrupt if the guard is false; re-evaluate on resume | Yes (checkpointed interrupt) |
| `signal` | Interrupt until resumed with the signal name (a string, or `{ signal }`). A wrong resume warns and waits again. The output is `{ value: <resume> }` | Yes (checkpointed interrupt) |
| `webhook` | Interrupt until inbound HTTP POST resumes (required keys and property types checked) | Interrupt yes; listening URL requires a live process and route rehydration |

### Observability

- **`deadline`:** emits a `node.output` event before sleeping: `{ wait: { mode: "deadline", durationMs, wakeAt } }`. Use `wakeAt` (ISO timestamp) in CLIs/TUIs to show when the run will continue. The sleep does not survive a process restart.
- **`until` / `signal` / `webhook`:** optional `timeout` is included in the interrupt `data` payload (visible via `flowgraph resume --list --json`) so operators can see the intended deadline.
- **`webhook`:** interrupt `data` also includes `mode: "webhook"` and `webhookUrl`.

### `timeout`

`timeout` on `until`/`signal`/`webhook` sets `deadlineAt` on the interrupt. It is enforced two ways, both best-effort and in-process: (1) when a run returns `interrupted` under `onInterrupt: fail` or `webhook`, the compiled graph arms a timer that resumes only the overdue interrupt(s) with `{ timedOut: true }` at the earliest deadline, then re-arms for any remaining deadlines (pass `onWaitTimeout(result)` to `compileGraph` to receive that background run's result; failures are also emitted as `run.error`); (2) a later `resume()` or `getState()` after the deadline times out only those overdue interrupts. A `resume()` in that window keeps the caller's answers for gates that are not overdue and applies `{ timedOut: true }` only to the overdue ones. Sibling gates, including human approvals and later webhook waits, stay pending, and their HTTP routes stay registered. Timers do not survive a process restart. The deadline does, because it is stored on the checkpointed interrupt: after a restart, a host that calls `compiled.sweepGates(threadId)` (or `getState(threadId)`) applies any overdue timeouts the same way, without answering siblings, and the engine emits `interrupt.expired` for each. Only `wait` arms the in-process timer; `hitl` and `workshop` deadlines are driven by the host alone (see [`hitl` deadlines](#deadlines-and-reminders-timeout-remind)).

`wait` for external signals/conditions/webhooks uses interrupt/resume so the pause survives restarts (the HTTP listener itself does not).

---

## 9b. `demo` — best-effort artifact capture

Capture a small artifact that demonstrates what a pipeline produced — an API request/response transcript, a web screenshot, a short page-load video, a mobile-simulator recording, or an attached file/document. Modes are **explicit** (no auto-detection of "is this a web app"). To show that something works rather than that it loaded, use a [`steps` flow](#proving-an-objective-with-steps): it signs in, clicks through, and checks what the page shows. Native flows still belong in a prior `shell`/`script` node, with `demo` attaching the result via `file`. Simulator screenshot/video capture **is** in-scope.

**Exactly one** of `http`, `screenshot`, `file`, `video`, `simulator`, or `steps` must be set.

```yaml
# API request/response transcript
- id: prove-api
  type: demo
  with:
    label: "health check"
    http:
      method: GET
      url: "http://localhost:{{ state.port }}/health"
      headers:
        Authorization: "Bearer {{ secret.API_TOKEN }}"   # API_TOKEN listed in top-level secrets:
    # output omitted → state.outputs.prove-api

# Web screenshot (requires optional peer `playwright`)
- id: prove-ui
  type: demo
  with:
    screenshot:
      url: "http://localhost:{{ state.port }}/"
      waitFor: "main"          # CSS selector, or a duration like "2s"
      video: false             # optional short page-load recording
      viewport: { width: 1280, height: 720 }

# Attach a file produced earlier in the pipeline
- id: attach-report
  type: demo
  with:
    file:
      path: "{{ state.outputs.build.reportPath }}"

# Web video (requires optional peer `playwright`)
- id: prove-ui-video
  type: demo
  with:
    video:
      url: "http://localhost:{{ state.port }}/"
      duration: 5s
      waitFor: "main"
      scroll: true

# iOS Simulator recording (requires Xcode `xcrun simctl`)
- id: prove-mobile
  type: demo
  with:
    simulator:
      platform: ios
      device: "iPhone 15"      # Android: adb serial of a running device, e.g. emulator-5554
      app: com.example.app
      capture: video
      duration: 15s
```

### Modes

| Mode | What it does | Extra deps |
|---|---|---|
| `http` | Re-issues the request; writes a JSON transcript (credentials masked, see below). `timeout` defaults to 30s | none |
| `screenshot` | Headless Chromium via Playwright; PNG screenshot (+ tracked `.webm` extra when `video: true`) | optional peer `playwright` (+ `npx playwright install chromium ffmpeg`) |
| `video` | Headless Chromium page recording; `.webm` is the primary artifact. It covers the page load and `waitFor`, then `duration` more | optional peer `playwright` |
| `simulator` | iOS (`xcrun simctl`) or Android (`adb`) screenshot / `recordVideo` / `screenrecord`. An iOS `device` is booted if needed; an Android `device` is the serial of one already running. A failed launch or deep link fails the capture instead of recording whatever is on screen. After a launch or deep link the capture waits up to `settle` (default 30s) for the screen to change and hold still; if it never does, the capture still happens and raises a warning issue. A recording starts before the app opens and covers it opening, then runs `duration` more. On iOS a still screen gives a very short clip whatever `duration` says, because `simctl` only writes frames when the screen changes, and a clip under half of `duration` raises a warning issue. Android recordings stop at 180s | Xcode (not just the command-line tools) or Android SDK platform-tools |
| `file` | Copies a file from the run workspace, or from a worktree this thread created, into the artifact folder. Anything else is refused, including through a symlink | none |
| `steps` | Runs a scripted flow against `target.web` and checks assertions. See [below](#proving-an-objective-with-steps) | optional peer `playwright` |

### Status, best effort and `strict`

Every result has a `status` that says what it shows ([ADR-0019](./adr/0019-demo-objectives-and-evidence.md)). `ok` follows from it and nothing else: `true` for `passed` and `inconclusive`, `false` for `failed` and `not_captured`.

| `status` | Meaning | `ok` | Files |
|---|---|---|---|
| `inconclusive` | The capture worked and recorded no failure. Nothing checked an objective, so it shows that something was captured, not that something worked. Every successful capture in the five shorthand modes is this, and so is a `steps` flow with no positive assertion | `true` | yes |
| `failed` | The capture worked and recorded a failure: `http`, `screenshot` or `video` got an HTTP status outside `expect.status`, which by default means 400 or above, or a step or assertion in a `steps` flow did not hold | `false` | kept as evidence |
| `not_captured` | Nothing was captured: Playwright or its browser missing, connection refused, DNS error, source file not found, app did not launch, empty output, … | `false` | none |
| `passed` | A `steps` flow ran to the end, every assertion held, at least one positive assertion ran, and evidence exists. No other mode can produce it | `true` | yes |

Neither failure **fails the run** by default: the node raises a run issue and logs a warning so the rest of the pipeline can continue. A graph that needs more than "something was captured" can route on `status`. A host node policy refusal is not a capture failure and always fails the node: `{{ secret.X }}` when the policy blocks secrets or when the graph does not list `X` under its top-level `secrets:`, an `http` target outside the outbound HTTP policy, or a `screenshot`, `video` or `steps` capture while an outbound HTTP policy is set (a browser loads pages and redirects outside those checks). Set `with.strict: true` to fail the node instead when the artifact is required; its entry still lands in the manifest. A strict capture whose tools are missing is a preflight error, so the run stops before it starts rather than at the end.

Use `expect` when a different status is the point, such as proving a 404 page:

```yaml
- id: prove-404
  type: demo
  with:
    screenshot:
      url: "http://localhost:{{ state.port }}/missing"
      expect: { status: [404] }   # also on http and video
```

### Proving an objective with `steps`

`objective` says what a capture is evidence for, and `steps` is the only mode that can show it holds:

```yaml
- id: prove-checkout
  type: demo
  with:
    objective: "A signed-in user can complete checkout"
    target:
      web: { url: "{{ state.baseUrl }}/login", timeout: 2m, stepTimeout: 30s }
    steps:
      - fill: { selector: "#email", value: "{{ config.vars.testUser }}" }
      - fill: { selector: "#password", value: "{{ secret.TEST_PASSWORD }}" }   # TEST_PASSWORD listed in top-level secrets:
      - click: 'button:has-text("Sign in")'
      - expect: { url: "**/account" }
      - click: "text=Checkout"
      - expect: { text: "Order confirmed" }
      - screenshot: confirmation
    expect: { noConsoleErrors: true }
```

| Step | Effect |
|---|---|
| `goto: <url>` | Navigate. `javascript:` addresses are refused |
| `click: <selector>` | Click, waiting for the element. A selector matching several elements fails rather than guess: `text=Sign in` also matches a "Sign in" heading |
| `fill: { selector, value }` | Fill an input |
| `press: <key>` | Press a key on the focused element |
| `wait: <selector or duration>` | Same rule as `waitFor` |
| `screenshot: <name>` | Save a named screenshot |
| `expect: { ... }` | Assert, with exactly one of the checks below |

| Check | Positive? | Holds when |
|---|---|---|
| `text: <string>` | Yes | The text is visible on the page before the step times out; text hidden in the DOM does not count. It is a case-sensitive substring, so `Saved` holds on "Not Saved" too: choose text that only the good outcome shows, or use `visible` |
| `visible: <selector>` | Yes | An element is visible |
| `url: <glob>` | Yes | The page URL matches. A query string is part of the URL |
| `hidden: <selector>` | No | No matching element is visible |
| `with.expect.noConsoleErrors: true` | No | No `console.error` or uncaught page error during the flow, including the "Failed to load resource" the browser logs for any response of 400 or above |

Negative checks can't produce `passed` alone, because they also hold on a blank page.

Any page the flow reaches, by `goto`, a click or a redirect, fails the flow with a status of 400 or above, unless `target.web.expect.status` lists that status. For the first page, as in the other modes, `expect.status` is the full list of what counts as success. Requests for images, scripts and other resources don't count, though the browser logs their errors, which `noConsoleErrors` sees.

**The harness chooses the evidence.** A flow is always recorded from the first navigation and always ends with a screenshot, on failure as well, where it shows the point of failure and no later steps run. It pauses for just under a second after each step that changes the page, so the recording can be followed; this counts toward the flow's time. If the recording or the final screenshot is lost, the status stands and a warning issue is raised.

`target.web.timeout` bounds the whole flow (default 2m), and each step waits up to `stepTimeout` (default 30s). A node-level `timeout` is still the outer limit. A node-level `retry` re-runs the whole flow, side effects included.

**What the status means here:**

- Not reaching `target.web.url` at all, or losing the browser, is `not_captured`, and no files are kept. A later `goto` that can't connect is `failed`, because the target was reached.
- A flow really clicks "Place order", so point flows at local or test environments.
- `passed` means exactly what the assertions say. `text: "Order confirmed"` proves that text was visible, not that an order exists. The result lists the literal checks so a reviewer can judge whether they are enough.

**Objectives.** `objective` is also allowed on the five shorthand modes, which suits "a human should look at this", but such a node can never be `passed`. With an `objective`, `strict` throws unless the status is `passed`, so `strict` on a shorthand capture with an `objective` always throws. A `failed` result with an `objective` raises `OBJECTIVE_FAILED` instead of `CAPTURE_FAILED`.

**Agents.** A `demo` node with `objective` or `steps` can't be an agent tool, which is a compile error (`DEMO_OBJECTIVE_AS_TOOL`). A tool call writes no `state.outputs`, and an agent choosing its own assertions would make `passed` meaningless.

### Cancelling a run

Aborting the run stops a `demo` capture in every mode, and it is not treated as a failed capture: no `CAPTURE_FAILED` issue, no manifest entry, and `strict` has nothing to turn into an error. The run ends as `aborted`, and no half-written file or `.recording-` folder is left behind.

| Mode | What an abort does |
|---|---|
| `screenshot`, `video`, `steps` | Closes the browser context, which rejects whatever Playwright call is in flight (loading the page, `waitFor`, `duration`), and closes the browser. An abort during browser launch closes the browser once it has started |
| `simulator` | Kills the `simctl` or `adb` steps and the settle wait. Stops `simctl recordVideo`. On Android also stops `screenrecord` on the device and deletes its temp file there, because stopping the adb client alone leaves the file (and on some devices the recorder) behind |
| `http` | Cancels the request, with the same effect as the other modes |
| `file` | Checks before it copies |

The engine reports the run as `aborted` the moment the signal fires, and the capture finishes cleaning up after that: usually within a few hundred milliseconds for a browser, and a few seconds for an Android device. A recorder that does not finish is killed after 15 seconds. A host that exits straight away still gets the cleanup that cannot wait: child processes are signalled, scratch files are removed, and the Android device cleanup runs as a separate process. A node-level `timeout` stops the capture the same way and leaves nothing behind, but it is not a cancel: the attempt fails with `Node timed out`, even without `strict`, and the run fails unless a retry succeeds or `on.error` handles it. It raises no `CAPTURE_FAILED` issue and writes no manifest entry. Use a mode's own `timeout` for a capture that should fail softly with `not_captured`.

A gate that lists a failed capture in `with.artifacts` adds a "Capture problems" section to its message and sets `captureFailures` in its data, so the human sees why evidence is missing. See [Reviewing generated assets](#reviewing-generated-assets-artifacts-select-round).

### What transcripts mask

`http` transcripts, and the `request` / `response` in the result, mask sensitive headers (including names in `runtime.secrets.redact.headers`), sensitive query parameters and URL credentials, string fields with sensitive names (`password`, `apiKey`, `token`, …) at any depth, and any `{{ secret.* }}` value this node rendered, wherever it appears. Every masked value shows as `[REDACTED]`, the same marker `http` events and `webhook` results use. This is best effort: a secret under an innocent name in a response body stays visible. `steps` results mask the same way: a `fill` value holding a secret is recorded as `[REDACTED]` whatever its length, and steps, assertions, console messages and Playwright's own errors all pass through the same masking, including percent-encoded forms of a secret, though a secret shorter than 6 characters is only masked in `fill`. A `label` or `objective` is masked in every mode, including in the file names a label produces. Screenshots and videos are not masked.

### Result shape

Every field is written on every run, `null` when it does not apply (`artifacts` is `[]`), so the result has the same shape whichever way the capture went. A graph can rely on `path: null` meaning there is no file.

```ts
{
  ok: boolean;                       // derived from status
  status: "passed" | "failed" | "inconclusive" | "not_captured";
  kind: "http" | "screenshot" | "file" | "video" | "simulator" | "steps";
  objective: string | null;          // the claim this capture is evidence for
  path: string | null;               // absolute path of the main file; set with status "failed", as evidence
  mimeType: string | null;
  sizeBytes: number | null;
  reason: string | null;             // why status is failed or not_captured
  capturedAt: string;
  label: string | null;
  extra: Array<{ path, mimeType, kind, sizeBytes? }> | null; // absolute paths, e.g. the screenshot's recording
  pageStatus: number | null;         // screenshot and video: HTTP status of the page opened
  request: { ... } | null;           // http mode, headers redacted
  response: { ... } | null;
  artifacts: Artifact[];             // workspace-relative records, main file first
  steps: Array<{ index, action, detail, ok, ms, error? }> | null;  // steps mode; index 0 opens the page
  assertions: Array<{ check, positive, held, observed? }> | null;  // steps mode; the literal checks
  console: { errors: number; messages: string[] } | null;          // steps mode; first 20, masked
}
```

`artifacts` holds the same files as `path` and `extra`, as `Artifact` records (`path` relative to the workspace, `mimeType`, `sizeBytes`, `role`, `sha256`), which is what gates, previews and media nodes read. Prefer it in new graphs. `request` and `response` are nested objects and still merge across runs: a key in `response.headers` from an earlier run can remain. Read them with `output.to` when a graph loops.

Files live under `<workspace>/.flowgraph/artifacts/<threadId|runId>/<nodeId>/`, where media nodes write theirs. Captures made before this layout are in `.flowgraph/demo/<nodeId>/` and are not moved.

Artifacts are **files on disk** (paths in state), not inline binary data. See [05 — State & Data](./05-state-and-data.md).

### Artifact manifest (run-scoped tracking)

Every `demo` capture (success or best-effort failure) appends one JSON line, with `status` and `artifacts`, to:

```
<workspace>/.flowgraph/demo/runs/<threadId|runId>/manifest.jsonl
```

The key prefers `threadId` so captures before and after a HITL pause land in the same file. This fires whether `demo` runs as a normal graph step or as an agent tool call (tool results do not write graph state, but the disk side effect + manifest entry still persist). Desktop uses this manifest for the run-summary report and the Run History artifact list.

### Exposing `demo` as an agent tool

To let an LLM decide **how many** artifacts to capture and of **what kind**, author several single-purpose `demo` instances that template their variable fields from `{{ input.* }}`, then expose them as tools on an `agent` node. Use top-level `description` and `toolInput` (JSON Schema) so the model knows what arguments each tool accepts:

```yaml
nodes:
  - id: screenshot-tool
    type: demo
    description: "Capture a screenshot of a web page URL"
    toolInput:
      type: object
      properties:
        url: { type: string, description: "Page URL to open" }
        label: { type: string, description: "Short artifact label" }
        waitFor: { type: string, description: "CSS selector or duration (e.g. main, 2s)" }
      required: [url]
    with:
      label: "{{ input.label }}"
      screenshot:
        url: "{{ input.url }}"
        waitFor: "{{ input.waitFor }}"

  - id: http-transcript-tool
    type: demo
    description: "Hit an HTTP endpoint and save a request/response transcript"
    toolInput:
      type: object
      properties:
        url: { type: string }
        label: { type: string }
      required: [url]
    with:
      label: "{{ input.label }}"
      http:
        method: GET  # Static enum; use separate tool instances for other methods.
        url: "{{ input.url }}"

  - id: demo-director
    type: agent
    with:
      prompt: >
        Capture 1–4 demo artifacts for the app at {{ state.baseUrl }}.
        Prefer screenshots of key screens and an API health transcript when useful.
      tools:
        - node: screenshot-tool
        - node: http-transcript-tool
```

The agent may call each tool zero or more times with different arguments. Each call runs the `demo` node with those args as `input`; files land under `.flowgraph/artifacts/<thread>/<nodeId>/` and are tracked in the run manifest. Tool return values stay intra-agent (they do not overwrite `state.outputs.<nodeId>`).

### Compose for anything harder

Need to log in, click through a flow, or drive a custom mobile script? Do that in a `shell`/`script` node (or Playwright MCP), then attach the resulting file with `demo` `file` mode. Simulator screenshot/video capture is in-scope for `demo`; arbitrary interactive flows are not.

---

## 9b2. `check` — deterministic quality gate

Runs a tool (a linter, a test runner, an analyzer), reads its report into one normalized findings shape, optionally compares it with the same tool run at a base revision so that only **new** findings count, and returns a `status` a graph can route on. No model is involved: the same report always gives the same verdict. It is the pass/fail step between agents that write code and the nodes that ship it.

```yaml
- id: lint
  type: check
  with:
    tool: biome                         # label for reports and messages
    run:                                # argv, no shell: same rules as `shell` without `shell: true`
      command: pnpm
      args: [exec, biome, lint, --reporter=sarif, .]
      cwd: "{{ state.worktree.path }}"  # the run workspace, or a worktree this thread created
      timeout: 10m                      # for each process the node starts (default 10m)
      env: { CI: "1" }
    report:
      from: stdout                      # stdout (default) | file
      # path: reports/biome.sarif       # with from: file; resolved inside cwd
      format: sarif                     # sarif | junit | json-lines | exit-code
    baseline:                           # optional
      ref: "{{ state.baseRef }}"
      install: [pnpm, install, --frozen-lockfile]
    gate:
      failOn: new                       # new | any | none (default: new with a baseline, else any)
      minSeverity: warning              # error | warning | note (default warning)
    output: { to: lintResult }

- id: gate
  type: router
  with:
    mode: rules
    routes:
      - { name: ok, when: "{{ state.lintResult.status == 'passed' }}", to: ship }
      - { name: fix, when: "{{ state.lintResult.status == 'failed' }}", to: fix-it }
      - { name: broken, default: true, to: tooling-broken }
```

Runnable: [`examples/check-gate`](../examples/check-gate/).

### Status

| `status` | Meaning |
|---|---|
| `passed` | The tool ran, its report was read, and the gate found nothing to block on |
| `failed` | The gate found blocking findings (`failOn`). Raises a `CHECK_FAILED` run issue (warning) and the run continues, unless `with.strict: true` |
| `error` | The check could not be made, so nothing was decided: the program was not found, it timed out, was killed, or wrote more than 64M characters; the report is missing, empty, stale or unreadable; the baseline could not be checked. Raises `CHECK_FAILED` (severity `error`; `TOOL_NOT_FOUND` for a missing program). `reason` says why |

An `error` is never a `passed`: route it (a default route in a `router` catches it) rather than treating "not failed" as "good". `with.strict: true` throws for both `failed` and `error`. Cancelling the run is neither: the node rejects with the abort reason, raises no issue and keeps no files.

A non-zero exit is **not** an error when a report was produced, since linters exit 1 on findings. The exit code is returned as `exitCode`, and the findings decide the status. The exceptions are the cases where the report cannot be trusted: an empty `sarif` / `junit` report, an empty `json-lines` report from a tool that exited non-zero, a program killed by a signal.

### Report formats

| `format` | Reads |
|---|---|
| `sarif` | SARIF 2.1.0: `runs[].results[]`. `ruleId` (or `rule.id`, or `rules[ruleIndex].id`), `level` (`error` → error, `warning` or missing → warning, `note` / `none` → note), `locations[0].physicalLocation` (`artifactLocation.uri`, `region.startLine`), `message.text`. Suppressed results are skipped |
| `junit` | JUnit XML. Every `<testcase>` with a `<failure>` or `<error>` is an `error` finding: `ruleId` is the `classname`, `message` is `<test name>: <failure message>`, and the path is the `file` attribute, or the `classname` when it looks like a path (Vitest, Jest). `<skipped>` is a `note`. Read by a small built-in XML reader: no dependency, no entity expansion, no network |
| `json-lines` | One JSON object per line with `ruleId`, `severity`, `path?`, `line?` and `message` (`severity` also accepts `info`, `warn`, `fatal`, …). An empty report is zero findings |
| `exit-code` | Nothing is parsed. A non-zero exit is one `error` finding (`exit-code`: `<tool> exited with code N`); the combined output is kept as the report. This is the default when `report` is not set |

Absolute paths inside `cwd` (Biome writes absolute `file` URIs) are made relative to it, so base and head compare equal.

### Fingerprints and the baseline

Each finding has a `fingerprint`: a hash of the rule id, the normalized path, and the message with numbers and white space collapsed. **The line is not part of it**, so code that moved is not new. Head and base findings are compared as a multiset by fingerprint: with 3 findings of one fingerprint at head and 2 at base, 2 are existing and 1 is new. A fingerprint at base with no match at head counts as `fixed`.

With `baseline.ref`, the node runs the same command in a temporary **detached git worktree** at that revision, in the same directory relative to the repository, after the optional `install` argv (run at the worktree root, with the same `env` and timeout). The worktree is created under the worktree root: `<runtime.worktrees.root>/.check-base/` when the graph sets a root, otherwise `<workspace>/.flowgraph/check-base/` and removed when the node ends, including on a failure, a timeout and a cancel; the `check-base` directory itself is removed with it once it is empty. Note that a root outside the workspace (for example `".."`) puts `.check-base` outside the workspace too. Safety rules, as for the [`worktree`](#9c-worktree--isolated-git-worktrees) node:

- The ref must resolve to a commit with `git rev-parse --verify`; values starting with `-`, containing white space, `..` or `@{` are refused, and the worktree is made from the resolved commit, not from the text.
- The checkout directory must be inside the worktree root, also after resolving symlinks.
- It is never registered as one of the thread's worktrees, so `cleanupOnEnd` has nothing to do for it.

The checkout has no installed dependencies: use `install` (or a tool that does not need them). A base that cannot be checked (bad ref, failed install, the tool crashing there) makes the result `error`, not a pass. Without a `baseline`, every finding is new.

### Gate

`failOn` picks what blocks: `new` (needs a `baseline`), `any`, or `none` (always `passed`; the findings are still reported). `minSeverity` drops lower findings **from everything** the node returns, on both sides of a comparison: `total`, `new`, `fixed`, `bySeverity` and `findings`. The raw report artifact keeps all of them.

### Running the tool

`run` follows the `shell` node's argv mode: no shell, `command` is never a template, each `args` entry is rendered to one argument, and a sandbox profile is checked before anything starts. The child gets the default environment allowlist plus the `env` you set (templates and `{{ secret.X }}` work). `inheritEnv` is not available here; set the value explicitly. `cwd` must be inside the run workspace or inside a worktree created by this thread's `worktree` nodes (or handed down by a parent with [`inheritWorktrees`](#using-the-parents-worktrees-in-a-child)), also after resolving symlinks. A `report.path` must resolve inside `cwd`. A report file that existed before the run and was not rewritten counts as missing; the node never deletes it. The node does not use crash replay: a `check` that is reached again runs again, which is what a fix loop needs.

The child runs in its own process group. A timeout (`run.timeout`, per process) or a cancel kills the whole tree. A node-level `timeout` aborts the attempt like a cancel does and fails it with `Node timed out`; `run.timeout` returns `error` instead, so a graph can route on it.

### Result shape

```ts
{
  status: "passed" | "failed" | "error";
  tool: string;
  exitCode: number | null;              // null: killed, or never started
  counts: { total: number; new: number; fixed: number; bySeverity: { error: number; warning: number; note: number } };
  findings: Array<{                     // at most 200, new first, then by severity
    ruleId: string;
    severity: "error" | "warning" | "note";
    path?: string;                      // relative to cwd where possible
    line?: number;
    message: string;                    // at most 1000 characters
    fingerprint: string;
    new: boolean;
  }>;
  truncated: boolean;                   // more findings than listed
  report: Artifact | null;              // the raw report; null when the tool wrote nothing
  baseRef?: string;
  reason: string | null;                // why the status is error; null otherwise
  durationMs: number;
}
```

Report bytes never enter state. The raw report is a file under `<workspace>/.flowgraph/artifacts/<threadId|runId>/<nodeId>/` (one per run of the node, so a fix loop keeps every round's evidence) and `report` is its `Artifact` record (written under the run's workspace, also inside a subgraph) (`mimeType` `application/sarif+json`, `application/xml`, `application/x-ndjson` or `text/plain`; `meta.tool`, `meta.format`). A `hitl` gate shows it with `with.artifacts: ["{{ state.lintResult.report }}"]` like any other artifact. Unlike `demo`, `check` writes no entry to the demo manifest.

### Routing

Route on `{{ state.<name>.status }}` with a [`router`](#3-router--intelligent--rule-based-routing), as above. `check` has no `routes` of its own: the answer is a value in state, not a human's choice as in `hitl`, and a router also lets you route on `counts.new` or a severity.

---

## 9c. `worktree` — isolated git worktrees

Creates, removes, or lists `git worktree`s so parallel branches (e.g. a `map` of agents) each get their own checkout.

```yaml
- id: isolate
  type: worktree
  with:
    action: add                # add (default) | remove | status
    branch: "farm/{{ state.item.id }}"
    path: ".worktrees/{{ state.item.id }}"   # relative to runtime.workspace
    # repo: ../other-repo      # git repo root; default runtime.workspace
    # reset: false             # add only: allow resetting an EXISTING branch to the start point
    # startPoint: main         # add only: branch/tag/sha to branch from (templates ok); default HEAD of repo
    output: { to: worktree }   # { path, branch, head, action }
```

Safety rules (enforced at run time; violations fail the node with a clear error):

- **Branch names** must pass `git check-ref-format --branch` unchanged; names starting with `-`, containing whitespace, or using `@{…}` are rejected.
- **Paths** must resolve strictly inside the worktree root (`runtime.worktrees.root`, absolute or workspace-relative; default `runtime.workspace`), also after resolving symlinks. Values starting with `-` are rejected, and paths are passed to git after `--`.
- **Start point.** `startPoint` is resolved with `git rev-parse --verify <ref>^{commit}` (the same rules as `check`'s `baseline.ref`): values starting with `-`, containing white space, control characters, `..` or `@{` are refused, a ref that is not a commit fails, and the worktree is created from the resolved sha, not from the text. Without it the branch starts at the HEAD of `repo`. The `head` output is the start commit.
- **Existing branches are never moved silently.** `add` uses `git worktree add -b`; if the branch already exists the node fails unless `reset: true` is set (then `-B`, which resets the branch to the start point, HEAD by default).
- **`remove`** uses `--force` only for a worktree this thread's own `worktree` nodes created (tracked in the reserved `__worktrees` channel). Any other worktree is removed without `--force`, so git refuses if it has uncommitted changes.

`runtime.worktrees.cleanupOnEnd: true` force-removes the thread's own worktrees when the graph completes (not on a HITL pause). Worktrees created inside a `subgraph` are the child's own and are removed when that subgraph invocation ends, by the same setting ([Worktrees a subgraph creates](#worktrees-a-subgraph-creates)).

```yaml
runtime:
  worktrees:
    root: .worktrees        # optional
    cleanupOnEnd: true
```

---

## 9d. `image` / `video` / `model3d` / `audio` — generative media

Generate images, video clips, 3D assets and audio. All four share one contract (see [ADR-0017](./adr/0017-generative-media-nodes-and-plugin-manifest.md)): pick a **media provider**, run (or re-attach to) a job, save the results as **Artifacts**.

```yaml
providers:
  grok:  { kind: langchain, vendor: xai }   # one entry: LLM + image + video, configured once
  tripo: { kind: media, vendor: tripo }     # dedicated media backend (apiKeyEnv: TRIPO_API_KEY by default)

nodes:
  - id: concept
    type: image
    provider: grok                 # any provider that supports images
    # model: <vendor model id>    # optional; the vendor default otherwise
    with:
      prompt: "a lighthouse at dusk, painterly"
      aspectRatio: "16:9"
      count: 2

  - id: mesh
    type: model3d
    provider: tripo
    with:
      input: "{{ state.outputs.concept.artifact }}"   # image-to-3D from the previous node
      format: glb
      texture: true

  - id: narration              # audio: speech | sfx | music
    type: audio
    provider: voices           # a provider that can make speech
    with:
      kind: speech
      voice: narrator
      text: "{{ state.outputs.script.text }}"
```

| Field | Applies to | Notes |
|---|---|---|
| `prompt` | all | Required for `image`; `video`/`model3d` need a `prompt`, an `input`, or both. Templates allowed. |
| `input` | all | Reference input(s): an Artifact, a media node's whole output, a `{ path }`/`{ url }` object, a workspace path, an http(s) URL or a `data:` URI. Local paths must resolve **inside the run workspace**. |
| `count` | all | Outputs wanted (image ≤ 10, video/model3d/audio ≤ 4). Split into several jobs when the vendor produces fewer per job. |
| `size`, `aspectRatio`, `quality` | image | Vendor-interpreted strings. |
| `duration` (seconds), `aspectRatio`, `resolution` | video | |
| `mode` (`text`/`image`/`multiview`), `format` (`glb` default, `gltf`, `fbx`, `obj`, `usdz`, `stl`, `3mf`), `texture` | model3d | `mode` defaults from the number of inputs. |
| `kind` (`speech` / `sfx` / `music`), `text`, `voice`, `language`, `duration`, `instrumental`, `format` (`mp3`, `wav`, `ogg`, `flac`, `opus`) | audio | `kind` is required. `speech` needs `text` (the script) and usually a `voice`; `sfx` needs a `prompt` and optionally a `duration`; `music` needs a `prompt` and/or `text` (lyrics), and `instrumental: true` drops vocals. `input` can be reference audio where the vendor supports it. |
| `seed`, `negativePrompt` | all | Passed when the vendor supports them. |
| `variant` | all | String or number (templated). Part of the job fingerprint, **never sent to the vendor**. Looping back to a media node with an unchanged request re-attaches to the finished job (no new call); change `variant`, for example `"{{ state.check.round }}"`, to force a new one. Unset, null or empty (such as before the first answer) keeps the fingerprint identical to a node without `variant`, so in-flight journal entries still match after an upgrade. |
| `params` | all | Vendor passthrough options. |
| `timeout` | all | Whole-job limit. A node `timeout` or `runtime.timeoutDefault` is that deadline; otherwise image 5m, audio 10m, video/model3d 15m. On timeout the job is left running and a retry re-attaches. |

**Output** (`state.outputs.<id>`, or per `output:`):

```jsonc
{
  "artifact": { "kind": "artifact", "path": ".flowgraph/artifacts/<thread>/<node>/<job>-0.png", "mimeType": "image/png", "sizeBytes": 123456, "role": "image", "sha256": "…", "meta": { "width": 1024, "height": 1024, "source": { "provider": "grok", "model": "…" } } },
  "artifacts": [ /* every output */ ],
  "count": 2, "provider": "grok", "vendor": "xai", "costUSD": 0.04, "reused": false
}
```

Files live under `<workspace>/.flowgraph/artifacts/<thread>/<node>/`; state holds only the record.

**Durability and cost.** Media nodes persist a submission intent in `.flowgraph/jobs/<thread>/` **before** calling the vendor, including synchronous generation. Accepted handles replace the intent; completed results include artifacts and cost. Resume re-attaches to a saved handle or reuses completed files without another purchase. An uncertain intent raises `MEDIA_SUBMISSION_UNCERTAIN` and refuses automatic submission. Best-effort cancellation retains the handle until the vendor confirms its terminal outcome. A confirmed failed/canceled job clears its journal; missing completed files require restoring them or explicitly changing `variant`. The submission identity is available as `MediaCallContext.submissionId` for adapters whose vendor supports idempotency. It does not by itself guarantee vendor deduplication.

To recover an uncertain request, first run `flowgraph recover graph.yaml --thread <id>` to discover the ownership claim, usage/replay receipts, media node/fingerprint identities and checkpoint IDs. It performs no graph execution. `media inspect graph.yaml --thread <id>` also lists all journals and resolves the workspace from the graph; an explicit `--workspace` overrides it. A targeted missing journal is an error, not a successful null result.

Stop/reconcile the owner and vendor work, then release any inspected crash claim with `flowgraph thread release`. Resolve an exact media `--node`, `--fingerprint` and `--submission` with `flowgraph media resolve` plus `--owner-stopped` and either `--handle '<vendor-handle-json>'` or `--not-submitted` **only when the vendor confirms non-acceptance**. Matching usage receipts are reconciled together: an accepted handle needs its confirmed `costUSD` (or `--cost-usd`); confirmed non-submission records zero. Multiple matching legacy receipts require `--receipt`. Repeating the same recovery is safe; a conflicting resolution is refused.

**Synchronous image limitation:** OpenAI image generation has no pollable handle before its HTTP response. Killing the process after acceptance but before that response loses the result; the engine cannot reconstruct it or prove non-submission. An uncertain intent therefore stays blocked until the operator obtains a vendor outcome. If there is no recoverable result, explicitly request a new generation with a different `variant` after reconciling the original charge and understanding that it can purchase again. `--not-submitted` is not a shortcut for an unknown outcome.

OpenAI image dimensions are checked offline and again after rendering, before intent/submission. GPT Image 2-family sizes require multiples of 16, maximum edge 3840, ratio within 1:3–3:1 and 655360–8294400 pixels; `auto` remains supported. See the [vendor size constraints](https://developers.openai.com/api/docs/guides/image-generation).

**Events:** `custom.media.job` with `phase` = `submitted | resumed | progress | done | reused`.

**Under a host node policy** (`outboundHttp`), URL inputs are refused; pass an Artifact or workspace path instead.

---

## 9. Node type summary

Core built-in node types live in `@flowgraph/core`. Product node packages are separately versioned **preview** packages registered by default in `@flowgraph/cli` (import them directly for programmatic runs).

| `type` | Purpose | Capabilities | Package |
|---|---|---|---|
| `agent` | Agent loop w/ tools (hub & spoke) | streaming, interruptible, side-effecting | `@flowgraph/core` (+ provider pkg) |
| `skill` | Run a declared skill | varies by skill | `@flowgraph/core` (+ `@flowgraph/skills`) |
| `router` | Choose next node(s) | routing | `@flowgraph/core` |
| `http` | Outbound HTTP (and idempotent notifications with `once: true`) | side-effecting | `@flowgraph/core` |
| `mcp` | MCP tool/resource call | side-effecting | `@flowgraph/core` (+ `@flowgraph/mcp` at runtime) |
| `shell` | Run a local program, or a shell command line with `shell: true` | side-effecting | `@flowgraph/core` |
| `script` | Sandboxed inline Node.js (ESM) | side-effecting | `@flowgraph/core` |
| `function` | Registered TS function | varies | `@flowgraph/core` |
| `fail` | End the run as failed with a rendered reason (`FLOW_FAILED`) | terminal | `@flowgraph/core` |
| `subgraph` | Nested / embed a child graph | composite | `@flowgraph/core` |
| `spawn` | Start a child graph on its own thread and continue | side-effecting | `@flowgraph/core` |
| `await` | Wait for a spawned child and take its result | interruptible | `@flowgraph/core` |
| `map` | Fan-out over a collection | composite, parallel | `@flowgraph/core` |
| `hitl` | Human approve / question / choice gate | interruptible | `@flowgraph/core` |
| `wait` | Delay / condition / signal / inbound webhook gate | interruptible | `@flowgraph/core` |
| `memory` | Persistent thread/org memory | side-effecting | `@flowgraph/core` |
| `demo` | Best-effort artifact capture (HTTP / screenshot / video / simulator / file) | side-effecting | `@flowgraph/node-demo` (preview; optional `playwright`) |
| `check` | Quality gate: run a tool, normalize its report (SARIF / JUnit / json-lines / exit code), compare with a base revision, route on `passed` / `failed` / `error` | side-effecting | `@flowgraph/node-check` (preview) |
| `service` | Start/stop long-running background processes | side-effecting | `@flowgraph/node-service` (preview) |
| `port` | Allocate free TCP port(s) at run time | — | `@flowgraph/node-port` (preview) |
| `workshop` | Facilitated agenda session (human answers per item) | interruptible | `@flowgraph/node-workshop` (preview) |
| `worktree` | Add / remove / list isolated git worktrees | side-effecting | `@flowgraph/node-worktree` (preview) |
| `image` | Generate / edit images | side-effecting | `@flowgraph/media` (preview) |
| `video` | Generate video clips | side-effecting | `@flowgraph/media` (preview) |
| `model3d` | Generate 3D assets (GLB, FBX, …) | side-effecting | `@flowgraph/media` (preview) |
| `audio` | Generate speech, sound effects, music | side-effecting | `@flowgraph/media` (preview) |

---

## 10. Custom node types (plugins)

Third parties extend a graph's per-compile registry by publishing a node plugin package and importing it (`imports[].nodes`). Plugin node types **must be namespaced** (`<namespace>:<name>`, `<namespace>/<name>`, or `@<scope>/<pkg>:<name>`). An unnamespaced plugin type fails with `PLUGIN_TYPE_INVALID`, and colliding with a built-in type or another plugin fails with `PLUGIN_TYPE_COLLISION`. Imported plugins and reducers are isolated to the graph compilation that imported them rather than mutating the process-wide registry. A plugin exports `NodeFactory`s:

```ts
// @acme/flowgraph-nodes-aws
import { defineNode } from "@flowgraph/core";
import { z } from "zod";

export const s3Put = defineNode({
  type: "aws:s3-put",
  configSchema: z.object({
    bucket: z.string(),
    key: z.string(),
    body: z.string(),
  }),
  capabilities: { sideEffecting: true },
  build(_ctx, _nodeSpec, config) {
    return {
      contract: { inputs: {/*...*/}, outputs: {/*...*/} },
      capabilities: { sideEffecting: true },
      async run(state, runCtx) {
        // ... perform the upload using config, state and runCtx ...
        return { update: { /* ... */ } };
      },
    };
  },
});

export default [s3Put];   // registered in the per-compile registry when imported
```

Custom nodes get the full runtime treatment (events, hooks, tracing, retries) automatically. They should declare accurate `capabilities` (especially `sideEffecting`) so replay/retry stays safe. Where a node depends on environment/tools, prefer expressing those as a **skill** or documenting them so preflight can warn.

Media adapter recovery distinguishes rejected submissions from uncertain outcomes.
Built-in adapters declare `submissionTransport: "fetch"`: all paid submissions use
`ctx.fetch`, allowing a missing key, validation failure, rejected request or
connection refusal before acceptance to clear intent and record zero usage.
Timeouts, resets, 5xx failures and errors after an accepted mutation stay uncertain.
Custom adapters can throw `MediaSubmissionRejectedError` only when the entire
submission was definitely unaccepted; opaque SDK failures remain uncertain by
default. Fanout waits for admitted jobs to settle and persist results/cost before
reporting a sibling failure.

The CLI handles SIGHUP as cancellation while executing and while waiting for a webhook, so terminal/SSH closure stops its detached service groups. Embedded hosts should handle their shutdown signals and call `terminateThreadServices`; SIGKILL cannot run cleanup. On Windows, service-tree shutdown uses `taskkill /T /F`, so graceful `stopSignal` behavior is unavailable there. Descendants that deliberately detach or close all inherited stdio may outlive their registered leader; keep foreground service processes owned by the registry.

Custom providers must return a `stopReason` of `done`, `maxSteps`, `interrupted` or `error`. Only `done` means a completed result. Invalid values now fail with `AGENT_STOP_REASON_INVALID` and list the allowed values. Scripts are self-contained ESM modules with a default function export, for example `export default async (input, ctx) => ({value: input.value})`; a top-level `return` is not a module export. Subgraph output projections belong under `with.output`.

Media providers can report normalized token counts as `JobHandle.usage` (synchronous) or `JobStatus.usage` (async), alongside cost. Those counts enter run totals once per paid operation. Reusing completed journal artifacts makes no new call and adds no usage.
