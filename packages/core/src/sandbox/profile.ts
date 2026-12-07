/**
 * Per-node sandbox profiles: what a node's tools, commands and scripts may
 * reach. A profile is data (readable roots, writable roots, command patterns,
 * network hosts); every check against it lives in this file, so flowgraph
 * tools, provider builtins (Claude Read/Edit/Bash…), the `fs_*` tools and the
 * `shell` / `script` / skill-command spawns all answer the same way.
 *
 * Profiles stack: a node inherits the profiles of the subgraph it runs in and
 * of the agent that calls it as a tool, and every profile in the stack must
 * allow an access. Anything a profile does not list is refused.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SandboxProfile } from "@flowgraph/spec";
import { parseShellLine, ShellLineRefused } from "./shell-words.js";

/** Key of the node's profile stack on its run context (and on a subgraph's base context). */
export const NODE_SANDBOX = Symbol.for("flowgraph.nodeSandbox");
/** Key of the graph's named `sandboxes` on the base context. */
export const GRAPH_SANDBOXES = Symbol.for("flowgraph.graphSandboxes");

export interface ResolvedSandbox {
  /** Where the profile came from, for messages: `sandboxes.ci` or `node "build"`. */
  label: string;
  /** Absolute readable roots (writable roots are added to these). */
  read: string[];
  /** Absolute writable roots. */
  write: string[];
  commands: string[];
  network: string[];
}

export type SandboxAccess = "read" | "write";

export class SandboxDeniedError extends Error {
  readonly code = "SANDBOX_DENIED";
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "SandboxDeniedError";
  }
}

/** Node types that check their own work against a profile, or only run nested nodes that do. */
export const SANDBOX_ENFORCING_TYPES: ReadonlySet<string> = new Set([
  "agent",
  "intelligent",
  "shell",
  "script",
  "skill",
  "subgraph",
  "map",
  "http",
]);

/** Absolute, normalized roots of a profile, relative ones resolved against `base`. */
export function resolveSandboxProfile(profile: SandboxProfile, base: string, label: string): ResolvedSandbox {
  const abs = (p: string) => path.resolve(base, p);
  const write = (profile.write ?? []).map(abs);
  return {
    label,
    read: [...new Set([...(profile.read ?? []).map(abs), ...write])],
    write,
    commands: [...(profile.commands ?? [])],
    network: [...(profile.network ?? [])],
  };
}

/** The profile stack that applies to this context (empty when none). */
export function sandboxesOf(ctx: object | undefined): readonly ResolvedSandbox[] {
  if (!ctx) return [];
  return ((ctx as Record<symbol, unknown>)[NODE_SANDBOX] as ResolvedSandbox[] | undefined) ?? [];
}

/**
 * The stack for a node: the inherited stack plus the node's own `sandbox`
 * (a `sandboxes` name or an inline profile), resolved against `workspace`.
 */
export function nodeSandboxStack(
  inherited: readonly ResolvedSandbox[],
  nodeSandbox: unknown,
  named: Record<string, SandboxProfile> | undefined,
  workspace: string,
  nodeId: string,
): ResolvedSandbox[] {
  if (nodeSandbox === undefined || nodeSandbox === null) return [...inherited];
  if (typeof nodeSandbox === "string") {
    const profile = named?.[nodeSandbox];
    if (!profile) {
      throw new SandboxDeniedError(`node "${nodeId}": sandbox "${nodeSandbox}" is not declared under sandboxes`);
    }
    return [...inherited, resolveSandboxProfile(profile, workspace, `sandboxes.${nodeSandbox}`)];
  }
  return [...inherited, resolveSandboxProfile(nodeSandbox as SandboxProfile, workspace, `node "${nodeId}" sandbox`)];
}

/** Throws when a node of `type` runs under a profile it cannot honor. */
export function assertSandboxSupported(
  stack: readonly ResolvedSandbox[],
  type: string,
  nodeId: string,
  isHostFree: (type: string) => boolean,
): void {
  if (stack.length === 0 || SANDBOX_ENFORCING_TYPES.has(type) || isHostFree(type)) return;
  throw new SandboxDeniedError(
    `node "${nodeId}": node type "${type}" can reach the host in ways a sandbox profile cannot check, so it cannot run under ${stack.at(-1)!.label}`,
  );
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** The real path of `p`, following links; for a path that does not exist yet, its nearest existing parent's real path plus the rest. */
function realish(p: string): string {
  const parts: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return parts.length ? path.join(real, ...parts.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...parts.reverse());
      parts.push(path.basename(cur));
      cur = parent;
    }
  }
}

function inside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const withSep = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(withSep);
}

function pathAllowed(profile: ResolvedSandbox, real: string, access: SandboxAccess): boolean {
  const roots = access === "write" ? profile.write : profile.read;
  return roots.some((root) => inside(real, realish(root)));
}

