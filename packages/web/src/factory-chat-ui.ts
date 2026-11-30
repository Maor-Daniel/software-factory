import type { ApprovalView, ChatChange, ChatEvent, ChatSkill, ChatToolMode, FactoryChatMessage } from "@factory/core";

export interface UiTool {
  id: string;
  name: string;
  status: "running" | "done" | "failed";
}

/** A change Claude asked to make: waiting for an answer while `outcome` is null, and what became of it afterwards. */
export interface UiApproval {
  id: string;
  path: string;
  /** What Claude proposes. Null for one read back from an earlier turn, which only remembers how it ended. */
  view: ApprovalView | null;
  outcome: ChatChange["outcome"] | null;
  /** The record Undo uses, when it was saved. */
  change: string | null;
  action: "created" | "edited" | null;
}

export interface UiMessage {
  key: string;
  role: "user" | "assistant";
  text: string;
  /** The skill the person ran this message with. */
  skill: string | null;
  /** The project files attached to this message. */
  files: string[];
  /** On an answer: the changes Claude asked to make while writing it. */
  approvals: UiApproval[];
  tools: UiTool[];
  /** Why the turn ended badly, shown under what was said. */
  error: string | null;
  /** Still being written. */
  streaming: boolean;
}

export interface ChatView {
  conversation: string | null;
  messages: UiMessage[];
  /** What Claude Code says it is doing before the first word, e.g. "requesting". */
  status: string | null;
  /** The subscription's limit state, when Claude Code reported one that is not simply fine. */
  limit: string | null;
  cost_usd: number | null;
  busy: boolean;
}

export const EMPTY_VIEW: ChatView = { conversation: null, messages: [], status: null, limit: null, cost_usd: null, busy: false };

let counter = 0;
const nextKey = () => `m${++counter}`;

/** A conversation read back from disk. */
export function fromStored(conversation: string, stored: FactoryChatMessage[]): ChatView {
  return {
    ...EMPTY_VIEW,
    conversation,
    messages: stored.map((m) => ({ key: nextKey(), role: m.role, text: m.text, skill: m.skill ?? null, files: m.files ?? [], approvals: (m.changes ?? []).map(fromChange), tools: [], error: null, streaming: false })),
  };
}

const fromChange = (c: ChatChange): UiApproval => ({ id: c.id, path: c.path, view: null, outcome: c.outcome, change: c.change ?? null, action: c.action ?? null });

/** The person sent a message: it shows at once, with an empty answer waiting under it. */
export function startTurn(view: ChatView, prompt: string, skill: string | null = null, files: string[] = []): ChatView {
  return {
    ...view,
    busy: true,
    status: null,
    cost_usd: null,
    messages: [
      ...view.messages,
      { key: nextKey(), role: "user", text: prompt, skill, files, approvals: [], tools: [], error: null, streaming: false },
      { key: nextKey(), role: "assistant", text: "", skill: null, files: [], approvals: [], tools: [], error: null, streaming: true },
    ],
  };
}

/** A turn that is over leaves no change waiting: nobody can answer it any more, so it did not happen. */
const settled = (m: UiMessage): UiMessage => (m.approvals.some((a) => a.outcome === null) ? { ...m, approvals: m.approvals.map((a) => (a.outcome === null ? { ...a, outcome: "expired" as const } : a)) } : m);

function lastAnswer(view: ChatView, change: (m: UiMessage) => UiMessage): ChatView {
  const i = view.messages.length - 1;
  const last = view.messages[i];
  if (!last || last.role !== "assistant") return view;
  return { ...view, messages: [...view.messages.slice(0, i), change(last)] };
}

/** Folds one event of the answer into what is shown. Pure, so it is tested without a page. */
export function applyEvent(view: ChatView, event: ChatEvent): ChatView {
  switch (event.type) {
    case "session":
      return { ...view, conversation: event.conversation };
    case "status":
      return { ...view, status: event.status };
    case "text":
      return lastAnswer({ ...view, status: null }, (m) => ({ ...m, text: m.text + event.text }));
    case "tool":
      return lastAnswer(view, (m) => {
        const known = m.tools.some((t) => t.id === event.id);
        const tool: UiTool = { id: event.id, name: event.name, status: event.status };
        return { ...m, tools: known ? m.tools.map((t) => (t.id === event.id ? tool : t)) : [...m.tools, tool] };
      });
    case "approval":
      return lastAnswer(view, (m) => (m.approvals.some((a) => a.id === event.approval.id) ? m : { ...m, approvals: [...m.approvals, { id: event.approval.id, path: event.approval.path, view: event.approval, outcome: null, change: null, action: null }] }));
    case "approval_resolved":
      return lastAnswer(view, (m) => {
        const done: UiApproval = { id: event.id, path: event.path, view: null, outcome: event.outcome, change: event.change ?? null, action: event.action ?? null };
        const known = m.approvals.some((a) => a.id === event.id);
        return { ...m, approvals: known ? m.approvals.map((a) => (a.id === event.id ? { ...a, outcome: done.outcome, change: done.change, action: done.action } : a)) : [...m.approvals, done] };
      });
    case "limit":
      return { ...view, limit: event.status === "allowed" ? null : limitText(event) };
    case "done":
      return lastAnswer({ ...view, busy: false, status: null, cost_usd: event.cost_usd }, (m) => settled({ ...m, streaming: false }));
    case "error":
      return lastAnswer({ ...view, busy: false, status: null }, (m) => settled({ ...m, streaming: false, error: event.message }));
  }
}

