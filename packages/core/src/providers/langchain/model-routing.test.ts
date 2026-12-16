import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { compileGraph } from "../../index.js";
import type { GraphSpec } from "@flowgraph/spec";
import { createLangChainProviderFromConfig } from "./factory.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "fg-model-routing-"));
  roots.push(cwd);
  const log = join(cwd, "calls.jsonl"),
    module = join(cwd, "node_modules", "@langchain", "openai");
  mkdirSync(module, { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(join(module, "package.json"), '{"type":"module","main":"index.js"}');
  const messages = pathToFileURL(
    createRequire(import.meta.url).resolve("@langchain/core/messages"),
  ).href;
  writeFileSync(
    join(module, "index.js"),
    `
    import {appendFileSync} from 'node:fs';
    import {AIMessage} from ${JSON.stringify(messages)};
    export class ChatOpenAI {
      constructor(options){this.options=options;appendFileSync(${JSON.stringify(log)},JSON.stringify({type:'construct',...options})+'\\n');}
      bindTools(){return this;}
      async invoke(){appendFileSync(${JSON.stringify(log)},JSON.stringify({type:'invoke',model:this.options.model})+'\\n');return new AIMessage({content:this.options.model});}
      withStructuredOutput(){return {invoke:async()=>{appendFileSync(${JSON.stringify(log)},JSON.stringify({type:'structured',model:this.options.model})+'\\n');return {raw:new AIMessage({content:'{}'}),parsed:{model:this.options.model}};}};}
    }
  `,
  );
  vi.stubEnv("FG_MODEL_ROUTING_KEY", "UNIT_ONLY_ORIGINAL_KEY");
  return {
    cwd,
    rows: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}
function spec(models: (string | undefined)[], structured = false): GraphSpec {
  const nodes = models.map((model, index) => ({
    id: `a${index}`,
    type: "agent",
    provider: "routing",
    ...(model ? { model } : {}),
    with: {
      prompt: "UNIT_ONLY",
      streaming: false,
      output: { to: `out${index}` },
      ...(structured
        ? {
            schema: {
              type: "object",
              properties: { model: { type: "string" } },
              required: ["model"],
              additionalProperties: false,
            },
          }
        : {}),
    },
  }));
  return {
    metadata: { name: "model-routing" },
    state: { channels: Object.fromEntries(models.map((_, i) => [`out${i}`, { type: "object" }])) },
    nodes,
    edges: nodes.flatMap((node, index) => [
      { from: index ? nodes[index - 1]!.id : "START", to: node.id },
      ...(index === nodes.length - 1 ? [{ from: node.id, to: "END" }] : []),
    ]),
    runtime: { checkpoint: { enabled: false } },
  } as unknown as GraphSpec;
}
describe("declarative LangChain node model routing", () => {
  it("executes distinct node models, reuses an adapter, and keeps its provider credentials/base URL", async () => {
    const f = fixture();
    const provider = await createLangChainProviderFromConfig(
      "routing",
      {
        vendor: "openai",
        model: "default-model",
        apiKeyEnv: "FG_MODEL_ROUTING_KEY",
        baseUrl: "http://127.0.0.1:1/v1",
        options: { temperature: 0.2 },
      },
      { cwd: f.cwd },
    );
    vi.stubEnv("FG_MODEL_ROUTING_KEY", "UNIT_ONLY_OTHER_RUN_KEY");
    const compiled = await compileGraph(
      spec(["small-model", "large-model", "small-model", undefined]),
      { providers: [provider] },
    );
    const result = await compiled.run({ input: {} });
    expect(result.status).toBe("completed");
    expect([0, 1, 2, 3].map((i) => (result.state[`out${i}`] as { text: string }).text)).toEqual([
      "small-model",
      "large-model",
      "small-model",
      "default-model",
    ]);
    const clients = f.rows().filter((row) => row.type === "construct");
    expect(clients.map((row) => row.model)).toEqual([
      "default-model",
      "small-model",
      "large-model",
    ]);
    for (const client of clients) {
      expect(client.apiKey).toBe("UNIT_ONLY_ORIGINAL_KEY");
      expect(client.configuration.baseURL).toBe("http://127.0.0.1:1/v1");
      expect(client.maxRetries).toBe(0);
      expect(client.temperature).toBe(0.2);
    }
  });
  it("routes structured output through the selected model", async () => {
    const f = fixture();
    const provider = await createLangChainProviderFromConfig(
      "routing",
      { vendor: "openai", model: "default-model", apiKeyEnv: "FG_MODEL_ROUTING_KEY" },
      { cwd: f.cwd },
    );
    const compiled = await compileGraph(spec(["structured-model"], true), {
      providers: [provider],
    });
    const result = await compiled.run({ input: {} });
    expect(result.status).toBe("completed");
    expect(result.state.out0).toEqual({ model: "structured-model" });
    expect(
      f
        .rows()
        .filter((row) => row.type === "structured")
        .map((row) => row.model),
    ).toEqual(["structured-model"]);
  });
});
