import type { GateFinding, GateRound, GateRun, GateView } from "@factory/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, send } from "./api";
import { type Choice, type DecisionBody, decisionFor, describeDecision, formatDuration, outcomeInfo, severity, shortRun, stepStatus } from "./gate-ui";
import { safePrUrl } from "./pipeline-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  /** `/api/items/<id>` */
  base: string;
  /** Changes whenever the item does, so the gate is read again. */
  refreshKey: number;
  onChanged(): void;
}

const POLL_MS = 5000;

/**
 * The no-mistakes gate of one item: where the run is, what it found, and the decision it is waiting for.
 * Every word the tool or a model wrote is shown as plain text, never as markup.
 */
export function GatePanel({ base, refreshKey, onChanged }: Props) {
  const [view, setView] = useState<GateView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice | undefined>>({});
  const [accepted, setAccepted] = useState(false);
  /** The decision key a decision was already sent for. The worker needs a moment to apply it. */
  const [sentFor, setSentFor] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setView(await api<GateView>(`${base}/gate`));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [base]);

  // A page that polls and a worker that answers meanwhile: read again when the item changes, and now and then.
  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);
  useEffect(() => {
    const t = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(t);
  }, [reload]);

  const decision = view?.decision ?? null;
  const gate = view?.run?.gate ?? null;
  const findings = gate?.findings ?? [];

  // Choices belong to one gate: a different decision key is a different question.
  const key = decision?.key ?? null;
  useEffect(() => {
    setChoices({});
    setAccepted(false);
  }, [key]);
  useEffect(() => {
    if (sentFor !== null && sentFor !== key) setSentFor(null);
  }, [key, sentFor]);

  const chosen = useMemo(() => decisionFor(findings, choices), [findings, choices]);
  const setAll = (c: Choice) => setChoices(Object.fromEntries(findings.map((f) => [f.id, c])));

  async function sendDecision(body: DecisionBody) {
    setBusy(true);
    setError(null);
    try {
      setView(await send<GateView>("POST", `${base}/gate/decision`, body));
      setSentFor(key);
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (loadError) {
    return (
      <div role="alert" className="alert alert-error">
        {loadError}
      </div>
    );
  }
  if (!view) return <div className="py-10 text-center text-sm opacity-60">Loading...</div>;
  if (!view.available || !view.run) {
    return (
      <div role="status" className="alert alert-soft text-sm">
        {view.reason ?? "The gate is not available."}
      </div>
    );
  }

  const run = view.run;
  const waiting = decision !== null && gate !== null;
  const sent = waiting && sentFor === key;

  return (
    <div className="space-y-4">
      <RunHeader run={run} />

      {waiting && gate && decision ? (
        <section className="space-y-3 rounded-box border border-warning/50 bg-warning/10 p-4" aria-label="Decision needed">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{gate.status === "fix_review" ? "Check the fixes" : `The ${decision.step} step needs a decision`}</h3>
            {gate.risk ? <span className="badge badge-sm badge-ghost">Risk: {gate.risk}</span> : null}
          </div>
          {gate.status === "fix_review" ? <p className="text-sm opacity-80">The pipeline applied your choices. Look at what is left, then decide again.</p> : null}
          {decision.clarify ? (
            <p className="text-sm opacity-80">The worker asked again, because the last answer did not tell it exactly what to run. Choose below and the factory sends it the exact command.</p>
          ) : null}

          {decision.coverage_incomplete ? (
            <div role="alert" className="alert alert-warning alert-soft text-sm">
              <div>
                <b>The review did not look at every file.</b>{" "}
                {decision.unverified_files !== null ? `${decision.unverified_files} files are still unverified. ` : ""}
                Approving now accepts a commit that was only partly reviewed.
              </div>
            </div>
          ) : null}

          {findings.length === 0 ? <p className="text-sm">No open findings.</p> : null}
          {findings.length > 0 && decision.can.fix && !sent ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="opacity-70">Decide each finding below, or set them all:</span>
              <button type="button" className="btn btn-xs" onClick={() => setAll("fix")}>
                Fix all
              </button>
              <button type="button" className="btn btn-xs" onClick={() => setAll("decline")}>
                Decline all
              </button>
            </div>
          ) : null}
          <ul className="space-y-3">
            {findings.map((f) => (
              <FindingCard
                key={f.id}
                finding={f}
                choice={choices[f.id]}
                canChoose={decision.can.fix && !sent}
                onChoose={(c) => setChoices((prev) => ({ ...prev, [f.id]: c }))}
              />
            ))}
          </ul>
          {decision.unsendable.length > 0 ? (
            <p className="text-xs opacity-70">A finding has an id the factory cannot put in a command, so this gate can only be answered in the terminal.</p>
          ) : null}

          {sent ? (
            <div role="status" className="alert alert-info alert-soft text-sm">
              <span>Decision sent. The worker applies it and reports back, which can take a minute.</span>
              <button type="button" className="btn btn-xs" onClick={() => setSentFor(null)}>
                Decide again
              </button>
            </div>
          ) : (
            <Actions
              coverage={decision.coverage_incomplete}
              unverified={decision.unverified_files}
              canFix={decision.can.fix}
              hasFindings={findings.length > 0}
              chosen={chosen}
              accepted={accepted}
              setAccepted={setAccepted}
              busy={busy}
              send={(b) => void sendDecision(b)}
              coverageOffered={decision.can.complete_coverage}
            />
          )}
          {error ? (
            <div role="alert" className="alert alert-error text-sm">
              {error}
            </div>
          ) : null}
        </section>
      ) : gate ? (
        <section className="space-y-3 rounded-box border border-base-300 p-4" aria-label="What the gate found">
          <h3 className="font-semibold">{gate.status === "fix_review" ? "Check the fixes" : `The ${gate.step} step is waiting`}</h3>
          <p className="text-sm opacity-80">
            The {gate.step} step is waiting for a decision that this item&apos;s worker does not hold, so the factory cannot send one from here. What the gate found is below.
          </p>
          {findings.length === 0 ? <p className="text-sm">No open findings.</p> : null}
          <ul className="space-y-3">
            {findings.map((f) => (
              <FindingCard key={f.id} finding={f} choice={undefined} canChoose={false} onChoose={() => undefined} />
            ))}
          </ul>
        </section>
      ) : null}

      <Steps run={run} />

      {view.rounds.length > 0 ? <Rounds rounds={view.rounds} step={view.rounds_step} /> : null}

      {view.log && view.log.lines.length > 0 ? (
        <details className="rounded-box border border-base-300 p-3">
          <summary className="cursor-pointer text-sm font-medium">Step log ({view.log.step})</summary>
          <p className="mt-2 text-xs opacity-60">The end of the step&apos;s log, shown as plain text.</p>
          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-xs">{view.log.lines.join("\n")}</pre>
        </details>
      ) : null}
    </div>
  );
}

