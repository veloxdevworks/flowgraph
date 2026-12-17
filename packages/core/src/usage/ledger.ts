import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { NodeRunContext } from "../context.js";
import type { TokenUsage } from "../providers/types.js";
import { acquireThreadRun } from "../checkpoint/execution-claim.js";
import { effectiveModel } from "../providers/model-choice.js";

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Reported/estimated cost; incomplete dimensions are counted separately. */
  costUSD: number;
  calls: number;
  /** Prompt-cache tokens, outside `totalTokens` (which counts fresh input and output only); present once a call reported them. */
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Calls a claude.ai subscription served (the provider saw its rate-limit events): quota, not a bill, whatever `costUSD` says. */
  subscriptionCalls?: number;
  unpricedCalls: number;
  unreportedTokenCalls: number;
  unknownCalls: number;
  pendingCalls: number;
}
export interface BudgetLimits {
  maxUSD?: number | undefined;
  maxTokens?: number | undefined;
  onExceed?: "warn" | "fail" | "interrupt" | undefined;
  /** USD per million tokens, keyed by model id or by a `providers:` name (fallback for its unlisted models). */
  prices?: Record<string, ModelPrice> | undefined;
}
export interface ModelPrice { inputPerMTok: number; outputPerMTok: number }
/** Which provider and model a metered call used, so a price table can cost it. */
export interface PricedCall { provider?: string | undefined; model?: string | undefined; modelSource?: "node" | "default" | undefined }
export interface LedgerPricing { providerModels?: Record<string, string | undefined> }
export interface UsageReceipt {
  reference?: string;
  nodeId: string;
  kind: string;
  startedAt: string;
  estimateUSD?: number;
}
export interface UnresolvedUsageReceipt extends UsageReceipt {
  usage: TokenUsage;
  unknown: boolean;
  /** Older draft ledgers recorded uncertainty counters without receipt ids. */
  legacy?: Pick<RunUsage, "unknownCalls" | "unpricedCalls" | "unreportedTokenCalls">;
}
/** One finished paid call, kept so tokens can be reconciled with cost per call. */
export interface CompletedUsageReceipt extends UsageReceipt {
  completedAt: string;
  usage: TokenUsage;
  /** The call outcome was unknown (e.g. the process died mid-request). */
  unknown?: boolean;
}
export interface UsageRecord {
  version: 1;
  revision?: number;
  totals: Omit<RunUsage, "pendingCalls">;
  pending: Record<string, UsageReceipt>;
  unresolved?: Record<string, UnresolvedUsageReceipt>;
  /** Explicit reconciliation audit; also prevents a late response charging twice. */
  resolved?: Record<string, { usage: TokenUsage; at: string }>;
  /** Finished calls keyed by receipt id; absent in records written by older builds. */
  completed?: Record<string, CompletedUsageReceipt>;
}
type RecordState = UsageRecord & Required<Pick<UsageRecord, "revision" | "unresolved" | "resolved" | "completed">>;
export interface UsageCheckpointStore {
  readThreadUsage(threadId: string): UsageRecord | undefined | Promise<UsageRecord | undefined>;
  writeThreadUsage(threadId: string, record: UsageRecord): void | Promise<void>;
  /** Atomic revision comparison, required to merge late responses across processes. */
  compareThreadUsage?(threadId: string, revision: number, record: UsageRecord): boolean | Promise<boolean>;
}
export interface MeteredCallOptions<T> {
  reference?: string;
  kind?: "model" | "provider" | "summary" | "media";
  estimateUSD?: number | undefined;
  /** Lets `runtime.budget.prices` cost a call whose provider reports tokens but no USD. */
  priced?: PricedCall | undefined;
  usage(result: T): TokenUsage | undefined;
  errorUsage?(error: unknown): TokenUsage | undefined;
  errorOutcomeUnknown?(error: unknown): boolean;
}
const active = new AsyncLocalStorage<UsageLedger>();
export const usageLedgerOf = (): UsageLedger | undefined => active.getStore();
export const withUsageLedger = <T>(ledger: UsageLedger, invoke: () => T): T => active.run(ledger, invoke);
const local = new WeakMap<object, Map<string, UsageRecord>>();
const updates = new WeakMap<object, Map<string, Promise<void>>>();
function serialized<T>(saver: object, threadId: string, fn: () => Promise<T>): Promise<T> {
  let queue = updates.get(saver);
  if (!queue) { queue = new Map(); updates.set(saver, queue); }
  const work = (queue.get(threadId) ?? Promise.resolve()).then(fn);
  const tail = work.then(() => undefined, () => undefined);
  queue.set(threadId, tail);
  void tail.then(() => { if (queue.get(threadId) === tail) queue.delete(threadId); });
  return work;
}
export function emptyUsage(): RunUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUSD: 0, calls: 0, unpricedCalls: 0, unreportedTokenCalls: 0, unknownCalls: 0, pendingCalls: 0 };
}
function error(code: string, message: string): Error & { code: string; retryable: false } {
  return Object.assign(new Error(`${code}: ${message}`), { code, retryable: false as const });
}
function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function recordState(value?: UsageRecord): RecordState {
  const { pendingCalls: _, ...totals } = emptyUsage();
  if (value === undefined) return { version: 1, revision: 0, totals, pending: {}, unresolved: {}, resolved: {}, completed: {} };
  if (!value || value.version !== 1 || !value.totals || !value.pending || Array.isArray(value.totals) || Array.isArray(value.pending) || Array.isArray(value.unresolved) || Array.isArray(value.resolved) || Array.isArray(value.completed)) throw error("USAGE_SCHEMA_INVALID", "Unsupported usage record");
  const record = copy({ ...value, revision: value.revision ?? 0, totals: { ...totals, ...value.totals }, unresolved: value.unresolved ?? {}, resolved: value.resolved ?? {}, completed: value.completed ?? {} });
  if (!Number.isSafeInteger(record.revision) || record.revision < 0 || Object.values(record.totals).some(n => !Number.isFinite(n) || n < 0)) throw error("USAGE_SCHEMA_INVALID", "Invalid usage totals or revision");
  if (value.unresolved === undefined && (record.totals.unknownCalls > 0 || record.totals.unreportedTokenCalls > 0)) {
    record.unresolved["legacy-unreported"] = {
      nodeId: "legacy", kind: "legacy", startedAt: "", usage: {}, unknown: record.totals.unknownCalls > 0,
      legacy: { unknownCalls: record.totals.unknownCalls, unpricedCalls: record.totals.unpricedCalls, unreportedTokenCalls: record.totals.unreportedTokenCalls },
    };
  }
  return record;
}
export function normalizeUsage(usage: TokenUsage): TokenUsage {
  const out: TokenUsage = {};
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUSD"] as const) {
    const n = usage[key];
    if (n === undefined) continue;
    if (!Number.isFinite(n) || n < 0) throw error("USAGE_INVALID", `Provider reported invalid ${key}: ${n}`);
    out[key] = n;
  }
  for (const key of ["cacheReadInputTokens", "cacheCreationInputTokens", "durationMs", "numTurns"] as const) {
    const n = usage[key];
    if (n === undefined) continue;
    if (!Number.isFinite(n) || n < 0) throw error("USAGE_INVALID", `Provider reported invalid ${key}: ${n}`);
    out[key] = n;
  }
  if (typeof usage.model === "string" && usage.model) out.model = usage.model;
  if (out.costUSD !== undefined && typeof usage.costSource === "string" && usage.costSource) out.costSource = usage.costSource;
  if (typeof usage.sdkVersion === "string" && usage.sdkVersion) out.sdkVersion = usage.sdkVersion;
  if (usage.billing === "subscription" || usage.billing === "api-key") out.billing = usage.billing;
  if (typeof usage.apiKeySource === "string" && usage.apiKeySource) out.apiKeySource = usage.apiKeySource;
  if (usage.rateLimit && typeof usage.rateLimit === "object") out.rateLimit = { ...usage.rateLimit };
  if (out.totalTokens === undefined && (out.inputTokens !== undefined || out.outputTokens !== undefined)) out.totalTokens = (out.inputTokens ?? 0) + (out.outputTokens ?? 0);
  if (out.totalTokens !== undefined && !Number.isFinite(out.totalTokens)) throw error("USAGE_INVALID", "Token total overflowed");
  return out;
}

