# 06 — Events & Hooks

Two complementary mechanisms wrap the entire flow:

- **Events** — a *read-only*, structured stream of everything that happens. The basis of observability (and the live feed a future GUI subscribes to).
- **Hooks** — *interception points* that can observe **and influence** execution (mutate inputs/outputs, veto, retry, redact, inject). The basis of enhancement.

> Rule of thumb: **events tell you what happened; hooks let you change what happens.** Events never block; hooks may.

## 1. Why both

The user asked for "events and hooks for the entire flow so that we can both expose observability points as well as enhance the solution." We map that directly:

| | Events | Hooks |
|---|---|---|
| Direction | one-way emit | request/response (can return a directive) |
| Can block run? | no (fire-and-forget, buffered) | yes (awaited at defined points) |
| Can mutate? | no | yes (scoped, typed mutations) |
| Failure mode | isolated; never breaks the run | configurable (`fail` vs `isolate`) |
| Typical use | logging, tracing, metrics, UI feed, audit | policy/guardrails, redaction, caching, input/output transforms, approvals |

## 2. Event model

Every event shares an envelope:

```ts
interface flowgraphEvent<T = unknown> {
  id: string;                 // ULID
  type: EventType;            // see taxonomy below
  ts: string;                 // ISO timestamp
  runId: string;
  threadId?: string;
  graph: string;              // metadata.name
  scope: {                    // where it happened
    nodeId?: string;
    nodeType?: string;
    parentSpanId?: string;
    attempt?: number;
  };
  data: T;                    // type-specific payload (redacted)
  seq: number;                // monotonic per run (ordering)
}
```

### Event taxonomy

```
run.start            run.end            run.error          run.aborted
run.paused           run.continued      run.issue
graph.compile.start  graph.compile.end  graph.compile.error
node.start           node.end           node.error         node.skipped(when=false)
node.retry           node.timeout
node.output                              // emitted with the node's result update
state.update                             // channel(s) changed (delta)
edge.taken                               // which edge/branch was chosen (+ why)
router.decision                          // route key chosen + rationale
agent.step                         // each agent loop iteration
agent.tool.call    agent.tool.result
agent.token        // streaming token/chunk (when streaming enabled)
agent.usage        // token/cost accounting
agent.span.start   agent.span.end   // normalized spans inside one provider call (see "Agent spans" below)
memory.recall      memory.write      // memory read into a prompt / a committed long-term write (no value; `undoId` when the host keeps an undo journal)
memory.proposal                      // an agent write to org scope queued for review (no value)
skill.preflight          skill.start     skill.end          skill.error
checkpoint.write         checkpoint.load
interrupt.raised         interrupt.resumed                  // HITL / webhook / wait
interrupt.remind         interrupt.expired                  // gate reminders (sweepGates) and expiries
hook.invoked             hook.error
log                                          // structured log line forwarded as event
custom.*                                     // user-emitted via ctx.emit()
```

Events form a **tree** via `scope.parentSpanId`: a run contains nodes; an `agent` node contains steps and tool calls; a `subgraph` node contains a nested run. This tree is exactly what OTel spans mirror (§5) and what a UI renders as a timeline.

### Nested subgraph events

When a `subgraph` node embeds a child graph, the child's `node.*` / `skill.*` / `intelligent.*` / etc. events are **forwarded onto the parent run's EventBus** with:

- `scope.nodeId` / `scope.nodeType` — the child's own node identity
- `scope.parentSpanId` — the parent subgraph node's id

