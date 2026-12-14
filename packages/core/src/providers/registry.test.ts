import { describe, expect, it } from "vitest";
import { withEnvironment } from "../environment.js";
import { createPluginProvider } from "./registry.js";
import type { ProviderAdapter, ProviderPlugin } from "./types.js";

const KEY = "FG_PLUGIN_PROVIDER_ENV_TEST";

/** A plugin that records the apiKey it was created with. */
function recordingPlugin(seen: Array<string | undefined>): ProviderPlugin {
  return {
    name: "recording",
    create(_options, ctx) {
      seen.push(ctx.apiKey);
      return { name: ctx.name, invoke: async () => ({ content: "" }) } as unknown as ProviderAdapter;
    },
  };
}

describe("createPluginProvider env", () => {
  it("reads apiKeyEnv from the invocation's environment, not process.env", async () => {
    const seen: Array<string | undefined> = [];
    const plugins = new Map([["recording", recordingPlugin(seen)]]);
    const cfg = { plugin: "recording", apiKeyEnv: KEY } as Parameters<typeof createPluginProvider>[1];
    await withEnvironment({ [KEY]: "scoped" }, () => createPluginProvider("p", cfg, { plugins, allowGlobal: false }));
    expect(process.env[KEY]).toBeUndefined();
    await createPluginProvider("p", cfg, { plugins, allowGlobal: false });
    expect(seen).toEqual(["scoped", undefined]);
  });

  it("an explicit env still wins", async () => {
    const seen: Array<string | undefined> = [];
    const plugins = new Map([["recording", recordingPlugin(seen)]]);
    const cfg = { plugin: "recording", apiKeyEnv: KEY } as Parameters<typeof createPluginProvider>[1];
    await withEnvironment({ [KEY]: "scoped" }, () =>
      createPluginProvider("p", cfg, { plugins, allowGlobal: false, env: { [KEY]: "explicit" } }),
    );
    expect(seen).toEqual(["explicit"]);
  });
});
