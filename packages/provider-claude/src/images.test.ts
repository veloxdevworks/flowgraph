import { afterEach, describe, it, expect } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createClaudeProvider, type ClaudeQueryRequest, type ClaudeUserMessage } from "./provider.js";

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
    metadata: { name: "claude-images" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "look", type: "agent", provider: "claude", with: { output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "look" },
      { from: "look", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

async function run(withBlock: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "fg-claude-image-"));
  dirs.push(dir);
  await writeFile(join(dir, "picture.png"), PNG);
  const prompts: ClaudeQueryRequest["prompt"][] = [];
  const turns: ClaudeUserMessage[] = [];
  const provider = createClaudeProvider({
    deps: {
      query: async function* (req) {
        prompts.push(req.prompt);
        if (typeof req.prompt !== "string") for await (const m of req.prompt) turns.push(m);
        yield { type: "result", subtype: "success", result: "a tiny picture" };
      },
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
    },
  });
  const r = await (await compileGraph(spec(withBlock), { cwd: dir, providers: [provider] })).run({ threadId: "t" });
  return { r, prompts, turns, dir };
}

describe("Claude image input", () => {
  it("declares image input support", () => {
    expect(createClaudeProvider().capabilities.imageInput).toBe(true);
  });

  it("sends the prompt and workspace image as one user turn with a base64 image block", async () => {
    const { r, turns } = await run({ prompt: "Describe it", images: ["picture.png"] });
    expect(r.status, String(r.error)).toBe("completed");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ type: "user", parent_tool_use_id: null, message: { role: "user" } });
    expect(turns[0]!.message.content).toEqual([
      { type: "text", text: "Describe it" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
    ]);
  });

  it("keeps a plain string prompt when there are no images", async () => {
    const { r, prompts } = await run({ prompt: "Just text" });
    expect(r.status).toBe("completed");
    expect(prompts).toEqual(["Just text"]);
  });

  it("refuses a snapshot whose bytes changed after it was resolved", async () => {
    const { r } = await run({ prompt: "Describe it", images: [{ path: "picture.png", sha256: "0".repeat(64) }] });
    expect(r.status).toBe("error");
    expect(r.error).toMatchObject({ code: "IMAGE_CONTENT_CHANGED" });
  });
});
