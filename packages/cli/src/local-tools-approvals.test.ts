import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { registerLocalTools } from "./local-tools.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const spec = (extra: Record<string, unknown>, node: Record<string, unknown> = {}) =>
  ({ ...extra, nodes: [{ id: "a", type: "agent", ...node, with: { prompt: "p" } }], localTools: { fs: { operations: ["read", "write"] } } }) as unknown as GraphSpec;

it("does not warn about ungated fs writes when an approval policy asks about or refuses writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fg-cli-fs-approvals-")); dirs.push(dir);
  const warnings = async (s: GraphSpec) => (await registerLocalTools(s, dir)).warnings;
  expect(await warnings(spec({}))).toHaveLength(1);
  expect((await warnings(spec({})))[0]).toContain("approvals: { write: ask }");
  expect(await warnings(spec({}, { approvals: { shell: "ask" } }))).toHaveLength(1);
  expect(await warnings(spec({}, { approvals: { write: "ask" } }))).toEqual([]);
  expect(await warnings(spec({}, { approvals: "deny" }))).toEqual([]);
  expect(await warnings(spec({ config: { defaults: { approvals: { write: "deny" } } } }))).toEqual([]);
});
