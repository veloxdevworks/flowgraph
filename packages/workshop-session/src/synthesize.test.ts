import { describe, expect, it } from "vitest";
import { elevenLabsSynthesizer, openAICompatibleSynthesizer } from "./synthesize.js";

type Seen = { url: string; init: RequestInit };
function mockFetch(res: () => Response) {
  const seen: Seen[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return res();
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}
const bytes = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });

describe("openAICompatibleSynthesizer", () => {
  it("posts JSON to /audio/speech and returns the bytes with a mime type", async () => {
    const { seen, fetchImpl } = mockFetch(bytes);
    const s = openAICompatibleSynthesizer({ apiKey: "sk", model: "tts-x", voice: "alloy", instructions: "calm", fetchImpl });
    const out = await s.synthesize("Hello there");
    expect(out).toEqual({ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" });
    expect(seen[0]!.url).toBe("https://api.openai.com/v1/audio/speech");
    expect((seen[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer sk");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
      model: "tts-x",
      input: "Hello there",
      voice: "alloy",
      response_format: "mp3",
      instructions: "calm",
    });
  });

  it("honors baseUrl and format", async () => {
    const { seen, fetchImpl } = mockFetch(bytes);
    const s = openAICompatibleSynthesizer({ apiKey: "k", model: "m", voice: "v", baseUrl: "https://api.x.ai/v1/", format: "wav", fetchImpl });
    expect((await s.synthesize("hi")).mimeType).toBe("audio/wav");
    expect(seen[0]!.url).toBe("https://api.x.ai/v1/audio/speech");
  });

  it("requires model and voice, redacts the key in errors, rejects empty audio", async () => {
    expect(() => openAICompatibleSynthesizer({ apiKey: "k", model: "", voice: "v" })).toThrow(/model/);
    expect(() => openAICompatibleSynthesizer({ apiKey: "k", model: "m", voice: "" })).toThrow(/voice/);
    const bad = mockFetch(() => new Response("bad key sk-secret", { status: 401 }));
    const s = openAICompatibleSynthesizer({ apiKey: "sk-secret", model: "m", voice: "v", fetchImpl: bad.fetchImpl });
    const err = await s.synthesize("x").catch((e: Error) => e);
    expect((err as Error).message).toMatch(/401/);
    expect((err as Error).message).not.toContain("sk-secret");
    const empty = mockFetch(() => new Response(new Uint8Array(), { status: 200 }));
    const e = openAICompatibleSynthesizer({ apiKey: "k", model: "m", voice: "v", fetchImpl: empty.fetchImpl });
    await expect(e.synthesize("x")).rejects.toThrow(/no audio/);
  });
});

describe("elevenLabsSynthesizer", () => {
  it("posts to /v1/text-to-speech/{voice_id} with xi-api-key", async () => {
    const { seen, fetchImpl } = mockFetch(bytes);
    const s = elevenLabsSynthesizer({ apiKey: "xi", voiceId: "JBFq/nCB", model: "eleven_v4", fetchImpl });
    const out = await s.synthesize("Hello");
    expect(out.mimeType).toBe("audio/mpeg");
    expect(out.audio).toEqual(new Uint8Array([1, 2, 3]));
    expect(seen[0]!.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/JBFq%2FnCB?output_format=mp3_44100_128");
    expect((seen[0]!.init.headers as Record<string, string>)["xi-api-key"]).toBe("xi");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ text: "Hello", model_id: "eleven_v4" });
  });

  it("omits model_id when unset and maps output formats", async () => {
    const { seen, fetchImpl } = mockFetch(bytes);
    const s = elevenLabsSynthesizer({ apiKey: "xi", voiceId: "v", outputFormat: "pcm_24000", fetchImpl });
    expect((await s.synthesize("Hi")).mimeType).toBe("audio/pcm");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ text: "Hi" });
  });

  it("requires a voice id and redacts the key in errors", async () => {
    expect(() => elevenLabsSynthesizer({ apiKey: "k", voiceId: "" })).toThrow(/voiceId/);
    const bad = mockFetch(() => new Response('{"detail":"invalid xi-secret"}', { status: 401 }));
    const s = elevenLabsSynthesizer({ apiKey: "xi-secret", voiceId: "v", fetchImpl: bad.fetchImpl });
    const err = (await s.synthesize("x").catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/401/);
    expect(err.message).not.toContain("xi-secret");
  });
});
