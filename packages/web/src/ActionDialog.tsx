import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { CodeText } from "./CodeText";
import { errorMessage } from "./skills-ui";

interface Props<R> {
  title: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  /** What the step does, said before it is done. */
  children: ReactNode;
  /** Does the step. Whatever it throws is shown in the dialog, which stays open. */
  run(): Promise<R>;
  onDone(result: R): void;
  onClose(): void;
}

/** A step the person asks for. It says what it will do, and only does it on the button. Everything else is a dialog like any other. */
export function ActionDialog<R>({ title, confirmLabel, confirmDisabled = false, children, run, onDone, onClose }: Props<R>) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function go() {
    setBusy(true);
    setError(null);
    try {
      onDone(await run());
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-label={title} onClose={onClose}>
      <div className="modal-box flex w-11/12 max-w-xl flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-xl font-bold">{title}</h2>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        {children}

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
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || confirmDisabled} onClick={() => void go()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            {confirmLabel}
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
