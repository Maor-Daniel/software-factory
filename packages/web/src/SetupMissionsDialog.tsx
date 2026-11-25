import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { errorMessage } from "./skills-ui";

interface Props {
  /** What would be fetched, as the server reports it. */
  firstmate: { repo: string; commit: string; root: string };
  onClose(): void;
  onDone(result: { installed: boolean; commit: string; root: string; atVerifiedCommit: boolean }): void;
}

/** Fetch firstmate, the third-party code that missions run with. It is only done on a plain yes, with what it is shown first. */
export function SetupMissionsDialog({ firstmate, onClose, onDone }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function setup() {
    setBusy(true);
    setError(null);
    try {
      onDone(await send("POST", "/api/missions/setup", { acknowledge: true }));
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="setup-title" onClose={onClose}>
      <div className="modal-box w-11/12 max-w-xl space-y-4">
        <h2 id="setup-title" className="text-xl font-bold">
          Set up firstmate
        </h2>
        <p className="text-sm">Missions are run by firstmate, a set of scripts from a third party. This downloads it once, and the factory runs it from then on.</p>
        <dl className="grid gap-x-4 gap-y-2 rounded-box bg-base-200 p-3 text-sm sm:grid-cols-[6rem_1fr]">
          <dt className="font-medium">From</dt>
          <dd className="break-all">
            <code>{firstmate.repo}</code>
          </dd>
          <dt className="font-medium">Version</dt>
          <dd>
            commit <code>{firstmate.commit}</code>, the one the factory was checked against
          </dd>
          <dt className="font-medium">Into</dt>
          <dd className="break-all">
            <code>{firstmate.root}</code>
          </dd>
        </dl>
        <p className="text-xs opacity-70">It does not run anything yet. Nothing outside that folder is changed. You can read the code there first. Starting a mission is a separate step, and so is allowing real workers.</p>
        <label className="flex cursor-pointer items-start gap-3 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
          <span>I understand this is third-party code, and I want it downloaded.</span>
        </label>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        <div className="modal-action mt-0">
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-ghost">
              Cancel
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-primary" disabled={!understood || busy} onClick={() => void setup()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            {busy ? "Downloading..." : "Download firstmate"}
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
