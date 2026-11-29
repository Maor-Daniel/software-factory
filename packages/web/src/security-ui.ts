import type { FixResult, ReviewAllAgentsEntry, ReviewAllEntry, SecurityFinding, SecurityReview, SecurityState, Severity, Verdict } from "@factory/core";

export type { FixResult, ReviewAllAgentsEntry, ReviewAllEntry, SecurityFinding, SecurityReview, SecurityState };

/** The words say "review", not "scan passed": a verdict is advice, and a clean one is only as good as what it covered. */
export const VERDICT: Record<Verdict, { text: string; cls: string }> = {
  safe: { text: "No findings", cls: "badge-soft badge-success" },
  caution: { text: "Caution", cls: "badge-soft badge-warning" },
  unsafe: { text: "Unsafe", cls: "badge-soft badge-error" },
};

export const SEVERITY: Record<Severity, { text: string; cls: string; rank: number }> = {
  high: { text: "High", cls: "badge-soft badge-error", rank: 0 },
  medium: { text: "Medium", cls: "badge-soft badge-warning", rank: 1 },
  low: { text: "Low", cls: "badge-ghost", rank: 2 },
};

/** Worst first, then in file order, so the first thing shown is the thing to read first. */
export function sortFindings(findings: SecurityFinding[]): SecurityFinding[] {
  return [...findings].sort((a, b) => SEVERITY[a.severity].rank - SEVERITY[b.severity].rank || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line);
}

/** "SKILL.md:12", or just the file when the finding is about the whole file. */
export const locationOf = (f: Pick<SecurityFinding, "file" | "line">): string => (f.line > 0 ? `${f.file}:${f.line}` : f.file);

/** What to say next to a review: how old it is and whether the text has changed since. */
export function reviewNote(state: SecurityState): string {
  if (!state.review) return "Not reviewed yet.";
  const when = new Date(state.review.reviewed_at).toLocaleString();
  return state.stale ? `Reviewed ${when}. It has changed since, so review it again.` : `Reviewed ${when} with ${state.review.model}.`;
}

/** The short label for a header: the verdict, or that it is out of date, or nothing when never reviewed. */
export function chipOf(state: SecurityState | null): { text: string; cls: string } | null {
  if (!state?.review) return null;
  if (state.stale) return { text: "Review out of date", cls: "badge-soft badge-warning" };
  return VERDICT[state.review.verdict];
}

/** One line for the result of reviewing every skill or agent: how many came out each way, and how many could not be reviewed. */
export function reviewAllNote(results: (ReviewAllEntry | ReviewAllAgentsEntry)[], noun = "skills"): string {
  const count = (v: Verdict) => results.filter((r) => r.state?.review?.verdict === v).length;
  const failed = results.filter((r) => r.error !== null).length;
  const parts = [`${count("safe")} no findings`, `${count("caution")} caution`, `${count("unsafe")} unsafe`];
  if (failed > 0) parts.push(`${failed} could not be reviewed`);
  return `Reviewed ${results.length} ${noun}: ${parts.join(", ")}.`;
}
