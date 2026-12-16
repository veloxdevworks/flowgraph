# Examples

Runnable vertical slices demonstrating flowgraph features. Each example includes a graph YAML and (where needed) a registration script or README.

## Quick reference

| Example | What it demonstrates | Env / setup | README |
|---------|---------------------|-------------|--------|
| [quickstart](./quickstart/) | Zero-code skill pipeline | None | [README](./quickstart/README.md) |
| [triage-issue](./triage-issue/) | `function` + `router` + `skill` (north-star) | None | [README](./triage-issue/README.md) |
| [release-notes](./release-notes/) | HITL interrupt + durable resume | `register.ts` | [README](./release-notes/README.md) |
| [hitl](./hitl/) | `hitl` node + interactive/CI resume | Scripted provider in test | [README](./hitl/README.md) |
| [check-gate](./check-gate/) | `check` quality gate: run a linter, normalize findings, route on `passed` / `failed` / `error` | None (a stand-in linter ships with it) | [README](./check-gate/README.md) |
| [webhook-resume](./webhook-resume/) | Inbound HTTP interrupt/resume + restart verification | No provider; SQLite plugin | [README](./webhook-resume/README.md) |
| [review-loop](./review-loop/) | Branching + revise loop until approved | `register.ts` | [README](./review-loop/README.md) |
| [software-factory](./software-factory/) | SDLC: prototype vs production, HITL, quality gates, mock Jira/chat | `register.ts` | [README](./software-factory/README.md) |
| [self-healing](./self-healing/) | Memory: incident subjects, agent recall budget, `similarSubjects` ("what fixed this last time") | Scripted provider + sqlite in test | [README](./self-healing/README.md) |
| [memory-consolidation](./memory-consolidation/) | Memory maintenance: merge many items into one summary (`op: consolidate`), undoable for 7 days, on a schedule | Scripted provider + sqlite in test | [README](./memory-consolidation/README.md) |
| [react-factory](./react-factory/) | Memory: project conventions, user preferences, agent `remember` tool | Scripted provider + sqlite in test | [README](./react-factory/README.md) |
| [composition](./composition/) | `map` + `subgraph` fan-out | `register.ts` | [README](./composition/README.md) |
| [reducers](./reducers/) | Custom reducers + parallel fan-out | `register.ts` | [README](./reducers/README.md) |
| [skill-pack](./skill-pack/) | Portable skill packaging | None | [README](./skill-pack/README.md) |
| [fs-agent](./fs-agent/) | Sandboxed FS tools + hooks | API key for live LLM run | [README](./fs-agent/README.md) |
| [claude-agent](./claude-agent/) | Claude SDK + builtin tools | `ANTHROPIC_API_KEY` | [README](./claude-agent/README.md) |
| [cursor-agent](./cursor-agent/) | Cursor SDK adapter | `CURSOR_API_KEY` | [README](./cursor-agent/README.md) |

## Run any example

From the monorepo root (after `pnpm install && pnpm build`):

```bash
# Validate all graph specs (CI does this)
for f in examples/**/*.graph.yaml; do
  flowgraph validate "$f"
done
```

Most examples with `package.json` scripts:

```bash
cd examples/quickstart && pnpm start
```

## Choosing an example

| I want to… | Start here |
|------------|------------|
| Run something with no TypeScript | [quickstart](./quickstart/) |
| Register custom functions | [triage-issue](./triage-issue/) |
| Gate a change on a linter or test run | [check-gate](./check-gate/) |
| Pause for human approval | [release-notes](./release-notes/) or [hitl](./hitl/) |
| Loop until human approves | [review-loop](./review-loop/) |
| See a full SDLC (prototype vs production) | [software-factory](./software-factory/) |
| Run an LLM agent | [claude-agent](./claude-agent/) or [cursor-agent](./cursor-agent/) |
| Remember things across runs (memory) | [self-healing](./self-healing/) or [react-factory](./react-factory/); tidy it with [memory-consolidation](./memory-consolidation/) |
| Fan out work in parallel | [composition](./composition/) or [reducers](./reducers/) |
| Write automated tests | [composition/composition.test.ts](./composition/composition.test.ts) |

Looking for MCP examples (stdio mock, OAuth, agent tools)? Those ship alongside the optional `@flowgraph/mcp` package — see [15 — MCP operations](../docs/15-mcp-operations.md).

Examples with `*.test.ts` files are golden-run integration tests (`pnpm test` in the example directory or `pnpm test` at repo root).

See [13 — Getting started](../docs/13-getting-started.md) for installation and [IMPLEMENTATION_STATUS.md](../docs/IMPLEMENTATION_STATUS.md) for feature coverage.
