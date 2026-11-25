import type { SkillFileView, TreeFile } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { api, send } from "./api";
import { MarkdownEditor } from "./MarkdownView";
import { errorMessage, formatBytes } from "./skills-ui";

interface Props {
  /** The skill's address, like /api/skills/global/my-skill. */
  url: string;
  files: TreeFile[];
  /** Only the factory's own copy of a skill can be changed. */
  canEdit: boolean;
  /** Something about the skill changed, so the page that shows it should look again. */
  onChanged(): Promise<void> | void;
  /** Said when there are edits that have not been saved, so what would throw them away can wait. */
  onDirty(dirty: boolean): void;
  notify(kind: "success" | "error", text: string): void;
  /** SKILL.md has a tab of its own, with its own checks. Opening it from the list goes there. */
  onOpenSkillMd(): void;
}

const isMarkdown = (p: string) => /\.(md|markdown)$/i.test(p);

export function SkillFiles({ url, files, canEdit, onChanged, onDirty, notify, onOpenSkillMd }: Props) {
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<SkillFileView | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newText, setNewText] = useState("");

  const dirty = (view?.editable === true && view.text !== null && draft !== view.text) || (adding && (newPath.trim() !== "" || newText !== ""));
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  // The dialog is closing or the tab is changing: there is nothing left to be dirty about.
  useEffect(() => () => onDirty(false), [onDirty]);

  const open = useCallback(
    async (path: string) => {
      setSelected(path);
      setView(null);
      setError(null);
      setConfirmDelete(false);
      setLoading(true);
      try {
        const v = await api<SkillFileView>(`${url}/file?path=${encodeURIComponent(path)}`);
        setView(v);
        setDraft(v.text ?? "");
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [url],
  );

  // A file that is gone, for example after it was deleted from outside, is no longer the selected one.
  useEffect(() => {
    if (selected !== null && !files.some((f) => f.path === selected)) {
      setSelected(null);
      setView(null);
    }
  }, [files, selected]);

  async function save() {
    if (!view) return;
    setBusy(true);
    setError(null);
    try {
      await send("PUT", `${url}/file`, { path: view.path, content: draft });
      notify("success", `Saved ${view.path}`);
      await onChanged();
      await open(view.path);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!view) return;
    setBusy(true);
    setError(null);
    try {
      await send("DELETE", `${url}/file?path=${encodeURIComponent(view.path)}`);
      notify("success", `Deleted ${view.path}`);
      setSelected(null);
      setView(null);
      setConfirmDelete(false);
      await onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const path = newPath.trim();
      await send("PUT", `${url}/file`, { path, content: newText });
      notify("success", `Added ${path}`);
      setAdding(false);
      setNewPath("");
      setNewText("");
      await onChanged();
      await open(path);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const locked = dirty && !adding;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs opacity-70">{canEdit ? "Click a file to read or change it. Changes are kept in the factory, and installing puts them in the skill folder." : "These are the files in the skill folder. Adopt the skill into the factory to change them."}</p>
        {canEdit ? (
          <button type="button" className="btn btn-xs" disabled={busy || locked} title={locked ? "Save or revert your edits first" : undefined} onClick={() => setAdding(true)}>
            New file
          </button>
        ) : null}
      </div>

      {adding ? (
        <div className="space-y-2 rounded-box border border-base-300 p-3">
          <label className="flex flex-col gap-1">
            <span className="text-sm font-medium">File name</span>
            <input className="input input-sm w-full font-mono" placeholder="references/guide.md" value={newPath} maxLength={200} onChange={(e) => setNewPath(e.target.value)} autoFocus spellCheck={false} />
            <span className="text-xs opacity-60">Letters, digits, dots, dashes and underscores, with folders separated by /. A folder is made if it is not there.</span>
          </label>
          <textarea className="textarea textarea-bordered h-40 w-full font-mono text-xs" aria-label="Text of the new file" value={newText} onChange={(e) => setNewText(e.target.value)} spellCheck={false} />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setNewPath("");
                setNewText("");
                setError(null);
              }}
            >
              Cancel
            </button>
            <button type="button" className="btn btn-xs btn-primary" disabled={busy || newPath.trim() === ""} onClick={() => void create()}>
              {busy ? <span className="loading loading-spinner loading-xs" /> : null}
              Add file
            </button>
          </div>
        </div>
      ) : null}

      {files.length === 0 ? (
        <p className="py-6 text-center text-sm opacity-60">No files to list.</p>
      ) : (
        <div className="overflow-x-auto rounded-box border border-base-300">
          <table className="table table-sm">
            <thead>
              <tr>
                <th>File</th>
                <th className="text-right">Size</th>
              </tr>
            </thead>
            <tbody>
              {files.map((f) => (
                <tr key={f.path} className={f.path === selected ? "bg-base-200" : undefined}>
                  <td className="font-mono text-xs">
                    <button
                      type="button"
                      className="link link-hover break-all text-left"
                      aria-current={f.path === selected ? "true" : undefined}
                      disabled={locked && f.path !== selected}
                      title={locked && f.path !== selected ? "Save or revert your edits first" : undefined}
                      onClick={() => (f.path === "SKILL.md" ? onOpenSkillMd() : void open(f.path))}
                    >
                      {f.path}
                    </button>
                    {f.executable ? <span className="badge badge-xs badge-ghost ml-2">executable</span> : null}
                  </td>
                  <td className="whitespace-nowrap text-right text-xs opacity-70">{formatBytes(f.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}
      {loading ? <p className="text-sm opacity-60">Loading...</p> : null}

      {view ? (
        <section className="space-y-2" aria-label={view.path}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="break-all font-mono text-sm font-semibold">{view.path}</h3>
            {!view.editable ? <span className="badge badge-sm badge-ghost">Read only</span> : null}
          </div>
          {view.binary ? <p className="text-sm opacity-70">This is not a text file, so it is not shown. It is {formatBytes(view.size)}.</p> : null}
          {view.tooLarge ? <p className="text-sm opacity-70">This file is {formatBytes(view.size)}, which is too large to show here.</p> : null}
          {view.text !== null ? (
            isMarkdown(view.path) ? (
              <MarkdownEditor key={view.path} value={draft} onChange={view.editable ? setDraft : undefined} label={view.path} />
            ) : view.editable ? (
              <textarea className="textarea textarea-bordered h-80 w-full font-mono text-xs leading-relaxed" spellCheck={false} aria-label={view.path} value={draft} onChange={(e) => setDraft(e.target.value)} />
            ) : (
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-xs">{view.text}</pre>
            )
          ) : null}

          {view.editable && view.text !== null ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                {confirmDelete ? (
                  <span className="flex items-center gap-2 text-sm">
                    Delete {view.path}?
                    <button type="button" className="btn btn-xs btn-error" disabled={busy} onClick={() => void remove()}>
                      Delete
                    </button>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => setConfirmDelete(false)}>
                      Keep it
                    </button>
                  </span>
                ) : view.path !== "SKILL.md" ? (
                  <button type="button" className="btn btn-xs btn-ghost text-error" disabled={busy} onClick={() => setConfirmDelete(true)}>
                    Delete file
                  </button>
                ) : null}
              </div>
              <div className="flex gap-2">
                <button type="button" className="btn btn-xs btn-ghost" disabled={busy || !dirty} onClick={() => setDraft(view.text ?? "")}>
                  Revert
                </button>
                <button type="button" className="btn btn-xs btn-primary" disabled={busy || !dirty} onClick={() => void save()}>
                  {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                  Save file
                </button>
              </div>
            </div>
          ) : view.editable && (view.binary || view.tooLarge) && view.path !== "SKILL.md" ? (
            <div>
              {confirmDelete ? (
                <span className="flex items-center gap-2 text-sm">
                  Delete {view.path}?
                  <button type="button" className="btn btn-xs btn-error" disabled={busy} onClick={() => void remove()}>
                    Delete
                  </button>
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => setConfirmDelete(false)}>
                    Keep it
                  </button>
                </span>
              ) : (
                <button type="button" className="btn btn-xs btn-ghost text-error" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  Delete file
                </button>
              )}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
