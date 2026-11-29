import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";

/**
 * The hook that keeps the worker in its folders. Claude Code runs it before every Write, Edit, Read, Glob, Grep and Bash call and refuses the call when it
 * exits with 2. It is plain JavaScript run by `node`, so it needs nothing from the factory at run time, and it is tested by running it.
 *
 * Write and Edit may only touch the deck folder, never the skill's folder. Read, Glob and Grep may only look inside the deck or the skill folder. Bash may not name a path outside the two folders, use `..`
 * or `~`. A command that hides a path in a variable or a script is out of its reach: the command allowlist and the working folder
 * are the other two layers, and the risk is named in the README.
 */
export const CONFINE_SCRIPT = `import path from "node:path";
import { realpathSync } from "node:fs";

const [deck, skill] = process.argv.slice(2);
const SYSTEM = ["/usr/", "/bin/", "/sbin/", "/opt/homebrew/", "/System/", "/Library/", "/private/etc/"];
const SAFE_FILES = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"]);

function real(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}
const inside = (child, root) => child === root || child.startsWith(root + path.sep);
const deckReal = real(deck);
const skillReal = real(skill);

function deny(reason) {
  process.stderr.write(reason + "\\n");
  process.exit(2);
}

let raw = "";
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  let call;
  try {
    call = JSON.parse(raw);
  } catch {
    return deny("The safety hook could not read the call, so it was refused.");
  }
  const tool = call.tool_name;
  const input = call.tool_input ?? {};
  if (tool === "Write" || tool === "Edit" || tool === "NotebookEdit") {
    const target = input.file_path ?? input.notebook_path;
    if (typeof target !== "string" || target === "") return deny("No file path was given.");
    const abs = real(path.isAbsolute(target) ? target : path.join(deck, target));
    if (!inside(abs, deckReal)) return deny("Writing is only allowed inside the deck project folder: " + deck);
    return;
  }
  if (tool === "Read" || tool === "Glob" || tool === "Grep") {
    const patterns = [tool === "Glob" ? input.pattern : undefined, tool === "Grep" ? input.glob : undefined].filter((v) => typeof v === "string");
    for (const pat of patterns) {
      if (pat.includes("..") || pat.includes("{") || pat.startsWith("~")) return deny("A pattern may not use .., { or ~ to leave the project folder.");
    }
    const targets = [input.file_path, input.path, ...patterns.filter((pat) => path.isAbsolute(pat))];
    for (const target of targets) {
      if (target === undefined || target === "") continue;
      if (typeof target !== "string") return deny("A path must be text.");
      const abs = real(path.isAbsolute(target) ? target : path.join(deck, target));
      if (!inside(abs, deckReal) && !inside(abs, skillReal)) return deny("Reading is only allowed inside the deck project folder or the skill folder, not " + target);
    }
    return;
  }
  if (tool === "Bash") {
    const cmd = String(input.command ?? "");
    if (/(^|[\\s"'=:(;|&\`/])\\.\\.(\\/|$|[\\s"'\`;|&)])/.test(cmd)) return deny("A command may not use .. to leave the project folder.");
    if (/(^|[\\s"'=(;|&\`])~/.test(cmd) || /\\$\\{?HOME\\b/.test(cmd)) return deny("A command may not use ~ or HOME. Use paths inside the project folder.");
    const tokens = cmd.matchAll(/(?:^|[\\s"'=(;|&\`])(\\/[^\\s"'\`;|&<>()]*)/g);
    for (const m of tokens) {
      const p = m[1];
      if (SAFE_FILES.has(p) || SYSTEM.some((s) => p.startsWith(s))) continue;
      const abs = real(p);
      if (inside(abs, deckReal) || inside(abs, skillReal)) continue;
      return deny("A command may only name paths inside the deck project folder or the skill folder, not " + p);
    }
  }
});
`;

/** Writes the hook next to the worker's prompt. It is ours, rewritten every run, and not for the person to edit. */
export async function writeConfineScript(home: FactoryHome): Promise<string> {
  const file = home.resolve(".local", "presentations", "worker", "confine.mjs");
  await atomicWrite(file, CONFINE_SCRIPT);
  return file;
}

/** The settings JSON for `--settings` that wires the hook up for the tools it watches. */
export function hookSettings(script: string, deckDir: string, skillDir: string): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const command = `node ${q(script)} ${q(deckDir)} ${q(skillDir)}`;
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Write|Edit|NotebookEdit|Read|Glob|Grep|Bash", hooks: [{ type: "command", command }] }] } });
}
