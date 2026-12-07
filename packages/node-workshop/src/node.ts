import * as path from "node:path";
import { renderDeep, stringifyRendered } from "@flowgraph/expr";
import {
  applyOutput,
  assertContractSchema,
  assertHostExecAllowed,
  collectGitDiff,
  defineNode,
  gateDeadlineData,
  GATE_TIMEOUT_ROUTE,
  interruptUntilValid,
  isGateTimeout,
  nodePolicyOf,
  resolveGateArtifacts,
  type BuildContext,
  type CompiledNode,
  type NodeResult,
  type NodeRunContext,
} from "@flowgraph/core";
import { WorkshopWithSchema, type WorkshopWith } from "./schema.js";
import type { WorkshopAgendaItem, WorkshopContract, WorkshopResult } from "./workshop-contract.js";
import { checkWorkshopOutput } from "./workshop-output.js";

/** Max git patch bytes embedded in the (checkpointed) interrupt payload. */
export const WORKSHOP_MAX_PATCH_BYTES = 256 * 1024;

export const workshopNode = defineNode<WorkshopWith>({
  type: "workshop",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: WorkshopWithSchema as any,
  capabilities: { interruptible: true, hostAccess: false },

  build(_ctx: BuildContext, nodeSpec: Record<string, unknown>, config: WorkshopWith): CompiledNode {
    return {
      contract: {},
      capabilities: { interruptible: true, hostAccess: false },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const scope = {
          state,
          input: (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {},
          config: ctx.config,
          run: ctx.meta,
        };

        const message = config.message
          ? stringifyRendered(renderDeep(config.message, scope))
          : "Workshop session";

        const agenda = renderAgenda(config.agenda, scope, ctx.nodeId);
        const schema = config.schema
          ? (renderDeep(config.schema, scope) as Record<string, unknown>)
          : undefined;
        const context = config.context !== undefined ? renderDeep(config.context, scope) : undefined;
        const facilitator = config.facilitator
          ? stringifyRendered(renderDeep(config.facilitator, scope))
          : undefined;
        const voice = config.voice
          ? (renderDeep(config.voice, scope) as Record<string, unknown>)
          : undefined;
        const limits = config.limits
          ? (renderDeep(config.limits, scope) as Record<string, unknown>)
          : undefined;
        const fallback = config.fallback ?? "form";

        const data: WorkshopContract = {
          mode: "workshop",
          agenda,
          fallback,
        };
        if (schema) {
          assertContractSchema(schema, `workshop node "${ctx.nodeId}" output`);
          data.schema = schema;
        }
        if (config.ui) data.ui = renderDeep(config.ui, scope) as WorkshopContract["ui"];
        if (config.allowPartial) data.allowPartial = true;
        if (config.requireCoverage) data.requireCoverage = true;
        if (context !== undefined) data.context = context;
        if (facilitator) data.facilitator = facilitator;
        if (voice) data.voice = voice as WorkshopContract["voice"];
        if (config.facilitatorModel) {
          const fm = renderDeep(config.facilitatorModel, scope) as Record<string, unknown>;
          const provider = typeof fm["provider"] === "string" ? fm["provider"].trim() : "";
          const model = typeof fm["model"] === "string" ? fm["model"].trim() : "";
          if (!provider || !model) {
            throw new Error(
              `workshop node "${ctx.nodeId}" facilitatorModel must render to non-empty strings for provider and model.`,
            );
          }
          data.facilitatorModel = { provider, model };
        }
        if (limits) data.limits = limits as WorkshopContract["limits"];

        if (config.artifacts) {
          data.artifactRefs = (
            await resolveGateArtifacts(
              config.artifacts.map((a) => renderDeep(a, scope)),
              ctx.workspace,
            )
          ).artifactRefs;
        }

        if (config.diff) {
          await attachDiff(data, config, scope, ctx);
        }

        // `timeout` / `remind`: stored on the interrupt; the host's clock acts on them.
        Object.assign(data, gateDeadlineData(config));
        const hasDeadline = typeof data.deadlineAt === "string";
        const timeoutRoute = config.routes?.timeout;
        const timeoutTo = typeof timeoutRoute === "string" ? timeoutRoute : timeoutRoute?.to;

        const result = interruptUntilValid(
          ctx,
          { reason: message, kind: "workshop", data: data as Record<string, unknown> },
          (resume) =>
            // An expired gate is not a session: no validation, no re-prompt.
            isGateTimeout(resume, hasDeadline)
              ? timedOutWorkshop()
              : mapWorkshopResume(resume, {
              schema,
              nodeId: String(nodeSpec["id"]),
              allowPartial: config.allowPartial,
              agenda,
              requireCoverage: config.requireCoverage,
            }),
          { maxAttempts: config.maxResumeAttempts },
        );

        if (result.timedOut && config.allowPartial !== true && timeoutTo === undefined) {
          // Thrown here, not in the parser, so it fails the node instead of re-prompting.
          throw Object.assign(
            new Error(
              `workshop node "${String(nodeSpec["id"])}" timed out before a session ended. ` +
                `Set allowPartial: true or routes.timeout to continue after a timeout.`,
            ),
            { code: "WORKSHOP_TIMED_OUT", retryable: false },
          );
        }

        const written: Partial<WorkshopResult> =
          config.transcript === "omit" ? omitTranscript(result) : result;

        ctx.emit("node.output", { workshop: written });

        const update = applyOutput(config.output, written, {
          nodeId: String(nodeSpec["id"] ?? ctx.nodeId),
          scope,
        });
        if (result.timedOut && timeoutTo) {
          ctx.emit("router.decision", { routes: [GATE_TIMEOUT_ROUTE], chosen: GATE_TIMEOUT_ROUTE, to: timeoutTo, mode: "workshop" });
          return { command: { goto: timeoutTo, update } };
        }
        return { update };
      },
    };
  },
});