function RunHeader({ run }: { run: GateRun }) {
  const outcome = outcomeInfo(run.outcome);
  const pr = safePrUrl(run.pr);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="badge badge-ghost" title={run.id}>
          Run {shortRun(run.id)}
        </span>
        {run.branch ? <span className="badge badge-ghost max-w-full truncate">{run.branch}</span> : null}
        {outcome ? (
          <span className={`badge ${outcome.cls}`}>{outcome.text}</span>
        ) : run.gate ? (
          <span className="badge badge-soft badge-warning">Waiting for a decision</span>
        ) : (
          <span className="badge badge-soft badge-info">Running</span>
        )}
        {run.gate && run.parked_for ? <span className="text-xs opacity-60">{run.parked_for}</span> : null}
        {pr ? (
          <a className="link link-primary" href={pr} target="_blank" rel="noopener noreferrer">
            Pull request
          </a>
        ) : null}
      </div>
      {outcome?.hint ? <p className="text-xs opacity-70">{outcome.hint}</p> : null}
      {run.error ? (
        <div role="alert" className="alert alert-error alert-soft text-sm">
          <span className="min-w-0 break-words">{run.error}</span>
        </div>
      ) : null}
    </div>
  );
}

function Steps({ run }: { run: GateRun }) {
  if (run.steps.length === 0) return null;
  const skipped = run.skips.filter((k) => run.steps.some((s) => s.step === k.step));
  return (
    <div className="space-y-2">
      <ol className="flex flex-wrap gap-2" aria-label="Gate steps">
        {run.steps.map((s) => {
          const badge = stepStatus(s.status);
          const here = run.gate?.step === s.step;
          return (
            <li key={s.step} className={`flex items-center gap-2 rounded-box border px-2.5 py-1.5 text-xs ${here ? "border-warning/60 bg-base-200" : "border-base-300"}`}>
              <span className="font-medium">{s.step}</span>
              <span className={`badge badge-xs ${badge.cls}`}>{badge.text}</span>
              {s.findings > 0 ? <span className="opacity-70">{s.findings === 1 ? "1 finding" : `${s.findings} findings`}</span> : null}
              {s.duration_ms >= 1000 ? <span className="opacity-50">{formatDuration(s.duration_ms)}</span> : null}
            </li>
          );
        })}
      </ol>
      {skipped.length > 0 ? (
        <ul className="space-y-0.5 text-xs opacity-70">
          {skipped.map((k) => (
            <li key={k.step}>
              <b>{k.step}</b> was skipped: {k.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function FindingCard({
  finding,
  choice,
  canChoose,
  onChoose,
}: {
  finding: GateFinding;
  choice: Choice | undefined;
  canChoose: boolean;
  onChoose(c: Choice): void;
}) {
  const sev = severity(finding.severity);
  const where = finding.file ? (finding.line ? `${finding.file}:${finding.line}` : finding.file) : null;
  return (
    <li className="space-y-2 rounded-box border border-base-300 bg-base-100 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`badge badge-sm ${sev.cls}`}>{sev.text}</span>
        <code className="break-all text-xs">{finding.id}</code>
        {where ? <span className="break-all text-xs opacity-70">{where}</span> : null}
        {finding.action !== "ask-user" ? <span className="badge badge-sm badge-ghost">{finding.action}</span> : null}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{finding.description}</p>
      {canChoose ? (
        <div role="radiogroup" aria-label={`Decision for ${finding.id}`} className="join">
          {(["fix", "decline"] as const).map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={choice === c}
              className={`btn btn-sm join-item ${choice === c ? (c === "fix" ? "btn-primary" : "btn-secondary") : ""}`}
              onClick={() => onChoose(c)}
            >
              {choice === c ? "\u2713 " : ""}
              {c === "fix" ? "Fix it" : "Decline"}
            </button>
          ))}
        </div>
      ) : null}
    </li>
  );
}

function Actions(props: {
  coverage: boolean;
  coverageOffered: boolean;
  unverified: number | null;
  canFix: boolean;
  hasFindings: boolean;
  chosen: DecisionBody | null;
  accepted: boolean;
  setAccepted(v: boolean): void;
  busy: boolean;
  send(b: DecisionBody): void;
}) {
  const { coverage, coverageOffered, unverified, canFix, hasFindings, chosen, accepted, setAccepted, busy, send } = props;
  const spinner = busy ? <span className="loading loading-spinner loading-xs" /> : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {coverageOffered ? (
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => send({ action: "complete-coverage" })}>
            {spinner}
            Review the remaining files
          </button>
        ) : null}
        {hasFindings && canFix ? (
          <button type="button" className={`btn btn-sm ${coverageOffered ? "" : "btn-primary"}`} disabled={busy || chosen === null || (coverage && chosen.action === "approve" && !accepted)} onClick={() => chosen && send(chosen.action === "approve" && coverage ? { ...chosen, accept_unreviewed: true } : chosen)}>
            {spinner}
            {chosen ? describeDecision(chosen) : "Choose for every finding"}
          </button>
        ) : null}
        {!hasFindings ? (
          <button type="button" className={`btn btn-sm ${coverageOffered ? "" : "btn-primary"}`} disabled={busy || (coverage && !accepted)} onClick={() => send({ action: "approve", accept_unreviewed: coverage ? true : undefined })}>
            {spinner}
            Approve and continue
          </button>
        ) : null}
      </div>
      {coverage ? (
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
          <span>
            I accept that {unverified !== null ? `${unverified} files were` : "some files were"} not reviewed, and want to approve anyway.
          </span>
        </label>
      ) : null}
    </div>
  );
}

function Rounds({ rounds, step }: { rounds: GateRound[]; step: string | null }) {
  return (
    <details className="rounded-box border border-base-300 p-3">
      <summary className="cursor-pointer text-sm font-medium">
        {step ? `${step} rounds` : "Rounds"} ({rounds.length})
      </summary>
      <ol className="mt-3 space-y-2">
        {rounds.map((r) => (
          <li key={r.round} className="space-y-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Round {r.round}</span>
              <span className="badge badge-sm badge-ghost">{r.trigger.replace(/_/g, " ")}</span>
              <span className="text-xs opacity-70">{r.findings.length === 1 ? "1 finding" : `${r.findings.length} findings`}</span>
              {r.duration_ms ? <span className="text-xs opacity-60">{formatDuration(r.duration_ms)}</span> : null}
            </div>
            {r.selection_source ? (
              <p className="text-xs opacity-70">
                {r.selection_source === "user_declined" ? "Declined" : r.selection_source === "user" ? "You chose to fix" : r.selection_source.replace(/_/g, " ")}
                {r.selected.length > 0 ? `: ${r.selected.join(", ")}` : ""}
              </p>
            ) : null}
            {r.fix_summary ? <p className="text-xs opacity-70">Fix: {r.fix_summary}</p> : null}
          </li>
        ))}
      </ol>
    </details>
  );
}