This lets UIs and OTel sinks visualize nested run scope without a separate subscription. Deep nesting is hop-forwarded (each embedding hop sets `parentSpanId` to that hop's subgraph node id).

**`map` note:** inner-node events from a `map` fan-out already emit on the parent bus (map does not use a private EventBus). They are attributed to the map node's context / synthetic per-item node id (`mapId[item]`); there is no per-iteration canvas node, so map does not set `parentSpanId` today.

## 3. Consuming events

### Programmatic stream

```ts
for await (const ev of runGraph.stream(compiled, { input })) {
  if (ev.type === "node.start") log(`▶ ${ev.scope.nodeId}`);
  if (ev.type === "agent.tool.call") log(`  ↳ tool ${ev.data.name}`);
  if (ev.type === "run.end") log(`✓ done in ${ev.data.durationMs}ms`);
}
```

### Subscribe with a sink

```ts
const compiled = await compileGraph(spec, {
  observability: {
    sinks: [
      consoleSink({ format: "pretty" }),
      jsonlSink({ path: "run.jsonl" }),
      otelSink(),                       // from @flowgraph/observability-otel
      myWebhookSink("https://..."),     // custom
    ],
  },
});
```

A **sink** is just `(event) => void | Promise<void>`. Sinks are isolated: a throwing/slow sink never blocks or breaks the run (errors surface as `hook.error`-style internal diagnostics, and slow sinks are buffered with backpressure/drop policy).

## 3b. Run issues

Non-fatal degradations (missing toolchain, skipped verification, failed demo capture, budget warning, swallowed node errors) are first-class **run issues**, not just log lines.

`ctx.issue({ code, severity, message, impact?, remediation? })`:

- emits `run.issue`
- appends one JSON line to `<workspace>/.flowgraph/runs/<threadId|runId>/issues.jsonl`
- merges into the reserved `__issues` state channel (capped; full history is on disk)

`RunResult.issues` is populated at every terminal return (completed, paused, interrupted, error, aborted). Agents see accumulated issues via `{{ issues }}` and a "Known issues so far" block prepended to the system prompt, and can self-declare gaps with the built-in `report_issue` tool.

CLI prints an `Issues (N)` block after a successful run (`--fail-on-issues` exits 1). Server exposes `GET /runs/:threadId/issues`. Desktop surfaces them on the Runner Issues tab and in the summarize-run report.

Well-known codes: `TOOL_NOT_FOUND`, `CAPTURE_FAILED`, `STEP_SKIPPED`, `BUDGET_EXCEEDED`, `MAX_STEPS`, `ROUTE_EVAL_ERROR`, `EDGE_GUARD_ERROR`, `ERROR_SWALLOWED`, `AGENT_REPORTED`.

## 4. Hook model

Hooks run at **defined lifecycle points** and may return a typed directive. They are registered programmatically (and a curated subset is bindable from YAML via `on:` / `runtime.hooks`).

```ts
type HookPhase =
  | "run:before" | "run:after" | "run:error"
  | "node:before" | "node:after" | "node:error"
  | "agent:beforeToolCall" | "agent:afterToolCall"
  | "state:beforeUpdate"
  | "interrupt:beforeRaise" | "interrupt:beforeResume";

interface HookContext<P extends HookPhase> {
  phase: P;
  event: flowgraphEvent;             // the triggering event (read)
  state: Readonly<GraphState>;
  run: RunMeta;
  // phase-specific payload, e.g. node input/output, tool call, etc.
}

type HookResult =
  | void                                   // observe only
  | { mutate: Partial<HookMutation<P>> }   // alter input/output/state delta (typed per phase)
  | { veto: { reason: string } }           // block this action
  | { retry: { delayMs?: number } }        // ask runtime to retry the unit
  | { route: { to: string } }              // redirect control flow (where phase allows)
  | { interrupt: { reason: string; payload?: unknown } }; // escalate to HITL
```

### What hooks can do (examples)

| Event | Can mutate / control |
|---|---|
| `node:before` | rewrite node `input`; `deny` skips the node; `interrupt` for approval. `route` was removed |
| `node:after` | rewrite the node's output; YAML may `redact`. `route` was removed |
| `node:error` | `continue` swallows, `fail` fails the node, `retry`, or `route:<node>` |
| `agent:beforeToolCall` | `deny` blocks a tool call; `interrupt` asks for approval |
| `agent:afterToolCall` | no YAML control verb |
| `state:beforeUpdate` | `redact` a channel delta before it is committed |
| `run:before`, `run:after`, `run:error` | no YAML control verb |
| `interrupt:beforeRaise`, `interrupt:beforeResume` | no YAML control verb |

Hooks are **ordered** (priority) and **composable**; the first `veto`/`route`/`interrupt` wins, mutations chain. Built-in guardrails (redaction, secret-masking, cost ceilings, max-step limits) are themselves implemented as default hooks, so users can see and override them.

### Agent spans

Providers that run their own agent loop (Claude, Cursor) also report what happens inside one call as a small span tree, emitted as `agent.span.start` and `agent.span.end` with the node's scope:

```
invoke_agent <provider>     one provider call: provider, model, runtime, session or agent ids, total usage and cost
└─ turn N                   one loop turn (a Cursor send(), schema repairs included; a Claude assistant message)
   ├─ tool <name>           a tool call, args and result in `content`
   ├─ thinking              thinking text, with its duration when the SDK reports one
   ├─ subagent <tool>       a Claude subagent; its own turns and tools nest under it
   └─ compaction / marker   context compaction, tasks, status, message types the adapter does not know
```

Each event's data is `{ spanId, parentSpanId, callId, kind, name, attrs }`; the end adds `status` (`ok`, `error` or `incomplete`), `error`, `usage`, `durationMs` and `content`, plus `startTime` / `endTime` when the span did not start or end when the event was emitted. The `invoke_agent` span's content is the `prompt` and `system` prompt the call was sent, so a headless run's log shows what produced the tool calls under it; leaf spans carry `args`, `result` or `text`. Content is capped at 16 KB per field, and the event bus redacts it before any sink sees it, as for every event: secret values the run has resolved, config values expanded from the environment, and the credential patterns in `runtime.secrets.redact`. Set `runtime.telemetry.agentContent: false` to keep the spans without their content: that also drops `args` from `agent.tool.call`, `result` from `agent.tool.result`, and every payload of `agent.step` but its `type`, `status` and numbers. The answer (`agent.token`, the node's output) is still recorded. `otelSink` exports content as `flowgraph.content.*` attributes (1 KB each) only when given `agentContent: true`. Attribute names follow the OTel GenAI conventions where they exist (`gen_ai.operation.name`, `gen_ai.usage.*`, `gen_ai.tool.name`).

