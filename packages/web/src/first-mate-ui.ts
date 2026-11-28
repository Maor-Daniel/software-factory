import type { FirstMateMessage, FirstMateView, PrimaryState } from "@factory/core";

/** How the first mate's state is shown on a badge. */
export const FIRST_MATE_STATE: Record<PrimaryState, { text: string; cls: string }> = {
  off: { text: "Off", cls: "badge-ghost" },
  starting: { text: "Starting", cls: "badge-soft badge-info" },
  "needs-you": { text: "Needs you", cls: "badge-soft badge-warning" },
  running: { text: "Running", cls: "badge-soft badge-success" },
};

/** What the first mate button says: who supervises, and when a first mate does, how it is. */
export function firstMateLabel(view: Pick<FirstMateView, "supervision" | "state"> | null): string {
  if (!view) return "First mate";
  return view.supervision === "first-mate" ? `First mate: ${FIRST_MATE_STATE[view.state].text.toLowerCase()}` : "First mate";
}

/** The most the server takes in one message. */
export const MAX_MESSAGE = 2000;

/** A message can be sent when a first mate is what supervises and there is something to say that is not too long. */
export function canSendMessage(view: Pick<FirstMateView, "supervision"> | null, text: string): boolean {
  const t = text.trim();
  return view?.supervision === "first-mate" && t.length > 0 && t.length <= MAX_MESSAGE;
}

/** What became of a message, in words. */
export function messageStateText(state: FirstMateMessage["state"]): string {
  return state === "replied" ? "Replied" : state === "read" ? "Read, no reply yet" : "Waiting to be read";
}

/** How many things need the person's attention in the first mate panel: its own dialog, and the workers' open questions. */
export function attentionCount(view: Pick<FirstMateView, "dialog" | "questions"> | null): number {
  return view ? view.questions.length + (view.dialog ? 1 : 0) : 0;
}
