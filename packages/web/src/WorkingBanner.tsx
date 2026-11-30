import { useEffect, useState } from "react";
import { toolLabel } from "./factory-chat-ui";
import { elapsedLabel, workingLine } from "./presentation-ui";

/**
 * Says the worker is at it, so a quiet stretch never looks like a stall: a spinner, what it is doing, and how long it has been going.
 * It reads from the server's state, so it is there after a reload, on another page and in a second tab.
 */
export function WorkingBanner({ since, activity, onStop, stopping = false }: { since: number; activity: string | null; onStop?: () => void; stopping?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-box border border-primary/30 bg-primary/10 px-3 py-2 text-sm">
      <span className="loading loading-spinner loading-sm text-primary" aria-hidden="true" />
      <span className="min-w-0 flex-1 font-medium break-words">{stopping ? "Stopping" : workingLine(activity, toolLabel)}</span>
      <span className="tabular-nums opacity-70" title="Time since this turn started">
        {elapsedLabel(now - since)}
      </span>
      {onStop ? (
        <button type="button" className="btn btn-xs" disabled={stopping} onClick={onStop}>
          Stop
        </button>
      ) : null}
    </div>
  );
}