export class UsageLedger {
  private pendingUpdates: Promise<void> = Promise.resolve();
  private paid: Promise<void> = Promise.resolve();
  private readonly inheritedPending: Set<string>;
  private warned = false;
  private constructor(
    private readonly saver: object,
    private readonly threadId: string,
    private readonly record: RecordState,
    private readonly read: () => UsageRecord | undefined | Promise<UsageRecord | undefined>,
    private readonly save: (record: UsageRecord) => void | Promise<void>,
    private readonly compare: ((revision: number, record: UsageRecord) => boolean | Promise<boolean>) | undefined,
    private readonly budget?: BudgetLimits,
    private readonly pricing?: LedgerPricing,
  ) { this.inheritedPending = new Set(Object.keys(record.pending)); }

  static async open(saver: object, threadId: string, budget?: BudgetLimits, pricing?: LedgerPricing): Promise<UsageLedger> {
    const store = saver as Partial<UsageCheckpointStore>;
    let read: () => UsageRecord | undefined | Promise<UsageRecord | undefined>;
    let save: (r: UsageRecord) => void | Promise<void>;
    let compare: ((revision: number, record: UsageRecord) => boolean | Promise<boolean>) | undefined;
    if (store.readThreadUsage && store.writeThreadUsage) {
      read = () => store.readThreadUsage!(threadId);
      save = record => store.writeThreadUsage!(threadId, copy(record));
      if (store.compareThreadUsage) compare = (revision, record) => store.compareThreadUsage!(threadId, revision, copy(record));
    } else {
      let threads = local.get(saver);
      if (!threads) { threads = new Map(); local.set(saver, threads); }
      read = () => threads.get(threadId);
      save = record => { threads.set(threadId, copy(record)); };
      compare = (revision, record) => {
        if ((threads.get(threadId)?.revision ?? 0) !== revision) return false;
        threads.set(threadId, copy(record)); return true;
      };
    }
    return new UsageLedger(saver, threadId, recordState(await read()), read, save, compare, budget, pricing);
  }

