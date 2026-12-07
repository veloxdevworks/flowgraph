import { afterEach, describe, it, expect } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createCursorProvider, type CursorUserMessage } from "./provider.js";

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
    metadata: { name: "cursor-images" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "look", type: "agent", provider: "cursor", with: { output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "look" },
      { from: "look", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

async function run(withBlock: Record<string, unknown>, replies = ["a tiny picture"]) {
  const dir = await mkdtemp(join(tmpdir(), "fg-cursor-image-"));
  dirs.push(dir);
  await writeFile(join(dir, "picture.png"), PNG);
  const sent: Array<string | CursorUserMessage> = [];
  const provider = createCursorProvider({
    apiKey: "test-key",
    cwd: dir,
    agentFactory: async () => ({
      async send(message) {
        sent.push(message);
        const reply = replies[Math.min(sent.length - 1, replies.length - 1)]!;
        return { async *stream() {}, async wait() { return { status: "finished", result: reply }; } };
      },
      async [Symbol.asyncDispose]() {},
    }),
  });
  const r = await (await compileGraph(spec(withBlock), { cwd: dir, providers: [provider] })).run({ threadId: "t" });
  return { r, sent };
}

describe("Cursor image input", () => {
  it("declares image input support", () => {
    expect(createCursorProvider({ apiKey: "k" }).capabilities.imageInput).toBe(true);
  });

  it("sends workspace images inline as base64 on the SDK user message", async () => {
    const { r, sent } = await run({ prompt: "Describe it", images: ["picture.png"] });
    expect(r.status, String(r.error)).toBe("completed");
    expect(sent).toEqual([
      { text: "Describe it", images: [{ data: PNG.toString("base64"), mimeType: "image/png" }] },
    ]);
  });

  it("keeps a plain string message when there are no images", async () => {
    const { sent } = await run({ prompt: "Just text" });
    expect(sent).toEqual(["Just text"]);
  });

  it("sends images only on the first turn, not on schema repair turns", async () => {
    const schema = { type: "object", properties: { seen: { type: "boolean" } }, required: ["seen"] };
    const { r, sent } = await run({ prompt: "Describe it", images: ["picture.png"], schema }, ["nope", '{"seen":true}']);
    expect(r.status, String(r.error)).toBe("completed");
    expect(sent).toHaveLength(2);
    expect(typeof sent[0]).toBe("object");
    expect(typeof sent[1]).toBe("string");
  });
});
