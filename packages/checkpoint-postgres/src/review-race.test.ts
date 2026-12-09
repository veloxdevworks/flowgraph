/**
 * The org review queue under real concurrency: an approval and a rejection of
 * the same proposal from two pools (two hosts, or a run host and a reviewer),
 * fired at once. Exactly one may win, and the value is live only if the
 * approval won.
 */
import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { approveMemoryProposal, createScopedMemory, defaultMemoryPolicy, rejectMemoryProposal, tupleForScope } from "@flowgraph/core";
import { openPostgresBackend, type PostgresBackend } from "./index.js";

const DB = process.env["FLOWGRAPH_TEST_POSTGRES_URL"];
const opened: PostgresBackend[] = [], schemas: string[] = [];
afterEach(async () => {
  for (const backend of opened.splice(0)) await backend.close();
  if (DB) { const pool = new pg.Pool({ connectionString: DB }); try { for (const schema of schemas.splice(0)) await pool.query(`DROP SCHEMA "${schema}" CASCADE`); } finally { await pool.end(); } }
});

it.skipIf(!DB)("a racing approve and reject from two hosts: one wins, and the value is live only if approve won", async () => {
  const schema = `fg_review_${randomUUID().replaceAll("-", "")}`; schemas.push(schema);
  const runner = await openPostgresBackend({ connectionString: DB!, schema, retention: false });
  const reviewer = await openPostgresBackend({ connectionString: DB!, schema, retention: false });
  opened.push(runner, reviewer);
  const binding = { org: "acme", project: "p", graph: "g", user: "" };
  const memory = createScopedMemory(runner.memory, binding, defaultMemoryPolicy(), { review: runner.review });
  const org = tupleForScope(binding, "org");

  const proposals = [];
  for (let i = 0; i < 20; i++) proposals.push(await memory.propose!("org", "put", `style/${i}`, `note ${i}`));

  const outcomes = await Promise.all(proposals.map(async (p, i) => {
    const approve = () => approveMemoryProposal(runner.memory, runner.review.proposals, p.id, "lead@acme");
    const reject = () => rejectMemoryProposal(reviewer.review.proposals, p.id, "other@acme");
    const [a, r] = i % 2 === 0
      ? await Promise.allSettled([approve(), reject()])
      : await Promise.allSettled([reject(), approve()]).then(([x, y]) => [y, x] as const);
    return { p, i, a, r };
  }));

  for (const { p, i, a, r } of outcomes) {
    expect([a.status, r.status].filter((s) => s === "fulfilled")).toHaveLength(1);
    const loser = (a.status === "rejected" ? a : r) as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: "MEMORY_PROPOSAL_NOT_FOUND" });
    const stored = await reviewer.review.proposals.get(p.id);
    const live = await reviewer.memory.get(org, `style/${i}`);
    if (a.status === "fulfilled") {
      expect(stored?.status).toBe("approved");
      expect(live?.value).toBe(`note ${i}`);
    } else {
      expect(stored?.status).toBe("rejected");
      expect(live).toBeNull();
    }
  }
  // Which side wins each race depends on timing, so the count of approvals is
  // not asserted: only that every race had exactly one consistent winner.
}, 30_000);
