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
  | { type: "error"; code: "chat-unavailable" | "chat-failed" | "chat-busy"; message: string };

/** Which tools the model may use in a chat. Read-only is the default: a question should not edit files or run commands. */
export const CHAT_TOOL_MODES = ["read-only", "none"] as const;
export type ChatToolMode = (typeof CHAT_TOOL_MODES)[number];

/** What `read-only` allows: look at files, search, and read the web. Nothing that writes or runs. */
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch"] as const;

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  at: string;
  /** The skill the person picked for this message. `text` stays what they typed: the skill is only a prefix Claude Code resolves. */
  skill?: string;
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
}