  snapshot(): RunUsage { return { ...this.record.totals, pendingCalls: Object.keys(this.record.pending).length }; }
  inspect(): UsageRecord { return copy(this.record); }
  private mutate(change: () => void): Promise<void> {
    const result = this.pendingUpdates.then(() => serialized(this.saver, this.threadId, async () => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const before = recordState(await this.read());
        Object.assign(this.record, copy(before));
        try {
          change();
          this.record.revision = before.revision + 1;
          if (this.compare) { if (!await this.compare(before.revision, this.record)) continue; }
          else await this.save(this.record);
          return;
        } catch (cause) {
          Object.assign(this.record, before);
          if ((cause as { code?: string }).code?.startsWith("USAGE_RECEIPT") || (cause as {code?:string}).code === "USAGE_RESOLUTION_CONFLICT") throw cause;
          throw Object.assign(error("USAGE_WRITE_FAILED", "Could not persist accounting. Inspect with 'flowgraph usage inspect <graph> --thread <id>' and reconcile its receipt before retrying."), { cause });
        }
      }
      throw error("USAGE_WRITE_CONFLICT", "Usage changed repeatedly; retry after the other writer finishes");
    }));
    this.pendingUpdates = result;
    return result;
  }
  private get hard(): boolean { return this.budget?.onExceed === "fail" || this.budget?.onExceed === "interrupt"; }
  enforce(ctx: NodeRunContext, before = false, estimateUSD?: number): void {
    const usage = this.snapshot();
    if (estimateUSD !== undefined && (!Number.isFinite(estimateUSD) || estimateUSD < 0)) throw error("USAGE_ESTIMATE_INVALID", "Invalid provider estimate");
    const inherited = Object.keys(this.record.pending).some(id => this.inheritedPending.has(id));
    const uncertain = inherited || usage.unknownCalls > 0 || this.budget?.maxTokens !== undefined && usage.unreportedTokenCalls > 0;
    if (uncertain && this.hard) {
      throw error("USAGE_UNRESOLVED", `Thread ${this.threadId} has uncertain usage. Inspect 'flowgraph usage inspect <graph> --thread ${this.threadId}', stop/reconcile the old owner, then use 'flowgraph usage resolve <graph> --thread ${this.threadId} --receipt <id> --not-billed|--tokens <n> --cost-usd <n> --owner-stopped'.`);
    }
    if (before && inherited && !this.compare) throw error("USAGE_UNRESOLVED", "This custom saver cannot atomically merge late receipts; reconcile the pending receipt or implement compareThreadUsage");
    if (before && (inherited || usage.unknownCalls > 0) && !this.warned) {
      this.warned = true;
      ctx.logger.warn("Continuing without a hard cap while earlier usage is uncertain; pending/unknown counts remain visible and late receipts are merged atomically.");
    }
    if (!this.budget) return;
    const { maxTokens, maxUSD } = this.budget;
    const tokensOver = maxTokens !== undefined && (before ? usage.totalTokens >= maxTokens : usage.totalTokens > maxTokens);
    const reservedUSD = before ? Object.values(this.record.pending).reduce((sum, receipt) => addUSD(sum, receipt.estimateUSD ?? 0), 0) : 0;
    const dollarsOver = maxUSD !== undefined && (before ? usage.costUSD >= maxUSD || (estimateUSD === undefined ? addUSD(usage.costUSD, reservedUSD) >= maxUSD : addUSD(addUSD(usage.costUSD, reservedUSD), estimateUSD) > maxUSD) : usage.costUSD > maxUSD);
    if (!tokensOver && !dollarsOver) return;
    const onExceed = this.budget.onExceed ?? "warn";
    // A completed response belongs in the node's output. Interrupt only the
    // next paid admission, so a budget gate cannot discard already-paid work.
    if (onExceed === "interrupt" && !before) return;
    const dollars = usage.unpricedCalls > 0 ? `unknown (known subtotal=${usage.costUSD})` : String(usage.costUSD);
    const detail = `tokens=${usage.totalTokens}/${maxTokens ?? "∞"}, usd=${dollars}/${maxUSD ?? "∞"}${estimateUSD === undefined ? "" : `, nextEstimateUSD=${estimateUSD}`}`;
    ctx.emit("custom.budget.exceeded", { detail, onExceed, usage });
    if (onExceed === "fail") throw error("BUDGET_EXCEEDED", `Budget exceeded (${detail})`);
    if (onExceed === "interrupt") {
      const answer = ctx.interrupt({ reason: `Budget exceeded (${detail}). Approve one additional paid call? Each approval admits one call; later calls may request approval again.`, kind: "approval", data: { usage, budgetGate: true } });
      if (answer !== true && !(answer && typeof answer === "object" && (answer as { approved?: unknown }).approved === true)) throw error("BUDGET_DENIED", "Budget continuation was denied; no further paid call was admitted");
    } else ctx.logger.warn(`Budget exceeded (${detail}); continuing (onExceed: warn).`);
  }

  async call<T>(ctx: NodeRunContext, invoke: () => Promise<T>, options: MeteredCallOptions<T>): Promise<T> {
    // Only known USD estimates can reserve headroom. Token/unknown-cost caps
    // keep the admission lock through completion because no safe reservation exists.
    const parallel = this.hard && this.budget?.maxTokens === undefined && this.budget?.maxUSD !== undefined && options.estimateUSD !== undefined;
    const previous = this.paid;
    let unlock: (() => void) | undefined;
    if (this.hard) this.paid = new Promise<void>(resolve => { unlock = resolve; });
    if (this.hard) await previous;
    try {
      Object.assign(this.record, recordState(await this.read()));
      this.enforce(ctx, true, options.estimateUSD);
      const checkAdmission = () => {
        ctx.signal?.throwIfAborted();
        (ctx as NodeRunContext & { _lgConfig?: { signal?: AbortSignal } })._lgConfig?.signal?.throwIfAborted();
      };
      checkAdmission();
      const id = randomUUID(), kind = options.kind ?? "model";
      await this.mutate(() => { this.record.pending[id] = { nodeId: ctx.nodeId, kind, ...(options.reference ? {reference:options.reference} : {}), startedAt: new Date().toISOString(), ...(parallel ? { estimateUSD: options.estimateUSD! } : {}) }; });
      try { checkAdmission(); } catch (err) { await this.mutate(() => { delete this.record.pending[id]; }); throw err; }
      if (parallel) { unlock?.(); unlock = undefined; }
      let result: T;
      try { result = await invoke(); }
      catch (err) { await this.complete(ctx, id, kind, this.price(options.errorUsage?.(err), options.priced), options.errorOutcomeUnknown?.(err), options.priced); throw err; }
      await this.complete(ctx, id, kind, this.price(options.usage(result), options.priced), undefined, options.priced);
      return result;
    } finally { unlock?.(); }
  }

  /**
   * Fill in `costUSD` from `runtime.budget.prices` when the provider reported
   * tokens but no price. A reported price always wins. A call that reports
   * only `totalTokens` is charged at the higher of the two rates.
   */
  private price(usage: TokenUsage | undefined, call: PricedCall | undefined): TokenUsage | undefined {
    const prices = this.budget?.prices;
    if (!usage || usage.costUSD !== undefined || !prices || !call) return usage;
    const model = effectiveModel(call, call.provider ? this.pricing?.providerModels?.[call.provider] : undefined);
    const rate = (model !== undefined ? prices[model] : undefined) ?? (call.provider !== undefined ? prices[call.provider] : undefined);
    if (!rate) return usage;
    if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
      // Only a total: charge it all at the higher rate, so the cap errs towards stopping early.
      if (usage.totalTokens === undefined) return usage;
      return { ...usage, costUSD: usage.totalTokens * Math.max(rate.inputPerMTok, rate.outputPerMTok) / 1e6 };
    }
    return { ...usage, costUSD: addUSD(usage.inputTokens * rate.inputPerMTok / 1e6, usage.outputTokens * rate.outputPerMTok / 1e6) };
  }

  /** Drain receipt writes/settlements without waiting on an in-flight vendor request. */
  async flush(): Promise<void> {
    for (;;) { const pending = this.pendingUpdates; await pending; await Promise.resolve(); if (pending === this.pendingUpdates) return; }
  }

  private applyUsage(kind: string, usage: TokenUsage, sign: 1 | -1, unknown = !Object.keys(usage).length): void {
    const totals = this.record.totals;
    if (unknown) totals.unknownCalls += sign;
    if (usage.costUSD === undefined) totals.unpricedCalls += sign;
    if (kind !== "media" && usage.totalTokens === undefined) totals.unreportedTokenCalls += sign;
    for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUSD"] as const) {
      totals[key] = key === "costUSD" ? addUSD(totals[key], sign * (usage[key] ?? 0)) : totals[key] + sign * (usage[key] ?? 0);
    }
    for (const key of ["cacheReadInputTokens", "cacheCreationInputTokens"] as const)
      if (usage[key] !== undefined) totals[key] = (totals[key] ?? 0) + sign * usage[key]!;
    if (usage.billing === "subscription") totals.subscriptionCalls = (totals.subscriptionCalls ?? 0) + sign;
  }
  private async complete(ctx: NodeRunContext, id: string, kind: string, reported?: TokenUsage, outcomeUnknown?: boolean, priced?: PricedCall): Promise<void> {
    const usage = reported ? normalizeUsage(reported) : {};
    // Prefer the model the provider says served the call; else what was requested.
    if (usage.model === undefined && priced) {
      const model = effectiveModel(priced, priced.provider ? this.pricing?.providerModels?.[priced.provider] : undefined);
      if (model) usage.model = model;
    }
    const unknown = outcomeUnknown === true || !Object.keys(usage).length;
    let reconciled = false;
    await this.mutate(() => {
      if (this.record.resolved[id]) { reconciled = true; return; }
      const receipt = this.record.pending[id];
      if (!receipt) throw error("USAGE_RECEIPT_MISSING", `Receipt ${id} disappeared; inspect/reconcile its provider outcome`);
      delete this.record.pending[id]; this.record.totals.calls++;
      this.applyUsage(kind, usage, 1, unknown);
      this.record.completed[id] = { ...receipt, completedAt: new Date().toISOString(), usage, ...(unknown ? { unknown } : {}) };
      if (unknown || kind !== "media" && usage.totalTokens === undefined) this.record.unresolved[id] = { ...receipt, usage, unknown };
    });
    if (reconciled) return;
    if (usage.costUSD === undefined && this.budget?.maxUSD !== undefined) ctx.logger.warn("A paid call has no USD price; maxUSD limits known costs only. Add the model to runtime.budget.prices, or use maxTokens.");
    if (kind !== "media") ctx.emit("agent.usage", { ...usage, callId: id, purpose: kind, ...(unknown ? { outcome: "unknown" } : {}), ...(usage.costUSD === undefined ? { unpriced: true } : {}) });
  }

  /** Explicit reconciliation after the caller has stopped/reconciled the owner. */
  async resolve(receiptId: string, reported: TokenUsage): Promise<void> {
    const supplied = normalizeUsage(reported);
    if (!Object.keys(supplied).length) throw error("USAGE_INVALID", "Report usage or explicitly report known zero usage");
    await this.mutate(() => {
      const resolved = this.record.resolved[receiptId];
      if (resolved) {
        if (Object.entries(supplied).every(([key, value]) => resolved.usage[key as keyof TokenUsage] === value)) return;
        throw error("USAGE_RESOLUTION_CONFLICT", `Receipt ${receiptId} was already reconciled with different usage`);
      }
      const pending = this.record.pending[receiptId], unresolved = this.record.unresolved[receiptId];
      if (!pending && !unresolved) throw error("USAGE_RECEIPT_NOT_FOUND", `No unresolved receipt ${receiptId}`);
      const receipt = pending ?? unresolved!;
      if (unresolved?.legacy) {
        // This group is an adjustment to previously unreported usage, not a
        // replacement for the known totals already in an older ledger.
        const usage = normalizeUsage({ ...unresolved.usage, ...supplied });
        for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUSD"] as const) {
          const delta = (usage[key] ?? 0) - (unresolved.usage[key] ?? 0);
          this.record.totals[key] = key === "costUSD" ? addUSD(this.record.totals[key], delta) : this.record.totals[key] + delta;
        }
        const remaining = { ...unresolved.legacy };
        this.record.totals.unknownCalls -= remaining.unknownCalls; remaining.unknownCalls = 0;
        if (usage.costUSD !== undefined) { this.record.totals.unpricedCalls -= remaining.unpricedCalls; remaining.unpricedCalls = 0; }
        if (usage.totalTokens !== undefined) { this.record.totals.unreportedTokenCalls -= remaining.unreportedTokenCalls; remaining.unreportedTokenCalls = 0; }
        delete this.record.unresolved[receiptId];
        if (remaining.unpricedCalls || remaining.unreportedTokenCalls) this.record.unresolved[receiptId] = { ...unresolved, usage, unknown: false, legacy: remaining };
        else this.record.resolved[receiptId] = { usage, at: new Date().toISOString() };
        return;
      }
      const old = unresolved?.usage ?? {};
      const usage = normalizeUsage({ ...old, ...supplied });
      if (unresolved) this.applyUsage(receipt.kind, old, -1, unresolved.unknown); else this.record.totals.calls++;
      delete this.record.pending[receiptId]; delete this.record.unresolved[receiptId];
      this.applyUsage(receipt.kind, usage, 1);
      const done = this.record.completed[receiptId];
      if (done) this.record.completed[receiptId] = { ...done, usage: { ...done.usage, ...usage }, unknown: false };
      if (receipt.kind !== "media" && usage.totalTokens === undefined) this.record.unresolved[receiptId] = { ...receipt, usage, unknown: false };
      else this.record.resolved[receiptId] = { usage, at: new Date().toISOString() };
    });
  }
}
export async function inspectThreadUsage(saver: object, threadId: string): Promise<UsageRecord> { return (await UsageLedger.open(saver, threadId)).inspect(); }
export async function resolveThreadUsage(saver: object, threadId: string, receiptId: string, usage: TokenUsage): Promise<UsageRecord> {
  const claim = await acquireThreadRun(saver, threadId);
  try { const ledger = await UsageLedger.open(saver, threadId); await ledger.resolve(receiptId, usage); return ledger.inspect(); }
  finally { await claim.release(); }
}
function addUSD(a: number, b: number): number {
  const total = Number((a + b).toPrecision(15));
  if (!Number.isFinite(total) || total < -1e-12) throw error("USAGE_INVALID", "Invalid USD total");
  return Math.max(0, total);
}
