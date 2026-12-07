---
"@flowgraph/node-workshop": minor
---

`workshop` `with.agenda` also accepts a single whole-value template such as `"{{ state.questions }}"`. After rendering it must be a non-empty array of strings or `{ title }` objects, otherwise the node fails with a message naming the node. Text around the `{{ }}` is rejected when the graph is validated. `requireCoverage` applies to the rendered list.
