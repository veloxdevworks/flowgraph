export { tokenize, LexError } from "./lexer.js";
export type { Token, TokenKind } from "./lexer.js";

export { literalCallbackExpr, parseExpr, ParseError } from "./parser.js";
export type { Expr, BinaryOp } from "./ast.js";

export { evalExpr, EvalError, HIDDEN_STATE_PREFIX } from "./evaluator.js";
export type { EvalScope } from "./evaluator.js";

export { scanTemplate, soleTemplateExpr } from "./scan.js";
export { staticExprType, templateStaticType } from "./static-type.js";
export type { StaticType } from "./static-type.js";
export type { TemplateScan, TemplateSpan } from "./scan.js";

export { renderTemplate, renderDeep, stringifyRendered, evalGuard, guardExpression, collectRefs } from "./template.js";

export { stdlib } from "./stdlib.js";
export type { Stdlib, StdlibFn } from "./stdlib.js";
