---
"@flowgraph/node-check": minor
"@flowgraph/cli": minor
"@flowgraph/server": minor
---

Add the preview `@flowgraph/node-check` package and its `check` node: a deterministic quality gate that runs a tool, reads its SARIF / JUnit / json-lines / exit-code report into normalized findings, optionally compares against a base git revision so only new findings count, and returns `passed` / `failed` / `error` for a graph to route on. The CLI and server register it by default.