Adapters build spans with `agentSpans(ctx, { provider, model })` from `@flowgraph/core`. `ctx.callId`, when the host sets one, is copied onto every span. The Claude adapter passes `TRACEPARENT` for the `invoke_agent` span to the CLI, so the CLI's own OTel spans join the same trace.

## 5. Observability: OpenTelemetry first-class ([ADR-0007](./adr/0007-observability-otel.md))

`@flowgraph/observability-otel` maps the event tree to OTel signals with zero user instrumentation:

- **Traces** — a span per run/node/agent-step/tool-call/skill, nested via `parentSpanId`. Span attributes: `flowgraph.graph`, `flowgraph.node.id/type`, `flowgraph.provider`, `flowgraph.attempt`, token usage, etc. This is the end-to-end trace promised in [Vision §Success criteria](./00-vision.md#7-success-criteria).
- **Metrics** — counters/histograms: node duration, retries, token usage, cost, interrupts raised, hook latency, error rates by node type.
- **Logs** — structured logs correlated to the active span/trace id.

Agent spans become child spans of the node span (`invoke_agent` → `turn` → leaves) rather than span events, and the sink registers each one's traceparent so an adapter can hand it to a child process.

It uses standard OTel SDK exporters (OTLP), so it drops into any collector (Datadog, Honeycomb, Grafana/Tempo, Jaeger, Langfuse via OTLP, etc.). Semantic conventions: we follow OTel **GenAI** conventions for LLM spans (model, tokens, etc.) where applicable, plus a small `flowgraph.*` namespace.

Other sinks (`console`, `jsonl`) ship in `@flowgraph/core` for zero-dependency local/CI use; OTel is an opt-in package so core stays light.

## 6. Cost & token accounting

Agent nodes emit one `agent.usage` event per actual metered call. Replayed responses are not charged again. The runtime persists cumulative thread totals, includes them in `RunResult.usage` and terminal run events, and checks configured budgets before admitting more paid work. See [usage and budget boundaries](./07-runtime-and-execution.md#usage-and-budget-boundaries) for persistence, incomplete usage and provider limits.

```yaml
runtime:
  budget:
    maxUSD: 5.00            # veto further LLM calls; raises interrupt or fails per policy
    maxTokens: 2000000
    onExceed: interrupt     # interrupt | fail | warn
```

## 7. Audit trail

The JSONL sink (or any durable sink) produces a complete, replayable audit log of a run: every input, decision, tool call, and state delta (secrets redacted). Combined with checkpoints, this supports post-hoc debugging, compliance, and "why did the graph do that?" analysis — and feeds the future GUI's run viewer.

A node's [sandbox profile](./11-local-tools.md#3-sandbox-profiles-per-node) is checked before `agent:beforeToolCall` hooks run, and again on arguments a hook rewrites. Use a profile, not a hook, to limit paths, commands and hosts from YAML: hook `where` matches only node, type, tool and channel names.

## 8. Binding hooks from YAML (curated subset)

For low-code users, a safe subset of hooks is configurable declaratively:

```yaml
runtime:
  hooks:
    - on: node:error
      where: { nodeType: http }
      do: retry              # node:error: retry | continue | fail | route:<id>
    - on: agent:beforeToolCall
      where: { tool: Bash }
      do: interrupt          # require human approval for shell tool calls
      reason: "Approve shell command"
    - on: state:beforeUpdate
      do: redact             # apply the default redaction transform
      where: { channel: messages }
```

Arbitrary custom hooks (with logic) are registered in TS; YAML covers the common policy cases without code.
