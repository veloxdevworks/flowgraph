# check-gate

A quality gate built from a `check` node and a `router`. No model, no network.

`check` runs a tool, reads its report into normalized findings, and returns a `status`. Here the tool is `lint-todos.mjs`, a stand-in linter that reports every `TODO` under `./src` as a `json-lines` finding and exits 1 when it finds any, as real linters do. The router then sends the run to `ship` (passed), `fix` (failed) or `broken` (the check could not run: nothing was decided, so it never ships).

## Run it

```bash
pnpm start          # fixtures/dirty: two findings, routes to "fix"
pnpm start:clean    # fixtures/clean: passes, routes to "ship"
pnpm test
```

The raw report is kept under `.flowgraph/artifacts/<thread>/lint/`, and `state.lintResult.report` is its artifact record, so a `hitl` gate can show it.

## Make it a real gate

- Swap the command for `pnpm exec biome lint --reporter=sarif .` and `format: sarif`, or for a test runner with `format: junit`.
- Add `baseline: { ref: "{{ state.baseRef }}", install: [...] }` and drop `failOn: any`: the same tool runs in a temporary git worktree at the base revision, and only findings that are not already there fail the gate.

See [03 — Node Types, `check`](../../docs/03-node-types.md#9b2-check--deterministic-quality-gate).
