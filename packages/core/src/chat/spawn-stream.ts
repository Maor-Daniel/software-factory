import { spawn } from "node:child_process";

export interface StreamOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Ends the whole process group when it aborts. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Total bytes of stdout allowed before the process is ended. */
  maxBytes?: number;
  onLine: (line: string) => void;
}

export interface StreamResult {
  code: number;
  stderr: string;
  /** Why the factory ended it, when it did. */
  ended: "timeout" | "overflow" | "aborted" | null;
}

export type ChatSpawn = (bin: string, args: string[], opts: StreamOptions) => Promise<StreamResult>;

const STDERR_KEEP = 16 * 1024;

/**
 * Runs a command and hands over its stdout one line at a time as it arrives. It never throws.
 * Same safety as `runCommand`: no stdin, no terminal, a process group of its own, and the whole group ends on abort, timeout or too much output,
 * so a closed browser tab cannot leave a paid generation running.
 */
export const spawnStreaming: ChatSpawn = (bin, args, opts) =>
  new Promise((resolve) => {
    const limit = opts.maxBytes ?? 64 * 1024 * 1024;
    let ended: StreamResult["ended"] = null;
    let finished = false;
    let size = 0;
    let pending = "";
    let stderr = "";

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      return resolve({ code: 1, stderr: (e as Error).message, ended: null });
    }
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const end = (why: NonNullable<StreamResult["ended"]>) => {
      ended ??= why;
      kill();
    };
    const finish = (code: number, note = "") => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const tail = pending.trim();
      pending = "";
      if (tail !== "" && ended === null) opts.onLine(tail);
      resolve({ code, stderr: stderr.trim() === "" ? note : stderr.trim(), ended });
    };
    const onAbort = () => end("aborted");
    const timer = setTimeout(() => end("timeout"), opts.timeoutMs ?? 30 * 60_000);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (ended !== null) return;
      size += Buffer.byteLength(chunk);
      if (size > limit) return end("overflow");
      pending += chunk;
      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (line !== "") opts.onLine(line);
        nl = pending.indexOf("\n");
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP);
    });
    child.on("error", (e: NodeJS.ErrnoException) => finish(e.code === "ENOENT" ? 127 : 1, e.message));
    child.on("close", (code) => finish(code ?? 1));
  });
