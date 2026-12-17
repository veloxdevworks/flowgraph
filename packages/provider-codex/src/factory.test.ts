import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexProviderFromConfig } from "./factory.js";

describe("createCodexProviderFromConfig", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses an apiKeyEnv the graph does not declare", async () => {
    vi.stubEnv("FGQA_CODEX_FACTORY_KEY", "sk-key");
    await expect(
      createCodexProviderFromConfig("codex", { kind: "codex", apiKeyEnv: "FGQA_CODEX_FACTORY_KEY" }),
    ).rejects.toMatchObject({
      code: "SECRET_UNDECLARED",
      message: expect.stringContaining('Provider "codex" apiKeyEnv reads secret "FGQA_CODEX_FACTORY_KEY"'),
    });
  });

  it("reads a declared apiKeyEnv", async () => {
    const provider = await createCodexProviderFromConfig(
      "codex",
      { kind: "codex", apiKeyEnv: "FGQA_CODEX_FACTORY_KEY" },
      { secrets: ["FGQA_CODEX_FACTORY_KEY"] },
    );
    expect(provider.name).toBe("codex");
  });

  it("builds without any key (the Codex CLI login may supply one)", async () => {
    const provider = await createCodexProviderFromConfig("codex", { kind: "codex", sandboxMode: "workspace-write", thinking: { effort: "high" } });
    expect(provider.capabilities.path).toBe("sdk");
  });
});
