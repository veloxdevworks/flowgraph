import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { PROVIDER_WRAPS, isSameProvider, markProviderWrapper, unwrapProvider } from "./identity.js";
import type { ProviderAdapter } from "./types.js";

const base = (name = "p"): ProviderAdapter => ({
  name,
  capabilities: { streaming: false, toolCalling: false, structuredOutput: false },
  run: async () => ({ output: "base", stopReason: "done" as const }),
});

/** Same shape as a host's call-recording wrapper: inherits from the original, overrides run. */
const wrap = (inner: ProviderAdapter, mark = true): ProviderAdapter => {
  const w = Object.create(inner, {
    run: { value: async () => ({ output: "wrapped", stopReason: "done" as const }), enumerable: true },
  }) as ProviderAdapter;
  return mark ? markProviderWrapper(w, inner) : w;
};

describe("provider identity", () => {
  it("unwraps chains of marked wrappers", () => {
    const p = base();
    const w2 = wrap(wrap(p));
    expect(unwrapProvider(w2)).toBe(p);
    expect(isSameProvider(w2, p)).toBe(true);
    expect(isSameProvider(p, w2)).toBe(true);
  });

  it("does not treat an unmarked object built on a provider as the same provider", () => {
    const p = base();
    expect(isSameProvider(wrap(p, false), p)).toBe(false);
    expect(isSameProvider(base("p"), p)).toBe(false);
  });

  it("uses a global symbol so other copies of core can set the marker", () => {
    expect(PROVIDER_WRAPS).toBe(Symbol.for("flowgraph.provider.wraps"));
    const p = base();
    const w = Object.create(p) as ProviderAdapter;
    Object.defineProperty(w, Symbol.for("flowgraph.provider.wraps"), { value: p });
    expect(isSameProvider(w, p)).toBe(true);
  });
});

describe("compileGraph with a host wrapper of an imported provider", () => {
  let dir = "";
  let imported: ProviderAdapter;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-identity-"));
    await fs.writeFile(
      path.join(dir, "providers.mjs"),
      `export const echo = {
  name: "echo",
  capabilities: { streaming: false, toolCalling: false, structuredOutput: false },
  async run() { return { output: "imported", stopReason: "done" }; },
};
export default [echo];
`,
    );
    imported = (await import(pathToFileURL(path.join(dir, "providers.mjs")).href)).echo;
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const spec = (): GraphSpec =>
    ({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "identity-test" },
      imports: [{ providers: "./providers.mjs" }],
      state: { channels: { out: { type: "string" } } },
      nodes: [{ id: "a", type: "agent", provider: "echo", with: { prompt: "hi" }}],
      edges: [
        { from: "START", to: "a" },
        { from: "a", to: "END" },
      ],
      runtime: { checkpoint: { enabled: false } },
    }) as unknown as GraphSpec;

  it("keeps the host's marked wrapper instead of refusing the graph", async () => {
    const calls: string[] = [];
    const host = markProviderWrapper(
      Object.create(imported, {
        run: {
          value: async (req: unknown, ctx: unknown) => {
            calls.push("host");
            return imported.run(req as never, ctx as never);
          },
        },
      }) as ProviderAdapter,
      imported,
    );
    const graph = await compileGraph(spec(), { cwd: dir, providers: [host] });
    const res = await graph.run();
    expect(res.status).toBe("completed");
    // The host wrapper (which records calls) is the one that ran.
    expect(calls).toEqual(["host"]);
  });

  it("still refuses a different provider with the same name", async () => {
    await expect(compileGraph(spec(), { cwd: dir, providers: [base("echo")] })).rejects.toMatchObject({
      code: "PLUGIN_PROVIDER_COLLISION",
    });
  });

  it("still refuses an unmarked wrapper", async () => {
    await expect(compileGraph(spec(), { cwd: dir, providers: [wrap(imported, false)] })).rejects.toMatchObject({
      code: "PLUGIN_PROVIDER_COLLISION",
    });
  });
});
