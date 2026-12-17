import { redactSecret } from "./models/openai-compatible.js";

export type SynthesizedAudio = { audio: Uint8Array; mimeType: string };

/** Text to speech. The only thing a host supplies to give a text facilitator a voice. */
export interface Synthesizer {
  synthesize(text: string, opts?: { signal?: AbortSignal }): Promise<SynthesizedAudio>;
}

export type OpenAICompatibleSynthesizerOptions = {
  apiKey: string;
  /** Required: the package does not pick a model. */
  model: string;
  /** Required: a voice name the endpoint accepts. */
  voice: string;
  /** Default https://api.openai.com/v1 */
  baseUrl?: string;
  /** Default mp3. */
  format?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";
  /** Speaking-style hint for models that support it. */
  instructions?: string;
  fetchImpl?: typeof fetch;
};

const OPENAI_MIME: Record<NonNullable<OpenAICompatibleSynthesizerOptions["format"]>, string> = {
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

async function readAudio(res: Response, apiKey: string, what: string): Promise<Uint8Array> {
  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    throw new Error(`${what} failed (${res.status}): ${redactSecret(raw, apiKey).slice(0, 500)}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error(`${what} returned no audio`);
  return bytes;
}

/** JSON POST to `${baseUrl}/audio/speech` (OpenAI and compatible servers); the body of the reply is the audio. */
export function openAICompatibleSynthesizer(opts: OpenAICompatibleSynthesizerOptions): Synthesizer {
  if (!opts.model) throw new Error("openAICompatibleSynthesizer: 'model' is required");
  if (!opts.voice) throw new Error("openAICompatibleSynthesizer: 'voice' is required");
  const base = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const format = opts.format ?? "mp3";
  return {
    async synthesize(text, o = {}) {
      const f = opts.fetchImpl ?? fetch;
      const res = await f(`${base}/audio/speech`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: opts.model,
          input: text,
          voice: opts.voice,
          response_format: format,
          ...(opts.instructions ? { instructions: opts.instructions } : {}),
        }),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      return { audio: await readAudio(res, opts.apiKey, "speech synthesis"), mimeType: OPENAI_MIME[format] };
    },
  };
}

export type ElevenLabsSynthesizerOptions = {
  apiKey: string;
  /** ElevenLabs voice id (not a name). */
  voiceId: string;
  /** Optional; the API picks its own default when omitted. */
  model?: string;
  /** Default mp3_44100_128. Any `output_format` the API lists. */
  outputFormat?: string;
  /** Default https://api.elevenlabs.io */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

function elevenLabsMime(outputFormat: string): string {
  const family = outputFormat.split("_")[0];
  if (family === "mp3") return "audio/mpeg";
  if (family === "opus") return "audio/ogg";
  if (family === "wav") return "audio/wav";
  if (family === "pcm") return "audio/pcm";
  return "application/octet-stream";
}

/** POST `/v1/text-to-speech/{voice_id}`; auth is the `xi-api-key` header and the reply body is the audio. */
export function elevenLabsSynthesizer(opts: ElevenLabsSynthesizerOptions): Synthesizer {
  if (!opts.voiceId) throw new Error("elevenLabsSynthesizer: 'voiceId' is required");
  const base = (opts.baseUrl ?? "https://api.elevenlabs.io").replace(/\/+$/, "");
  const outputFormat = opts.outputFormat ?? "mp3_44100_128";
  return {
    async synthesize(text, o = {}) {
      const f = opts.fetchImpl ?? fetch;
      const url = `${base}/v1/text-to-speech/${encodeURIComponent(opts.voiceId)}?output_format=${encodeURIComponent(outputFormat)}`;
      const res = await f(url, {
        method: "POST",
        headers: { "xi-api-key": opts.apiKey, "content-type": "application/json" },
        body: JSON.stringify({ text, ...(opts.model ? { model_id: opts.model } : {}) }),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      return { audio: await readAudio(res, opts.apiKey, "speech synthesis"), mimeType: elevenLabsMime(outputFormat) };
    },
  };
}
