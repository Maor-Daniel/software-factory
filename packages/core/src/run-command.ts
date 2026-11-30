import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Run = (bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number; input?: string; signal?: AbortSignal }) => Promise<RunResult>;

/**
 * Runs a command and says how it ended. It never throws.
 * The command gets no stdin (unless `input` is given, which is written to it and closed) and no controlling terminal, and runs in a group of its own, so one that wants to ask something, such as ssh asking for a passphrase,
 * fails at once instead of waiting for an answer in whatever terminal the factory was started from. A timeout or an output over the limit ends the whole group,
 * including whatever the command started, and says so. An `signal` that aborts does the same, ending with code 130.
 */
export const runCommand: Run = (bin, args, opts) =>
  new Promise((resolve) => {
    const limit = opts.maxBuffer ?? 64 * 1024 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let why: "timeout" | "overflow" | "abort" | null = null;
    let done = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      return resolve({ code: 1, stdout: "", stderr: (e as Error).message });
    }
    const end = (code: number, note = "", replace = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const stderr = Buffer.concat(err).toString("utf8");
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: replace || stderr.trim() === "" ? note : stderr });
    };
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      why = "timeout";
      kill();
    }, opts.timeoutMs ?? 30_000);
    const take = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        why = "overflow";
        kill();
        return;
      }
      into.push(chunk);
    };
    if (opts.input !== undefined) {
      // A program that exits without reading its input closes the pipe, which is not an error here.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts.input);
    }
    const onAbort = () => {
      why = "abort";
      kill();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", take(out));
    child.stderr?.on("data", take(err));
    child.on("error", (e: NodeJS.ErrnoException) => end(e.code === "ENOENT" ? 127 : 1, e.message));
    child.on("close", (code) => {
      if (why === "overflow") return end(1, "stdout maxBuffer length exceeded");
      // What a killed shell said on its way out (a job report, a partial line) is not the answer: the command ran too long.
      if (why === "timeout") return end(124, "timed out", true);
      if (why === "abort") return end(130, "stopped");
      end(code ?? 1);
    });
  });