/**
 * An expired workshop gate: a partial session with nothing captured. It skips the
 * schema and `requireCoverage` checks (like any early end under `allowPartial`), and is
 * accepted only when the author said what an unfinished session means: `allowPartial`
 * or `routes.timeout`. Otherwise the node fails, once, without re-prompting.
 */
function timedOutWorkshop(): WorkshopResult {
  return { output: {}, transcript: [], coverage: {}, endedReason: "timeout", complete: false, timedOut: true };
}

function omitTranscript(result: WorkshopResult): Omit<WorkshopResult, "transcript"> {
  const { transcript: _dropped, ...rest } = result;
  return rest;
}

/**
 * Render `with.agenda`. A literal array renders item by item. A whole-value template
 * must render to a non-empty array of strings / `{ title }` objects; anything else fails
 * the node rather than silently becoming an empty agenda.
 */
function renderAgenda(
  raw: WorkshopWith["agenda"],
  scope: Record<string, unknown>,
  nodeId: string,
): WorkshopAgendaItem[] {
  if (raw === undefined) return [];
  if (Array.isArray(raw)) return normalizeAgenda(renderDeep(raw, scope));
  const where = `workshop node "${nodeId}" agenda`;
  const rendered = renderDeep(raw, scope);
  if (!Array.isArray(rendered)) {
    throw new Error(`${where} must render to an array of agenda items (got ${describeType(rendered)}).`);
  }
  if (rendered.length === 0) {
    throw new Error(`${where} rendered to an empty list; a templated agenda needs at least one item.`);
  }
  rendered.forEach((item, i) => {
    const ok =
      typeof item === "string" ||
      (isRecord(item) && (typeof item["title"] === "string" || typeof item["id"] === "string"));
    if (!ok) {
      throw new Error(
        `${where} item ${i} must be a string or an object with a "title" (got ${describeType(item)}).`,
      );
    }
  });
  return normalizeAgenda(rendered);
}

export function normalizeAgenda(raw: unknown): WorkshopAgendaItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, i) => {
    if (typeof item === "string") {
      return { id: slugAgenda(item, i), title: item };
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const title = String(rec["title"] ?? rec["id"] ?? `item-${i + 1}`);
      const id = typeof rec["id"] === "string" && rec["id"] ? rec["id"] : slugAgenda(title, i);
      const description =
        typeof rec["description"] === "string" ? rec["description"] : undefined;
      return { id, title, ...(description ? { description } : {}) };
    }
    return { id: `item-${i + 1}`, title: String(item) };
  });
}

function slugAgenda(title: string, index: number): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || `item-${index + 1}`;
}

