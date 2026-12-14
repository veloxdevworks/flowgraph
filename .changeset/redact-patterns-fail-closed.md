---
"@flowgraph/core": minor
---

Redaction now fails closed on a bad `runtime.secrets.redact.patterns` entry. A pattern that is not a valid regular expression used to be skipped without a word, leaving the values it was meant to hide unredacted; a pattern that can match the empty string (such as `x*` or `\b`) redacted between every character and made every memory write look like a secret. Both are now an error, `REDACT_PATTERN_INVALID`, naming the pattern: `validateSpec` / `flowgraph validate` report it (for inline subgraphs too), `compileGraph` refuses the graph, and `createSecretSetup` throws. A file subgraph (`uses:`) with a bad pattern fails when the subgraph node loads it.

A resolved secret of 6 or 7 characters now counts as a known secret for memory writes (`MEMORY_SECRET_DETECTED`), matching the length from which it is already masked inside text.

**What to change:** graphs that compiled before can now be refused, and memory writes that contain a short resolved secret are now refused. Fix or remove any redaction pattern `flowgraph validate` now reports. Inline flags such as `(?i)` are not JavaScript syntax; patterns already match case-insensitively.
