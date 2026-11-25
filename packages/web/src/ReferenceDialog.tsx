import type { Reference } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { api, send, sendForm } from "./api";
import { ACCEPT, KIND_OPTIONS, MAX_UPLOAD_MIB, hostOf, parseTags, pictureOf } from "./references-ui";
import { errorMessage } from "./skills-ui";
import { useBlobUrl } from "./useBlobUrl";

type Mode = { kind: "add" } | { kind: "edit"; ref: Reference };

interface Props {
  mode: Mode;
  /** Tags already in use, offered as suggestions. */
  knownTags: string[];
  onClose(): void;
  /** Said when something was kept or changed, with a note when the screenshot could not be taken. */
  onSaved(text: string): void;
  /** A new screenshot replaced the old one, so pictures of this reference are fetched again. */
  onPictureChanged(id: string): void;
}

interface Saved {
  reference: Reference;
  thumb_error?: string | null;
}

export function ReferenceDialog({ mode, knownTags, onClose, onSaved, onPictureChanged }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const editing = mode.kind === "edit" ? mode.ref : null;
  const [tab, setTab] = useState<"page" | "file">("page");
  const [url, setUrl] = useState(editing?.url ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState(editing?.title ?? "");
  const [kind, setKind] = useState<string>(editing?.kind ?? "");
  const [tags, setTags] = useState((editing?.tags ?? []).join(", "));
  const [note, setNote] = useState(editing?.note ?? "");
  const [capture, setCapture] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<Reference | null>(editing);
  const [bust, setBust] = useState(0);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  const picture = useBlobUrl(current ? pictureOf(current, bust) : null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        const body: Record<string, unknown> = { title, kind: kind || undefined, tags: parseTags(tags), note };
        if (editing.url && url !== editing.url) body.url = url;
        await send("PUT", `/api/references/${encodeURIComponent(editing.id)}`, body);
        onSaved(`Saved ${title || editing.title}`);
      } else if (tab === "page") {
        const res = await send<Saved>("POST", "/api/references", { url, title: title || undefined, kind: kind || undefined, tags: parseTags(tags), note, capture });
        onSaved(res.thumb_error ? `Kept ${res.reference.title}. No screenshot: ${res.thumb_error}` : `Kept ${res.reference.title}`);
      } else {
        if (!file) throw new Error("Choose a file first");
        if (file.size > MAX_UPLOAD_MIB * 1024 * 1024) throw new Error(`That file is larger than ${MAX_UPLOAD_MIB} MiB`);
        const form = new FormData();
        form.set("file", file);
        if (title) form.set("title", title);
        if (kind) form.set("kind", kind);
        form.set("tags", parseTags(tags).join(","));
        form.set("note", note);
        const res = await sendForm<Saved>("/api/references/upload", form);
        onSaved(`Kept ${res.reference.title}`);
      }
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function retake() {
    if (!editing) return;
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ reference: Reference }>("POST", `/api/references/${encodeURIComponent(editing.id)}/thumbnail`);
      setCurrent(res.reference);
      setBust((b) => b + 1);
      onPictureChanged(editing.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const canSave = editing ? title.trim() !== "" : tab === "page" ? url.trim() !== "" : file !== null;
  const spinner = busy ? <span className="loading loading-spinner loading-xs" /> : null;

  return (
    <dialog ref={ref} className="modal" aria-labelledby="ref-dialog-title" onClose={onClose}>
      <div className="modal-box flex max-h-[90vh] w-11/12 max-w-xl flex-col gap-4 overflow-hidden">
        <div className="flex items-start justify-between gap-4">
          <h2 id="ref-dialog-title" className="text-xl font-bold">
            {editing ? "Edit reference" : "Add a reference"}
          </h2>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        {!editing ? (
          <div role="tablist" className="tabs tabs-border">
            <button type="button" role="tab" aria-selected={tab === "page"} className={`tab px-2 sm:px-3 ${tab === "page" ? "tab-active" : ""}`} onClick={() => setTab("page")}>
              Web page
            </button>
            <button type="button" role="tab" aria-selected={tab === "file"} className={`tab px-2 sm:px-3 ${tab === "file" ? "tab-active" : ""}`} onClick={() => setTab("file")}>
              Upload a file
            </button>
          </div>
        ) : null}

        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 pb-1">
          {editing && current ? (
            <div className="space-y-2">
              <div className="flex h-44 items-center justify-center overflow-hidden rounded-box bg-base-200">
                {picture.url ? <img src={picture.url} alt="" className="h-full w-full object-cover object-top" /> : <span className="text-xs opacity-50">{current.thumb ? "Loading..." : "No picture"}</span>}
              </div>
              {editing.url ? (
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void retake()}>
                  {spinner}
                  {current.thumb ? "Take a new screenshot" : "Take a screenshot"}
                </button>
              ) : (
                <p className="text-xs opacity-60">{editing.original_name ?? "Uploaded file"}</p>
              )}
            </div>
          ) : null}

          {!editing && tab === "page" ? (
            <label className="form-control w-full space-y-1">
              <span className="text-sm font-medium">Web address</span>
              <input className="input w-full" type="url" placeholder="https://example.com/pricing" value={url} maxLength={2000} onChange={(e) => setUrl(e.target.value)} autoFocus />
            </label>
          ) : null}
          {editing?.url ? (
            <label className="form-control w-full space-y-1">
              <span className="text-sm font-medium">Web address</span>
              <input className="input w-full" type="url" value={url} maxLength={2000} onChange={(e) => setUrl(e.target.value)} />
              {url !== editing.url ? <span className="text-xs opacity-60">A new address drops the old screenshot.</span> : null}
            </label>
          ) : null}
          {!editing && tab === "file" ? (
            <label className="form-control w-full space-y-1">
              <span className="text-sm font-medium">File</span>
              <input className="file-input w-full" type="file" accept={ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              <span className="text-xs opacity-60">PNG, JPEG, GIF or WebP images, PDFs, and MP4 or WebM videos, up to {MAX_UPLOAD_MIB} MiB. What a file is gets decided by its content, not its name.</span>
            </label>
          ) : null}

          <label className="form-control w-full space-y-1">
            <span className="text-sm font-medium">Title</span>
            <input className="input w-full" value={title} maxLength={200} placeholder={editing ? undefined : tab === "page" ? (hostOf(url) || "Taken from the address") : "Taken from the file name"} onChange={(e) => setTitle(e.target.value)} />
          </label>

          <label className="form-control w-full space-y-1">
            <span className="text-sm font-medium">What it is</span>
            <select className="select w-full" value={kind} onChange={(e) => setKind(e.target.value)}>
              {!editing ? <option value="">Work it out for me</option> : null}
              {KIND_OPTIONS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>

          <label className="form-control w-full space-y-1">
            <span className="text-sm font-medium">Tags</span>
            <input className="input w-full" list="known-tags" value={tags} maxLength={500} placeholder="landing, pricing, dark-mode" onChange={(e) => setTags(e.target.value)} />
            <datalist id="known-tags">
              {knownTags.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </label>

          <label className="form-control w-full space-y-1">
            <span className="text-sm font-medium">Why you like it</span>
            <textarea className="textarea h-24 w-full" value={note} maxLength={2000} placeholder="What to take from it. A worker reads this." onChange={(e) => setNote(e.target.value)} />
          </label>

          {!editing && tab === "page" ? (
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input type="checkbox" className="checkbox checkbox-sm mt-0.5" checked={capture} onChange={(e) => setCapture(e.target.checked)} />
              <span>
                Take a screenshot of the page
                <span className="block text-xs opacity-60">Needs Chrome, Chromium or Edge on this machine. The page opens in a throwaway browser profile, and only public pages are fetched.</span>
              </span>
            </label>
          ) : null}

          {error ? (
            <div role="alert" className="alert alert-error text-sm">
              {error}
            </div>
          ) : null}
        </div>

        <div className="modal-action mt-0">
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-ghost">
              Cancel
            </button>
          </form>
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || !canSave} onClick={() => void save()}>
            {spinner}
            {editing ? "Save" : "Keep"}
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

/** Refreshes a list after an edit. Kept here so the page and the dialog agree on the shape. */
export async function loadReferences() {
  return api<{ references: Reference[]; usage: Record<string, { item: string; project: string; title: string }[]> }>("/api/references");
}
