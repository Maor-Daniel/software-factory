import { useCallback, useEffect, useState } from "react";
import { api, send } from "./api";
import { type FixResult, SEVERITY, type SecurityState, VERDICT, locationOf, reviewNote, sortFindings } from "./security-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  /** Where the last review is read from (GET) and where a new one is asked for (POST). */
  url: string;
  /** Where a fix is asked for (POST). Without it the panel has no fix button. */
  fixUrl?: string;
  /** What the POST carries, when it carries anything. */
  postBody?: unknown;
  /** Said to the page when a review has been read or made, so a header can show the verdict. */
  onState?(state: SecurityState): void;
}

/** The security review of one skill or agent file: the last verdict, what it found and did not look at, and a button to review again. */
export function SecurityPanel({ url, fixUrl, postBody, onState }: Props) {
  const [state, setState] = useState<SecurityState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fixed, setFixed] = useState<FixResult | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<SecurityState>(url);
      setState(s);
      onState?.(s);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [url, onState]);

  useEffect(() => {
    void load();
  }, [load]);

  async function review() {
    setBusy(true);
    setError(null);
    try {
      const s = await send<SecurityState>("POST", url, postBody);
      setState(s);
      onState?.(s);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function fix() {
    if (!fixUrl) return;
    setBusy(true);
    setError(null);
    setFixed(null);
    try {
      const res = await send<FixResult>("POST", fixUrl, postBody);
      setState(res.state);
      setFixed(res);
      onState?.(res.state);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const r = state?.review ?? null;
  const canFix = Boolean(fixUrl) && r !== null && r.findings.length > 0 && !state?.stale;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {r ? <span className={`badge ${state?.stale ? "badge-soft badge-warning" : VERDICT[r.verdict].cls}`}>{state?.stale ? "Out of date" : VERDICT[r.verdict].text}</span> : null}
          {state ? <span className="opacity-70">{reviewNote(state)}</span> : error ? null : <span className="opacity-60">Loading...</span>}
        </div>
        <div className="flex items-center gap-2">
        {canFix ? (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void fix()} title="Rewrites the files in the factory's copy, then reviews again">
            Fix findings
          </button>
        ) : null}
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || state === null} onClick={() => void review()}>
          {busy ? (
            <>
              <span className="loading loading-spinner loading-xs" /> Reviewing...
            </>
          ) : r ? (
            "Review again"
          ) : (
            "Review for security"
          )}
        </button>
        </div>
      </div>

      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}

      {fixed ? (
        <div role="status" className="alert alert-success alert-soft text-sm">
          <div>
            <p>
              Changed {fixed.fixed.join(", ")} in the factory&apos;s copy and reviewed again. Check the Changes tab, and install it again to use the fix.
            </p>
            {fixed.summary ? <p className="mt-1 opacity-80">{fixed.summary}</p> : null}
            {fixed.skipped.length > 0 ? <p className="mt-1 opacity-80">{fixed.skipped.join("; ")}</p> : null}
          </div>
        </div>
      ) : null}

      {r ? (
        <>
          <p className="text-sm">{r.recommendation}</p>
          {r.findings.length === 0 ? (
            <p className="text-sm opacity-70">No findings. This is a review by a model plus a pattern scan, not a guarantee, and it covers only the files listed below.</p>
          ) : (
            <ul className="space-y-3">
              {sortFindings(r.findings).map((f, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: findings have no id, and the list is replaced whole
                <li key={i} className="rounded-box border border-base-300 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`badge badge-sm ${SEVERITY[f.severity].cls}`}>{SEVERITY[f.severity].text}</span>
                    <span className="text-sm font-medium">{f.category}</span>
                    <code className="break-all text-xs opacity-70">{locationOf(f)}</code>
                    {f.source === "static" ? <span className="badge badge-sm badge-ghost">pattern scan</span> : null}
                  </div>
                  {f.quote ? <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded bg-base-200 p-2 text-xs">{f.quote}</pre> : null}
                  {f.fix ? <p className="mt-2 text-sm">Fix: {f.fix}</p> : null}
                </li>
              ))}
            </ul>
          )}
          <div className="space-y-1 text-xs">
            <div>
              <span className="font-medium">Files reviewed:</span> <span className="break-all opacity-80">{r.files_reviewed.join(", ") || "none"}</span>
            </div>
            {r.coverage_gaps.length > 0 ? (
              <div>
                <span className="font-medium">Not reviewed:</span>
                <ul className="list-disc pl-5 opacity-80">
                  {r.coverage_gaps.map((g) => (
                    <li key={g}>{g}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
