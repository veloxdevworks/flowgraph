---
"@flowgraph/cli": minor
"@flowgraph/core": minor
---

`flowgraph resume` now records the graph hash each segment of a thread ran on (`segments` in `runs/<thread>/graph-source.json`, also when the graph did not change) and, when the graph changed since the previous segment, emits a `custom.graph.changed` event alongside the existing stderr warning. The docs now say exactly what the fingerprint is: a SHA-256 of the canonical JSON of the bundled spec, not of the file bytes.
