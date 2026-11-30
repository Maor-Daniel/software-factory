import { spawn } from "node:child_process";

export interface StreamOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Ends the whole process group when it aborts. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Ends the process when it has printed nothing for this long, so a hung one cannot hold its place until the ceiling. */
  idleMs?: number;
  /** Tells whether the process is working without printing, such as a long tool run: the idle limit waits while it is. */
  busy?: () => boolean;
  /** Told the process id once it is running, so the owner can write it down and sweep it up after a hard crash. */
  onPid?: (pid: number) => void;
  /** Total bytes of stdout allowed before the process is ended. */
  maxBytes?: number;
  onLine: (line: string) => void;
}

export interface StreamResult {
  code: number;
  stderr: string;
  /** Why the factory ended it, when it did. */
  ended: "timeout" | "idle" | "overflow" | "aborted" | null;
}

export type ChatSpawn = (bin: string, args: string[], opts: StreamOptions) => Promise<StreamResult>;

const STDERR_KEEP = 16 * 1024;
/** How long the pipes get to drain after the process has exited, before the turn is treated as over. */
const EXIT_GRACE_MS = 500;

/**
 * Runs a command and hands over its stdout one line at a time as it arrives. It never throws.
 * Same safety as `runCommand`: no stdin, no terminal, a process group of its own, and the whole group ends on abort, timeout or too much output,
 * so a process nobody owns cannot go on being paid for. The caller decides what ends it: the chat service keeps a turn running when the page is
 * closed, and uses `signal` for an explicit Stop and for shutdown.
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
      clearTimeout(idleTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      const tail = pending.trim();
      pending = "";
      if (tail !== "" && ended === null) opts.onLine(tail);
      resolve({ code, stderr: stderr.trim() === "" ? note : stderr.trim(), ended });
    };
    const onAbort = () => end("aborted");
    const timer = setTimeout(() => end("timeout"), opts.timeoutMs ?? 30 * 60_000);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      if (opts.idleMs === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => (opts.busy?.() ? touch() : end("idle")), opts.idleMs);
    };
    touch();
    if (child.pid !== undefined) opts.onPid?.(child.pid);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (ended !== null) return;
      touch();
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
    // A grandchild that escaped the group kill can hold the pipes open long after the process is gone, and `close` waits for them.
    // Once the process has exited the turn is over: give the pipes a moment to drain, then end the group again and stop waiting.
    child.on("exit", (code) => {
      setTimeout(() => {
        if (finished) return;
        kill();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code ?? 1);
      }, EXIT_GRACE_MS).unref();
    });
  });
