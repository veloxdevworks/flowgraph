import { afterEach, describe, it, expect } from "vitest";
import { mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createCodexProvider, type CodexClientFactory, type CodexInput } from "./provider.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6KjIAAAAASUVORK5CYII=",
  "base64",
);
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const spec = (withBlock: Record<string, unknown>): GraphSpec =>
  ({
    metadata: { name: "codex-images" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "look", type: "agent", provider: "codex", with: { output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "look" },
      { from: "look", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

describe("Codex image input", () => {
  it("declares image input support", () => {
    expect(createCodexProvider({ apiKey: "k" }).capabilities.imageInput).toBe(true);
  });

  it("writes images to temp files for the turn, passes them as local_image, and removes them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fg-codex-image-"));
    dirs.push(dir);
    await writeFile(join(dir, "picture.png"), PNG);
    const sent: CodexInput[] = [];
    let seenBytes: Buffer | undefined;
    const factory: CodexClientFactory = () => ({
      startThread: () => ({
        async runStreamed(input) {
          sent.push(input);
          const part = Array.isArray(input) ? input.find((p) => p.type === "local_image") : undefined;
          if (part?.type === "local_image") seenBytes = await readFile(part.path);
          return {
            events: (async function* () {
              yield { type: "item.completed", item: { id: "m", type: "agent_message", text: "a tiny picture" } };
              yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } };
            })(),
          };
        },
      }),
    });
    const compiled = await compileGraph(spec({ prompt: "Describe it", images: ["picture.png"] }), {
      cwd: dir,
      providers: [createCodexProvider({ apiKey: "k", cwd: dir, codexFactory: factory })],
    });
    const r = await compiled.run({ threadId: "t" });
    expect(r.status, String(r.error)).toBe("completed");
    const input = sent[0] as Array<{ type: string; text?: string; path?: string }>;
    expect(input[0]).toEqual({ type: "text", text: "Describe it" });
    expect(input[1]!.type).toBe("local_image");
    expect(input[1]!.path).toMatch(/image-0\.png$/);
    expect(seenBytes?.equals(PNG)).toBe(true);
    await expect(access(input[1]!.path!)).rejects.toBeDefined();
  });
});
