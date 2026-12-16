# @flowgraph/node-check

> **Preview:** This package is in preview. Its schema and runtime behavior may change before stabilization.

Provides the `check` node type: a deterministic quality gate. It runs a tool (a linter, a test runner, an analyzer), reads the tool's report into one normalized findings shape, optionally compares it with the same tool run at a base revision so only **new** findings count, and returns a `status` (`passed` / `failed` / `error`) a graph can route on. The Flowgraph CLI and the server register this package by default; programmatic hosts can import it directly.

## Usage

```ts
import "@flowgraph/node-check";
```

Or register explicitly:

```ts
import { registerCheckNode } from "@flowgraph/node-check";

registerCheckNode();
```

```yaml
- id: lint
  type: check
  with:
    tool: biome
    run:
      command: pnpm
      args: [exec, biome, lint, --reporter=sarif, .]
      cwd: "{{ state.worktree.path }}"
      timeout: 10m
    report: { from: stdout, format: sarif }
    baseline: { ref: "{{ state.baseRef }}", install: [pnpm, install, --frozen-lockfile] }
    gate: { failOn: new, minSeverity: warning }
    output: { to: lintResult }
```

Formats: `sarif` (2.1.0), `junit` (XML), `json-lines`, `exit-code`. The full reference (status rules, fingerprints, baseline worktree safety, result shape) is in [docs/03-node-types.md](../../docs/03-node-types.md#9b2-check--deterministic-quality-gate). A runnable graph is in [`examples/check-gate`](../../examples/check-gate/).

## Exports

- `checkNode`, `registerCheckNode`, `CheckWithSchema`, `CHECK_FAILED`
- Parsers and comparison, usable on their own: `parseSarif`, `parseJunit`, `parseJsonLines`, `fingerprintOf`, `compareFindings`
- Types: `CheckResult`, `Finding`, `CheckStatus`

## Tests

Parsers are tested against a real Biome 2.6 SARIF report and a real Vitest JUnit report (`src/fixtures/`). The node is tested end to end against a throwaway git repository, with a small script as the tool.
