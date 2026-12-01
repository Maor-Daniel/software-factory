import type { RunningTurn } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { api, send } from "./api";
import { elapsedLabel } from "./presentation-ui";
import { errorMessage } from "./skills-ui";

const KIND_LABEL: Record<RunningTurn["kind"], string> = { chat: "Chat", dreamer: "Dreamer", presentation: "Presentation" };

/** Everything that is generating now, kept fresh so a session that goes on in the background is never out of sight. */
export function useRunning(enabled: boolean): { running: RunningTurn[]; reload: () => Promise<void> } {
  const [running, setRunning] = useState<RunningTurn[]>([]);
  const reload = useCallback(async () => {
    try {
      setRunning((await api<{ working: RunningTurn[] }>("/api/working")).working);
    } catch {
      // The count is a convenience: a failed read leaves what was shown.
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const t = setInterval(() => void reload(), 4000);
    return () => clearInterval(t);
  }, [enabled, reload]);
  return { running, reload };
}

/** The sessions that are working, with Stop for each and for all. Nothing is shown when nothing is running. */
export function RunningPanel({ running, reload }: { running: RunningTurn[]; reload: () => Promise<void> }) {
  const [now, setNow] = useState(() => Date.now());
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (running.length === 0) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running.length]);
  if (running.length === 0) return null;

  async function stop(path: string) {
    setProblem(null);
    try {
      await send("POST", path);
      await reload();
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }

  return (
    <section className="mb-3 rounded-box border border-primary/30 bg-primary/10 p-2" aria-label="Running now">
      <div className="flex items-center gap-2 px-1 pb-1 text-xs font-semibold uppercase tracking-wide">
        <span className="loading loading-spinner loading-xs text-primary" aria-hidden="true" />
        <span className="flex-1">Running</span>
        <span className="badge badge-sm badge-primary" role="img" aria-label={`${running.length} running`}>
          {running.length}
        </span>
      </div>
      <ul className="space-y-1">
        {running.map((r) => (
          <li key={r.conversation} className="flex items-center gap-2 rounded-box bg-base-100 px-2 py-1 text-xs">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium" title={r.title} dir="auto">
                {r.title}
              </div>
              <div className="truncate opacity-60">
                {KIND_LABEL[r.kind]}
                {r.project ? ` · ${r.project}` : ""} · <span className="tabular-nums">{elapsedLabel(now - Date.parse(r.since))}</span>
              </div>
            </div>
            <button type="button" className="btn btn-xs" aria-label={`Stop ${r.title}`} onClick={() => void stop(`/api/working/${encodeURIComponent(r.conversation)}/stop`)}>
              Stop
            </button>
          </li>
        ))}
      </ul>
      {running.length > 1 ? (
        <button type="button" className="btn btn-xs btn-ghost mt-1 w-full" onClick={() => void stop("/api/working/stop-all")}>
          Stop all
        </button>
      ) : null}
      {problem ? (
        <p role="alert" className="mt-1 text-xs text-error">
          {problem}
        </p>
      ) : null}
    </section>
  );
}
