/** How the review gate is shown. Everything here is pure, so it can be tested without a browser. */

export interface Badge {
  text: string;
  cls: string;
}

const STEP_STATUS: Record<string, Badge> = {
  pending: { text: "Waiting", cls: "badge-ghost" },
  running: { text: "Running", cls: "badge-soft badge-info" },
  fixing: { text: "Fixing", cls: "badge-soft badge-info" },
  awaiting_approval: { text: "Needs you", cls: "badge-soft badge-warning" },
  fix_review: { text: "Check the fixes", cls: "badge-soft badge-warning" },
  completed: { text: "Done", cls: "badge-soft badge-success" },
  failed: { text: "Failed", cls: "badge-soft badge-error" },
  skipped: { text: "Skipped", cls: "badge-ghost" },
};

/** A status this version of the factory does not know is shown as the tool wrote it, never hidden. */
export function stepStatus(status: string): Badge {
  return STEP_STATUS[status] ?? { text: status.replace(/_/g, " "), cls: "badge-ghost" };
}

const SEVERITY: Record<string, Badge> = {
  error: { text: "Error", cls: "badge-soft badge-error" },
  warning: { text: "Warning", cls: "badge-soft badge-warning" },
  info: { text: "Info", cls: "badge-soft badge-info" },
};

export function severity(sev: string): Badge {
  return SEVERITY[sev] ?? { text: sev, cls: "badge-ghost" };
}

export interface OutcomeInfo extends Badge {
  /** What the outcome does and does not tell you. */
  hint: string | null;
}

const OUTCOME: Record<string, OutcomeInfo> = {
  passed: { text: "Passed", cls: "badge-soft badge-success", hint: null },
  "checks-passed": { text: "PR ready", cls: "badge-soft badge-success", hint: "The PR is open and its checks are green." },
  "passed-with-skips": {
    text: "Passed, with skips",
    cls: "badge-soft badge-warning",
    hint: "Some steps did not run, so there is no PR or CI evidence. That is expected when origin is not on GitHub.",
  },
  "passed-with-override": { text: "Passed, with an override", cls: "badge-soft badge-warning", hint: "A check was accepted on the captain's say-so." },
  "handed-off": { text: "Handed off", cls: "badge-soft badge-info", hint: "The gate stopped watching the PR. It stays open." },
  failed: { text: "Failed", cls: "badge-soft badge-error", hint: null },
  cancelled: { text: "Cancelled", cls: "badge-ghost", hint: null },
};

export function outcomeInfo(outcome: string | null): OutcomeInfo | null {
  if (!outcome) return null;
  return OUTCOME[outcome] ?? { text: outcome.replace(/-/g, " "), cls: "badge-ghost", hint: null };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "under 1s";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

/** A run id is 26 characters. The end of it is what tells two runs apart. */
export function shortRun(id: string): string {
  return id.length > 10 ? `…${id.slice(-8)}` : id;
}

export type Choice = "fix" | "decline";

export type DecisionBody =
  | { action: "approve"; accept_unreviewed?: boolean }
  | { action: "fix"; findings: string[]; ignore: string[] }
  | { action: "complete-coverage" };

/**
 * The decision a person's choices add up to, or null while a finding is still undecided.
 * The tool wants every finding named, and declining all of them is an approval.
 */
export function decisionFor(findings: { id: string }[], choices: Record<string, Choice | undefined>): DecisionBody | null {
  if (findings.length === 0) return null;
  if (findings.some((f) => choices[f.id] === undefined)) return null;
  const fix = findings.filter((f) => choices[f.id] === "fix").map((f) => f.id);
  if (fix.length === 0) return { action: "approve" };
  return { action: "fix", findings: fix, ignore: findings.filter((f) => choices[f.id] === "decline").map((f) => f.id) };
}

/** What a fix decision does, in words, for the button. */
export function describeDecision(d: DecisionBody): string {
  if (d.action === "approve") return "Decline all findings and continue";
  if (d.action === "complete-coverage") return "Review the remaining files";
  const fixes = d.findings.length === 1 ? "Fix 1 finding" : `Fix ${d.findings.length} findings`;
  return d.ignore.length === 0 ? fixes : `${fixes}, decline ${d.ignore.length}`;
}
