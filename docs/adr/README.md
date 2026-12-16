# Architecture Decision Records

ADRs capture significant, hard-to-reverse decisions with their context and consequences. They are immutable once accepted; revisiting a decision means a new ADR that supersedes the old one.

Format: [MADR](https://adr.github.io/madr/)-lite — Context · Decision · Status · Consequences · Alternatives.

| ADR | Title | Status |
|---|---|---|
| [0001](./0001-naming.md) | Project name & npm scope (ai-graph) | Superseded by 0013 |
| [0002](./0002-hybrid-authoring-model.md) | Hybrid authoring (YAML topology + registered TS logic) | Accepted |
| [0003](./0003-intelligent-node-hub-and-spoke.md) | Intelligent nodes are agent-with-tools (hub & spoke) | Accepted |
| [0004](./0004-pluggable-providers.md) | Pluggable provider interface first | Accepted |
| [0005](./0005-durability-and-hitl.md) | Durability + HITL are first-class in v1 | Accepted |
| [0006](./0006-monorepo-tooling.md) | Monorepo: pnpm + Turborepo + tsup + Vitest + Changesets | Accepted |
| [0007](./0007-observability-otel.md) | OpenTelemetry as the first-class observability target | Accepted |
| [0008](./0008-license.md) | License: Apache-2.0 | Accepted |
| [0009](./0009-wrap-langgraph.md) | Wrap LangGraph.js; do not fork or reimplement | Accepted |
| [0010](./0010-safe-expression-language.md) | Custom sandboxed expression language (no `eval`) | Accepted |
| [0011](./0011-mcp-first-integrations.md) | MCP-first integrations (deterministic + agentic) | Accepted |
| [0012](./0012-langchain-provider-in-core.md) | LangChain provider built into core | Accepted |
| [0013](./0013-rename-to-flowgraph.md) | Rename to flowgraph under the @veloxdevworks scope | Partially superseded by 0015 (npm scope) |
| [0014](./0014-oss-control-plane-client.md) | OSS control-plane client in flowgraph-server | Accepted |
| [0015](./0015-flowgraph-npm-scope.md) | Publish OSS packages under the `@flowgraph` scope | Accepted |
| [0016](./0016-workshop-node.md) | `workshop` node: client-owned facilitated HITL | Accepted |
| [0017](./0017-generative-media-nodes-and-plugin-manifest.md) | Generative media nodes, artifact contract, and node-type metadata | Proposed |
| [0018](./0018-gate-artifact-review.md) | Reviewing generated assets at human gates | Accepted |
| [0019](./0019-demo-objectives-and-evidence.md) | Tying `demo` evidence to objectives | Accepted |
| [0020](./0020-node-placement.md) | Node placement: running parts of a flow on other machines | Proposed |
| [0021](./0021-workshop-controller-and-facilitators.md) | Workshop controller, text facilitator, and dictation | Accepted |
| [0022](./0022-run-memory-and-node-context.md) | Memory lifetime and per-node context | Proposed |

> All current ADRs are Accepted except where noted as superseded. New decisions are added as new ADRs.