async function attachDiff(
  data: WorkshopContract,
  config: WorkshopWith,
  scope: Record<string, unknown>,
  ctx: NodeRunContext,
): Promise<void> {
  const diff = config.diff!;
  if (diff.before != null || diff.after != null) {
    const before = diff.before ? String(renderDeep(diff.before, scope)) : "";
    const after = diff.after ? String(renderDeep(diff.after, scope)) : "";
    data.diff = { before, after };
    data.diffStat = `${before.split("\n").length} → ${after.split("\n").length} lines`;
    return;
  }
  assertHostExecAllowed(nodePolicyOf(ctx), "workshop diff (git)", `workshop node "${ctx.nodeId}"`);
  const cwdRaw = diff.cwd ? String(renderDeep(diff.cwd, scope)) : ctx.workspace;
  const cwd = path.isAbsolute(cwdRaw) ? cwdRaw : path.resolve(ctx.workspace, cwdRaw);
  const base = diff.base ? String(renderDeep(diff.base, scope)) : undefined;
  const paths = diff.paths ? (renderDeep(diff.paths, scope) as string[]) : undefined;
  try {
    const collected = await collectGitDiff({
      cwd,
      ...(base ? { base } : {}),
      ...(paths ? { paths } : {}),
    });
    const truncated = Buffer.byteLength(collected.patch, "utf8") > WORKSHOP_MAX_PATCH_BYTES;
    const patch = truncated
      ? Buffer.from(collected.patch, "utf8").subarray(0, WORKSHOP_MAX_PATCH_BYTES).toString("utf8")
      : collected.patch;
    data.diff = { cwd: collected.cwd, base: collected.base, patch, ...(truncated ? { truncated: true } : {}) };
    data.diffStat = collected.stat;
  } catch (err) {
    data.diff = { cwd, error: err instanceof Error ? err.message : String(err) };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const RESUME_META = ["output", "transcript", "coverage", "endedReason"] as const;

export function mapWorkshopResume(
  resume: unknown,
  opts: {
    schema?: Record<string, unknown> | undefined;
    nodeId: string;
    allowPartial?: boolean | undefined;
    agenda?: readonly { id: string }[] | undefined;
    requireCoverage?: boolean | undefined;
  },
): WorkshopResult {
  const where = `workshop node "${opts.nodeId}" resume`;
  if (!isRecord(resume)) {
    throw new Error(
      `${where} must be an object: { output, transcript?, coverage?, endedReason? } or a bare output object (got ${describeType(resume)}).`,
    );
  }
  const rec = resume;
  const keys = Object.keys(rec);
  const metaKeys = keys.filter((k) => (RESUME_META as readonly string[]).includes(k));
  let output: Record<string, unknown>;
  if ("output" in rec) {
    if (!isRecord(rec["output"])) {
      throw new Error(`${where}: "output" must be an object (got ${describeType(rec["output"])}).`);
    }
    const extra = keys.filter((k) => !(RESUME_META as readonly string[]).includes(k));
    if (extra.length > 0) {
      throw new Error(
        `${where}: unexpected top-level key(s) ${extra.map((k) => `"${k}"`).join(", ")} next to "output". ` +
          `Put output fields inside "output".`,
      );
    }
    output = rec["output"];
  } else if (metaKeys.length > 0 && metaKeys.length < keys.length) {
    throw new Error(
      `${where} mixes output fields with ${metaKeys.map((k) => `"${k}"`).join(", ")}. ` +
        `Send { output: { ... }, ${metaKeys.join(", ")} } or a bare output object.`,
    );
  } else if (metaKeys.length > 0) {
    output = {};
  } else {
    output = rec;
  }

  if ("transcript" in rec && !Array.isArray(rec["transcript"])) {
    throw new Error(`${where}: "transcript" must be an array.`);
  }
  if ("coverage" in rec && !isRecord(rec["coverage"])) {
    throw new Error(`${where}: "coverage" must be an object.`);
  }
  if ("endedReason" in rec && typeof rec["endedReason"] !== "string") {
    throw new Error(`${where}: "endedReason" must be a string.`);
  }
  const transcript = Array.isArray(rec["transcript"]) ? rec["transcript"] : [];
  const coverage = isRecord(rec["coverage"]) ? rec["coverage"] : {};
  const endedReason =
    typeof rec["endedReason"] === "string" && rec["endedReason"]
      ? rec["endedReason"]
      : "completed";

  const check = checkWorkshopOutput(output, {
    schema: opts.schema,
    endedReason,
    allowPartial: opts.allowPartial,
    agenda: opts.agenda,
    coverage,
    requireCoverage: opts.requireCoverage,
    label: `workshop node "${opts.nodeId}" output`,
  });
  if (check.error) throw new Error(check.error);

  return {
    output,
    transcript: transcript as WorkshopResult["transcript"],
    coverage: coverage as WorkshopResult["coverage"],
    endedReason,
    complete: check.complete,
  };
}

function describeType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
