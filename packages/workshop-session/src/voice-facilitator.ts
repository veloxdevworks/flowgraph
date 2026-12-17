import type { WorkshopController } from "./controller.js";
import type { SynthesizedAudio, Synthesizer } from "./synthesize.js";
import {
  TextFacilitator,
  type FacilitatorModel,
  type TextFacilitatorOptions,
  type TextFacilitatorReply,
} from "./text-facilitator.js";
import { transcriptionPrompt, type Transcriber } from "./transcribe.js";
import type { WorkshopVoiceHints } from "./types.js";

export type VoiceFacilitatorOptions = TextFacilitatorOptions & {
  transcriber: Transcriber;
  synthesizer: Synthesizer;
  /** Spoken-language hint passed to the transcriber. */
  language?: string;
};

export type VoiceTurn = TextFacilitatorReply & {
  /** What the human said (empty for `start`, or when nothing was recognized). */
  transcript: string;
  /** The reply spoken. Absent when there was no reply text or synthesis failed. */
  audio?: SynthesizedAudio;
  /** Set when the reply was produced but could not be spoken; show `reply` as text instead. */
  synthesisError?: string;
  /** True when the audio held no recognizable speech; the model was not called and nothing was recorded. */
  noSpeech?: boolean;
};

const SPOKEN_STYLE =
  "\n\nYour replies are spoken aloud by a text-to-speech voice. Keep them short and conversational, " +
  "ask one question at a time, and do not use markdown, lists, code, or emoji.";

function spoken(model: FacilitatorModel): FacilitatorModel {
  return { respond: (req) => model.respond({ ...req, system: req.system + SPOKEN_STYLE }) };
}

/** True when the node's `voice.provider` asks for the cascaded (speech-to-text, text model, text-to-speech) facilitator. */
export function isCascadedVoice(hints: Pick<WorkshopVoiceHints, "provider"> | undefined): boolean {
  return hints?.provider === "claude" || hints?.provider === "cascaded";
}

/**
 * Voice for models without a realtime speech API: transcribe, run one `TextFacilitator` turn, speak the reply.
 * All session rules (finish refusal, limits, resume value, snapshot/restore) stay in the controller and
 * `TextFacilitator`; this class only adds the audio hops.
 */
export class VoiceFacilitator {
  readonly text: TextFacilitator;

  constructor(
    readonly controller: WorkshopController,
    model: FacilitatorModel,
    private readonly opts: VoiceFacilitatorOptions,
  ) {
    this.text = new TextFacilitator(controller, spoken(model), opts);
  }

  /** The facilitator's opening (or resuming) message, spoken. */
  async start(o: { signal?: AbortSignal } = {}): Promise<VoiceTurn> {
    return this.speak("", await this.text.start(o), o.signal);
  }

  /** Transcribe one utterance, run the turn, speak the reply. */
  async sendAudio(
    audio: Blob | ArrayBuffer | Uint8Array,
    mimeType?: string,
    o: { signal?: AbortSignal } = {},
  ): Promise<VoiceTurn> {
    if (this.controller.ended) throw new Error("workshop session already ended");
    const transcript = await this.opts.transcriber.transcribe(audio, {
      prompt: transcriptionPrompt(this.controller.contract),
      ...(mimeType ? { mimeType } : {}),
      ...(this.opts.language ? { language: this.opts.language } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (!transcript) return { transcript: "", reply: "", ended: false, noSpeech: true };
    return this.sendText(transcript, o);
  }

  /** A typed turn answered by voice (e.g. when the human corrects a transcript). */
  async sendText(text: string, o: { signal?: AbortSignal } = {}): Promise<VoiceTurn> {
    return this.speak(text, await this.text.send(text, o), o.signal);
  }

  private async speak(transcript: string, r: TextFacilitatorReply, signal?: AbortSignal): Promise<VoiceTurn> {
    const turn: VoiceTurn = { ...r, transcript };
    if (!r.reply) return turn;
    try {
      turn.audio = await this.opts.synthesizer.synthesize(r.reply, signal ? { signal } : {});
    } catch (err) {
      // The model turn already changed the session; losing the reply to a TTS error would desync the human.
      if (signal?.aborted) throw err;
      turn.synthesisError = err instanceof Error ? err.message : String(err);
    }
    return turn;
  }
}
