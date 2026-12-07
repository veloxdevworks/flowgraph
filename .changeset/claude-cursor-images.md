---
"@flowgraph/core": minor
"@flowgraph/provider-claude": minor
"@flowgraph/provider-cursor": minor
---

Add image input to the Claude and Cursor adapters. Both now set
`imageInput: true` and send `with.images` as SDK image blocks (Claude: base64
`image` blocks on a streamed user turn; Cursor: inline `images` on the SDK user
message), read from the checksummed snapshots at the call. Core exports
`loadImageAttachments` and `DEFAULT_IMAGE_TOKENS`. A provider without
`contextMessages` now refuses image history with
`PROVIDER_IMAGE_INPUT_UNSUPPORTED` instead of dropping earlier images into a
text transcript.
