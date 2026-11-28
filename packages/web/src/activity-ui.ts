import type { ActivityEvent, CiStateName, Tone } from "@factory/core";
import { subscribe } from "./api";

export const TONE: Record<Tone, string> = {
  success: "badge-soft badge-success",
  failure: "badge-soft badge-error",
  warning: "badge-soft badge-warning",
  info: "badge-soft badge-info",
  neutral: "badge-ghost",
};

export const TONE_DOT: Record<Tone, string> = {
  success: "status-success",
  failure: "status-error",
  warning: "status-warning",
  info: "status-info",
  neutral: "status-neutral",
};

export const SOURCE_LABEL = { ci: "GitHub Actions", factory: "Factory" } as const;

export type Filter = "all" | "ci" | "factory";

export const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "ci", label: "GitHub Actions" },
  { id: "factory", label: "Factory" },
];

export function filterEvents(events: ActivityEvent[], filter: Filter): ActivityEvent[] {
  return filter === "all" ? events : events.filter((e) => e.source === filter);
}

export interface StateUi {
  text: string;
  cls: string;
  /** What to do about it, when there is something to do. */
  hint: string | null;
}

export const CI_STATE: Record<CiStateName, StateUi> = {
  ok: { text: "Up to date", cls: "badge-soft badge-success", hint: null },
  stale: { text: "Updating", cls: "badge-soft badge-info", hint: null },
  never: { text: "Not read yet", cls: "badge-ghost", hint: null },
  "rate-limited": { text: "Rate limited", cls: "badge-soft badge-warning", hint: "GitHub asked to wait. Whatever was read before stays on this page, and it reads again by itself afterwards." },
  "signed-out": { text: "gh signed out", cls: "badge-soft badge-error", hint: "Run `gh auth login` in a terminal, then press Refresh." },
  "gh-missing": { text: "gh missing", cls: "badge-soft badge-error", hint: "Install the GitHub CLI (gh), then press Refresh." },
  "not-found": { text: "Repository not found", cls: "badge-soft badge-error", hint: "This account may not be able to see the repository." },
  error: { text: "Could not read", cls: "badge-soft badge-warning", hint: "Press Refresh to try again." },
  "no-github": { text: "Not on GitHub", cls: "badge-ghost", hint: null },
};

/** Only an address on github.com for a run or a pull request is ever turned into a link, whatever the server sent. */
export function safeGithubUrl(url: string | null | undefined): string | null {
  return url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:actions\/runs|pull)\/\d+$/.test(url) ? url : null;
}

export function repoUrl(repo: string | null): string | null {
  return repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}` : null;
}

export function timeAgo(iso: string | null, now: number = Date.now()): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Local calendar day of an event, as a heading. */
export function dayLabel(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  const today = new Date(now);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((midnight(today) - midnight(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

export function groupByDay(events: ActivityEvent[], now: number = Date.now()): { day: string; events: ActivityEvent[] }[] {
  const groups: { day: string; events: ActivityEvent[] }[] = [];
  for (const e of events) {
    const day = dayLabel(e.ts, now);
    const last = groups.at(-1);
    if (last?.day === day) last.events.push(e);
    else groups.push({ day, events: [e] });
  }
  return groups;
}

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Call `onChange` whenever the server says GitHub data or an item changed. Returns a function that stops listening. */
export function onActivityEvents(onChange: () => void): () => void {
  const controller = new AbortController();
  subscribe(
    (m) => {
      if (m.event === "activity.updated" || m.event === "item.updated" || m.event === "item.created" || m.event === "item.deleted") onChange();
    },
    () => undefined,
    controller.signal,
  );
  return () => controller.abort();
}
