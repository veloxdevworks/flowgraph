import type { CodexClientFactory, CodexClientOptions, CodexInput, CodexThreadOptions } from "./provider.js";

export interface FakeTurn {
  events?: unknown[];
  /** Thrown from the event stream after `events`. */
  throws?: Error;
}

export interface FakeCodexSeen {
  clients: CodexClientOptions[];
  threads: CodexThreadOptions[];
  inputs: CodexInput[];
  turnOptions: Array<{ outputSchema?: unknown; signal?: AbortSignal } | undefined>;
}

export const usage = (input = 10, cached = 0, output = 5) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
});

/** A turn that answers with `text` and completes. */
export const reply = (text: string, u = usage()): FakeTurn => ({
  events: [
    { type: "thread.started", thread_id: "th_1" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "m", type: "agent_message", text } },
    { type: "turn.completed", usage: u },
  ],
});

/** A stand-in for the Codex SDK client; turn N answers call N (the last repeats). */
export function fakeCodex(turns: FakeTurn[]): { factory: CodexClientFactory; seen: FakeCodexSeen } {
  const seen: FakeCodexSeen = { clients: [], threads: [], inputs: [], turnOptions: [] };
  let n = 0;
  const factory: CodexClientFactory = (options) => {
    seen.clients.push(options);
    return {
      startThread(threadOptions) {
        seen.threads.push(threadOptions ?? {});
        return {
          async runStreamed(input, turnOptions) {
            seen.inputs.push(input);
            seen.turnOptions.push(turnOptions);
            const turn = turns[Math.min(n++, turns.length - 1)]!;
            return {
              events: (async function* () {
                for (const e of turn.events ?? []) yield e;
                if (turn.throws) throw turn.throws;
              })(),
            };
          },
        };
      },
    };
  };
  return { factory, seen };
}
