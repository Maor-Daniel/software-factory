/**
 * What the factory tells the browser about a chat turn. A small stable shape of our own: Claude Code's raw JSON never leaves `stream.ts`.
 */
export type ChatEvent =
  | { type: "session"; conversation: string; session_id: string | null }
  | { type: "status"; status: string }
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; status: "running" | "done" | "failed" }
  | { type: "limit"; status: string; kind: string | null; resets_at: number | null }
  | { type: "done"; cost_usd: number | null; input_tokens: number | null; output_tokens: number | null; stop_reason: string | null }
  | { type: "approval"; approval: ApprovalView }
  | ({ type: "approval_resolved" } & ChatChange)
  | { type: "error"; code: "chat-unavailable" | "chat-failed" | "chat-busy"; message: string };

/** Which tools the model may use in a chat. Read-only is the default: a question should not edit files or run commands. */
export const CHAT_TOOL_MODES = ["read-only", "ask-edit", "none"] as const;
export type ChatToolMode = (typeof CHAT_TOOL_MODES)[number];

/** A change Claude asks to make to a file, waiting for a person to say yes or no. */
export interface ApprovalView {
  /** The tool call's id. */
  id: string;
  conversation: string;
  tool: "Write" | "Edit";
  /** Relative to the project folder. */
  path: string;
  /** The file is there now. */
  exists: boolean;
  /** The file as it is now, or null when it is new. */
  before: string | null;
  /** The file as it would be if this is allowed. */
  after: string;
  /** Why the change cannot be made as asked, when it cannot. */
  problem?: string;
  at: string;
}

/** What became of one change Claude asked to make. Kept with the answer, so the thread can show it again later. */
export interface ChatChange {
  id: string;
  path: string;
  outcome: "saved" | "denied" | "expired" | "failed";
  /** The record to undo it with, when it was saved. */
  change?: string;
  action?: "created" | "edited";
}

/** What `read-only` allows: look at files, search, and read the web. Nothing that writes or runs. */
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch"] as const;

/** What `ask-edit` adds: Write and Edit, each of which waits for a person's yes. */
export const EDIT_TOOLS = ["Write", "Edit"] as const;

/** What kind of conversation this is. A worker's conversation (a presentation, a dream) is kept apart from the chats people start themselves. */
export const CHAT_KINDS = ["chat", "presentation", "dreamer"] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];

/**
 * A turn run by a named agent with its own tools, working folder and safety hook, instead of the read-only chat. Only code inside the factory
 * builds one: the chat routes never accept it from the browser.
 */
export interface ChatWorkerSpec {
  kind: Exclude<ChatKind, "chat">;
  /** The agent's name, and its definition as the JSON `--agents` takes. */
  agent: string;
  agentsJson: string;
  cwd: string;
  /** More folders the agent may read, such as the skill's own. None by default. */
  addDirs?: string[];
  tools: string[];
  allowedTools: string[];
  /** A settings JSON string, used for the hook that keeps the agent inside its folders. A worker with no tool that writes or runs needs no hook. */
  settingsJson?: string;
  /** Run without the chat instructions: they are written for a chat, not for this worker. */
  skipInstructions?: boolean;
  /** The longest this worker's turn may take, where the chat's own limit is not right for it. */
  timeoutMs?: number;
}

export interface FactoryChatMessage {
  role: "user" | "assistant";
  text: string;
  at: string;
  /** The skill the person picked for this message. `text` stays what they typed: the skill is only a prefix Claude Code resolves. */
  skill?: string;
  /** The project files the person attached to this message, relative to the project folder. */
  files?: string[];
  /** On an answer: what happened to the changes Claude asked to make while writing it. */
  changes?: ChatChange[];
}

export interface ChatMeta {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  /** The registered project whose checkout the chat runs in, or null for the neutral folder. */
  project: string | null;
  tools: ChatToolMode;
  /** Claude Code's own session id, which follow-up turns resume. */
  session_id: string | null;
  cost_usd: number;
  turns: number;
  /** Absent on conversations made before workers existed, which are all chats. */
  kind?: ChatKind;
}
