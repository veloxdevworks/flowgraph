---
"@flowgraph/workshop-session": minor
"@flowgraph/server": patch
---

`VoiceFacilitator` runs a workshop by voice with a model that has no realtime speech API (Claude): speech-to-text, one `TextFacilitator` turn, text-to-speech. New `Synthesizer` interface with `openAICompatibleSynthesizer` and `elevenLabsSynthesizer` (fetch only), and `isCascadedVoice` for `voice.provider: claude | cascaded`.

OpenAI realtime now defaults to the GA model `gpt-realtime-2` and `session.update` uses the GA payload shape (`session.type: "realtime"`, nested `audio` settings). The server's default voice model allowlist also admits `gpt-realtime-2.1`. **What to change:** if you pinned `gpt-4o-realtime-preview` in `FLOWGRAPH_VOICE_ALLOWED_MODELS`, switch it to a GA model.
