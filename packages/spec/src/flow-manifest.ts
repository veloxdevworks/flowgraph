import { z } from "zod";

/**
 * `flow.yaml` — a versioned flow.
 *
 * A flow is a folder: this manifest, one or more draft graph files you edit, and
 * `versions/v<N>/` folders holding frozen copies. `current` names the version that
 * triggers, the CLI and callers get by default. See docs/19-flow-versions.md.
 */

const kebab = z.string().regex(/^[a-z][a-z0-9-]*$/, "must be kebab-case");

export const FlowDraftSchema = z
  .object({
    /** Draft name, unique in the flow (kebab-case). Referenced as `<flow>@draft/<name>`. */
    name: kebab,
    /** Graph file of the draft, relative to the flow folder. */
    file: z
      .string()
      .min(1)
      .refine((f) => !f.startsWith("/") && !f.split(/[\\/]/).includes(".."), "file must stay inside the flow folder")
      .refine((f) => !/^versions[\\/]/.test(f), "a draft cannot live under versions/"),
    /** Version this draft was started from, if any. */
    from: z.number().int().positive().optional(),
    note: z.string().optional(),
    createdAt: z.string().optional(),
  })
  .strict();

export const FlowVersionEntrySchema = z
  .object({
    /** Version number; versions/v<id>/graph.yaml. Numbers only go up. */
    id: z.number().int().positive(),
    createdAt: z.string(),
    /** One-line note saved with the version. */
    note: z.string().optional(),
    /** Version the saved draft had grown out of. */
    from: z.number().int().positive().optional(),
    /** Draft it was saved from. */
    draft: z.string().optional(),
    /** Fingerprint of the saved graph with its local files inlined (`sha256:…`). */
    hash: z.string().optional(),
  })
  .strict();

export const FlowManifestSchema = z
  .object({
    apiVersion: z.literal("flowgraph/v1"),
    kind: z.literal("Flow"),
    /** Flow name (kebab-case). Every version's `metadata.name` is set to it. */
    name: kebab,
    description: z.string().optional(),
    /** The version that runs by default; absent until a version is promoted. */
    current: z.number().int().positive().optional(),
    drafts: z.array(FlowDraftSchema).default([]),
    versions: z.array(FlowVersionEntrySchema).default([]),
  })
  .strict()
  .superRefine((m, ctx) => {
    const drafts = new Set<string>();
    for (const [i, d] of m.drafts.entries()) {
      if (drafts.has(d.name)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["drafts", i, "name"], message: `duplicate draft "${d.name}"` });
      }
      drafts.add(d.name);
    }
    const ids = new Set<number>();
    for (const [i, v] of m.versions.entries()) {
      if (ids.has(v.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["versions", i, "id"], message: `duplicate version ${v.id}` });
      }
      ids.add(v.id);
    }
    if (m.current !== undefined && !ids.has(m.current)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["current"], message: `current version ${m.current} does not exist` });
    }
  });

export type FlowDraft = z.infer<typeof FlowDraftSchema>;
export type FlowVersionEntry = z.infer<typeof FlowVersionEntrySchema>;
export type FlowManifest = z.infer<typeof FlowManifestSchema>;
