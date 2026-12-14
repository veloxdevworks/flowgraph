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
import type { SandboxProfile, ToolCategory } from "@flowgraph/spec";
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
  /** Long-term memory scopes allowed (run memory always is). Absent: none. */
  memory?: { read?: string[] | undefined; write?: string[] | undefined } | undefined;
  /** MCP grants: `server` or `server:tool` (a `*` in the tool part matches any characters). */
  mcp: string[];
}

export type SandboxAccess = "read" | "write";

export class SandboxDeniedError extends Error {
  readonly retryable = false;
  constructor(
    message: string,
    /** SANDBOX_UNSUPPORTED: the node, provider or tool cannot be held to a profile at all. */
    readonly code: "SANDBOX_DENIED" | "SANDBOX_UNSUPPORTED" = "SANDBOX_DENIED",
  ) {
    super(message);
    this.name = "SandboxDeniedError";
  }
}

/** Node types that check their own work against a profile, or only run nested nodes that do. */
export const SANDBOX_ENFORCING_TYPES: ReadonlySet<string> = new Set([
  "agent",
  "mcp",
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
    ...(profile.memory ? { memory: { read: [...(profile.memory.read ?? [])], write: [...(profile.memory.write ?? [])] } } : {}),
    mcp: [...((profile as { mcp?: string[] }).mcp ?? [])],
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

/**
 * Where `p` really points, resolved the way the OS does: one segment at a
 * time, following each link before a later `..` is applied (so `lnk/..` is
 * the parent of the link's target, not of the link). Segments past the first
 * one that does not exist are joined as written.
 */
function realish(p: string): string {
  const absolute = path.isAbsolute(p) ? p : path.join(process.cwd(), p);
  const segments = absolute.split(/[\\/]+/).filter(Boolean);
  let cur = path.parse(absolute).root || "/";
  let exists = true;
  for (const seg of segments) {
    if (seg === ".") continue;
    if (seg === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, seg);
    if (exists) {
      try {
        cur = fs.realpathSync.native(next);
        continue;
      } catch {
        exists = false;
      }
    }
    cur = next;
  }
  return cur;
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
  if (target.startsWith("~") && target !== "~" && !target.startsWith("~/")) {
    throw new SandboxDeniedError(`${where}: "${target}" names another user's home or the shell's directory stack, which a sandbox profile cannot check`);
  }
  const expanded = target === "~" || target.startsWith("~/") ? os.homedir() + target.slice(1) : target;
  // Joined as text, not normalized: realish applies `..` after following links.
  const real = realish(path.isAbsolute(expanded) ? expanded : `${cwd}${path.sep}${expanded}`);
  for (const profile of stack) {
    if (!pathAllowed(profile, real, access)) {
      throw new SandboxDeniedError(
        `${where}: ${access === "write" ? "writing" : "reading"} "${target}" is outside the ${access === "write" ? "writable" : "readable"} roots of ${profile.label}`,
      );
    }
  }
}

/**
 * The part of a glob before its first wildcard, as a directory to check. A
 * glob with a `..` segment could climb out of that directory, so it is refused.
 */
function globBase(pattern: string, where = "path"): string {
  const idx = pattern.search(/[*?[{]/);
  if (idx >= 0 && /(^|[\\/{,])\.\.([\\/},]|$)/.test(pattern)) {
    throw new SandboxDeniedError(`${where}: the pattern "${pattern}" climbs with .. after a wildcard, which a sandbox profile cannot check`);
  }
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
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SandboxDeniedError(`${where}: "${url}" is not a URL a sandbox profile can check`);
  }
  // Only web URLs name a host; file:, data:, ftp: and the rest are refused.
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SandboxDeniedError(`${where}: "${parsed.protocol}" URLs are not allowed under a sandbox profile; only http and https`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new SandboxDeniedError(`${where}: "${url}" has no host`);
  assertSandboxHost(stack, host, where);
}

/** Whether every profile allows any host (`network: ["*"]`). */
export function sandboxAllowsAnyHost(stack: readonly ResolvedSandbox[]): boolean {
  return stack.every((p) => p.network.includes("*"));
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

/**
 * Whether one grant allows `tool` on `server` (or, with `tool` undefined, a
 * resource read, which only a whole-server grant allows: `server` or `server:*`).
 */
export function mcpGrantMatches(grant: string, server: string, tool: string | undefined): boolean {
  const idx = grant.indexOf(":");
  const grantServer = idx < 0 ? grant : grant.slice(0, idx);
  if (grantServer !== server) return false;
  if (idx < 0) return true;
  const toolPattern = grant.slice(idx + 1);
  if (toolPattern === "*") return true;
  if (tool === undefined) return false;
  return wordPattern(toolPattern).test(tool);
}

/** Whether every profile in the stack grants `server` / `tool` (see {@link mcpGrantMatches}). */
export function sandboxAllowsMcp(stack: readonly ResolvedSandbox[], server: string, tool: string | undefined): boolean {
  return stack.every((p) => p.mcp.some((g) => mcpGrantMatches(g, server, tool)));
}

/**
 * Throws unless every profile grants the MCP tool call (or, with `tool`
 * undefined, the resource read). An MCP server runs outside the engine, so a
 * grant trusts the server: the profile's roots, commands and hosts do not
 * apply to what it does.
 */
export function assertSandboxMcp(
  stack: readonly ResolvedSandbox[],
  server: string,
  tool: string | undefined,
  where: string,
): void {
  for (const profile of stack) {
    if (!profile.mcp.some((g) => mcpGrantMatches(g, server, tool))) {
      const what = tool === undefined ? `reading resources of MCP server "${server}"` : `MCP tool "${server}:${tool}"`;
      const hint = tool === undefined ? `"${server}"` : `"${server}" or "${server}:${tool}"`;
      throw new SandboxDeniedError(`${where}: ${what} is not granted by ${profile.label}; add ${hint} to its mcp list`);
    }
  }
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

/** Pieces of a word that might name a path or URL: split on the separators of `--flag=value`, `a:b`, `a,b`. */
function pieces(word: string): string[] {
  return word.split(/[=:,;'"()]+/).filter(Boolean);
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

/** Programs whose path arguments are all written (created, changed or removed). */
const WRITES_ALL = new Set(["rm", "rmdir", "touch", "mkdir", "tee", "truncate", "shred", "unlink", "chmod", "chown", "chgrp"]);
/** Programs whose last path argument is written. */
const WRITES_LAST = new Set(["cp", "mv", "ln", "install", "rsync", "scp"]);
/** Options whose value is a file written (`-o x`, `-ox`, `--output=x`, `--output x`). */
const WRITE_OPTIONS = new Set(["-o", "--output", "--out", "--outfile", "--output-file", "--log-file"]);

/**
 * How each argument of `argv` is used: `write` for the targets of programs
 * and options known to write, `read` for every other argument. A pattern
 * grants a program; any argument path it is given must still be in the roots.
 */
function argumentAccess(argv: readonly string[]): Array<{ word: string; access: SandboxAccess }> {
  const program = path.basename(argv[0] ?? "");
  const args = argv.slice(1);
  const out: Array<{ word: string; access: SandboxAccess }> = [];
  const operands = args.filter((a) => !a.startsWith("-"));
  const lastOperand = operands.at(-1);
  const inPlace = program === "sed" && args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place");
  for (let k = 0; k < args.length; k++) {
    const word = args[k]!;
    const eq = word.indexOf("=");
    const option = eq > 0 ? word.slice(0, eq) : word;
    if (WRITE_OPTIONS.has(option) && eq > 0) {
      out.push({ word: word.slice(eq + 1), access: "write" });
      continue;
    }
    if (WRITE_OPTIONS.has(word) && k + 1 < args.length) {
      out.push({ word: args[++k]!, access: "write" });
      continue;
    }
    if (/^-o[^-=]/.test(word)) {
      out.push({ word: word.slice(2), access: "write" });
      continue;
    }
    const isOperand = !word.startsWith("-");
    const writes =
      isOperand && (WRITES_ALL.has(program) || inPlace || (WRITES_LAST.has(program) && word === lastOperand && operands.length > 1));
    out.push({ word, access: writes ? "write" : "read" });
  }
  return out;
}

/**
 * Throws unless every profile allows `argv` (a program and its arguments,
 * run without a shell) in `cwd`. The command must match a pattern. Every
 * argument that names a path (contains `/`, starts with `~` or `.`, names an
 * existing entry in `cwd`, or follows an option letter or `@`) must be inside
 * the readable roots, or the writable roots for the targets of programs and
 * options known to write. Every URL host must be in the network list. An
 * argument with white space in it is text (a message, a pattern), not a path.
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
  // The program itself is matched by the patterns; it is looked up on PATH or run from where it is.
  for (const { word, access } of argumentAccess(argv)) checkWord(stack, word, access, cwd, where);
}

function checkWord(stack: readonly ResolvedSandbox[], word: string, access: SandboxAccess, cwd: string, where: string): void {
  if (/\s/.test(word)) {
    // Free text such as a commit message. A path or URL inside it is only
    // used by a program that runs code, which the profile's patterns must grant.
    return;
  }
  let rest = word;
  for (let url = isUrlPiece(rest); url; url = isUrlPiece(rest)) {
    assertSandboxUrl(stack, url, where);
    rest = rest.replace(url, " ");
  }
  for (const raw of pieces(rest)) {
    // `-C/etc`, `-f/etc/shadow`, `@/etc/passwd`: the path starts after the option letters or `@`.
    let piece = raw;
    const attached = /^(?:-{1,2}[A-Za-z][A-Za-z0-9-]*|@)(?=[/.~])/.exec(piece);
    if (attached) piece = piece.slice(attached[0].length);
    else if (piece.startsWith("@")) piece = piece.slice(1);
    if (piece.startsWith("-") && !piece.includes("/")) continue;
    if (!piece) continue;
    if (looksLikePath(piece)) {
      assertSandboxPath(stack, globBase(piece, where), access, cwd, where);
    } else if (access === "write" || existsRelative(piece, cwd)) {
      assertSandboxPath(stack, piece, access, cwd, where);
    }
  }
}

/** Redirect targets that are not files a profile governs. */
const DEVICE_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

/**
 * Throws unless every profile allows a whole shell line run in `cwd`: each
 * simple command as {@link assertSandboxArgv}, `>` targets inside the
 * writable roots and `<` sources inside the readable ones. A line that uses
 * shell features whose effect cannot be read without running it (`$x`,
 * `$(…)`, backticks, `$'…'`, brace expansion, subshells, here-documents) is
 * refused, and so is a leading `NAME=value` assignment, since variables such
 * as `LD_PRELOAD` or `GIT_SSH_COMMAND` make an allowed program run other code.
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
    if (cmd.assignments.length > 0) {
      throw new SandboxDeniedError(
        `${where}: setting ${cmd.assignments.map((a) => a.slice(0, a.indexOf("="))).join(", ")} for a command can make it run other code, so it is refused under a sandbox profile`,
      );
    }
    for (const r of cmd.redirects) {
      if (r.mode === "write" && DEVICE_TARGETS.has(r.target)) continue;
      if (r.target.startsWith("~") || r.target.includes("*") || r.target.includes("?")) {
        if (!(r.target === "~" || r.target.startsWith("~/")) || /[*?[]/.test(r.target)) {
          throw new SandboxDeniedError(`${where}: redirection target "${r.target}" cannot be checked against a sandbox profile`);
        }
      }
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
const NEUTRAL_TOOLS = new Set(["TodoWrite", "ExitPlanMode", "BashOutput", "KillShell", "KillBash"]);

/**
 * Provider-native tools that start work the profile never sees: subagents,
 * skills and slash commands run their own tool calls, and MCP resources come
 * from out-of-process servers.
 */
const UNCHECKABLE_TOOLS = new Set([
  "Task",
  "Agent",
  "Skill",
  "SlashCommand",
  "ListMcpResources",
  "ListMcpResourcesTool",
  "ReadMcpResource",
  "ReadMcpResourceTool",
]);

/** The in-process MCP server the Claude adapter serves flowgraph tools from; those check themselves. */
const FLOWGRAPH_MCP_PREFIX = "mcp__flowgraph-tools__";

/** Approval categories of the provider-native tools the checks above know. */
const NATIVE_TOOL_CATEGORIES: Readonly<Record<string, ToolCategory>> = {
  Read: "read",
  NotebookRead: "read",
  Glob: "read",
  Grep: "read",
  LS: "read",
  Write: "write",
  Edit: "write",
  MultiEdit: "write",
  NotebookEdit: "write",
  Bash: "shell",
  Shell: "shell",
  WebFetch: "network",
  WebSearch: "network",
  Task: "delegate",
  Agent: "delegate",
  Skill: "delegate",
  SlashCommand: "delegate",
  ListMcpResources: "mcp",
  ListMcpResourcesTool: "mcp",
  ReadMcpResource: "mcp",
  ReadMcpResourceTool: "mcp",
};

/**
 * The approval category of a provider-native tool (Claude/Cursor style
 * names), `neutral` for bookkeeping tools that never need an approval, or
 * undefined for a tool flowgraph does not know. A shell call is `shell`
 * whatever its command line does.
 */
export function nativeToolCategory(tool: string): ToolCategory | "neutral" | undefined {
  if (NEUTRAL_TOOLS.has(tool)) return "neutral";
  if (tool.startsWith("mcp__")) return "mcp";
  return Object.prototype.hasOwnProperty.call(NATIVE_TOOL_CATEGORIES, tool) ? NATIVE_TOOL_CATEGORIES[tool] : undefined;
}

export interface SandboxToolCheck {
  /** The agent's working directory, for relative paths and Bash. */
  cwd: string;
  /** Fail closed on a provider-native tool this file does not know (default true). */
  refuseUnknown?: boolean;
}

/**
 * Throws unless every profile allows a provider-native tool call. Flowgraph
 * tools (`fs_*`, nodes, skills) check themselves where they run and are not
 * passed here. MCP tools (`mcp__…`), subagents, skills and slash commands
 * start work a profile cannot see and are refused.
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
      if (tool === "Glob" && pattern) {
        if (/[{}]/.test(pattern) && /\.\.|(^|[{,])\//.test(pattern)) {
          throw new SandboxDeniedError(`${where}: the pattern "${pattern}" has braces that could name other folders, which a sandbox profile cannot check`);
        }
        const base = path.isAbsolute(str(args, "path") ?? ".") ? str(args, "path")! : `${cwd}${path.sep}${str(args, "path") ?? "."}`;
        assertSandboxPath(stack, globBase(pattern, where), "read", base, where);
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
      if (NEUTRAL_TOOLS.has(tool) || tool.startsWith(FLOWGRAPH_MCP_PREFIX)) return;
      if (tool.startsWith("mcp__")) {
        throw new SandboxDeniedError(
          `${where}: MCP servers the provider loads itself are not graph mcpServers, so a sandbox profile cannot grant them; declare the server under mcpServers, use tools: [{ mcp: … }] and list it in the profile's mcp`,
        );
      }
      if (UNCHECKABLE_TOOLS.has(tool)) {
        throw new SandboxDeniedError(`${where}: it starts work whose tool calls a sandbox profile cannot see, so it is refused`);
      }
      if (check.refuseUnknown !== false) {
        throw new SandboxDeniedError(`${where}: a sandbox profile cannot check this provider tool, so it is refused`);
      }
  }
}
