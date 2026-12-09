# Memory consolidation

A maintenance graph that keeps a flow's long-term memory small. It reads up to
200 items under one prefix of another flow's memory, asks a model to merge them
into one summary, and writes the summary with `source: consolidation`.

Nothing is deleted at once. Each merged item is marked `consolidatedInto:
<summary key>` and kept for a grace period (7 days), during which recall and
search skip it and `undoConsolidation` can put it back. Pinned items are never
merged, and an item that changed after the model read it is left alone.

```bash
flowgraph run consolidate-memory.graph.yaml \
  --input flow=triage --input prefix=lesson/ --input summaryKey=lesson/summary
```

Set the `summarizer` provider to the model you want. The `weekly` trigger is
off by default; turn it on to have Flowgraph Desktop run it every Sunday.

The graph uses the memory node's `consolidate` op:

```yaml
- id: merge
  type: memory
  with:
    op: consolidate
    flow: triage          # another flow in this project (omit for this flow)
    scope: graph          # graph, agent (with agent:), project, or org (with allowOrg: true)
    prefix: lesson/
    key: lesson/summary
    value: "{{ state.summary }}"
    from: "{{ state.items }}"   # only the items the summary covers
    grace: 7d
```
