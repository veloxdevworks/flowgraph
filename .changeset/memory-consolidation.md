---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/cli": minor
"@flowgraph/server": patch
---

Memory consolidation.

- The memory node's new `consolidate` op writes a summary of the items under a prefix (attr `source: consolidation`) and marks each merged item `consolidatedInto: <summary key>` with a grace TTL (default 7 days) instead of deleting it. Recall, `search` and `search_memory` skip marked items; the sweep removes them after the grace period. Pinned items are never merged; `from` limits the merge to the items a summary was made from, at the version it read. Org scope needs `allowOrg: true`.
- `flow:` and `agent:` on `search` and `consolidate` reach another flow's graph memory or an agent's memory in the same project, for maintenance graphs.
- `consolidateMemory`, `undoConsolidation` and `consolidationCandidates` in core, and `flowgraph memory unconsolidate <graph> --key <summary>`.
- A write option `ttl: null` (op field `clearTtl`) removes an item's TTL; undo now restores "no expiry" when the item had none.
- New example `examples/memory-consolidation`: a maintenance graph with a model summarizer and an opt-in weekly trigger.
