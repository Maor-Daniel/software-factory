import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, send } from "./api";
import { REDEPLOY_INTERRUPTS, hasRestarted, redeployBlocker, redeployDrift, shortCommit } from "./settings-ui";
import { errorMessage } from "./skills-ui";

type StepState = "pending" | "running" | "done" | "skipped" | "failed";

interface Job {
  state: "running" | "failed" | "restarting";
  pull: boolean;
  steps: { id: string; label: string; state: StepState; tail?: string }[];
  error?: string;
}

interface Status {
  supported: boolean;
  reason?: string;
  root: string | null;
  branch: string | null;
  upstream: string | null;
  runningCommit: string | null;
  headCommit: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  fetchError?: string;
  bootId: string;
  job: Job | null;
}

const CARD = "space-y-4 rounded-box bg-base-100 p-4 shadow sm:p-5";

function StepMark({ state }: { state: StepState }) {
  if (state === "running") return <span className="loading loading-spinner loading-xs" aria-label="running" />;
  const mark = { done: "✓", failed: "✕", skipped: "-", pending: "·" }[state];
  const cls = { done: "text-success", failed: "text-error", skipped: "opacity-50", pending: "opacity-40" }[state];
  return (
    <span className={`inline-block w-4 text-center font-bold ${cls}`} aria-label={state}>
      {mark}
    </span>
  );
}

