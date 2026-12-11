/**
 * Placeholder values that satisfy a JSON Schema (draft-07), for the mock and
 * dry-run providers. Every level of the schema is filled: nested objects get
 * their properties (required ones always), arrays get `minItems` items (at
 * least one when `items` is described), and `enum`, `const`, `default`,
 * `format`, length and range limits are honored. Local `$ref`s
 * (`#/definitions/...`, `#/$defs/...`) are followed. `pattern` is not: a
 * string with a pattern gets the plain placeholder.
 */

type Schema = Record<string, unknown>;

export interface SchemaStubOptions {
  /** Text for string fields (truncated to 120 characters). Default: "stub". */
  text?: string;
  /**
   * Value for an array with no `items` schema and for an object with no
   * `properties` (the mock provider passes its tool results).
   */
  toolResults?: Record<string, unknown>;
  /**
   * Give every string its own value from its path, `stub:<path>` (such as
   * `stub:items[1].id`), instead of repeating `text`. Dry runs use this so ids
   * and the references to them do not collide (a planner would otherwise see
   * every item depend on itself). `format` strings keep their fixed stubs.
   */
  distinctStrings?: boolean;
}

const MAX_DEPTH = 12;

export function stubFromSchema(schema: unknown, opts: SchemaStubOptions = {}): unknown {
  const root = isSchema(schema) ? schema : {};
  return stub(root, root, { text: (opts.text ?? "stub").slice(0, 120), toolResults: opts.toolResults ?? {}, distinct: opts.distinctStrings === true }, 0, 0, "");
}

interface StubCtx {
  text: string;
  toolResults: Record<string, unknown>;
  distinct: boolean;
}

function childPath(path: string, key: string | number): string {
  return typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;
}

