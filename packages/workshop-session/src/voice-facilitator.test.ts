import { describe, expect, it } from "vitest";
import { anthropicModel } from "./models/anthropic.js";
import { WorkshopController } from "./controller.js";
import type { FacilitatorModel } from "./text-facilitator.js";
import type { Synthesizer } from "./synthesize.js";
import type { Transcriber } from "./transcribe.js";
import { VoiceFacilitator, isCascadedVoice } from "./voice-facilitator.js";
import type { WorkshopContract } from "./types.js";

const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };
const contract = (): WorkshopContract => ({
  mode: "workshop",
  agenda: [{ id: "scope", title: "Scope" }],
  fallback: "text",
  schema,
  requireCoverage: true,
});

type Reply = { text?: string; toolCalls?: { id: string; name: string; args: Record<string, unknown> }[] };
function rig(replies: Reply[], heard: string[], synthFails = false) {
  const requests: Parameters<FacilitatorModel["respond"]>[0][] = [];
  const spoken: string[] = [];
  const transcribeCalls: Array<{ mimeType?: string; prompt?: string; language?: string }> = [];
  let i = 0;
  const model: FacilitatorModel = {
    async respond(req) {
      requests.push({ ...req, messages: structuredClone(req.messages) });
      const r = replies[i++] ?? { text: "(exhausted)" };
      return { ...(r.text !== undefined ? { text: r.text } : {}), toolCalls: r.toolCalls ?? [] };
    },
  };
  const transcriber: Transcriber = {
    async transcribe(_a, o) {
      transcribeCalls.push({ ...o });
      return heard.shift() ?? "";
    },
  };
  const synthesizer: Synthesizer = {
    async synthesize(text) {
      if (synthFails) throw new Error("tts down");
      spoken.push(text);
      return { audio: new Uint8Array([9]), mimeType: "audio/mpeg" };
    },
  };
  return { model, transcriber, synthesizer, requests, spoken, transcribeCalls };
}

describe("VoiceFacilitator", () => {
  it("runs speech in, text turn, speech out through to an accepted finish", async () => {
    const c = new WorkshopController(contract());
    const r = rig(
      [
        { text: "Welcome. What are we building?" },
        { text: "Noted.", toolCalls: [
          { id: "1", name: "set_field", args: { path: "title", value: "SSO" } },
          { id: "2", name: "cover_agenda_item", args: { id: "scope" } },
        ] },
        { toolCalls: [{ id: "3", name: "finish", args: {} }] },
      ],
      ["single sign-on"],
    );
    const f = new VoiceFacilitator(c, r.model, { transcriber: r.transcriber, synthesizer: r.synthesizer, language: "en" });
    const opening = await f.start();
    expect(opening).toMatchObject({ transcript: "", reply: "Welcome. What are we building?", ended: false });
    expect(opening.audio).toEqual({ audio: new Uint8Array([9]), mimeType: "audio/mpeg" });

    const turn = await f.sendAudio(new Uint8Array([1, 2]), "audio/webm");
    expect(turn).toMatchObject({ transcript: "single sign-on", reply: "Noted.", ended: true });
    expect(r.transcribeCalls[0]).toMatchObject({ mimeType: "audio/webm", language: "en" });
    expect(r.transcribeCalls[0]!.prompt).toContain("Scope");
    expect(r.spoken).toEqual(["Welcome. What are we building?", "Noted."]);
    expect(r.requests[0]!.system).toContain("spoken aloud");
    expect(c.ended).toBe(true);
    expect(c.toResume().transcript.map((t) => t.role)).toEqual(["assistant", "user", "assistant"]);
    await expect(f.sendAudio(new Uint8Array([1]))).rejects.toThrow(/ended/);
  });

  it("keeps the session open when finish is refused", async () => {
    const c = new WorkshopController(contract());
    const r = rig([{ toolCalls: [{ id: "1", name: "finish", args: {} }] }, { text: "What is the title?" }], ["we're done"]);
    const f = new VoiceFacilitator(c, r.model, { transcriber: r.transcriber, synthesizer: r.synthesizer });
    const turn = await f.sendAudio(new Uint8Array([1]));
    expect(turn).toMatchObject({ reply: "What is the title?", ended: false });
    expect(c.ended).toBe(false);
    expect(JSON.parse((r.requests[1]!.messages.at(-1) as { content: string }).content)).toMatchObject({ ok: false });
  });

  it("skips the model when no speech is recognized", async () => {
    const c = new WorkshopController(contract());
    const r = rig([{ text: "never" }], []);
    const f = new VoiceFacilitator(c, r.model, { transcriber: r.transcriber, synthesizer: r.synthesizer });
    expect(await f.sendAudio(new Uint8Array([1]))).toEqual({ transcript: "", reply: "", ended: false, noSpeech: true });
    expect(r.requests).toHaveLength(0);
    expect(c.state.transcript).toHaveLength(0);
  });

  it("returns the reply with synthesisError when speech synthesis fails", async () => {
    const c = new WorkshopController(contract());
    const r = rig([{ text: "Hello" }], [], true);
    const f = new VoiceFacilitator(c, r.model, { transcriber: r.transcriber, synthesizer: r.synthesizer });
    const turn = await f.start();
    expect(turn).toMatchObject({ reply: "Hello", synthesisError: "tts down" });
    expect(turn.audio).toBeUndefined();
    expect(c.state.transcript.map((t) => t.text)).toEqual(["Hello"]);
  });

  it("resumes from a snapshot and works with anthropicModel over mocked fetch", async () => {
    const c0 = new WorkshopController(contract());
    c0.addTurn({ role: "user", text: "earlier" });
    const c = WorkshopController.restore(contract(), c0.snapshot());
    let body: { system: string; messages: Array<{ role: string }> } | undefined;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ content: [{ type: "text", text: "Back again." }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = rig([], []);
    const f = new VoiceFacilitator(c, anthropicModel({ apiKey: "k", model: "m", fetchImpl }), {
      transcriber: r.transcriber,
      synthesizer: r.synthesizer,
    });
    const turn = await f.start();
    expect(turn.reply).toBe("Back again.");
    expect(body!.system).toContain("spoken aloud");
    expect(r.spoken).toEqual(["Back again."]);
  });
});

describe("isCascadedVoice", () => {
  it("recognizes claude and cascaded, not realtime providers", () => {
    expect(isCascadedVoice({ provider: "claude" })).toBe(true);
    expect(isCascadedVoice({ provider: "cascaded" })).toBe(true);
    expect(isCascadedVoice({ provider: "xai" })).toBe(false);
    expect(isCascadedVoice(undefined)).toBe(false);
  });
});
