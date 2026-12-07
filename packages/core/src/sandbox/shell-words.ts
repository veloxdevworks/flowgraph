/**
 * A small, conservative reader for one shell command line, used only to check
 * a line against a sandbox profile before it runs. It never runs or expands
 * anything. It splits the line into simple commands (on `;`, `&&`, `||`, `|`,
 * `&` and newlines) and their words, and records redirection targets.
 *
 * Anything whose effect cannot be known without running the shell is refused
 * rather than guessed: parameter and command substitution (`$x`, `${x}`,
 * `$(…)`, backticks), ANSI-C quoting (`$'\x2f'`), brace expansion
 * (`{a,b}`), unquoted globs (`*`, `?`, `[`), process substitution,
 * here-documents, subshells and brace groups, and an unterminated quote.
 */

export interface SimpleCommand {
  /** Leading `NAME=value` assignments, as written (quotes removed). */
  assignments: string[];
  /** The command and its arguments, quotes removed. Globs and `~` are left as written. */
  argv: string[];
  /** Redirection targets: `>`/`>>` write, `<` read. */
  redirects: Array<{ mode: "read" | "write"; target: string }>;
}

export class ShellLineRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShellLineRefused";
  }
}

const OPERATOR_CHARS = new Set([";", "&", "|", "\n"]);

/** Parse `line` into simple commands, or throw {@link ShellLineRefused}. */
export function parseShellLine(line: string): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  let current: SimpleCommand = { assignments: [], argv: [], redirects: [] };
  let word = "";
  let inWord = false;
  let pendingRedirect: "read" | "write" | undefined;
  let commandStart = true;

  const refuse = (what: string): never => {
    throw new ShellLineRefused(`${what} cannot be checked against a sandbox profile`);
  };

  const endWord = () => {
    if (!inWord) return;
    if (pendingRedirect) {
      current.redirects.push({ mode: pendingRedirect, target: word });
      pendingRedirect = undefined;
    } else if (current.argv.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      current.assignments.push(word);
    } else {
      current.argv.push(word);
    }
    word = "";
    inWord = false;
  };

  const endCommand = () => {
    endWord();
    if (pendingRedirect) refuse("A redirection without a target");
    if (current.argv.length > 0 || current.assignments.length > 0 || current.redirects.length > 0) {
      commands.push(current);
    }
    current = { assignments: [], argv: [], redirects: [] };
    commandStart = true;
  };

  /** `$` followed by anything that expands. A lone `$` (end, space, quote) is literal. */
  const isExpansion = (next: string | undefined) =>
    next !== undefined && /[A-Za-z0-9_{(?#@*!$-]/.test(next);

  let i = 0;
  while (i < line.length) {
    const c = line[i]!;

    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) refuse("An unterminated quote");
      word += line.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }

    if (c === '"') {
      i++;
      inWord = true;
      let closed = false;
      while (i < line.length) {
        const d = line[i]!;
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === "\\" && i + 1 < line.length && /["\\$`\n]/.test(line[i + 1]!)) {
          word += line[i + 1];
          i += 2;
          continue;
        }
        if (d === "`") refuse("Command substitution");
        if (d === "$" && isExpansion(line[i + 1])) refuse("Parameter or command substitution");
        word += d;
        i++;
      }
      if (!closed) refuse("An unterminated quote");
      continue;
    }

    if (c === "\\") {
      if (i + 1 < line.length) {
        if (line[i + 1] === "\n") {
          i += 2; // line continuation
          continue;
        }
        word += line[i + 1];
        inWord = true;
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (c === "`") refuse("Command substitution");
    if (c === "$" && (line[i + 1] === "'" || line[i + 1] === '"')) refuse("ANSI-C or locale quoting ($'…', $\"…\")");
    if (c === "$" && isExpansion(line[i + 1])) refuse("Parameter or command substitution");
    if (c === "{") {
      // Brace expansion ({a,b}, {1..3}) turns one word into others.
      const close = line.indexOf("}", i + 1);
      const inner = close < 0 ? "" : line.slice(i + 1, close);
      if (close > i && !/[\s'"]/.test(inner) && (inner.includes(",") || inner.includes(".."))) refuse("Brace expansion");
    }

    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
      continue;
    }

    if (c === "#" && !inWord) {
      // A comment runs to the end of the line.
      const nl = line.indexOf("\n", i);
      i = nl < 0 ? line.length : nl;
      continue;
    }

    if (!inWord && (c === "(" || c === ")")) refuse("A subshell or group");
    if (!inWord && commandStart && (c === "{" || c === "}") && /[\s;]/.test(line[i + 1] ?? " ")) {
      refuse("A brace group");
    }

    if (OPERATOR_CHARS.has(c)) {
      // `&>` / `>&` are redirections, handled below; `|&` and `&&` / `||` are separators.
      if (c === "&" && line[i + 1] === ">") {
        endWord();
        i += line[i + 2] === ">" ? 3 : 2;
        pendingRedirect = "write";
        continue;
      }
      endCommand();
      i++;
      while (i < line.length && OPERATOR_CHARS.has(line[i]!) && line[i] !== "\n") i++;
      continue;
    }

    if (c === ">" || c === "<") {
      // A file-descriptor number right before it (`2>`) belongs to the redirection.
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else {
        endWord();
      }
      if (c === "<") {
        if (line[i + 1] === "<") refuse("A here-document");
        if (line[i + 1] === "(") refuse("Process substitution");
        if (line[i + 1] === ">") refuse("A read-write redirection");
        if (line[i + 1] === "&") refuse("A descriptor duplication");
        pendingRedirect = "read";
        i++;
        continue;
      }
      if (line[i + 1] === "(") refuse("Process substitution");
      let j = i + 1;
      if (line[j] === ">" || line[j] === "|") j++;
      if (line[j] === "&") {
        // `>&2`, `2>&1`: duplicates a descriptor, names no file.
        j++;
        const fd = /^\d+|^-/.exec(line.slice(j));
        if (!fd) refuse("A descriptor redirection");
        i = j + fd![0].length;
        continue;
      }
      pendingRedirect = "write";
      i = j;
      continue;
    }

    if (c === "*" || c === "?" || c === "[") {
      // The shell would expand this into paths, which may follow links the
      // check never sees. Quote it to pass it to the program as text.
      refuse("An unquoted glob (*, ? or [)");
    }

    commandStart = false;
    word += c;
    inWord = true;
    i++;
  }
  endCommand();
  return commands;
}
