import type { GateSetUpResult, Project } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { CodeText } from "./CodeText";
import { SETUP_STEPS } from "./gate-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  project: Project;
  /** Where the person's checkout is. It is only read from. */
  checkout: string;
  onClose(): void;
  onDone(result: GateSetUpResult): void;
}

/** Sets the gate up for a project, after saying what that does. All of it happens in the factory's own folders. */
export function SetupGateDialog({ project, checkout, onClose, onDone }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function setUp() {
    setBusy(true);
    setError(null);
    try {
      onDone(await send<GateSetUpResult>("POST", `/api/projects/${encodeURIComponent(project.name)}/gate/setup`, { acknowledge: true }));
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="setup-gate-title" onClose={onClose}>
      <div className="modal-box flex w-11/12 max-w-xl flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <h2 id="setup-gate-title" className="text-xl font-bold">
            Set up the gate for {project.name}
          </h2>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        <p className="text-sm opacity-80">
          The no-mistakes gate reviews and tests the work of a build before it goes to a pull request. Setting it up does this, and only this:
        </p>
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          {SETUP_STEPS.map((step) => (
            <li key={step}>
              <CodeText text={step} />
            </li>
          ))}
        </ol>
        <p className="text-sm opacity-80">
          Your checkout <code className="break-all">{checkout}</code> is only read from. Nothing is pushed, and your own git settings are not changed. If something
          that only you can fix is still wrong, such as a missing origin, it stays marked as failing.
        </p>

        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            <span className="min-w-0 break-words">
              <CodeText text={error} />
            </span>
          </div>
        ) : null}

        <div className="modal-action mt-0">
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-ghost">
              Cancel
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void setUp()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Set up the gate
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