function isSchema(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(root: Schema, ref: string): Schema | undefined {
  if (!ref.startsWith("#")) return undefined;
  const parts = ref.slice(1).split("/").filter(Boolean).map((p) => decodeURIComponent(p.replace(/~1/g, "/").replace(/~0/g, "~")));
  let at: unknown = root;
  for (const part of parts) {
    if (!isSchema(at) && !Array.isArray(at)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return isSchema(at) ? at : undefined;
}

/** `allOf` branches merged into one schema (properties and required are combined). */
function mergeAllOf(schema: Schema, root: Schema): Schema {
  const branches = Array.isArray(schema["allOf"]) ? (schema["allOf"] as unknown[]).filter(isSchema) : [];
  if (branches.length === 0) return schema;
  const { allOf: _drop, ...rest } = schema;
  void _drop;
  let merged: Schema = { ...rest };
  for (const raw of branches) {
    const branch = typeof raw["$ref"] === "string" ? (resolveRef(root, raw["$ref"]) ?? raw) : raw;
    const b = mergeAllOf(branch, root);
    merged = {
      ...b,
      ...merged,
      properties: { ...(isSchema(b["properties"]) ? b["properties"] : {}), ...(isSchema(merged["properties"]) ? merged["properties"] : {}) },
      required: [...new Set([
        ...(Array.isArray(b["required"]) ? b["required"] as string[] : []),
        ...(Array.isArray(merged["required"]) ? merged["required"] as string[] : []),
      ])],
    };
  }
  return merged;
}

function primaryType(schema: Schema): string | undefined {
  const t = schema["type"];
  if (typeof t === "string") return t;
  if (Array.isArray(t)) {
    const types = t.filter((x): x is string => typeof x === "string");
    return types.find((x) => x !== "null") ?? types[0];
  }
  if (isSchema(schema["properties"]) || Array.isArray(schema["required"])) return "object";
  if (schema["items"] !== undefined) return "array";
  return undefined;
}

function stub(raw: Schema, root: Schema, ctx: StubCtx, depth: number, index: number, path: string): unknown {
  if (depth > MAX_DEPTH) return null;
  let schema = raw;
  if (typeof schema["$ref"] === "string") {
    const target = resolveRef(root, schema["$ref"]);
    if (target) schema = { ...target, ...Object.fromEntries(Object.entries(schema).filter(([k]) => k !== "$ref")) };
  }
  schema = mergeAllOf(schema, root);

  if ("const" in schema) return schema["const"];
  if (Array.isArray(schema["enum"]) && schema["enum"].length > 0) return schema["enum"][0];
  if ("default" in schema && schema["default"] !== undefined) return schema["default"];

  for (const key of ["oneOf", "anyOf"] as const) {
    const branches = Array.isArray(schema[key]) ? (schema[key] as unknown[]).filter(isSchema) : [];
    if (branches.length > 0 && primaryType(schema) === undefined) {
      // Prefer a branch that is not just `null`.
      const pick = branches.find((b) => b["type"] !== "null") ?? branches[0]!;
      const { [key]: _drop, ...rest } = schema;
      void _drop;
      return stub({ ...rest, ...pick }, root, ctx, depth + 1, index, path);
    }
  }

  switch (primaryType(schema)) {
    case "null":
      return null;
    case "boolean":
      return false;
    case "integer":
    case "number":
      return stubNumber(schema, primaryType(schema) === "integer");
    case "string":
      return stubString(schema, ctx, index, path);
    case "array":
      return stubArray(schema, root, ctx, depth, path);
    case "object":
      return stubObject(schema, root, ctx, depth, path);
    default:
      return stubString(schema, ctx, index, path);
  }
}

function stubNumber(schema: Schema, integer: boolean): number {
  const num = (k: string) => (typeof schema[k] === "number" ? (schema[k] as number) : undefined);
  const exMin = num("exclusiveMinimum");
  const exMax = num("exclusiveMaximum");
  let lo = num("minimum") ?? (exMin !== undefined ? exMin + (integer ? 1 : 0.5) : undefined);
  const hi = num("maximum") ?? (exMax !== undefined ? exMax - (integer ? 1 : 0.5) : undefined);
  let value = lo ?? (hi !== undefined && hi < 0 ? hi : 0);
  const step = num("multipleOf");
  if (step && step > 0) {
    value = Math.ceil(value / step) * step;
    lo = value;
  }
  if (integer) value = Math.ceil(value);
  return value;
}

const FORMAT_STUBS: Record<string, string> = {
  "date-time": "2000-01-01T00:00:00Z",
  date: "2000-01-01",
  time: "00:00:00Z",
  email: "stub@example.com",
  "idn-email": "stub@example.com",
  uri: "https://example.com/",
  "uri-reference": "https://example.com/",
  iri: "https://example.com/",
  url: "https://example.com/",
  uuid: "00000000-0000-4000-8000-000000000000",
  hostname: "example.com",
  ipv4: "127.0.0.1",
  ipv6: "::1",
  duration: "PT1M",
};

function stubString(schema: Schema, ctx: Pick<StubCtx, "text" | "distinct">, index: number, path: string): string {
  const format = typeof schema["format"] === "string" ? FORMAT_STUBS[schema["format"]] : undefined;
  if (format) return format;
  const text = ctx.text;
  let value = ctx.distinct ? (path ? `stub:${path}` : "stub") : index > 0 ? `${text} ${index + 1}` : text;
  const min = typeof schema["minLength"] === "number" ? schema["minLength"] : 0;
  const max = typeof schema["maxLength"] === "number" ? schema["maxLength"] : undefined;
  if (value.length < min) value = value.padEnd(min, "x");
  if (max !== undefined && value.length > max) value = value.slice(0, max);
  return value;
}

function stubArray(schema: Schema, root: Schema, ctx: StubCtx, depth: number, path: string): unknown[] {
  const items = schema["items"];
  const min = typeof schema["minItems"] === "number" ? schema["minItems"] : 0;
  const max = typeof schema["maxItems"] === "number" ? schema["maxItems"] : undefined;
  if (Array.isArray(items)) {
    // Tuple form: one value per position.
    return items.filter(isSchema).map((s, i) => stub(s, root, ctx, depth + 1, i, childPath(path, i)));
  }
  if (!isSchema(items) || Object.keys(items).length === 0) {
    const fromTools = Object.values(ctx.toolResults);
    if (fromTools.length >= min) return max !== undefined ? fromTools.slice(0, max) : fromTools;
    return [...fromTools, ...Array.from({ length: min - fromTools.length }, (_, i) =>
      ctx.distinct ? `stub:${childPath(path, fromTools.length + i)}` : `${ctx.text} ${fromTools.length + i + 1}`)];
  }
  // A list of plain strings in a dry run is usually references (ids, `after`,
  // `dependsOn`); invented entries would point at nothing. Emit only what the
  // schema requires.
  const plainStrings = ctx.distinct && items["type"] === "string" && items["enum"] === undefined && items["const"] === undefined;
  let count = plainStrings ? min : Math.max(min, 1);
  if (max !== undefined) count = Math.min(count, max);
  return Array.from({ length: count }, (_, i) => stub(items, root, ctx, depth + 1, i, childPath(path, i)));
}

function stubObject(schema: Schema, root: Schema, ctx: StubCtx, depth: number, path: string): Record<string, unknown> {
  const props = isSchema(schema["properties"]) ? (schema["properties"] as Record<string, unknown>) : undefined;
  const required = Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).filter((k): k is string => typeof k === "string") : [];
  if (!props && required.length === 0) {
    return depth === 0 ? {} : { ...ctx.toolResults };
  }
  const out: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(props ?? {})) {
    out[key] = stub(isSchema(def) ? def : {}, root, ctx, depth + 1, 0, childPath(path, key));
  }
  for (const key of required) {
    if (!(key in out)) out[key] = stubString({}, ctx, 0, childPath(path, key));
  }
  return out;
}
