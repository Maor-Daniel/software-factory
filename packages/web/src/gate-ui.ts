import type { GateReadiness, GateSetUpResult } from "@factory/core";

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

/** The gate is not ready, or it is ready but not set up in the factory's clone yet: the cases where setting it up is the next step. */
export function needsSetup(readiness: Pick<GateReadiness, "ready" | "checks">): boolean {
  return !readiness.ready || readiness.checks.find((c) => c.id === "gate-installed")?.status !== "pass";
}

/** What setting the gate up does, said before it is done. Every step is in the factory's own clone or its own no-mistakes home. */
export const SETUP_STEPS: string[] = [
  "Make a clone of your checkout in the factory's own folder, if there is none yet.",
  "Copy your git name and email into that clone, when it has none and your checkout does.",
  "Start the factory's own no-mistakes background process, if it is not running.",
  "Run `no-mistakes init` in the clone, which adds a remote called no-mistakes there.",
];

export interface SetupOutcome {
  tone: "success" | "warning";
  text: string;
  /** What was done this time. */
  steps: string[];
  /** The checks that still fail, which only the person can fix. */
  remaining: number;
}

/** What to tell the person once setting up has run. */
export function setupOutcome(result: Pick<GateSetUpResult, "installed" | "readiness" | "did">): SetupOutcome {
  const remaining = result.readiness.checks.filter((c) => c.status === "fail").length;
  if (result.installed && remaining === 0) {
    return { tone: "success", text: result.did.length > 0 ? "The gate is set up." : "The gate was already set up.", steps: result.did, remaining };
  }
  return {
    tone: "warning",
    text:
      remaining > 0
        ? `The gate is not set up yet. ${remaining === 1 ? "One check still fails" : `${remaining} checks still fail`}, and only you can fix ${remaining === 1 ? "it" : "them"}. Fix what is marked failing below, then set it up again.`
        : "The gate is not set up yet.",
    steps: result.did,
    remaining,
  };
}
