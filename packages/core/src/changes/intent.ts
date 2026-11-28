import type { GithubRepo } from "../activity/repo";
import type { PullRequest } from "./github";

/** Where the stated intent of a change came from. The screen says so, and never shows a guess as a fact. */
export type IntentSource = "factory-item" | "pr" | "none";

export interface Intent {
  source: IntentSource;
  /** The factory item's title, or the pull request's own title. */
  title: string | null;
  /** The captain's ask for an item, or the description the author wrote. */
  text: string | null;
  item_id: string | null;
  /** The start of the item's approved plan, when it has one. Only filled in for one pull request, not for the list. */
  plan_excerpt: string | null;
}

/** What the join needs from a work item: its words, and the pull requests its log names. */
export interface ItemForIntent {
  id: string;
  title: string;
  idea: string;
  /** The `pr` addresses on the item's events. */
  prs: string[];
}

export const MAX_INTENT_TEXT = 4_000;
export const MAX_PLAN_EXCERPT = 3_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/;

/** True when `url` is the pull request `number` of this project's own repository. Another repository's address never counts. */
export function namesPull(repo: GithubRepo, url: string, number: number): boolean {
  const m = PR_URL.exec(url);
  return !!m && m[1]?.toLowerCase() === repo.owner.toLowerCase() && m[2]?.toLowerCase() === repo.name.toLowerCase() && Number(m[3]) === number;
}

/**
 * What the change was for. The factory's own work item comes first, because it holds the captain's words.
 * Then the pull request's description, and then nothing, which the screen shows as "no stated intent".
 * `items` must be newest first, so when two items name the same pull request the newer one wins.
 */
export function resolveIntent(
  repo: GithubRepo,
  pull: Pick<PullRequest, "number" | "title" | "body">,
  items: ItemForIntent[],
  plan: (itemId: string) => string | null = () => null,
): Intent {
  const item = items.find((i) => i.prs.some((url) => namesPull(repo, url, pull.number)));
  if (item) {
    const text = plan(item.id)?.trim();
    return { source: "factory-item", title: item.title, text: clip(item.idea.trim(), MAX_INTENT_TEXT), item_id: item.id, plan_excerpt: text ? clip(text, MAX_PLAN_EXCERPT) : null };
  }
  const body = pull.body.trim();
  if (body) return { source: "pr", title: pull.title, text: clip(body, MAX_INTENT_TEXT), item_id: null, plan_excerpt: null };
  return { source: "none", title: null, text: null, item_id: null, plan_excerpt: null };
}
