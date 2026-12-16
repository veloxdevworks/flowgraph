import { spawn } from "node:child_process";

export interface RunOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Cap for each of stdout and stderr, in characters. */
  maxBuffer: number;
}

export interface RunOutcome {
  stdout: string;
  stderr: string;
  /** `null` when the program was killed by a signal. */
  exitCode: number | null;
  timedOut: boolean;
  /** The program could not be started (not found, not executable, bad cwd). */
  spawnError?: NodeJS.ErrnoException;
  /** An output stream passed `maxBuffer`, so the program was stopped. */
  overflow?: "stdout" | "stderr";
}

/** Stop a program and everything it started. */
export function killTree(pid: number | undefined, child: { kill(sig?: NodeJS.Signals): boolean }): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.once("error", () => child.kill("SIGKILL"));
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/**
 * Run a program without a shell, in its own process group so a timeout or an abort stops the
 * whole tree. Rejects with the signal's reason once the tree is stopped when `signal` aborts.
 */
export function runProcess(opts: RunOptions): Promise<RunOutcome> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(opts.command, opts.args, {
      shell: false,
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let overflow: RunOutcome["overflow"];
    let spawnError: NodeJS.ErrnoException | undefined;
    let aborted = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;

    const stop = (): void => killTree(child.pid, child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      stop();
      // A grandchild that outlives the kill can hold the pipes open: do not wait for it forever.
      grace = setTimeout(() => finish(), 2000);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code?: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      opts.signal?.removeEventListener("abort", onAbort);
      if (aborted) {
        reject(opts.signal?.reason ?? new Error("Aborted"));
        return;
      }
      resolve({
        stdout,
        stderr,
        exitCode: code ?? null,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
        ...(overflow ? { overflow } : {}),
      });
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (overflow) return;
      stdout += chunk;
      if (stdout.length > opts.maxBuffer) {
        overflow = "stdout";
        stop();
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (overflow) return;
      stderr += chunk;
      if (stderr.length > opts.maxBuffer) {
        overflow = "stderr";
        stop();
      }
    });
    child.on("error", (err) => {
      spawnError = err;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
