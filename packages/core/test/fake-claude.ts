import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { readFixture } from "./fixtures";

export type FakeMode = "ok" | "secret-result" | "secret-file" | "no-result" | "error" | "hang" | "denied";

/**
 * A stand-in for `claude -p`. It replays the captured stream, writes the files the mode calls for into its working folder, and records its arguments.
 * Which mode it plays is read from FAKE_CLAUDE_MODE, and the arguments go to FAKE_CLAUDE_LOG, so a test can say what it was asked to do.
 */
export async function installFakeClaude(dir: string): Promise<string> {
  const stream = readFixture("claude-stream.read-only.jsonl").trim().split("\n");
  const file = path.join(dir, "fake-claude");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const mode = process.env.FAKE_CLAUDE_MODE || "ok";
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env) }) + "\\n");
const lines = ${JSON.stringify(stream)};
const out = (l) => process.stdout.write(l + "\\n");
for (const l of lines.slice(0, -1)) out(l);
out("this line is not json");
out(JSON.stringify({ type: "something_new", payload: 1 }));
const last = JSON.parse(lines[lines.length - 1]);
const KEY = "sk-ant-" + "a".repeat(30);
if (mode === "hang") { setInterval(() => {}, 1000); }
else {
  if (mode === "ok") fs.writeFileSync("email.md", "Hello\\n");
  if (mode === "secret-file") { fs.writeFileSync("email.md", "Hello\\n"); fs.writeFileSync("leak.md", "key " + KEY + "\\n"); fs.writeFileSync("blob.bin", Buffer.from([0, 1, 2, 3])); }
  if (mode === "secret-result") last.result = "the key is " + KEY;
  if (mode === "error") { last.is_error = true; last.subtype = "error_max_turns"; }
  if (mode === "denied") last.permission_denials = [{ tool_name: "Bash", tool_input: { command: "npm test" } }];
  if (mode !== "no-result") out(JSON.stringify(last));
  process.exit(mode === "no-result" ? 1 : 0);
}
`;
  await writeFile(file, script);
  await chmod(file, 0o755);
  return file;
}

/**
 * A stand-in `claude` for tests. It records each call (folder, arguments, and which API variables it could see) to `calls.log` and prints
 * the canned lines in `out.jsonl` (or the ones in `out.<n>.jsonl` for the n-th call), so the real chat code runs against real captured output.
 * A newline inside an argument is logged as the two characters backslash and n, so one call stays on one line.
 * `exit` holds an exit code and `stderr` a message for a run that fails. `slow` makes it print its first two lines and then wait.
 */
const SCRIPT = `#!/bin/bash
D="$FAKE_CLAUDE_DIR"
n=$(( $(wc -l < "$D/calls.log" 2>/dev/null || echo 0) + 1 ))
{ printf '%s|%s' "$PWD" "\${ANTHROPIC_API_KEY:-unset}"; for a in "$@"; do printf '\\t%s' "\${a//$'\\n'/\\\\n}"; done; printf '\\n'; } >> "$D/calls.log"
[ -e "$D/stderr" ] && cat "$D/stderr" >&2
f="$D/out.$n.jsonl"; [ -e "$f" ] || f="$D/out.jsonl"
if [ -e "$D/slow" ]; then echo $$ > "$D/pid"; head -n 2 "$f"; sleep 30; exit 0; fi
cat "$f"
[ -e "$D/exit" ] && exit $(cat "$D/exit")
exit 0
`;

export interface FakeClaude {
  bin: string;
  dir: string;
  env: NodeJS.ProcessEnv;
  calls: () => Promise<{ cwd: string; apiKey: string; args: string[] }[]>;
  say: (lines: object[], call?: number) => Promise<void>;
}

export async function fakeClaude(dir: string): Promise<FakeClaude> {
  const root = path.join(dir, "fake-claude");
  await mkdir(root, { recursive: true });
  const bin = path.join(root, "claude");
  await writeFile(bin, SCRIPT);
  await chmod(bin, 0o755);
  const say = async (lines: object[], call?: number) =>
    writeFile(path.join(root, call ? `out.${call}.jsonl` : "out.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  await say(answer("Hello there", "sess-1"));
  return {
    bin,
    dir: root,
    env: { PATH: process.env.PATH, FAKE_CLAUDE_DIR: root },
    say,
    calls: async () => {
      const text = await readFile(path.join(root, "calls.log"), "utf8").catch(() => "");
      return text
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [head = "", ...args] = l.split("\t");
          const [cwd = "", apiKey = ""] = head.split("|");
          return { cwd, apiKey, args };
        });
    },
  };
}

/** What Claude Code prints for a successful turn that says `text`. */
export function answer(text: string, session: string, cost = 0.01): object[] {
  const half = Math.ceil(text.length / 2);
  const delta = (t: string) => ({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } } });
  return [
    { type: "system", subtype: "init", session_id: session },
    delta(text.slice(0, half)),
    delta(text.slice(half)),
    { type: "assistant", message: { content: [{ type: "text", text }] } },
    { type: "result", subtype: "success", is_error: false, session_id: session, result: text, total_cost_usd: cost, stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 5 } },
  ];
}
