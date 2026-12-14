/**
 * `flowgraph flow` subcommands: init, save, list, promote, draft, diff, scrub.
 *
 * A versioned flow is a folder with `flow.yaml`, one or more editable drafts and frozen
 * copies under `versions/v<N>/`. See docs/19-flow-versions.md.
 */

import { Command } from "commander";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import pc from "picocolors";
import {
  FlowError,
  createFlow,
  createFlowDraft,
  findFlowDir,
  readFlowManifest,
  resolveGraphRef,
  saveFlowVersion,
  scrubFlowVersions,
  setCurrentFlowVersion,
  type FlowTarget,
} from "@flowgraph/core";
import { printInfo, printSuccess, printWarning } from "./ui.js";

/** Commander actions throw; bin.ts prints `code` and exits with `exitCode`. */
function usageError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code, exitCode: 2 });
}

async function withFlowErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof FlowError) throw Object.assign(new Error(err.message), { code: err.code, exitCode: 2 });
    throw err;
  }
}

async function flowDirOf(ref: string | undefined): Promise<string> {
  const abs = path.resolve(ref ?? ".");
  const dir = await findFlowDir(abs);
  if (!dir) throw usageError("FLOW_NOT_FOUND", `${abs} is not a flow folder (no flow.yaml). Run "flowgraph flow init <graph>" first.`);
  return dir;
}

function parseTarget(selector: string): FlowTarget {
  const s = selector.replace(/^@/, "");
  const version = /^v?(\d+)$/.exec(s);
  if (version) return { kind: "version", id: Number(version[1]) };
  const draft = /^draft\/(.+)$/.exec(s);
  if (draft) return { kind: "draft", name: draft[1]! };
  throw usageError("FLOW_SELECTOR_INVALID", `"${selector}" is not a version (3, v3) or draft (draft/<name>)`);
}

/** Smallest line diff (LCS), printed with +/- prefixes. Graph files are small. */
export function lineDiff(a: string, b: string): string[] {
  const x = a.replace(/\n$/, "").split("\n");
  const y = b.replace(/\n$/, "").split("\n");
  const n = x.length;
  const m = y.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push(`  ${x[i]}`);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push(`- ${x[i++]}`);
    else out.push(`+ ${y[j++]}`);
  }
  while (i < n) out.push(`- ${x[i++]}`);
  while (j < m) out.push(`+ ${y[j++]}`);
  return out;
}

