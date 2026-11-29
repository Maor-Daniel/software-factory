import type { Project } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { ApiError, send } from "./api";
import { CodeText } from "./CodeText";
import { FolderBrowser } from "./FolderBrowser";
import { OrganizeDialog } from "./OrganizeDialog";
import { CreateRepoDialog, InitRepoDialog } from "./GitActionDialogs";
import { errorMessage } from "./skills-ui";

interface Props {
  onClose(): void;
  /** The project was registered. */
  onAdded(project: Project): void;
}

/** Register a git checkout that is on this machine, the same as `factory project add`. */
export function ProjectDialog({ onClose, onAdded }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // A step offered under the error or in the folder browser. `retry` adds the project again once it is done.
  const [step, setStep] = useState<{ kind: "init" | "repo"; path: string; retry: boolean } | null>(null);
  const [organizing, setOrganizing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function add(folder: string = path) {
    setBusy(true);
    setError(null);
    setErrorCode(null);
    try {
      const res = await send<{ project: Project }>("POST", "/api/projects", { path: folder.trim(), ...(name.trim() !== "" ? { name: name.trim() } : {}) });
      onAdded(res.project);
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
      setErrorCode(err instanceof ApiError ? (err.code ?? null) : null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <dialog ref={ref} className="modal" aria-labelledby="project-dialog-title" onClose={onClose}>
        <div className="modal-box flex w-11/12 max-w-xl flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <h2 id="project-dialog-title" className="text-xl font-bold">
              Add a project
            </h2>
            <form method="dialog">
              <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
                &#10005;
              </button>
            </form>
          </div>

          <p className="text-sm opacity-80">
            A project is a git checkout on this machine. The factory records its <code>origin</code> address and its default branch, and where the checkout is, so work items can be built in a clone of it. Your own checkout is never edited.
          </p>

          <div className="flex w-full flex-col gap-1">
            <label htmlFor="project-path" className="text-sm font-medium">
              Folder of the checkout
            </label>
            <div className="flex gap-2">
              <input
                id="project-path"
                className="input min-w-0 flex-1 font-mono text-sm"
                placeholder="/Users/you/code/my-app"
                value={path}
                maxLength={4096}
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && path.trim() !== "" && !busy) void add();
                }}
                autoFocus
                spellCheck={false}
              />
              <button type="button" className="btn min-w-24" aria-expanded={browsing} aria-controls="project-folders" onClick={() => setBrowsing((b) => !b)}>
                {browsing ? "Hide" : "Browse"}
              </button>
            </div>
            <span className="text-xs opacity-60">
              Type the full path, or one that starts with <code>~/</code>, or browse for it.
            </span>
          </div>

          {browsing ? (
            <div id="project-folders">
              <FolderBrowser
                start={path}
                onSelect={(chosen) => {
                  setPath(chosen);
                  setError(null);
                  setBrowsing(false);
                }}
                onMakeRepo={(folder) => setStep({ kind: "init", path: folder, retry: false })}
                onOrganize={setOrganizing}
              />
            </div>
          ) : null}

          <label className="flex w-full flex-col gap-1">
            <span className="text-sm font-medium">Name</span>
            <input className="input w-full" placeholder="Taken from the folder" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            <span className="text-xs opacity-60">Letters, digits, dots, dashes and underscores. Leave it blank to use the folder&apos;s name.</span>
          </label>

          {error ? (
            <div role="alert" className="alert alert-error text-sm">
              <div className="min-w-0 space-y-2">
                <div className="break-words">
                  <CodeText text={error} />
                </div>
                {errorCode === "project-not-git" ? (
                  <button type="button" className="btn btn-sm" onClick={() => setStep({ kind: "init", path: path.trim(), retry: true })}>
                    Make it a git repository
                  </button>
                ) : null}
                {errorCode === "project-no-origin" ? (
                  <button type="button" className="btn btn-sm" onClick={() => setStep({ kind: "repo", path: path.trim(), retry: true })}>
                    Create a private GitHub repo
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="modal-action mt-0">
            <form method="dialog">
              <button type="submit" className="btn btn-sm btn-ghost">
                Cancel
              </button>
            </form>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || path.trim() === ""} onClick={() => void add()}>
              {busy ? <span className="loading loading-spinner loading-xs" /> : null}
              Add project
            </button>
          </div>
        </div>
        <form method="dialog" className="modal-backdrop">
          <button type="submit" aria-label="Close dialog">
            close
          </button>
        </form>
      </dialog>

      {organizing !== null ? <OrganizeDialog path={organizing} onClose={() => setOrganizing(null)} /> : null}
      {step?.kind === "init" ? (
        <InitRepoDialog
          path={step.path}
          onClose={() => setStep(null)}
          onDone={(result) => {
            const retry = step.retry;
            setStep(null);
            setError(null);
            setErrorCode(null);
            setPath(result.root);
            setBrowsing(false);
            // The person pressed Add project before, so it carries on to the next thing that is missing, or adds the project.
            if (retry) void add(result.root);
          }}
        />
      ) : null}
      {step?.kind === "repo" ? (
        <CreateRepoDialog
          path={step.path}
          onClose={() => setStep(null)}
          onDone={() => {
            const retry = step.retry;
            setStep(null);
            setError(null);
            setErrorCode(null);
            if (retry) void add(step.path);
          }}
        />
      ) : null}
    </>
  );
}
