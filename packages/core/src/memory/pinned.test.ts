import { describe, it, expect } from "vitest";
import { createInMemoryMemoryBackend, fitRecall, MEMORY_DEFAULT_LIMITS, MEMORY_READ_TOUCH_MS, type RecallItem } from "./index.js";

const t = { org: "acme", project: "p", graph: "g", usr: "", subjectType: "", subjectKey: "" };
const limits = { ...MEMORY_DEFAULT_LIMITS, itemsPerScope: 3, onFull: "evict-oldest" as const };

describe("pinned items and read-aware eviction", () => {
  it("evicts the least recently used item, counting reads", async () => {
    const b = createInMemoryMemoryBackend();
    await b.write({ kind: "put", tuple: t, key: "a", value: 1, limits, now: 1 });
    await b.write({ kind: "put", tuple: t, key: "b", value: 2, limits, now: 2 });
    await b.write({ kind: "put", tuple: t, key: "c", value: 3, limits, now: 3 });
    // Reading "a" makes it recently used, so "b" goes first.
    expect((await b.get(t, "a", MEMORY_READ_TOUCH_MS + 10))?.value).toBe(1);
    await b.write({ kind: "put", tuple: t, key: "d", value: 4, limits, now: MEMORY_READ_TOUCH_MS + 20 });
    const keys = (await b.list(t, { now: MEMORY_READ_TOUCH_MS + 30 })).map((r) => r.key).sort();
    expect(keys).toEqual(["a", "c", "d"]);
  });

  it("never evicts a pinned item", async () => {
    const b = createInMemoryMemoryBackend();
    await b.write({ kind: "put", tuple: t, key: "a", value: 1, attrs: { pinned: true }, limits, now: 1 });
    await b.write({ kind: "put", tuple: t, key: "b", value: 2, limits, now: 2 });
    await b.write({ kind: "put", tuple: t, key: "c", value: 3, limits, now: 3 });
    await b.write({ kind: "put", tuple: t, key: "d", value: 4, limits, now: 4 });
    const keys = (await b.list(t, { now: 5 })).map((r) => r.key).sort();
    expect(keys).toEqual(["a", "c", "d"]);
  });

  it("refuses a write when pinned items fill the scope", async () => {
    const b = createInMemoryMemoryBackend();
    for (const [i, k] of ["a", "b", "c"].entries()) {
      await b.write({ kind: "put", tuple: t, key: k, value: i, attrs: { pinned: true }, limits, now: i + 1 });
    }
    await expect(b.write({ kind: "put", tuple: t, key: "d", value: 4, limits, now: 9 })).rejects.toMatchObject({ code: "MEMORY_SCOPE_FULL" });
  });

  it("recall keeps pinned items ahead of closer scopes", () => {
    const items: RecallItem[] = [
      { block: 0, rank: 0, label: "graph", key: "near", value: "n", updatedAt: 10 },
      { block: 0, rank: 5, label: "org", key: "pinned", value: "p", updatedAt: 1, pinned: true },
    ];
    const out = fitRecall([{ id: "m", sources: "graph, org" }], items, new Set(), { maxItems: 1 });
    expect(out.vars["m"]).toContain("pinned");
    expect(out.vars["m"]).not.toContain("near");
  });
});

describe("known secret values", () => {
  it("refuses to store a secret the run has resolved, even when it matches no pattern", async () => {
    const { SecretRedaction, withSecretRedaction, observeSecret } = await import("../runtime/secret-redaction.js");
    const b = createInMemoryMemoryBackend();
    const secret = "plainlooking-value-42";
    await withSecretRedaction(new SecretRedaction(), async () => {
      observeSecret(secret);
      await expect(
        b.write({ kind: "put", tuple: t, key: "note", value: `the token is ${secret}`, limits: MEMORY_DEFAULT_LIMITS, now: 1 }),
      ).rejects.toMatchObject({ code: "MEMORY_SECRET_DETECTED" });
      // Short values (under 6 characters) are too likely to be ordinary words.
      observeSecret("abc");
      await b.write({ kind: "put", tuple: t, key: "ok", value: "abc def", limits: MEMORY_DEFAULT_LIMITS, now: 2 });
    });
    // Outside the run the value is just text.
    await b.write({ kind: "put", tuple: t, key: "later", value: secret, limits: MEMORY_DEFAULT_LIMITS, now: 3 });
  });

  it.each(["abc123", "abc1234"])("refuses a resolved secret of %s (6 or 7 characters)", async (secret) => {
    const { SecretRedaction, withSecretRedaction, observeSecret } = await import("../runtime/secret-redaction.js");
    const b = createInMemoryMemoryBackend();
    await withSecretRedaction(new SecretRedaction(), async () => {
      observeSecret(secret);
      await expect(
        b.write({ kind: "put", tuple: t, key: "note", value: `the key is ${secret}`, limits: MEMORY_DEFAULT_LIMITS, now: 1 }),
      ).rejects.toMatchObject({ code: "MEMORY_SECRET_DETECTED" });
    });
    await b.write({ kind: "put", tuple: t, key: "later", value: secret, limits: MEMORY_DEFAULT_LIMITS, now: 3 });
  });
});
