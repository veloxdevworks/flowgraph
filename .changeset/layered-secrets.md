---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/cli": patch
"@flowgraph/provider-claude": patch
"@flowgraph/provider-cursor": patch
---

Layered secrets. A `secrets:` entry can be `{ name, description?, required?, org? }` as well as a bare name. `@flowgraph/core` adds `resolveSecretLayers` / `checkSecretLayers` (run → graph → user → org → environment, narrowest wins, reports scope without values), `collectSecretDeclarations` (graph, inline and file subgraphs), and an org scope that reads admin-managed references from an org secrets file (`op://` 1Password, `vault://` HashiCorp Vault KV v2, `env:`), extensible through `OrgSecretBackend`.
