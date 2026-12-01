import type { AskedQuestion, CritiqueFinding, CritiqueRun, CritiqueSeverity, Feature, FeatureCritique } from "@factory/core";
import { subscribe } from "./api";

export const SEVERITY: Record<CritiqueSeverity, { text: string; cls: string; rank: number }> = {
  critical: { text: "Critical", cls: "badge-soft badge-error", rank: 0 },
  high: { text: "High", cls: "badge-soft badge-warning", rank: 1 },
  medium: { text: "Medium", cls: "badge-soft badge-info", rank: 2 },
  low: { text: "Low", cls: "badge-ghost", rank: 3 },
};

export const FEATURE_RUN_STATUS: Record<FeatureCritique["status"], { text: string; cls: string }> = {
  pending: { text: "Waiting", cls: "badge-ghost" },
  running: { text: "Reviewing", cls: "badge-soft badge-info" },
  done: { text: "Done", cls: "badge-soft badge-success" },
  failed: { text: "Failed", cls: "badge-soft badge-error" },
};

/**
 * Ticks or unticks a feature. A big feature stands for everything in it: ticking it takes its nested features out of the list, because one review
 * of the big feature already reads their paths, and unticking it gives them back. A nested feature is ticked alone.
 */
export function toggleFeature(features: Feature[], selected: string[], id: string): string[] {
  const big = features.find((f) => f.id === id);
  const on = selected.includes(id);
  if (big) {
    const kids = new Set(big.children.map((c) => c.id));
    return on ? selected.filter((s) => s !== id) : [...selected.filter((s) => !kids.has(s)), id];
  }
  return on ? selected.filter((s) => s !== id) : [...selected, id];
}

/** Is a nested feature covered by its big feature being ticked? Shown ticked, and not changeable alone. */
export const coveredByParent = (parent: Feature, selected: string[]): boolean => selected.includes(parent.id);

/** The ids a run is started with: what is ticked, without nested features their big feature already covers. */
export function effectiveSelection(features: Feature[], selected: string[]): string[] {
  const covered = new Set(features.filter((f) => selected.includes(f.id)).flatMap((f) => f.children.map((c) => c.id)));
  const known = new Set(features.flatMap((f) => [f.id, ...f.children.map((c) => c.id)]));
  return selected.filter((s) => known.has(s) && !covered.has(s));
}

export function severityCounts(findings: Pick<CritiqueFinding, "severity">[]): [CritiqueSeverity, number][] {
  return (Object.keys(SEVERITY) as CritiqueSeverity[]).map((s) => [s, findings.filter((f) => f.severity === s).length] as [CritiqueSeverity, number]).filter(([, n]) => n > 0);
}

/** The most severe finding, which is the one a result line shows. */
export function topFinding<T extends Pick<CritiqueFinding, "severity">>(findings: T[]): T | null {
  return [...findings].sort((a, b) => SEVERITY[a.severity].rank - SEVERITY[b.severity].rank)[0] ?? null;
}

/**
 * Is a run working? The preparation of its questions is work, and so are reviews that were started. A run that waits for the person, or whose questions failed,
 * has reviews that are pending but not started, so it is not.
 */
export function isRunWorking(run: Pick<CritiqueRun, "critiques" | "intent">): boolean {
  const s = run.intent?.status;
  if (s === "preparing") return true;
  if (s === "awaiting" || s === "failed") return false;
  return run.critiques.some((c) => c.status === "pending" || c.status === "running");
}

/** Have the reviews been started? Not while the critiquer prepares its questions or waits for the person, and not when preparing them failed. */
export function reviewsStarted(run: Pick<CritiqueRun, "intent">): boolean {
  const s = run.intent?.status;
  return s !== "preparing" && s !== "awaiting" && s !== "failed";
}

/** The Lavish page can be opened to answer the questions, or once a review has finished. */
export const canOpenBoard = (run: Pick<CritiqueRun, "critiques" | "intent">): boolean => run.intent?.status === "awaiting" || run.critiques.some((c) => c.status === "done");

/** What a question the person asked shows. */
export const ASKED_STATUS: Record<AskedQuestion["status"], { text: string; cls: string }> = {
  pending: { text: "Answering", cls: "badge-soft badge-info" },
  answered: { text: "Answered", cls: "badge-soft badge-success" },
  failed: { text: "Failed", cls: "badge-soft badge-error" },
};

/** The items a run made, with the findings that went into each. */
export function itemsOfRun(sent: Record<string, string>): { item: string; findings: string[] }[] {
  const by = new Map<string, string[]>();
  for (const [finding, item] of Object.entries(sent)) by.set(item, [...(by.get(item) ?? []), finding]);
  return [...by].map(([item, findings]) => ({ item, findings: findings.sort() }));
}

/** Calls back when the critiquer's state of a project changes. */
export function onFeatureEvents(project: string, onChange: () => void): () => void {
  const controller = new AbortController();
  subscribe(
    (m) => {
      if (m.event !== "features.updated") return;
      try {
        const data = JSON.parse(m.data) as { project?: unknown };
        if (data.project === project) onChange();
      } catch {
        // ignore a malformed event
      }
    },
    () => undefined,
    controller.signal,
  );
  return () => controller.abort();
}
