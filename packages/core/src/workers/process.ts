import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

export interface StreamSummary {
  session_id: string | null;
  turns: number;
  activity: string | null;
  /** What Claude wanted to do and was not allowed to, as `Tool: what`, from the final result. Nothing in a headless run can answer a permission prompt. */
  denials: string[];
  /** The final `result` message, when there was one. */
  result: { is_error: boolean; text: string; subtype: string | null } | null;
}

const base = (p: unknown) => (typeof p === "string" ? path.basename(p) : "");

function describe(tool: string, input: Record<string, unknown>): string {
  switch (tool) {
    case "Read":
      return `Reading ${base(input.file_path)}`.trim();
    case "Write":
    case "Edit":
      return `Writing ${base(input.file_path)}`.trim();
    case "Grep":
    case "Glob":
      return "Searching the files";
    case "WebSearch":
      return "Searching the web";
    case "WebFetch":
      return "Reading a web page";
    default:
      return "Working";
  }
}

/**
 * Folds one line of Claude Code's stream-json into what the app shows. A line that is not JSON, or a message type it does not know, is ignored,
 * so a change in the stream cannot stop a run.
 */
export function foldLine(sum: StreamSummary, line: string): void {
  let m: any;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (!m || typeof m !== "object") return;
  if (typeof m.session_id === "string") sum.session_id = m.session_id;
  if (m.type === "assistant" && Array.isArray(m.message?.content)) {
    sum.turns++;
    for (const part of m.message.content) {
      if (part?.type === "tool_use" && typeof part.name === "string") sum.activity = describe(part.name, part.input ?? {});
      else if (part?.type === "text") sum.activity = "Writing the answer";
    }
  } else if (m.type === "result") {
    sum.result = { is_error: m.is_error === true || (typeof m.subtype === "string" && m.subtype !== "success"), text: typeof m.result === "string" ? m.result : "", subtype: typeof m.subtype === "string" ? m.subtype : null };
    if (typeof m.num_turns === "number") sum.turns = m.num_turns;
    if (Array.isArray(m.permission_denials)) {
      sum.denials = m.permission_denials.slice(0, 20).map((d: any) => {
        const input = d?.tool_input ?? {};
        const what = [input.command, input.file_path, input.path, input.url, input.pattern].find((v) => typeof v === "string") as string | undefined;
        return `${typeof d?.tool_name === "string" ? d.tool_name : "A tool"}${what ? `: ${what.slice(0, 160)}` : ""}`;
      });
    }
  }
}

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** The raw stream is kept here, line by line, as it came. */
  transcript: string;
  onUpdate?: (s: StreamSummary) => void;
}
export interface Running {
  done: Promise<{ summary: StreamSummary; code: number; why: "timeout" | "cancelled" | null; stderr: string }>;
  cancel(): void;
}

/**
 * Starts Claude Code headless and follows its output while it runs. It gets no stdin and runs in a group of its own, so a timeout or a cancel
 * ends it and whatever it started. This is `runCommand`'s way of running a command, kept apart because a run lasts minutes and is followed as it goes.
 */
export function runClaude(o: RunOptions): Running {
  const summary: StreamSummary = { session_id: null, turns: 0, activity: null, denials: [], result: null };
  let why = null as "timeout" | "cancelled" | null;
  let kill: () => void = () => {};
  const done = (async () => {
    await mkdir(path.dirname(o.transcript), { recursive: true });
    const log = createWriteStream(o.transcript, { flags: "a", mode: 0o600 });
    return await new Promise<{ summary: StreamSummary; code: number; why: "timeout" | "cancelled" | null; stderr: string }>((resolve) => {
      let stderr = "";
      let buf = "";
      let child: ReturnType<typeof spawn>;
      const finish = (code: number, note = "") =>
        log.end(() => resolve({ summary, code, why, stderr: stderr.trim() === "" ? note : stderr.slice(-2000) }));
      try {
        child = spawn(o.bin, o.args, { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (e) {
        return finish(1, (e as Error).message);
      }
      kill = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      // A cancel that came before the process existed ends it as soon as it does.
      if (why !== null) kill();
      const timer = setTimeout(() => {
        why = "timeout";
        kill();
      }, o.timeoutMs);
      const take = (line: string) => {
        if (line.trim() === "") return;
        log.write(`${line}\n`);
        foldLine(summary, line);
        o.onUpdate?.(summary);
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) take(l);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      child.on("error", (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        finish(e.code === "ENOENT" ? 127 : 1, e.message);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        take(buf);
        finish(code ?? 1);
      });
    });
  })();
  return {
    done,
    cancel: () => {
      why = why ?? "cancelled";
      kill();
    },
  };
}
