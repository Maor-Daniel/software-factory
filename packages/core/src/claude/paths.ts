import { homedir } from "node:os";
import path from "node:path";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";

/**
 * What the factory carries from a Claude Code account: the global instructions file, agents and slash commands.
 * Skills are managed by the skills module, and plugins and settings are only shown.
 */
export type ItemKind = "claude-md" | "agent" | "command";

export const CLAUDE_MD_ID = "claude-md";

/** One path segment of an agent or command name. Starting with a letter or digit keeps `..` and hidden names out. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const MAX_COMMAND_DEPTH = 4;

export interface ItemRef {
  /** `claude-md`, `agent:<name>` or `command:<path>`. Stable, and safe to put in a URL after encoding. */
  id: string;
  kind: ItemKind;
  /** What a person calls it: CLAUDE.md, the agent's name, or the command's path. */
  name: string;
  /** The file's place under the Claude config folder, and under the factory's own `claude` folder. Forward slashes. */
  rel: string;
}

/** Claude Code's config folder: $CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(homedir(), ".claude");
}

export interface AccountContext {
  home: FactoryHome;
  /** The Claude config folder of the account this machine is signed in to. */
  configDir: string;
}

function invalid(message: string): FactoryError {
  return new FactoryError("account-invalid", message);
}

function segments(name: string, max: number): string[] {
  const parts = name.split("/");
  if (parts.length > max || parts.some((p) => !SEGMENT.test(p))) {
    throw invalid(`Invalid name: ${name}. Use letters, digits, dots, dashes and underscores${max > 1 ? ", with / between folders" : ""}`);
  }
  return parts;
}

export function itemRef(kind: ItemKind, name: string): ItemRef {
  if (kind === "claude-md") return { id: CLAUDE_MD_ID, kind, name: "CLAUDE.md", rel: "CLAUDE.md" };
  const parts = segments(name, kind === "agent" ? 1 : MAX_COMMAND_DEPTH);
  const joined = parts.join("/");
  return {
    id: `${kind}:${joined}`,
    kind,
    name: joined,
    rel: kind === "agent" ? `agents/${joined}.md` : `commands/${joined}.md`,
  };
}

export function parseItemId(id: string): ItemRef {
  if (id === CLAUDE_MD_ID) return itemRef("claude-md", "");
  const colon = id.indexOf(":");
  const kind = colon === -1 ? "" : id.slice(0, colon);
  if (kind === "agent" || kind === "command") return itemRef(kind, id.slice(colon + 1));
  throw invalid(`Unknown item: ${id}`);
}

/** The factory's copy of an item. The factory's folder mirrors the account's, so the layout explains itself. */
export function storePathFor(ctx: AccountContext, ref: ItemRef): string {
  return ctx.home.resolve("claude", ...ref.rel.split("/"));
}

export function targetPathFor(ctx: AccountContext, ref: ItemRef): string {
  const target = path.join(ctx.configDir, ...ref.rel.split("/"));
  // The id was validated, so this cannot happen. It is checked anyway because a write goes to this path.
  if (!target.startsWith(`${ctx.configDir}${path.sep}`)) throw invalid(`Not inside the Claude config folder: ${ref.rel}`);
  return target;
}

/** The key the install record uses. Skills use `global/<name>` and `project:<name>/<name>`, so these cannot collide with them. */
export function lockKeyFor(ref: ItemRef): string {
  return `account/${ref.id}`;
}
