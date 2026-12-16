# Implementation status

This document tracks what is **shipped** in the monorepo today versus what the numbered design docs describe as the **target**. When in doubt, trust `packages/` and `examples/` over aspirational spec text.

Last reviewed: Nested subgraph event forwarding (`scope.parentSpanId`) + Sprint A+B core hardening.

## Summary

| Area | Status |
|------|--------|
| YAML spec + Zod validation + JSON Schema | **Shipped** |
| Compiler + runtime (`loadGraph` → `compileGraph` → `run`/`resume`) | **Shipped** |
| Built-in node types (incl. `script`, `demo`, `service`, `port`) | **Shipped** |
| `check` quality-gate node (`@flowgraph/node-check`: SARIF / JUnit / json-lines / exit-code reports, base-revision comparison) | **Preview**, tested against real Biome and Vitest reports and a temporary git repo; not yet used in a shipped flow |
| Media nodes `image` / `video` / `model3d` / `audio`, `Artifact` contract, media provider interface + job journal | **Shipped** |
| Media vendors (`@flowgraph/media`): xAI, OpenAI images, Tripo, Meshy, ElevenLabs | **Shipped, unit/e2e-tested with stubbed network; not yet run against live APIs** |
| Skills loader, contracts, preflight | **Shipped** |
| Expression language (`@flowgraph/expr`) | **Shipped** |
| Events + console/jsonl sinks | **Shipped** (nested subgraph events forward with `parentSpanId`) |
| Hooks (YAML subset + guardrails) | **Shipped** (partial defaults) |
| HITL + in-memory checkpointing | **Shipped** |
| Providers: LangChain (in core), Claude, Cursor | **Shipped** |
| MCP hub (stdio, HTTP, OAuth) | **Shipped** (`@flowgraph/mcp` optional peer of CLI) |
| Local FS tools + governance | **Shipped** (`@flowgraph/tools-fs` optional peer of CLI) |
| SQLite checkpointing (CLI) | **Shipped** (`@flowgraph/checkpoint-sqlite` optional peer of CLI) |
| Checkpoint retention | **Shipped** | Per-branch checkpoint window and interrupt pins. Finished-thread deletion is opt-in; an active thread idle past `activeTtl` (default 7d) is treated as abandoned. Sqlite, Postgres, and in-memory. `runtime.checkpoint.retention`. |
| TUI (`@flowgraph/tui`) | **Shipped** |
| Postgres checkpointer package | **Shipped** (no CLI default, no example) |
| OTel package | **Shipped** (not wired to CLI `--otel`) |
| `software-factory` example | **Shipped** (lifecycle demo; map fan-out covered by `composition`) |

## CLI commands

| Command / flag | Status | Notes |
|----------------|--------|-------|
| `run`, `validate`, `graph`, `schema`, `migrate` | **Shipped** | |
| `resume`, `tui`, `new`, `init` | **Shipped** | `init` = alias for `new`; default `hello` template is zero-code runnable |
| `skills doctor`, `list`, `resolve` | **Shipped** | |
| `skills show`, `skills new` | **Planned** | Documented in spec, not implemented |
| `mcp tools`, `mcp auth *` | **Shipped** | |
| `dev` | **Planned** | Watch/step mode |
| Global `--config`, `--env-file`, `--otel`, `--quiet` | **Planned** | Dotenv loaded silently from cwd |
| `run --checkpoint`, `--max-usd` | **Planned** | Use `runtime.checkpoint` / `runtime.budget` in YAML |
| `validate --preflight` | **Shipped** | Checks skill env/bin deps; `flowgraph run` also preflights before execution |
| `validate` glob patterns | **Planned** | Single file path only |

See [09 — CLI](./09-cli.md) for the authoritative command reference.

## Runtime API

| API | Status | Notes |
|-----|--------|-------|
| `compileGraph`, `CompiledGraph.run`, `.resume`, `.getState` | **Shipped** | |
| `getStateHistory` | **Shipped** | On `CompiledGraph`; not exposed in CLI |
| `resumeFrom` | **Shipped** | On `CompiledGraph`; see [07 — Runtime](./07-runtime-and-execution.md) |
| `CompiledGraph.step` | **Shipped** | One superstep per call (per-invocation `interruptAfter: "*"`); needs a checkpointer |
| `flowgraph dev --step` | **Planned** | CLI front-end for `step()` |
| `flowgraph.config.ts` auto-discovery | **Planned** | Register nodes/providers via imports in YAML today |

## Known limitations

1. **Skill preflight scope** — Upfront preflight scans top-level `skill` nodes only; nested skill refs inside `map`/`subgraph`/agent tools are not scanned yet.
2. **OTel CLI wiring** — `@flowgraph/observability-otel` exists; attach sinks programmatically or wait for `--otel`.
3. **Schema hosting** — `https://veloxdevworks.com/flowgraph/schema/v1.json` published when docs site deploys; local via `flowgraph schema --out`.
4. **Map per-item event scope** — `map` inner events share the parent bus but do not set `parentSpanId` per iteration (no per-item canvas node). Subgraph nesting does set `parentSpanId`.
5. **Worktrees created inside a subgraph** — they stay in the child's own `__worktrees` channel and never reach the parent, so the parent's `runtime.worktrees.cleanupOnEnd` does not remove them (remove them in the child). A parent's worktrees reach a child only with `subgraph` `inheritWorktrees: true`, and only for use, not removal.
6. **README phase label** — Root README updated to reflect Phases 1–4 progress; some numbered docs still describe future targets inline.

## Examples

| Example | README | Runnable | Integration test |
|---------|--------|----------|------------------|
| quickstart | Yes | Yes (zero-code) | Yes |
| triage-issue | Yes | Yes (requires `run.js`) | Yes |
| release-notes | Yes | Yes (requires `register.ts`) | Yes |
| composition | Yes | Yes (requires `register.ts`) | Yes |
| skill-pack | Yes | Test-only | Yes |
| review-loop | Yes | Yes (`register.ts`) | Yes |
| hitl | Yes | Yes (scripted provider in test) | Yes |
| fs-agent | Yes | Yes (API key for live run) | Yes |
| mcp | Yes | Yes (mock + optional OAuth) | — |
| claude-agent, cursor-agent, reducers | Yes | Yes | reducers: Yes |
| software-factory | Yes | Yes | Yes |

## Documentation layers

| Layer | Purpose |
|-------|---------|
| `docs/00`–`12` | Design specifications (target + shipped, mixed) |
| `docs/13`–`15` | User-facing operational guides |
| `examples/*/README.md` | Runnable walkthroughs |
| Hosted docs site | `@velox/flowgraph-docs` in private `flowgraph-app` repo (markdown source stays in `docs/`) |

When adding features, update this file and the relevant CLI/spec doc in the same PR.
