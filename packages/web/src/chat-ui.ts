import type { WorkspaceChatMessage } from "@factory/core";

/** A message the person just sent, shown at once and kept until the server has it. */
export interface PendingMessage {
  text: string;
  /** How many identical user messages the server already had, so the echo is found without comparing clocks. */
  baseline: number;
  state: "sending" | "failed";
}

export const MAX_MESSAGE_CHARS = 20_000;

/** Close enough to the end that new text should keep the view pinned to it. */
export function isNearBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, threshold = 80): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

/** The counter is noise until the person is close to the limit. */
export function showCounter(length: number, max = MAX_MESSAGE_CHARS): boolean {
  return length >= max * 0.8;
}

const countUser = (messages: WorkspaceChatMessage[], text: string) => messages.filter((m) => m.role === "user" && m.text === text).length;

export function newPending(messages: WorkspaceChatMessage[], text: string): PendingMessage {
  return { text, baseline: countUser(messages, text), state: "sending" };
}

/** The pending message, or null once the server's own copy of it has arrived (so it is never shown twice). */
export function visiblePending(messages: WorkspaceChatMessage[], pending: PendingMessage | null): PendingMessage | null {
  if (!pending) return null;
  return countUser(messages, pending.text) > pending.baseline ? null : pending;
}

/** What a permission refusal note says Claude wanted to do, or null when the note is something else. */
export function parseDenial(text: string): { items: string[] } | null {
  const lines = text.split("\n");
  if (!lines[0]?.startsWith("Claude wanted to do something that needs your permission")) return null;
  const items = lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
  return { items };
}

/** The notes the factory writes when a run is stopped by the person or by the time limit. */
export function isStoppedNote(text: string): boolean {
  return text === "Stopped." || text.startsWith("Stopped after ");
}

const valid = (iso: string) => iso !== "" && !Number.isNaN(Date.parse(iso));
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "14:05", in the person's own time. Empty when the message has no usable time. */
export function timeLabel(iso: string): string {
  return valid(iso) ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}

/** "Today", "Yesterday", or a date. */
export function dayLabel(iso: string, now: Date = new Date()): string {
  if (!valid(iso)) return "";
  const d = new Date(iso);
  if (sameDay(d, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** Short age for the chats list: "now", "5m", "3h", then a day label. */
export function ageLabel(iso: string, now: Date = new Date()): string {
  if (!valid(iso)) return "";
  const mins = Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  if (mins < 60 * 24 && sameDay(new Date(iso), now)) return `${Math.floor(mins / 60)}h`;
  return dayLabel(iso, now);
}

/** "42s", "3m 05s". Never negative, as the clocks of the browser and the server can differ a little. */
export function elapsedLabel(fromMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export type ThreadItem = { kind: "day"; label: string } | { kind: "message"; index: number; message: WorkspaceChatMessage };

/** The messages in order, with a day heading before the first message of each day. */
export function threadItems(messages: WorkspaceChatMessage[], now: Date = new Date()): ThreadItem[] {
  const out: ThreadItem[] = [];
  let last = "";
  messages.forEach((message, index) => {
    const label = dayLabel(message.at, now);
    if (label !== "" && label !== last) out.push({ kind: "day", label });
    if (label !== "") last = label;
    out.push({ kind: "message", index, message });
  });
  return out;
}

export const EXAMPLE_PROMPTS = ["Summarize what is in this folder", "Find anything that looks unfinished or broken", "Explain how this project is organized"] as const;
