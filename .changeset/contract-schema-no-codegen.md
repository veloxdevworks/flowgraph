---
"@flowgraph/spec": patch
---

`contractSchemaProblem` returns `undefined` where runtime code generation is unavailable (`contractValidationAvailable()` is false, such as a webview whose Content-Security-Policy omits `unsafe-eval`). A failed Ajv compile there said nothing about the schema, yet agent, hitl, wait and workshop `schema` fields were reported as "invalid JSON Schema". The Node host that can compile (`loadGraph` / `validateSpec`) remains the authority. Behavior is unchanged where code generation works.
