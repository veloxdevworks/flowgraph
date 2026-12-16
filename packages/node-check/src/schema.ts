import { z } from "zod";
import { BaseWithSchema, DurationSchema } from "@flowgraph/spec";

export const CheckFormatSchema = z.enum(["sarif", "junit", "json-lines", "exit-code"]);
export const CheckSeveritySchema = z.enum(["error", "warning", "note"]);
export const CheckFailOnSchema = z.enum(["new", "any", "none"]);

const CheckRunSchema = z
  .object({
    command: z
      .string()
      .min(1)
      .describe("Program to run, without a shell. Never a template: pass run data in args"),
    args: z.array(z.string()).optional().describe("Arguments; templates are rendered per argument"),
    cwd: z
      .string()
      .optional()
      .describe("Working directory: inside the run workspace, or a worktree this thread created (default: the workspace)"),
    timeout: DurationSchema.optional().describe("Limit for each process the node starts (default 10m)"),
    env: z.record(z.string()).optional().describe("Environment values; templates and {{ secret.X }} are rendered"),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.command.includes("{{")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["command"],
        message: "command cannot contain {{ }} templates; pass run data in args",
      });
    }
    if (/\s/.test(v.command)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["command"],
        message: "command runs without a shell, so it names one program: put its arguments in args",
      });
    }
  });

const CheckReportSchema = z
  .object({
    from: z.enum(["stdout", "file"]).optional().describe("Where the tool writes its report (default stdout)"),
    path: z.string().optional().describe("With from: file, the report file, resolved inside the working directory"),
    format: CheckFormatSchema.describe("How the report is read"),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.from === "file" && !v.path) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["path"], message: "report.from: file needs report.path" });
    }
    if (v.from !== "file" && v.path) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["path"], message: "report.path needs report.from: file" });
    }
  });

const CheckBaselineSchema = z
  .object({
    ref: z.string().min(1).describe("Git revision to compare against. The same command runs in a temporary detached worktree at it"),
    install: z
      .array(z.string())
      .min(1)
      .optional()
      .describe("Argv run once in the base worktree before the tool, such as [pnpm, install, --frozen-lockfile]"),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.install?.[0]?.includes("{{")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["install", 0],
        message: "the install command cannot contain {{ }} templates; pass run data in the arguments after it",
      });
    }
  });

const CheckGateSchema = z
  .object({
    failOn: CheckFailOnSchema.optional().describe("new (only findings absent from the baseline), any, or none. Default new with a baseline, else any"),
    minSeverity: CheckSeveritySchema.default("warning").describe("Findings below this severity are ignored everywhere in the result"),
  })
  .strict();

export const CheckWithSchema = BaseWithSchema.extend({
  tool: z.string().min(1).describe("Label for reports and messages"),
  run: CheckRunSchema,
  report: CheckReportSchema.optional(),
  baseline: CheckBaselineSchema.optional(),
  gate: CheckGateSchema.optional(),
  strict: z.boolean().optional().describe("Throw instead of returning when the status is failed or error"),
})
  .strict()
  .superRefine((v, ctx) => {
    if (v.gate?.failOn === "new" && !v.baseline) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gate", "failOn"],
        message: "gate.failOn: new needs a baseline to compare against",
      });
    }
  });

export type CheckWith = z.infer<typeof CheckWithSchema>;
