---
"@flowgraph/core": patch
---

Redaction now fails closed on a bad `runtime.secrets.redact.patterns` entry. A pattern that is not a valid regular expression used to be skipped without a word, leaving the values it was meant to hide unredacted. It is now an error, `REDACT_PATTERN_INVALID`, naming the pattern: `validateSpec` / `flowgraph validate` report it (for inline subgraphs too), `compileGraph` refuses the graph, and `createSecretSetup` throws.

A resolved secret of 6 or 7 characters now counts as a known secret for memory writes (`MEMORY_SECRET_DETECTED`), matching the length from which it is already masked inside text. Both checks share one minimum, `MIN_REDACTED_SECRET_LENGTH` (6).

**What to change:** fix or remove any redaction pattern `flowgraph validate` now reports. Inline flags such as `(?i)` are not JavaScript syntax; patterns already match case-insensitively.