export function buildFlowCommand(): Command {
  const flow = new Command("flow").description("Versioned flows: drafts and saved versions in a flow folder");

  flow
    .command("init <graph>")
    .description("Make the graph's folder a versioned flow; the graph becomes its first draft")
    .option("--name <name>", "Flow name (default: the graph's metadata.name)")
    .option("--draft <name>", "Name of the first draft", "main")
    .option("--description <text>", "Flow description")
    .option("--no-save", "Do not save v1 right away")
    .option("--note <text>", "Note for v1", "First version")
    .action(async (graph: string, opts: { name?: string; draft: string; description?: string; save: boolean; note: string }) => {
      await withFlowErrors(async () => {
        const { flowDir, manifest } = await createFlow(graph, { name: opts.name, draft: opts.draft, description: opts.description });
        printSuccess(`Created flow "${manifest.name}" in ${flowDir} (draft "${opts.draft}")`);
        if (opts.save) {
          const saved = await saveFlowVersion(flowDir, { draft: opts.draft, note: opts.note });
          printSuccess(`Saved v${saved.version.id} and made it current`);
          for (const w of saved.warnings) printWarning(w);
        }
      });
    });

  flow
    .command("save [flow]")
    .description("Freeze a draft as the next version")
    .option("--draft <name>", "Draft to save (default: the only draft, or main)")
    .option("--note <text>", "What changed")
    .option("--current", "Make the new version current")
    .action(async (ref: string | undefined, opts: { draft?: string; note?: string; current?: boolean }) => {
      await withFlowErrors(async () => {
        const flowDir = await flowDirOf(ref);
        const saved = await saveFlowVersion(flowDir, { draft: opts.draft, note: opts.note });
        if (opts.current) await setCurrentFlowVersion(flowDir, saved.version.id);
        const isCurrent = opts.current || saved.manifest.current === saved.version.id;
        printSuccess(`Saved v${saved.version.id} from draft "${saved.version.draft}"${isCurrent ? " (current)" : ""}`);
        for (const w of saved.warnings) printWarning(w);
        if (!isCurrent) printInfo(`Current is still v${saved.manifest.current}. Run "flowgraph flow promote ${ref ?? "."} ${saved.version.id}" to switch.`);
      });
    });

  flow
    .command("list [flow]")
    .description("List a flow's drafts and versions")
    .option("--json", "Print flow.yaml as JSON")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      await withFlowErrors(async () => {
        const flowDir = await flowDirOf(ref);
        const manifest = await readFlowManifest(flowDir);
        if (opts.json) {
          console.log(JSON.stringify({ flowDir, ...manifest }, null, 2));
          return;
        }
        console.log(pc.bold(manifest.name) + pc.dim(`  ${flowDir}`));
        console.log(pc.bold("\nDrafts"));
        if (!manifest.drafts.length) console.log(pc.dim("  none"));
        for (const d of manifest.drafts) {
          const from = d.from !== undefined ? pc.dim(` from v${d.from}`) : "";
          console.log(`  ${d.name}  ${pc.dim(d.file)}${from}${d.note ? `  ${d.note}` : ""}`);
        }
        console.log(pc.bold("\nVersions"));
        if (!manifest.versions.length) console.log(pc.dim("  none"));
        for (const v of [...manifest.versions].reverse()) {
          const mark = v.id === manifest.current ? pc.green("● ") : "  ";
          console.log(`${mark}v${v.id}  ${pc.dim(v.createdAt.slice(0, 16).replace("T", " "))}  ${pc.dim(`draft ${v.draft}`)}${v.note ? `  ${v.note}` : ""}`);
        }
      });
    });

  flow
    .command("promote <flow> <version>")
    .description("Make a saved version current (what triggers and plain runs use)")
    .action(async (ref: string, version: string) => {
      await withFlowErrors(async () => {
        const target = parseTarget(version);
        if (target.kind !== "version") throw usageError("FLOW_SELECTOR_INVALID", "only a saved version can be current");
        const flowDir = await flowDirOf(ref);
        await setCurrentFlowVersion(flowDir, target.id);
        printSuccess(`v${target.id} is now current`);
      });
    });

  flow
    .command("draft <flow> <name>")
    .description("Start a new draft, copied from a version or another draft")
    .option("--from <selector>", "Version (3, v3) or draft (draft/<name>) to copy; default: current")
    .option("--note <text>", "What the draft is for")
    .action(async (ref: string, name: string, opts: { from?: string; note?: string }) => {
      await withFlowErrors(async () => {
        const flowDir = await flowDirOf(ref);
        const from = opts.from && opts.from !== "current" ? parseTarget(opts.from) : undefined;
        const { graphPath } = await createFlowDraft(flowDir, { name, from, note: opts.note });
        printSuccess(`Created draft "${name}" at ${path.relative(process.cwd(), graphPath) || graphPath}`);
      });
    });

  flow
    .command("diff <a> <b>")
    .description("Line diff of two flow references, e.g. ./notes@2 ./notes@draft/main")
    .action(async (a: string, b: string) => {
      await withFlowErrors(async () => {
        const [fa, fb] = await Promise.all([resolveGraphRef(a), resolveGraphRef(b)]);
        const [ta, tb] = await Promise.all([readFile(fa, "utf8"), readFile(fb, "utf8")]);
        if (ta === tb) {
          printInfo("No differences in the graph file.");
          return;
        }
        console.log(pc.dim(`--- ${a}  (${fa})\n+++ ${b}  (${fb})`));
        for (const line of lineDiff(ta, tb)) {
          if (line.startsWith("+")) console.log(pc.green(line));
          else if (line.startsWith("-")) console.log(pc.red(line));
          else console.log(pc.dim(line));
        }
      });
    });

  flow
    .command("scrub [flow]")
    .description("Remove secret files (.env, keys) and .flowignore matches from saved versions")
    .option("--dry-run", "List what would be removed; change nothing")
    .action(async (ref: string | undefined, opts: { dryRun?: boolean }) => {
      await withFlowErrors(async () => {
        const flowDir = await flowDirOf(ref);
        const found = await scrubFlowVersions(flowDir, { dryRun: opts.dryRun });
        if (!found.length) {
          printInfo("No saved version holds secret or ignored files.");
          return;
        }
        for (const f of found) console.log(`  v${f.version}/${f.path}`);
        printInfo("Scrub applies today's defaults and .flowignore to every saved version; check the list before removing.");
        if (opts.dryRun) {
          printInfo(`${found.length} file(s) would be removed. Run without --dry-run to remove them.`);
          return;
        }
        printSuccess(`Removed ${found.length} file(s) from saved versions.`);
        printWarning("Copies already committed to git or shared elsewhere are not touched; rotate any secret that left this machine.");
      });
    });

  return flow;
}
