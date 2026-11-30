import type { Reference } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send, sendForm } from "./api";
import { errorMessage, formatBytes } from "./skills-ui";

interface Folder {
  path: string;
  name: string;
  files: { path: string; name: string; bytes: number; kind: string }[];
  folders: Folder[];
  count: number;
  bytes: number;
}

interface TreeData {
  tree: Folder;
  truncated: boolean;
  index: string;
}

const ACCEPT = ".md,.txt,.csv,.tsv,.json,.png,.jpg,.jpeg,.gif,.webp,.pdf,.mp4,.webm";

/** A name that fits the rules, for a file picked from the disk: spaces become dashes. */
const suggest = (name: string) => name.replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "");

export function NewFolderDialog({ onClose, onSaved }: { onClose(): void; onSaved(text: string, ref: Reference): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ reference: Reference }>("POST", "/api/references/folder", { title, note });
      onSaved(`Created ${res.reference.title}. Add files to it`, res.reference);
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="folder-new-title" onClose={onClose}>
      <div className="modal-box w-11/12 max-w-md space-y-3">
        <h2 id="folder-new-title" className="text-lg font-bold">
          New folder of files
        </h2>
        <p className="text-sm opacity-70">One entry that holds files in folders. Workers are given a short index of what is in it.</p>
        <label className="form-control w-full">
          <span className="label-text mb-1 text-sm">Title</span>
          <input className="input input-sm w-full" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="form-control w-full">
          <span className="label-text mb-1 text-sm">Note</span>
          <textarea className="textarea textarea-sm w-full" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error ? (
          <div role="alert" className="alert alert-error alert-soft text-sm">
            {error}
          </div>
        ) : null}
        <div className="modal-action">
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-ghost">
              Cancel
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || title.trim() === ""} onClick={() => void save()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Create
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

function FolderRows({ folder, depth, onRemove, busy }: { folder: Folder; depth: number; onRemove(path: string): void; busy: boolean }) {
  return (
    <>
      {folder.folders.map((f) => (
        <li key={f.path}>
          <div className="flex items-center gap-2 py-1 text-sm font-medium" style={{ paddingLeft: depth * 16 }}>
            <span aria-hidden="true">▸</span>
            <span className="min-w-0 break-all">{f.name}/</span>
            <span className="text-xs font-normal opacity-60">
              {f.count} {f.count === 1 ? "file" : "files"}, {formatBytes(f.bytes)}
            </span>
          </div>
          <ul>
            <FolderRows folder={f} depth={depth + 1} onRemove={onRemove} busy={busy} />
          </ul>
        </li>
      ))}
      {folder.files.map((f) => (
        <li key={f.path} className="flex items-center gap-2 py-1 text-sm" style={{ paddingLeft: depth * 16 }}>
          <span className="min-w-0 flex-1 break-all">{f.name}</span>
          <span className="badge badge-xs badge-ghost">{f.kind}</span>
          <span className="w-16 text-right text-xs opacity-60">{formatBytes(f.bytes)}</span>
          <button type="button" className="btn btn-xs btn-ghost text-error" disabled={busy} aria-label={`Remove ${f.path}`} onClick={() => onRemove(f.path)}>
            Remove
          </button>
        </li>
      ))}
    </>
  );
}

/** The files of a folder entry, upload by path, removal, and a read-only view of the index a worker is handed for it. */
export function FolderDialog({ r, onClose, onChanged }: { r: Reference; onClose(): void; onChanged(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<TreeData | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [where, setWhere] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<TreeData>(`/api/references/${encodeURIComponent(r.id)}/tree`));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [r.id]);

  useEffect(() => {
    const d = dialog.current;
    d?.showModal();
    void load();
    return () => d?.close();
  }, [load]);

  async function upload() {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("path", where.trim());
      await sendForm(`/api/references/${encodeURIComponent(r.id)}/files`, form);
      setFile(null);
      setWhere("");
      await load();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(path: string) {
    setBusy(true);
    setError(null);
    try {
      await send("DELETE", `/api/references/${encodeURIComponent(r.id)}/files?path=${encodeURIComponent(path)}`);
      await load();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="modal" aria-labelledby="folder-title" onClose={onClose}>
      <div className="modal-box w-11/12 max-w-3xl space-y-4">
        <h2 id="folder-title" className="break-words text-lg font-bold">
          {r.title}
        </h2>

        <section className="space-y-2" aria-label="Add a file">
          <div className="flex flex-wrap items-end gap-2">
            <label className="form-control">
              <span className="label-text mb-1 text-xs">File</span>
              <input
                type="file"
                accept={ACCEPT}
                className="file-input file-input-sm w-64 max-w-full"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setFile(f);
                  if (f && where === "") setWhere(suggest(f.name));
                }}
              />
            </label>
            <label className="form-control min-w-48 flex-1">
              <span className="label-text mb-1 text-xs">Path in the entry</span>
              <input className="input input-sm w-full" placeholder="docs/spec.md" value={where} onChange={(e) => setWhere(e.target.value)} />
            </label>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || !file || where.trim() === ""} onClick={() => void upload()}>
              {busy ? <span className="loading loading-spinner loading-xs" /> : null}
              Add
            </button>
          </div>
          <p className="text-xs opacity-60">Folders are made by the path. Text, tables and JSON up to 2 MiB are checked for secrets. A file at the same path is replaced.</p>
        </section>

        {error ? (
          <div role="alert" className="alert alert-error alert-soft text-sm">
            {error}
          </div>
        ) : null}

        <section aria-label="Files">
          <h3 className="mb-1 text-sm font-semibold">Files{data ? ` (${data.tree.count}, ${formatBytes(data.tree.bytes)})` : ""}</h3>
          {data ? (
            data.tree.count === 0 ? (
              <p className="py-3 text-sm opacity-60">No files yet.</p>
            ) : (
              <ul className="max-h-60 overflow-y-auto rounded-box bg-base-200 p-2">
                <FolderRows folder={data.tree} depth={0} onRemove={(p) => void remove(p)} busy={busy} />
              </ul>
            )
          ) : (
            <span className="loading loading-spinner loading-sm opacity-40" />
          )}
        </section>

        {data ? (
          <section aria-label="What the worker sees">
            <h3 className="mb-1 text-sm font-semibold">What the worker is told</h3>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-2 text-xs">{data.index}</pre>
          </section>
        ) : null}

        <div className="modal-action">
          <form method="dialog">
            <button type="submit" className="btn btn-sm">
              Done
            </button>
          </form>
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
