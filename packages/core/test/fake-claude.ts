import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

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
