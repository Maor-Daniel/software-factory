import type { ChatEvent } from "./types";

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Reads Claude Code's `--output-format stream-json --include-partial-messages` lines and says what happened as ChatEvents.
 * This is the only place that knows that format (contract: docs/adapter-contracts.md). It is deliberately forgiving:
 * a line it does not know, or cannot read, says nothing, so a CLI upgrade that adds event types does not break chat.
 */
export class StreamParser {
  private sawDelta = false;
  private sawText = false;
  /** The tool-use blocks seen so far, by the id the matching result will carry. */
  private readonly tools = new Map<string, string>();

  /** Whether any answer text came through, in whatever form. */
  get hadText(): boolean {
    return this.sawText;
  }

  parse(line: string): ChatEvent[] {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isObj(raw)) return [];
    switch (raw.type) {
      case "system":
        return this.system(raw);
      case "stream_event":
        return this.streamEvent(raw);
      case "assistant":
        return this.assistant(raw);
      case "user":
        return this.toolResults(raw);
      case "rate_limit_event":
        return this.limit(raw);
      case "result":
        return this.result(raw);
      default:
        return [];
    }
  }

  private system(raw: Json): ChatEvent[] {
    if (raw.subtype === "init") return [{ type: "session", conversation: "", session_id: str(raw.session_id) }];
    if (raw.subtype === "status") {
      const status = str(raw.status);
      return status ? [{ type: "status", status }] : [];
    }
    return [];
  }

  private streamEvent(raw: Json): ChatEvent[] {
    const ev = raw.event;
    if (!isObj(ev) || str(raw.parent_tool_use_id) !== null) return [];
    if (ev.type === "content_block_delta" && isObj(ev.delta) && ev.delta.type === "text_delta") {
      const text = str(ev.delta.text);
      if (!text) return [];
      this.sawDelta = true;
      this.sawText = true;
      return [{ type: "text", text }];
    }
    if (ev.type === "content_block_start" && isObj(ev.content_block) && ev.content_block.type === "tool_use") {
      return this.toolStart(ev.content_block);
    }
    // A new piece of text after an earlier one (the words said after a tool ran) starts a new paragraph, instead of running on from the last word.
    if (ev.type === "content_block_start" && isObj(ev.content_block) && ev.content_block.type === "text" && this.sawText) return [{ type: "text", text: "\n\n" }];
    return [];
  }

  private toolStart(block: Json): ChatEvent[] {
    const id = str(block.id);
    const name = str(block.name);
    if (!id || !name || this.tools.has(id)) return [];
    this.tools.set(id, name);
    return [{ type: "tool", id, name, status: "running" }];
  }

  /** The finished message. When no partial text came before it (an older CLI, or partial output off), its text is the answer. */
  private assistant(raw: Json): ChatEvent[] {
    if (str(raw.parent_tool_use_id) !== null || !isObj(raw.message) || !Array.isArray(raw.message.content)) return [];
    const out: ChatEvent[] = [];
    for (const block of raw.message.content) {
      if (!isObj(block)) continue;
      if (block.type === "tool_use") out.push(...this.toolStart(block));
      else if (block.type === "text" && !this.sawDelta) {
        const text = str(block.text);
        if (text) {
          this.sawText = true;
          out.push({ type: "text", text });
        }
      }
    }
    return out;
  }

  private toolResults(raw: Json): ChatEvent[] {
    if (!isObj(raw.message) || !Array.isArray(raw.message.content)) return [];
    const out: ChatEvent[] = [];
    for (const block of raw.message.content) {
      if (!isObj(block) || block.type !== "tool_result") continue;
      const id = str(block.tool_use_id);
      const name = id ? this.tools.get(id) : undefined;
      if (id && name) out.push({ type: "tool", id, name, status: block.is_error === true ? "failed" : "done" });
    }
    return out;
  }

  private limit(raw: Json): ChatEvent[] {
    const info = raw.rate_limit_info;
    if (!isObj(info)) return [];
    const status = str(info.status);
    return status ? [{ type: "limit", status, kind: str(info.rateLimitType), resets_at: num(info.resetsAt) }] : [];
  }

  private result(raw: Json): ChatEvent[] {
    const out: ChatEvent[] = [];
    const answer = str(raw.result);
    if (raw.is_error === true) {
      // The reason is in `result` for some failures and in the `errors` list for others (a session that is gone, for one).
      const listed = Array.isArray(raw.errors) ? raw.errors.filter((e): e is string => typeof e === "string").join(" ") : "";
      return [{ type: "error", code: "chat-failed", message: answer?.trim() || listed.trim() || "Claude Code stopped with an error" }];
    }
    // Nothing streamed and nothing in a message: the result line is all there is.
    if (!this.sawText && answer) {
      this.sawText = true;
      out.push({ type: "text", text: answer });
    }
    const usage = isObj(raw.usage) ? raw.usage : {};
    out.push({
      type: "done",
      cost_usd: num(raw.total_cost_usd),
      input_tokens: num(usage.input_tokens),
      output_tokens: num(usage.output_tokens),
      stop_reason: str(raw.stop_reason),
    });
    return out;
  }
}
