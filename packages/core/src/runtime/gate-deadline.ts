/**
 * Deadlines and reminders on human gates (`hitl`, `workshop`).
 *
 * A gate with `with.timeout` stores `deadlineAt` on its interrupt, and one with
 * `with.remind` stores `remindAt`, the same way `wait` stores its deadline. The
 * values live in the checkpoint, so they survive a restart. The engine keeps no
 * clock for them: the host calls `sweepGates()` (or `getState()` / `resume()`),
 * which reports due reminders and resumes only the overdue gate with a timeout
 * result. The gate then writes `{ timedOut: true }` and follows `routes.timeout`
 * when the author set one.
 */

import { parseDuration } from "./duration.js";

/** Route key a gate follows when its deadline passes. */
export const GATE_TIMEOUT_ROUTE = "timeout";

/** The deadline fields a gate puts on its interrupt `data`. */
export interface GateDeadlineData {
  timeout?: string;
  deadlineAt?: string;
  remindAt?: string[];
}

/** Interrupt data for a gate's `timeout` / `remind`, measured from `now`. */
export function gateDeadlineData(
  config: { timeout?: string | undefined; remind?: readonly string[] | undefined },
  now: number = Date.now(),
): GateDeadlineData {
  const out: GateDeadlineData = {};
  if (config.timeout) {
    out.timeout = config.timeout;
    out.deadlineAt = new Date(now + parseDuration(config.timeout)).toISOString();
  }
  if (config.remind?.length) {
    const deadline = out.deadlineAt ? Date.parse(out.deadlineAt) : Infinity;
    out.remindAt = [...new Set(config.remind.map((d) => now + parseDuration(d)))]
      .filter((t) => t < deadline)
      .sort((a, b) => a - b)
      .map((t) => new Date(t).toISOString());
    if (out.remindAt.length === 0) delete out.remindAt;
  }
  return out;
}

/**
 * True when a resume value is exactly the engine's timeout answer (`"timedOut"` or
 * `{ timedOut: true }` with no other keys) for a gate that has a deadline. A gate without `timeout` treats it as an
 * ordinary answer.
 */
export function isGateTimeout(resume: unknown, hasDeadline: boolean): boolean {
  if (!hasDeadline) return false;
  if (resume === "timedOut") return true;
  // Only the exact timeout answer counts. An answer that also carries other keys
  // (a form, review or workshop resume) is a real answer and gets validated.
  if (resume === null || typeof resume !== "object" || Array.isArray(resume)) return false;
  const keys = Object.keys(resume);
  return keys.length === 1 && keys[0] === "timedOut" && (resume as { timedOut?: unknown }).timedOut === true;
}

/**
 * The node a gate goes to when it times out, from `with.routes.timeout`, when the
 * gate's other answers follow its ordinary edges. A `hitl` that also routes on its
 * answers handles `timeout` like any other outcome, so this returns undefined.
 */
export function timeoutOnlyRouteTarget(node: { type?: unknown; with?: unknown }): string | undefined {
  if (node.type !== "hitl" && node.type !== "workshop") return undefined;
  const w = node.with;
  if (!w || typeof w !== "object" || Array.isArray(w)) return undefined;
  const routes = (w as Record<string, unknown>)["routes"];
  if (!routes || typeof routes !== "object" || Array.isArray(routes)) return undefined;
  const keys = Object.keys(routes);
  if (node.type === "hitl" && keys.some((k) => k !== GATE_TIMEOUT_ROUTE)) return undefined;
  const raw = (routes as Record<string, unknown>)[GATE_TIMEOUT_ROUTE];
  const to =
    typeof raw === "string" ? raw : raw && typeof raw === "object" ? (raw as { to?: unknown }).to : undefined;
  return typeof to === "string" && to.trim() ? to : undefined;
}
