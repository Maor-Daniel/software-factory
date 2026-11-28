import { chmod, writeFile } from "node:fs/promises";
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