/** Throws unless every profile lets `target` (absolute, or relative to `cwd`) be read or written. */
export function assertSandboxPath(
  stack: readonly ResolvedSandbox[],
  target: string,
  access: SandboxAccess,
  cwd: string,
  where: string,
): void {
  if (stack.length === 0) return;
  if (target.includes("\0")) throw new SandboxDeniedError(`${where}: invalid path`);
  const expanded = target === "~" || target.startsWith("~/") ? path.join(os.homedir(), target.slice(1)) : target;
  const real = realish(path.resolve(cwd, expanded));
  for (const profile of stack) {
    if (!pathAllowed(profile, real, access)) {
      throw new SandboxDeniedError(
        `${where}: ${access === "write" ? "writing" : "reading"} "${target}" is outside the ${access === "write" ? "writable" : "readable"} roots of ${profile.label}`,
      );
    }
  }
}

/** The part of a glob before its first wildcard, as a directory to check. */
function globBase(pattern: string): string {
  const idx = pattern.search(/[*?[{]/);
  if (idx < 0) return pattern;
  const head = pattern.slice(0, idx);
  const slash = head.lastIndexOf("/");
  return slash < 0 ? "." : head.slice(0, slash + 1) || "/";
}

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase().replace(/\.$/, "");
  if (p === "*") return true;
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

/** Throws unless every profile lists `host`. */
export function assertSandboxHost(stack: readonly ResolvedSandbox[], host: string, where: string): void {
  for (const profile of stack) {
    if (!profile.network.some((p) => hostMatches(p, host))) {
      throw new SandboxDeniedError(`${where}: host "${host}" is not in the network list of ${profile.label}`);
    }
  }
}

/** Throws unless every profile allows the URL's host. */
export function assertSandboxUrl(stack: readonly ResolvedSandbox[], url: string, where: string): void {
  if (stack.length === 0) return;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    throw new SandboxDeniedError(`${where}: "${url}" is not a URL a sandbox profile can check`);
  }
  assertSandboxHost(stack, host, where);
}

/** Whether every profile allows any host (`network: ["*"]`). */
export function sandboxAllowsAnyHost(stack: readonly ResolvedSandbox[]): boolean {
  return stack.every((p) => p.network.includes("*"));
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function wordPattern(word: string): RegExp {
  const escaped = word.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${escaped}$`, "s");
}

/** Whether `argv` matches one command pattern (see SandboxProfileSchema.commands). */
export function commandMatches(pattern: string, argv: readonly string[]): boolean {
  const words = pattern.trim().split(/\s+/);
  if (words.length === 1 && words[0] === "*") return true;
  const rest = words.at(-1) === "*";
  const fixed = rest ? words.slice(0, -1) : words;
  if (argv.length < fixed.length || (!rest && argv.length !== fixed.length)) return false;
  return fixed.every((w, i) => wordPattern(w).test(argv[i]!));
}

/** Programs that change the shell's working directory, which a later check could not follow. */
const CWD_CHANGERS = new Set(["cd", "pushd", "popd"]);

/** Pieces of a word that might name a path or URL: split on space and the separators of `--flag=value`, `a:b`, `a,b`. */
function pieces(word: string): string[] {
  return word.split(/[\s=:,;'"()]+/).filter(Boolean);
}

function isUrlPiece(word: string): string | undefined {
  const m = /([a-z][a-z0-9+.-]*):\/\/[^\s'"]+/i.exec(word);
  return m ? m[0] : undefined;
}

function looksLikePath(piece: string): boolean {
  return piece.includes("/") || piece === "." || piece === ".." || piece.startsWith("~");
}

function existsRelative(piece: string, cwd: string): boolean {
  try {
    fs.lstatSync(path.resolve(cwd, piece));
    return true;
  } catch {
    return false;
  }
}

/**
 * Throws unless every profile allows `argv` (a program and its arguments,
 * run without a shell) in `cwd`: the command must match a pattern, and every
 * argument that names a path (contains `/`, starts with `~` or `.`, or names
 * an existing entry in `cwd`) must be inside the readable roots, and every
 * URL host in the network list.
 */
export function assertSandboxArgv(
  stack: readonly ResolvedSandbox[],
  argv: readonly string[],
  cwd: string,
  where: string,
): void {
  if (stack.length === 0) return;
  if (argv.length === 0) return;
  assertSandboxPath(stack, cwd, "read", cwd, `${where} working directory`);
  for (const profile of stack) {
    if (!profile.commands.some((p) => commandMatches(p, argv))) {
      throw new SandboxDeniedError(
        `${where}: command "${argv.join(" ")}" matches no command pattern of ${profile.label}`,
      );
    }
  }
  if (CWD_CHANGERS.has(path.basename(argv[0]!))) {
    throw new SandboxDeniedError(`${where}: "${argv[0]}" changes the working directory, which a sandbox profile cannot follow`);
  }
  argv.forEach((arg, index) => checkWord(stack, arg, cwd, where, index === 0));
}

function checkWord(stack: readonly ResolvedSandbox[], word: string, cwd: string, where: string, program: boolean): void {
  const url = isUrlPiece(word);
  if (url) {
    assertSandboxUrl(stack, url, where);
    word = word.replace(url, " ");
  }
  for (const piece of pieces(word)) {
    if (piece.startsWith("-") && !piece.includes("/")) continue;
    // A bare program name is looked up on PATH, not in cwd.
    if (program && !piece.includes("/")) continue;
    if (looksLikePath(piece)) {
      assertSandboxPath(stack, globBase(piece), "read", cwd, where);
    } else if (existsRelative(piece, cwd)) {
      assertSandboxPath(stack, piece, "read", cwd, where);
    }
  }
}

/**
 * Throws unless every profile allows a whole shell line run in `cwd`: each
 * simple command as {@link assertSandboxArgv}, assignment values checked as
 * paths, `>` targets inside the writable roots and `<` targets inside the
 * readable ones. A line that uses shell features whose effect cannot be read
 * without running it (`$x`, `$(…)`, backticks, subshells, here-documents) is
 * refused.
 */
export function assertSandboxShellLine(
  stack: readonly ResolvedSandbox[],
  line: string,
  cwd: string,
  where: string,
): void {
  if (stack.length === 0) return;
  let commands;
  try {
    commands = parseShellLine(line);
  } catch (err) {
    if (err instanceof ShellLineRefused) throw new SandboxDeniedError(`${where}: ${err.message}`);
    throw err;
  }
  for (const cmd of commands) {
    for (const assignment of cmd.assignments) checkWord(stack, assignment.slice(assignment.indexOf("=") + 1), cwd, where, false);
    for (const r of cmd.redirects) {
      if (r.target === "/dev/null") continue;
      assertSandboxPath(stack, r.target, r.mode, cwd, where);
    }
    if (cmd.argv.length > 0) assertSandboxArgv(stack, cmd.argv, cwd, where);
  }
}

// ---------------------------------------------------------------------------
// Provider-native tools (Claude Read/Edit/Bash…, Cursor-style names)
// ---------------------------------------------------------------------------

function str(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) if (typeof args[k] === "string" && args[k]) return args[k] as string;
  return undefined;
}

/** Provider-native tools that touch nothing a profile governs. */
const NEUTRAL_TOOLS = new Set([
  "TodoWrite",
  "Task",
  "Agent",
  "ExitPlanMode",
  "BashOutput",
  "KillShell",
  "KillBash",
  "Skill",
  "SlashCommand",
  "ListMcpResources",
  "ListMcpResourcesTool",
  "ReadMcpResource",
  "ReadMcpResourceTool",
]);

export interface SandboxToolCheck {
  /** The agent's working directory, for relative paths and Bash. */
  cwd: string;
  /** Fail closed on a provider-native tool this file does not know (the Claude hook sets it). */
  refuseUnknown?: boolean;
}

/**
 * Throws unless every profile allows a provider-native tool call. Flowgraph
 * tools (`fs_*`, nodes, skills) check themselves where they run and are not
 * passed here. MCP tools (`mcp__…`) are out-of-process servers a profile does
 * not describe; they pass.
 */
export function assertSandboxToolCall(
  stack: readonly ResolvedSandbox[],
  tool: string,
  rawArgs: unknown,
  check: SandboxToolCheck,
): void {
  if (stack.length === 0) return;
  const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
  const where = `tool "${tool}"`;
  const { cwd } = check;
  switch (tool) {
    case "Read":
    case "NotebookRead": {
      const p = str(args, "file_path", "notebook_path", "path");
      if (!p) throw new SandboxDeniedError(`${where}: no path to check`);
      return assertSandboxPath(stack, p, "read", cwd, where);
    }
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const p = str(args, "file_path", "notebook_path", "path");
      if (!p) throw new SandboxDeniedError(`${where}: no path to check`);
      return assertSandboxPath(stack, p, "write", cwd, where);
    }
    case "Glob":
    case "Grep":
    case "LS": {
      assertSandboxPath(stack, str(args, "path") ?? ".", "read", cwd, where);
      const pattern = str(args, "pattern", "glob");
      if (tool === "Glob" && pattern && (path.isAbsolute(pattern) || pattern.includes(".."))) {
        assertSandboxPath(stack, globBase(pattern), "read", path.resolve(cwd, str(args, "path") ?? "."), where);
      }
      return;
    }
    case "Bash":
    case "Shell": {
      const command = str(args, "command");
      if (!command) throw new SandboxDeniedError(`${where}: no command to check`);
      return assertSandboxShellLine(stack, command, cwd, where);
    }
    case "WebFetch": {
      const url = str(args, "url");
      if (!url) throw new SandboxDeniedError(`${where}: no URL to check`);
      return assertSandboxUrl(stack, url, where);
    }
    case "WebSearch":
      if (!sandboxAllowsAnyHost(stack)) {
        throw new SandboxDeniedError(`${where}: web search reaches hosts no list can name; it needs network: ["*"]`);
      }
      return;
    default:
      if (tool.startsWith("mcp__") || NEUTRAL_TOOLS.has(tool)) return;
      if (check.refuseUnknown) {
        throw new SandboxDeniedError(`${where}: a sandbox profile cannot check this provider tool, so it is refused`);
      }
  }
}
