import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { errorMessage } from "./skills-ui";

/** The warning, and the one place that turns real workers on. It only does it when the box is ticked. */
export function EnableRealWorkersDialog({ onClose, onEnabled }: { onClose(): void; onEnabled(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [understood, setUnderstood] = useState(false);
  const [mode, setMode] = useState<"auto" | "skip-permissions">("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      await send("POST", "/api/missions/confirm", { acknowledge: true, permission_mode: mode });
      onEnabled();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="enable-title" onClose={onClose}>
      <div className="modal-box max-w-xl space-y-4">
        <h2 id="enable-title" className="text-xl font-bold">
          Enable real workers
        </h2>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>A worker is a coding agent (for example Claude Code) that firstmate starts and leaves running unattended.</li>
          <li>
            Starting one edits trust entries in <code>~/.claude.json</code> so the agent can work in its own worktree without a prompt.
          </li>
          <li>The agent can change files and run commands in that worktree. It works in a clone, not in your own checkout.</li>
        </ul>
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold">Permission prompts</legend>
          <label className="flex cursor-pointer items-start gap-3 rounded-box border border-base-300 p-3">
            <input type="radio" name="mode" className="radio radio-primary mt-1" checked={mode === "auto"} onChange={() => setMode("auto")} />
            <span className="text-sm">
              <span className="font-semibold">Keep Claude Code&apos;s permission prompts</span>
              <span className="badge badge-primary badge-sm ml-2">recommended</span>
              <span className="block opacity-70">Workers use Claude Code&apos;s auto permission mode.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 rounded-box border border-base-300 p-3">
            <input type="radio" name="mode" className="radio radio-primary mt-1" checked={mode === "skip-permissions"} onChange={() => setMode("skip-permissions")} />
            <span className="text-sm">
              <span className="font-semibold">Skip permission prompts</span>
              <span className="block opacity-70">Launches workers with --dangerously-skip-permissions. They will not stop to ask.</span>
            </span>
          </label>
        </fieldset>
        <label className="flex cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand and want to enable real workers
        </label>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        <div className="modal-action">
          <form method="dialog">
            <button type="submit" className="btn btn-sm">
              Cancel
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-primary" disabled={!understood || busy} onClick={() => void enable()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Enable real workers
          </button>
        </div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}
