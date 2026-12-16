import { describe, expect, it } from "vitest";
import { evalExpr } from "./evaluator.js";
import { parseExpr } from "./parser.js";
import { renderTemplate } from "./template.js";

const ev = (src: string, state: Record<string, unknown> = {}) => evalExpr(parseExpr(src), { state });

describe("slice", () => {
  const state = { xs: [1, 2, 3, 4], names: ["a", "b"], empty: [] as unknown[] };

  it("returns an array for an array", () => {
    expect(ev("slice(state.xs, 1)", state)).toEqual([2, 3, 4]);
    expect(ev("slice(state.xs, 1, 3)", state)).toEqual([2, 3]);
    expect(ev("slice(state.xs, -2)", state)).toEqual([3, 4]);
    expect(ev("slice(state.xs, 0, -1)", state)).toEqual([1, 2, 3]);
    expect(ev("slice(state.xs, 9)", state)).toEqual([]);
    expect(ev("slice(state.empty, 1)", state)).toEqual([]);
  });

  it("does not stringify: the old behaviour gave \"1,\" for slice([a,b], 1)", () => {
    expect(ev("slice(state.names, 1)", state)).toEqual(["b"]);
    expect(Array.isArray(ev("slice(state.names, 0, 1)", state))).toBe(true);
    expect(ev("len(slice(state.xs, 1))", state)).toBe(3);
    expect(ev("first(slice(state.xs, 2))", state)).toBe(3);
  });

  it("does not change the array it was given", () => {
    const xs = [1, 2, 3];
    ev("slice(state.xs, 1)", { xs });
    expect(xs).toEqual([1, 2, 3]);
  });

  it("keeps string behaviour unchanged", () => {
    expect(ev("slice('hello', 1, 3)")).toBe("el");
    expect(ev("slice('hello', -2)")).toBe("lo");
    expect(ev("slice('hello', 0)")).toBe("hello");
    expect(ev("slice(12345, 1, 3)")).toBe("23");
    expect(ev("slice(null, 1)")).toBe("");
    expect(ev("slice(state.missing, 0, 2)", state)).toBe("");
  });

  it("works in templates", () => {
    expect(renderTemplate("{{ join(slice(state.xs, 1, 3), '-') }}", { state })).toBe("2-3");
    expect(renderTemplate("{{ slice(state.s, 0, 3) }}", { state: { s: "abcdef" } })).toBe("abc");
  });
});
