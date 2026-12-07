import { ContractSchemaError, contractErrors } from "@flowgraph/spec";

/**
 * Why agent output does not match `with.schema`, or `undefined` when it does
 * (or there is no schema). Uses the shared contract validator (JSON Schema
 * draft-07 via Ajv): no coercion, default insertion, or dropping fields.
 *
 * An invalid schema throws `AGENT_SCHEMA_INVALID` instead: no model reply can
 * fix it, so callers must not retry or repair.
 */
export function agentOutputProblem(
  output: unknown,
  schema: Record<string, unknown> | undefined,
  label = "agent output",
): string | undefined {
  if (!schema) return undefined;
  try {
    return contractErrors(output, schema);
  } catch (cause) {
    if (!(cause instanceof ContractSchemaError)) throw cause;
    throw Object.assign(
      new Error(`${label}: invalid output schema: ${cause.message}`, { cause }),
      { code: "AGENT_SCHEMA_INVALID", retryable: false },
    );
  }
}

/**
 * Validate agent output against `with.schema`. Throws `AGENT_OUTPUT_INVALID`
 * on a mismatch and `AGENT_SCHEMA_INVALID` on a bad schema.
 */
export function validateAgentOutput(
  output: unknown,
  schema: Record<string, unknown> | undefined,
  label: string,
): void {
  const errors = agentOutputProblem(output, schema, label);
  if (errors) {
    throw Object.assign(new Error(`${label}: output does not match schema: ${errors}`), {
      code: "AGENT_OUTPUT_INVALID",
      retryable: false,
    });
  }
}
