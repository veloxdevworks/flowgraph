/**
 * Static result types of expressions. Only a type that is certain is reported: anything that
 * depends on a value (`state.x`, `a ?? b` with an unknown side, a call the table does not list)
 * is `undefined`, so a check built on this never rejects a graph that could be valid.
 */

import type { Expr } from "./ast.js";
import { parseExpr } from "./parser.js";
import { soleTemplateExpr } from "./scan.js";

export type StaticType = "string" | "number" | "boolean";

/** Stdlib functions whose result type does not depend on their arguments. */
const CALL_TYPES: Readonly<Record<string, StaticType>> = {
  len: "number", abs: "number", min: "number", max: "number", round: "number", floor: "number",
  ceil: "number", sum: "number", avg: "number", number: "number", parseInt: "number", parseFloat: "number",
  lower: "string", upper: "string", trim: "string", replace: "string", join: "string", format: "string",
  string: "string", now: "string", toIso: "string",
  contains: "boolean", startsWith: "boolean", endsWith: "boolean", includes: "boolean", has: "boolean", boolean: "boolean",
};

/** The type `expr` always evaluates to, or `undefined` when it is not known for sure. */
export function staticExprType(expr: Expr): StaticType | undefined {
  switch (expr.kind) {
    case "Number": return "number";
    case "String": return "string";
    case "Bool": return "boolean";
    case "Unary": return expr.op === "!" ? "boolean" : "number";
    case "Call": return CALL_TYPES[expr.callee];
    case "Pipe": return CALL_TYPES[expr.fn];
    case "Binary": {
      switch (expr.op) {
        case "==": case "!=": case "<": case "<=": case ">": case ">=": return "boolean";
        case "-": case "*": case "/": case "%": return "number";
        case "+": {
          const l = staticExprType(expr.left);
          const r = staticExprType(expr.right);
          // A string on either side makes a string; two numbers add. Anything else depends on the values.
          if (l === "string" || r === "string") return "string";
          return l === "number" && r === "number" ? "number" : undefined;
        }
        default: {
          // && and || return one of their operands.
          const l = staticExprType(expr.left);
          return l !== undefined && l === staticExprType(expr.right) ? l : undefined;
        }
      }
    }
    case "Nullish": {
      const l = staticExprType(expr.left);
      return l !== undefined && l === staticExprType(expr.right) ? l : undefined;
    }
    case "Ternary": {
      const a = staticExprType(expr.consequent);
      return a !== undefined && a === staticExprType(expr.alternate) ? a : undefined;
    }
    default: return undefined;
  }
}

/**
 * The type a template string renders to. A lone `{{ expr }}` renders the expression's own value;
 * any other text (plain, or mixed with spans) renders a string. `expr` is the lone expression's source.
 */
export function templateStaticType(text: string): { type: StaticType | undefined; expr?: string } {
  const sole = soleTemplateExpr(text);
  if (sole !== undefined) {
    try {
      return { type: staticExprType(parseExpr(sole.trim())), expr: sole.trim() };
    } catch {
      return { type: undefined, expr: sole.trim() };
    }
  }
  // An unclosed `{{` is rendered as text, so it is still a string.
  return { type: "string" };
}
