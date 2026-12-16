---
"@flowgraph/expr": patch
---

`slice()` in expressions now works on arrays and returns an array (it used to turn the array into text, `slice([a, b], 1)` gave `"b"`-ish strings such as `"1,"`). Strings behave as before.
