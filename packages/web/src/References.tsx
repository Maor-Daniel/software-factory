import type { Reference } from "@factory/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { send } from "./api";
import { hashParam } from "./search-ui";
import { FolderDialog, NewFolderDialog } from "./FolderDialog";
import { ReferenceDialog, loadReferences } from "./ReferenceDialog";
import { KIND_LABEL, KIND_OPTIONS, allTags, filterRefs, hostOf, newestFirst, openReferenceFile, pictureOf, safeHttpUrl } from "./references-ui";
import { errorMessage, formatBytes } from "./skills-ui";
import { useBlobUrl } from "./useBlobUrl";

const TAGS_SHOWN = 10;

type Data = Awaited<ReturnType<typeof loadReferences>>;

interface Toast {
  kind: "success" | "error";
  text: string;
}

export function References() {
  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState(() => hashParam("q"));
  const [tag, setTag] = useState("");
  const [kind, setKind] = useState("");
  const [dialog, setDialog] = useState<{ kind: "add" } | { kind: "edit"; ref: Reference } | null>(null);
  const [folderDialog, setFolderDialog] = useState<{ kind: "new" } | { kind: "files"; ref: Reference } | null>(null);
  const [deleting, setDeleting] = useState<Reference | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [bust, setBust] = useState<Record<string, number>>({});
  const [allTagsShown, setAllTagsShown] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await loadReferences());
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const refs = data?.references ?? [];
  const tags = useMemo(() => allTags(refs), [refs]);
  const shown = useMemo(() => newestFirst(filterRefs(refs, { query, tag, kind })), [refs, query, tag, kind]);
  // A long tag list would push the cards off the screen, so the rarest ones wait behind a button.
  const visibleTags = allTagsShown ? tags : tags.filter((t, i) => i < TAGS_SHOWN || t.tag === tag);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">References</h1>
          <p className="text-sm opacity-70">Pages, designs and decks you like. Pick them when you start an item, and the worker is told about them.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-sm" onClick={() => setFolderDialog({ kind: "new" })}>
            New folder
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setDialog({ kind: "add" })}>
            Add reference
          </button>
        </div>
      </header>

      {loadError ? (
        <div role="alert" className="alert alert-error">
          {loadError}
        </div>
      ) : null}

      {data ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <input type="search" className="input input-sm w-full sm:w-64" placeholder="Search references" aria-label="Search references" value={query} onChange={(e) => setQuery(e.target.value)} />
            <select className="select select-sm w-full sm:w-40" aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">All kinds</option>
              {KIND_OPTIONS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </div>

          {tags.length > 0 ? (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Tags">
              {visibleTags.map((t) => (
                <button key={t.tag} type="button" aria-pressed={tag === t.tag} className={`badge cursor-pointer ${tag === t.tag ? "badge-primary" : "badge-outline"}`} onClick={() => setTag(tag === t.tag ? "" : t.tag)}>
                  {t.tag}
                  <span className="ml-1 opacity-60">{t.count}</span>
                </button>
              ))}
              {tags.length > TAGS_SHOWN ? (
                <button type="button" className="badge badge-ghost cursor-pointer border-dashed border-base-content/30" onClick={() => setAllTagsShown(!allTagsShown)}>
                  {allTagsShown ? "Show fewer" : `${tags.length - visibleTags.length} more`}
                </button>
              ) : null}
            </div>
          ) : null}

          {refs.length === 0 ? (
            <div className="rounded-box bg-base-100 p-8 text-center shadow">
              <p className="font-medium">No references yet</p>
              <p className="mt-1 text-sm opacity-70">Add a web page you like, or upload a screenshot, a PDF or a video.</p>
            </div>
          ) : shown.length === 0 ? (
            <p className="py-8 text-center text-sm opacity-60">Nothing matches that.</p>
          ) : (
            <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {shown.map((r) => (
                <li key={r.id}>
                  <Card
                    r={r}
                    uses={data.usage[r.id]?.length ?? 0}
                    bust={bust[r.id] ?? 0}
                    onFiles={() => setFolderDialog({ kind: "files", ref: r })}
                    onEdit={() => setDialog({ kind: "edit", ref: r })}
                    onDelete={() => setDeleting(r)}
                    onTag={(t) => setTag(t)}
                    onError={(text) => setToast({ kind: "error", text })}
                  />
                </li>
              ))}
            </ul>
          )}
        </>
      ) : loadError ? null : (
        <div className="py-10 text-center text-sm opacity-60">Loading...</div>
      )}

      {dialog ? (
        <ReferenceDialog
          key={dialog.kind === "edit" ? dialog.ref.id : "add"}
          mode={dialog}
          knownTags={tags.map((t) => t.tag)}
          onClose={() => setDialog(null)}
          onSaved={(text) => {
            setToast({ kind: "success", text });
            void load();
          }}
          onPictureChanged={(id) => {
            setBust((b) => ({ ...b, [id]: (b[id] ?? 0) + 1 }));
            void load();
          }}
        />
      ) : null}

      {folderDialog?.kind === "new" ? (
        <NewFolderDialog
          onClose={() => setFolderDialog(null)}
          onSaved={(text, created) => {
            setToast({ kind: "success", text });
            void load();
            setFolderDialog({ kind: "files", ref: created });
          }}
        />
      ) : null}
      {folderDialog?.kind === "files" ? <FolderDialog key={folderDialog.ref.id} r={folderDialog.ref} onClose={() => setFolderDialog(null)} onChanged={() => void load()} /> : null}

      {deleting ? (
        <DeleteDialog
          r={deleting}
          uses={data?.usage[deleting.id] ?? []}
          onClose={() => setDeleting(null)}
          onDeleted={(text) => {
            setToast({ kind: "success", text });
            void load();
          }}
          onError={(text) => setToast({ kind: "error", text })}
        />
      ) : null}

      {toast ? (
        <div className="toast toast-end z-50">
          <div role="status" className={`alert ${toast.kind === "success" ? "alert-success" : "alert-error"}`}>
            <span className="min-w-0 break-words">{toast.text}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Thumb({ r, bust }: { r: Reference; bust: number }) {
  const path = pictureOf(r, bust);
  const { url, failed } = useBlobUrl(path);
  return (
    <div className="flex aspect-[16/10] items-center justify-center overflow-hidden bg-base-200">
      {url ? (
        <img src={url} alt="" loading="lazy" className="h-full w-full object-cover object-top" />
      ) : path && !failed ? (
        <span className="loading loading-spinner loading-sm opacity-40" />
      ) : (
        <span className="flex flex-col items-center gap-2 opacity-40">
          <Glyph kind={r.kind} />
          <span className="text-xs">{r.tree ? "Folder" : KIND_LABEL[r.kind]}</span>
        </span>
      )}
    </div>
  );
}

/** A plain outline picture for a card that has nothing to show yet. */
function Glyph({ kind }: { kind: Reference["kind"] }) {
  const paths: Record<string, string> = {
    pdf: "M7 3h7l5 5v13H7z M14 3v5h5 M10 13h6 M10 17h6",
    video: "M4 6h12v12H4z M16 10l5-3v10l-5-3",
    image: "M4 5h16v14H4z M4 16l5-5 4 4 3-3 4 4 M9 9.5h.01",
    deck: "M3 5h18v11H3z M12 16v4 M8 20h8",
  };
  const d = paths[kind] ?? "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1";
  return (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function Card({ r, uses, bust, onFiles, onEdit, onDelete, onTag, onError }: { r: Reference; uses: number; bust: number; onFiles(): void; onEdit(): void; onDelete(): void; onTag(t: string): void; onError(text: string): void }) {
  const link = safeHttpUrl(r.url);
  return (
    <article className="flex h-full flex-col overflow-hidden rounded-box bg-base-100 shadow">
      <Thumb r={r} bust={bust} />
      <div className="flex flex-1 flex-col gap-2 p-3">
        <h2 className="break-words font-semibold leading-snug">{r.title}</h2>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="badge badge-sm badge-ghost">{r.tree ? "Folder" : KIND_LABEL[r.kind]}</span>
          {r.url ? <span className="min-w-0 truncate opacity-60">{hostOf(r.url)}</span> : r.bytes ? <span className="opacity-60">{formatBytes(r.bytes)}</span> : null}
          {uses > 0 ? <span className="badge badge-sm badge-soft badge-info">Used in {uses === 1 ? "1 item" : `${uses} items`}</span> : null}
        </div>
        {r.tags.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {r.tags.map((t) => (
              <button key={t} type="button" className="badge badge-sm badge-ghost cursor-pointer" onClick={() => onTag(t)}>
                {t}
              </button>
            ))}
          </div>
        ) : null}
        {r.note ? <p className="line-clamp-3 whitespace-pre-line break-words text-xs opacity-80">{r.note}</p> : null}
        <div className="mt-auto flex flex-wrap gap-2 pt-1">
          {link ? (
            <a className="btn btn-xs" href={link} target="_blank" rel="noopener noreferrer">
              Open page
            </a>
          ) : r.tree ? (
            <button type="button" className="btn btn-xs" onClick={onFiles} title="Browse the files and see what each one is about">
              Browse files
            </button>
          ) : r.file ? (
            <button type="button" className="btn btn-xs" onClick={() => void openReferenceFile(r).catch((err) => onError(errorMessage(err)))}>
              Open file
            </button>
          ) : null}
          <button type="button" className="btn btn-xs btn-ghost" onClick={onEdit}>
            Edit
          </button>
          <button type="button" className="btn btn-xs btn-ghost text-error" onClick={onDelete}>
            Delete
          </button>
        </div>
      </div>
    </article>
  );
}

function DeleteDialog({ r, uses, onClose, onDeleted, onError }: { r: Reference; uses: { item: string; title: string }[]; onClose(): void; onDeleted(text: string): void; onError(text: string): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function remove() {
    setBusy(true);
    try {
      await send("DELETE", `/api/references/${encodeURIComponent(r.id)}${uses.length > 0 ? "?force=1" : ""}`);
      onDeleted(`Deleted ${r.title}`);
      ref.current?.close();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="ref-delete-title" onClose={onClose}>
      <div className="modal-box w-11/12 max-w-md space-y-3">
        <h2 id="ref-delete-title" className="text-lg font-bold">
          Delete this reference?
        </h2>
        <p className="break-words text-sm">
          <b>{r.title}</b>
          {r.tree ? " and every file in it are removed from this machine." : r.file ? " and its uploaded file are removed from this machine." : " is removed."}
        </p>
        {uses.length > 0 ? (
          <div role="alert" className="alert alert-warning alert-soft text-sm">
            <span>
              {uses.length === 1 ? "One item uses it" : `${uses.length} items use it`}: {uses.map((u) => u.title).join(", ")}. They keep working, and it is left out of their briefs from now on.
            </span>
          </div>
        ) : null}
        <div className="modal-action">
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-ghost">
              Keep it
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-error" disabled={busy} onClick={() => void remove()}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Delete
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
