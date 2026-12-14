---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

Saved flow versions no longer copy secret files. `saveFlowVersion` leaves out dotenv files (`.env`, `.env.*`, `*.env`, `.envrc`; templates such as `.env.example` are kept), private keys and keystores (`*.pem`, `*.key`, `id_ed25519`, …), credential files and folders (`.netrc`, `.npmrc`, `credentials.json`, `.aws/`, `.ssh/`, …) at any depth, in any case, and symbolic links that point at them, plus whatever the flow folder's new `.flowignore` (gitignore syntax, `!` re-includes) names. The save's notes list what was left out.

**What to change:** run `flowgraph flow scrub [flow]` (or `scrubFlowVersions(flowDir)`) once per flow to remove secrets from versions saved earlier; `--dry-run` lists them first. Rotate any secret that was committed or shared from a `versions/` folder.
