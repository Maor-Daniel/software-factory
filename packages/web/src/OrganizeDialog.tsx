import type { OrganizePreview, OrganizeResult, UndoResult } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { CodeText } from "./CodeText";
import { canMove, categoryRows, movedText, previewProblem, previewUrl, undoText } from "./organize-ui";
import { errorMessage } from "./skills-ui";

type Phase = { kind: "preview" } | { kind: "applying" } | { kind: "done"; result: OrganizeResult } | { kind: "undoing"; result: OrganizeResult } | { kind: "undone"; moved: OrganizeResult; undo: UndoResult };

/**
 * Sort the files of a folder into sub-folders by kind. It shows what would move and where, and moves nothing until the person says yes.
 * Afterwards it says what was moved and offers to put it all back.
 */
export function OrganizeDialog({ path, onClose, onChanged }: { path: string; onClose(): void; onChanged?(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<OrganizePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "preview" });

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    setPreview(null);
    setError(null);
    setUnderstood(false);
    api<OrganizePreview>(previewUrl(path), abort.signal)
      .then(setPreview)
      .catch((err) => {
        if (!abort.signal.aborted) setError(errorMessage(err));
      });
    return () => abort.abort();
  }, [path]);

  async function move() {
    if (preview === null) return;
    setPhase({ kind: "applying" });
    setError(null);
    try {
      const result = await send<OrganizeResult>("POST", "/api/organize", { path, fingerprint: preview.fingerprint, acknowledge: true });
      setPhase({ kind: "done", result });
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err));
      setPhase({ kind: "preview" });
    }
  }

  async function undo(result: OrganizeResult) {
    setPhase({ kind: "undoing", result });
    setError(null);
    try {
      const undone = await send<UndoResult>("POST", "/api/organize/undo", { path, id: result.id, acknowledge: true });
      setPhase({ kind: "undone", moved: result, undo: undone });
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err));
      setPhase({ kind: "done", result });
    }
  }

  const problem = preview ? previewProblem(preview) : null;
  const busy = phase.kind === "applying" || phase.kind === "undoing";
  const finished = phase.kind === "done" || phase.kind === "undone" || phase.kind === "undoing";

  return (
    <dialog ref={ref} className="modal" aria-label="Organize this folder" onClose={onClose}>
      <div className="modal-box flex w-11/12 max-w-xl flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-xl font-bold">Organize this folder</h2>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>
        <p className="text-sm opacity-80">
          <code className="break-all">{path}</code>
        </p>

        {finished ? (
          <div role="status" className="alert alert-success alert-soft text-sm">
            <div className="min-w-0 space-y-2">
              {phase.kind === "undone" ? (
                <div>{undoText(phase.undo)}</div>
              ) : (
                <>
                  <div className="break-words">{movedText(phase.result)}</div>
                  {Object.keys(phase.result.counts).length > 0 ? (
                    <ul aria-label="Files moved into each folder" className="list-disc pl-5">
                      {Object.entries(phase.result.counts).map(([folder, n]) => (
                        <li key={folder}>
                          {folder}: {n}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              )}
            </div>
          </div>
        ) : null}

        {!finished && error === null && preview === null ? (
          <div role="status" className="flex items-center gap-2 text-sm opacity-70">
            <span className="loading loading-spinner loading-xs" />
            Looking at the files
          </div>
        ) : null}

        {!finished && preview !== null ? (
          <>
            {preview.blocked !== null || preview.tooMany ? (
              <div role="alert" className="alert alert-error text-sm">
                <span className="min-w-0 break-words">
                  <CodeText text={problem ?? ""} />
                </span>
              </div>
            ) : null}
            {preview.blocked === null && !preview.tooMany ? (
              <>
                {problem !== null ? (
                  <p role="status" className="text-sm opacity-80">
                    {problem}
                  </p>
                ) : (
                  <>
                    <p className="text-sm">
                      {preview.moves.length} {preview.moves.length === 1 ? "file" : "files"} would move into these folders:
                    </p>
                    <ul aria-label="Folders the files would go into" className="max-h-72 space-y-2 overflow-y-auto rounded-box bg-base-200 p-3 text-sm">
                      {categoryRows(preview).map((row) => (
                        <li key={row.folder}>
                          <div className="font-medium">
                            {row.folder} <span className="badge badge-ghost badge-sm">{row.count}</span>
                          </div>
                          <div className="break-all font-mono text-xs opacity-70">
                            {row.examples.join(", ")}
                            {row.more > 0 ? `, and ${row.more} more` : ""}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {preview.skippedCount > 0 ? (
                  <p className="text-xs opacity-70">
                    {preview.skippedCount} {preview.skippedCount === 1 ? "file stays" : "files stay"} where {preview.skippedCount === 1 ? "it is" : "they are"}, for example {preview.skipped[0]?.path} ({preview.skipped[0]?.reason.toLowerCase()}).
                  </p>
                ) : null}
                {preview.warnings.length > 0 ? (
                  <ul aria-label="Things to know" className="list-disc space-y-1 pl-5 text-sm opacity-80">
                    {preview.warnings.map((w) => (
                      <li key={w} className="break-words">
                        <CodeText text={w} />
                      </li>
                    ))}
                  </ul>
                ) : null}
                {problem === null ? (
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <input type="checkbox" className="checkbox checkbox-sm" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
                    I understand these files will be moved
                  </label>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}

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
              {finished ? "Close" : "Cancel"}
            </button>
          </form>
          {phase.kind === "done" || phase.kind === "undoing" ? (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void undo(phase.result)}>
              {phase.kind === "undoing" ? <span className="loading loading-spinner loading-xs" /> : null}
              Undo
            </button>
          ) : null}
          {!finished ? (
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || !canMove(preview, understood)} onClick={() => void move()}>
              {phase.kind === "applying" ? <span className="loading loading-spinner loading-xs" /> : null}
              Move the files
            </button>
          ) : null}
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