export function RedeployCard({ onError }: { onError(t: string): void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [pull, setPull] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [reloading, setReloading] = useState(false);
  // The server that was running when the click was made, so a different one answering means the restart worked.
  const bootBefore = useRef<string | null>(null);

  const load = useCallback(async (refresh: boolean) => {
    setChecking(refresh);
    try {
      setStatus(await api<Status>(`/api/system/redeploy${refresh ? "?refresh=1" : ""}`));
    } catch (err) {
      // While the server restarts this fails on purpose. Anywhere else it is worth saying.
      if (bootBefore.current === null) onError(errorMessage(err));
    } finally {
      setChecking(false);
    }
  }, [onError]);

  useEffect(() => {
    void load(true);
  }, [load]);

  const jobState = status?.job?.state;
  useEffect(() => {
    if (jobState !== "running" && jobState !== "restarting") return;
    const t = setInterval(() => void load(false), 1000);
    return () => clearInterval(t);
  }, [jobState, load]);

  // After the restart, the new server answers with another boot id. Then the page is reloaded onto the new build.
  useEffect(() => {
    if (jobState !== "restarting" && !reloading) return;
    const before = bootBefore.current ?? status?.bootId ?? "";
    bootBefore.current = before;
    const t = setInterval(() => {
      api<{ boot_id?: string | null }>("/api/health").then(
        (h) => {
          if (hasRestarted(before, h.boot_id)) {
            setReloading(true);
            setTimeout(() => window.location.reload(), 400);
          }
        },
        () => undefined,
      );
    }, 1000);
    return () => clearInterval(t);
  }, [jobState, reloading, status?.bootId]);

  async function start() {
    setConfirming(false);
    setBusy(true);
    bootBefore.current = status?.bootId ?? null;
    try {
      await send("POST", "/api/system/redeploy", { pull, confirm: true });
      await load(false);
    } catch (err) {
      bootBefore.current = null;
      onError(err instanceof ApiError ? err.message : errorMessage(err));
      await load(true);
    } finally {
      setBusy(false);
    }
  }

  const job = status?.job ?? null;
  const running = job?.state === "running" || job?.state === "restarting";
  const blocker = status ? redeployBlocker(status, pull) : "Checking...";
  const same = status !== null && status.runningCommit !== null && status.runningCommit === status.headCommit;

  return (
    <section className={CARD} aria-labelledby="redeploy-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id="redeploy-title" className="text-lg font-semibold">
            Redeploy
          </h2>
          <p className="text-sm opacity-70">Bring this factory up to date with the code on this machine: pull, build the UI and restart the server.</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className="btn btn-sm btn-ghost" disabled={checking || running || !status?.supported} onClick={() => void load(true)}>
            {checking ? <span className="loading loading-spinner loading-xs" /> : null}
            Check origin
          </button>
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || running || blocker !== null} onClick={() => setConfirming(true)}>
            {busy || running ? <span className="loading loading-spinner loading-xs" /> : null}
            Redeploy
          </button>
        </div>
      </div>

      {status === null ? <p className="text-sm opacity-60">Looking at the checkout...</p> : null}

      {status && !status.supported ? (
        <div role="note" className="alert alert-soft text-sm">
          <span>{status.reason}</span>
        </div>
      ) : null}

      {status?.supported ? (
        <>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            <dt className="font-medium">Checkout</dt>
            <dd className="min-w-0 break-all">
              <code>{status.root}</code>
            </dd>
            <dt className="font-medium">Branch</dt>
            <dd>
              <code>{status.branch ?? "(none)"}</code> <span className="opacity-60">- {redeployDrift(status)}</span>
            </dd>
            <dt className="font-medium">Running</dt>
            <dd>
              <code>{shortCommit(status.runningCommit)}</code>
            </dd>
            <dt className="font-medium">On disk</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code>{shortCommit(status.headCommit)}</code>
              {same ? <span className="badge badge-sm badge-ghost">Same as running</span> : <span className="badge badge-sm badge-warning">Newer than running</span>}
              {status.dirty ? <span className="badge badge-sm badge-warning">Uncommitted changes</span> : null}
            </dd>
          </dl>

          {status.fetchError ? (
            <p className="text-xs text-warning">Could not ask origin, so the numbers above may be old: {status.fetchError}</p>
          ) : null}

          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={pull} disabled={running} onChange={(e) => setPull(e.target.checked)} />
            <span>
              Pull the latest from origin first
              <span className="block text-xs opacity-60">Fast-forward only. If origin has newer commits, a checkout with uncommitted changes, or one that has diverged, is refused and left as it is.</span>
            </span>
          </label>

          {blocker && !running ? (
            <div role="alert" className="alert alert-warning alert-soft items-start text-sm">
              <span>{blocker}</span>
            </div>
          ) : null}
        </>
      ) : null}

      {job ? (
        <div className="space-y-2" aria-live="polite">
          <ol className="space-y-1 text-sm">
            {job.steps.map((s) => (
              <li key={s.id}>
                <div className="flex items-center gap-2">
                  <StepMark state={s.state} />
                  <span className={s.state === "pending" || s.state === "skipped" ? "opacity-60" : ""}>{s.label}</span>
                </div>
                {s.tail ? <pre className="ml-6 mt-1 max-h-48 overflow-auto rounded-box bg-base-200 p-2 text-xs">{s.tail}</pre> : null}
              </li>
            ))}
          </ol>
          {job.state === "failed" ? (
            <div role="alert" className="alert alert-error alert-soft text-sm">
              <span>{job.error} The server that is running was not restarted.</span>
            </div>
          ) : null}
          {job.state === "restarting" || reloading ? (
            <p className="text-sm opacity-70">{reloading ? "The new server is up. Reloading..." : "Restarting. This page reloads when the new server answers. If it does not, the log is in .local/logs in the factory home."}</p>
          ) : null}
        </div>
      ) : null}

      {confirming ? (
        <dialog className="modal modal-open" aria-labelledby="redeploy-confirm-title">
          <div className="modal-box max-w-lg space-y-3">
            <h2 id="redeploy-confirm-title" className="text-lg font-bold">
              Redeploy the factory?
            </h2>
            <p className="text-sm">
              {pull ? "This pulls the latest code, then " : "This "}installs dependencies if they changed, builds the UI and restarts the server. That runs the code in the checkout on this machine, so pressing Redeploy is your approval of it.
            </p>
            <div className="text-sm">
              <p className="font-medium">A restart interrupts:</p>
              <ul className="list-inside list-disc">
                {REDEPLOY_INTERRUPTS.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </div>
            <p className="text-xs opacity-70">The new server runs in the background, with its log in .local/logs. Stop it later with `factory stop`.</p>
            <div className="modal-action">
              <button type="button" className="btn btn-sm" onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void start()}>
                Redeploy
              </button>
            </div>
          </div>
        </dialog>
      ) : null}
    </section>
  );
}
