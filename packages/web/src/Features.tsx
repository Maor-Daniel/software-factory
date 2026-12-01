import type { CritiqueRun, Feature, FeaturesState } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { api, send } from "./api";
import { FEATURE_RUN_STATUS, SEVERITY, coveredByParent, effectiveSelection, itemsOfRun, onFeatureEvents, severityCounts, toggleFeature, topFinding } from "./features-ui";
import { itemHref } from "./route";
import { errorMessage } from "./skills-ui";

/**
 * Feature critiquer of one project: the app is split into big features with small ones nested in them, the person ticks what to review,
 * a read-only critique runs per feature, and the findings are picked on a Lavish board. Only a pick on that board creates pipeline items.
 */
export function Features({ project }: { project: string }) {
  const [state, setState] = useState<FeaturesState | null>(null);
  const [run, setRun] = useState<CritiqueRun | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const base = `/api/features/${encodeURIComponent(project)}`;
  const load = useCallback(() => {
    api<FeaturesState>(base).then(
      (s) => {
        setState(s);
        setError(null);
        // The newest run is shown until the person picks another one.
        setRunId((cur) => cur ?? s.runs[0]?.id ?? null);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [base]);
  useEffect(() => {
    load();
    return onFeatureEvents(project, load);
  }, [load, project]);
  useEffect(() => {
    if (!runId) {
      setRun(null);
      return;
    }
    api<CritiqueRun>(`${base}/runs/${runId}`).then(setRun, (e) => setError(errorMessage(e)));
  }, [base, runId, state]);

  const act = async (what: string, call: () => Promise<unknown>, ok?: string) => {
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      await call();
      if (ok) setNotice(ok);
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  if (!state) return error ? <div role="alert" className="alert alert-error">{error}</div> : <div className="py-10 text-center text-sm opacity-60">Loading...</div>;
  const d = state.detection;
  const selected = d ? effectiveSelection(d.features, d.selected) : [];
  const working = run?.critiques.some((c) => c.status === "pending" || c.status === "running") ?? false;

  const pick = (id: string) => {
    if (!d) return;
    const next = toggleFeature(d.features, d.selected, id);
    setState({ ...state, detection: { ...d, selected: next } });
    void send("PUT", `${base}/selection`, { ids: next }).catch((e) => setError(errorMessage(e)));
  };

  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-sm opacity-70">
        Splits the app into features, reviews the ones you tick with the critiquer, and shows the findings on a Lavish board. You pick the findings to fix there, and only those become pipeline items. The review only reads the code: it never changes it.
      </p>
      {error ? <div role="alert" className="alert alert-error text-sm">{error}</div> : null}
      {notice ? <div role="status" className="alert alert-success text-sm">{notice}</div> : null}
      {state.checkout ? <div role="alert" className="alert alert-warning text-sm">{state.checkout}. Set its path in Projects, then come back.</div> : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <section aria-labelledby="fx-tree" className="min-w-0 space-y-3 rounded-box border border-base-300 bg-base-100 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="fx-tree" className="font-semibold">Features</h2>
            <button type="button" className="btn btn-sm" disabled={state.detecting || busy !== null || state.checkout !== null} onClick={() => void act("detect", () => send("POST", `${base}/detect`))}>
              {state.detecting ? <span className="loading loading-spinner loading-xs" /> : null}
              {d ? "Detect again" : "Detect features"}
            </button>
          </div>
          {state.detecting ? <p role="status" className="text-sm opacity-70">Reading the code to map its features. This takes a few minutes.</p> : null}
          {state.detect_error && !state.detecting ? <div role="alert" className="alert alert-error text-sm">Detection failed: {state.detect_error}</div> : null}
          {!d && !state.detecting && !state.detect_error ? <p className="py-6 text-center text-sm opacity-60">No features yet. Detect them to choose what to review.</p> : null}
          {d ? (
            <>
              <p className="text-xs opacity-60">
                Read at <code>{d.commit.slice(0, 10)}</code>{d.branch ? ` on ${d.branch}` : ""}{d.dirty ? ", with uncommitted changes" : ""}.
              </p>
              {d.dirty ? <div role="alert" className="alert alert-warning text-xs">The checkout has uncommitted changes. The review reads them as they are now.</div> : null}
              {d.note ? <div role="status" className="alert alert-info text-xs">{d.note}</div> : null}
              <ul className="space-y-2" aria-label="Features">
                {d.features.map((f) => (
                  <FeatureNode key={f.id} feature={f} selected={d.selected} onToggle={pick} />
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-2 border-t border-base-300 pt-3">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={selected.length === 0 || busy !== null || working || state.checkout !== null}
                  onClick={() => void act("run", async () => { const r = await send<CritiqueRun>("POST", `${base}/runs`, { ids: selected }); setRunId(r.id); })}
                >
                  Run critique ({selected.length} selected)
                </button>
                <span className="text-xs opacity-60">
                  {selected.length === 0 ? "Tick a feature to review it." : `${selected.length} read-only review${selected.length === 1 ? "" : "s"}, two at a time, a few minutes each. Nothing is changed or sent.`}
                </span>
              </div>
            </>
          ) : null}
        </section>

        <section aria-labelledby="fx-results" className="min-w-0 space-y-3 rounded-box border border-base-300 bg-base-100 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="fx-results" className="font-semibold">Critique</h2>
            {state.runs.length > 1 ? (
              <select className="select select-bordered select-sm max-w-full" aria-label="Critique run" value={runId ?? ""} onChange={(e) => setRunId(e.target.value)}>
                {state.runs.map((r) => (
                  <option key={r.id} value={r.id}>{new Date(r.created_at).toLocaleString()} ({r.features} features, {r.findings} findings)</option>
                ))}
              </select>
            ) : null}
          </div>
          {!run ? <p className="py-6 text-center text-sm opacity-60">No critique yet. Tick features and press Run critique.</p> : <RunResults project={project} run={run} working={working} busy={busy} base={base} act={act} />}
        </section>
      </div>
    </div>
  );
}

function FeatureNode({ feature, selected, onToggle }: { feature: Feature; selected: string[]; onToggle(id: string): void }) {
  const covered = coveredByParent(feature, selected);
  return (
    <li className="rounded-box border border-base-300 p-2">
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" className="checkbox checkbox-sm mt-1" checked={selected.includes(feature.id)} onChange={() => onToggle(feature.id)} />
        <span className="min-w-0">
          <span className="block font-medium">{feature.title}</span>
          <span className="block text-sm opacity-70">{feature.summary}</span>
          <span className="block break-words text-xs opacity-50"><code>{feature.paths.join(", ")}</code></span>
        </span>
      </label>
      {feature.children.length > 0 ? (
        <ul className="mt-2 space-y-1 border-s border-base-300 ps-3" aria-label={`Inside ${feature.title}`}>
          {feature.children.map((c) => (
            <li key={c.id}>
              <label className={`flex items-start gap-2 ${covered ? "opacity-50" : "cursor-pointer"}`}>
                <input type="checkbox" className="checkbox checkbox-xs mt-1" checked={covered || selected.includes(c.id)} disabled={covered} onChange={() => onToggle(c.id)} />
                <span className="min-w-0">
                  <span className="block text-sm">{c.title}</span>
                  <span className="block text-xs opacity-60">{c.summary}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function RunResults({ project, run, working, busy, base, act }: { project: string; run: CritiqueRun; working: boolean; busy: string | null; base: string; act: (what: string, call: () => Promise<unknown>, ok?: string) => Promise<void> }) {
  const done = run.critiques.filter((c) => c.status === "done");
  const items = itemsOfRun(run.sent);
  const cost = run.critiques.reduce((n, c) => n + c.cost, 0);
  return (
    <div className="space-y-3">
      <p className="text-xs opacity-60">
        Run <code>{run.id}</code> at <code>{run.commit.slice(0, 10)}</code>{cost > 0 ? `, about $${cost.toFixed(2)} so far` : ""}.
      </p>
      <ul className="space-y-2" aria-label="Reviews">
        {run.critiques.map((c) => {
          const top = topFinding(c.findings);
          return (
            <li key={c.feature} className="rounded-box border border-base-300 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{c.title}</span>
                <span className={`badge badge-sm ${FEATURE_RUN_STATUS[c.status].cls}`}>{c.status === "running" ? <span className="loading loading-spinner loading-xs mr-1" /> : null}{FEATURE_RUN_STATUS[c.status].text}</span>
              </div>
              {c.status === "done" ? (
                <div className="mt-2 space-y-1 text-sm">
                  <div className="flex flex-wrap gap-1">
                    {severityCounts(c.findings).map(([s, n]) => <span key={s} className={`badge badge-sm ${SEVERITY[s].cls}`}>{n} {SEVERITY[s].text.toLowerCase()}</span>)}
                    {c.findings.length === 0 ? <span className="opacity-60">No findings</span> : null}
                  </div>
                  {top ? <p className="break-words opacity-80">Top: {top.title}</p> : null}
                </div>
              ) : null}
              {c.status === "failed" ? (
                <div className="mt-2 space-y-2">
                  <p role="alert" className="break-words text-sm text-error">{c.error}</p>
                  <button type="button" className="btn btn-xs" disabled={working || busy !== null} onClick={() => void act("retry", () => send("POST", `${base}/runs/${run.id}/retry/${c.feature}`))}>Retry this feature</button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={done.length === 0 || busy !== null}
          onClick={() => void act("board", async () => { const r = await send<{ url: string }>("POST", `${base}/runs/${run.id}/board`); window.open(r.url, "_blank", "noopener"); }, "The board is open in Lavish. Tick findings there, queue your picks and press Send to Agent.")}
        >
          Review on Lavish board
        </button>
        {working ? <button type="button" className="btn btn-sm" onClick={() => void act("stop", () => send("POST", `${base}/runs/${run.id}/stop`))}>Stop</button> : null}
        <span className="text-xs opacity-60">Nothing goes to the pipeline until you pick findings on the board.</span>
      </div>
      {items.length > 0 ? (
        <div className="space-y-1 border-t border-base-300 pt-3">
          <h3 className="text-sm font-semibold">Sent to the pipeline</h3>
          <ul className="space-y-1 text-sm">
            {items.map((i) => (
              <li key={i.item} className="break-words">
                <a className="link link-primary" href={itemHref(project, i.item)}>{i.item}</a> <span className="opacity-60">from {i.findings.join(", ")}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