/** A turn that began elsewhere (before a reload, in another tab) is now being watched: its answer is empty and filling up again from the first event. */
export function resumeTurn(view: ChatView): ChatView {
  const last = view.messages[view.messages.length - 1];
  const waiting: UiMessage = { key: nextKey(), role: "assistant", text: "", skill: null, files: [], approvals: [], tools: [], error: null, streaming: true };
  return { ...view, busy: true, status: null, messages: last?.role === "assistant" && last.streaming ? view.messages : [...view.messages, waiting] };
}

/** Adds the changes the server says are waiting, for a page that was opened or reloaded mid-turn: the server, not the stream, is what knows. */
export function withPending(view: ChatView, pending: ApprovalView[]): ChatView {
  return pending.reduce((v, approval) => applyEvent(v, { type: "approval", approval }), view);
}

/** How many changes in the thread are waiting for a yes or no. */
export function waitingCount(view: ChatView): number {
  return view.messages.reduce((n, m) => n + m.approvals.filter((a) => a.outcome === null).length, 0);
}

/** The answer ended without a done or error: the connection dropped, or the person stopped it. */
export function endTurn(view: ChatView, error: string | null): ChatView {
  return lastAnswer({ ...view, busy: false, status: null }, (m) => settled({ ...m, streaming: false, error: m.error ?? error }));
}

export function limitText(e: Extract<ChatEvent, { type: "limit" }>): string {
  const window = e.kind === "five_hour" ? "the 5 hour window" : e.kind ? `the ${e.kind.replaceAll("_", " ")} limit` : "the usage limit";
  const when = e.resets_at ? ` Resets ${new Date(e.resets_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : "";
  return `Claude is ${e.status.replaceAll("_", " ")} for ${window}.${when}`;
}

export const TOOL_LABEL: Record<string, string> = {
  Read: "Read a file",
  Grep: "Searched files",
  Glob: "Listed files",
  WebSearch: "Searched the web",
  WebFetch: "Read a page",
  Write: "Wrote a file",
  Edit: "Edited a file",
  Bash: "Ran a command",
  Skill: "Followed a skill",
};

export const toolLabel = (name: string): string => TOOL_LABEL[name] ?? name;

export function costText(usd: number | null): string | null {
  if (usd === null) return null;
  return usd < 0.01 ? "under 0.01 USD" : `${usd.toFixed(2)} USD`;
}

/** Whether the page is near enough to the bottom that new words should keep it there. */
export function nearBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, slack = 80): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
}

export type ToolChoice = ChatToolMode;
export const TOOL_CHOICES: { id: ToolChoice; label: string; hint: string }[] = [
  { id: "read-only", label: "Read files and search the web", hint: "Cannot edit files or run commands" },
  { id: "ask-edit", label: "Ask me before changing files", hint: "Claude can propose new files and edits. Nothing is saved until you allow it" },
  { id: "none", label: "Answer only", hint: "No tools at all" },
];

/** What can be chosen where the chat is. Changing files needs a project folder, so the factory-wide chat does not offer it. */
export const toolChoicesFor = (inProject: boolean): typeof TOOL_CHOICES => TOOL_CHOICES.filter((t) => inProject || t.id !== "ask-edit");

/** What follows a leading slash while the person is still typing a skill name, or null when the box is not asking for a skill. */
export function slashQuery(draft: string): string | null {
  const m = /^\/([A-Za-z0-9._-]*)$/.exec(draft);
  return m ? (m[1] as string) : null;
}

/** The skills whose name or description matches, names that start with the query first. */
export function matchSkills(skills: ChatSkill[], query: string): ChatSkill[] {
  const q = query.trim().toLowerCase();
  if (q === "") return skills;
  const rank = (s: ChatSkill) => (s.name.toLowerCase().startsWith(q) ? 0 : s.name.toLowerCase().includes(q) ? 1 : s.description.toLowerCase().includes(q) ? 2 : 3);
  return skills
    .filter((s) => rank(s) < 3)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
