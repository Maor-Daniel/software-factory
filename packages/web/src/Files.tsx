import type { FileEntry, FileView, Listing, WorkspaceChangeInfo } from "@factory/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fetchBlob, send } from "./api";
import { baseName, crumbs, fileFromHash, fileHref, handOffFiles, newFilePath, parentOf } from "./files-ui";
import { Markdown } from "./MarkdownView";
import { workspaceHref } from "./route";
import { errorMessage, formatBytes } from "./skills-ui";

type Listed = Listing & { changed: Record<string, WorkspaceChangeInfo> };

const enc = encodeURIComponent;

export function Files({ project }: { project: string }) {
  const base = `/api/files/${enc(project)}`;
  const [listings, setListings] = useState<Record<string, Listed>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set([""]));
  const [showHidden, setShowHidden] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [file, setFile] = useState<string | null>(() => fileFromHash(window.location.hash));
  const [folder, setFolder] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // A confirmation is for a moment: it goes by itself.
  useEffect(() => {
    if (notice === null) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);
  const hidden = useRef(showHidden);
  hidden.current = showHidden;

  const load = useCallback(
    async (dir: string) => {
      try {
        const got = await api<Listed>(`${base}/list?path=${enc(dir)}${hidden.current ? "&hidden=1" : ""}`);
        setListings((l) => ({ ...l, [dir]: got }));
        return true;
      } catch (err) {
        if (dir === "") setProblem(errorMessage(err));
        else setOpen((o) => new Set([...o].filter((p) => p !== dir)));
        return false;
      }
    },
    [base],
  );

  const reloadAll = useCallback(async () => {
    setProblem(null);
    await Promise.all([...open].map((dir) => load(dir)));
  }, [load, open]);

  // Hidden files change what every open folder shows: read them again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the toggle drives this
  useEffect(() => {
    void reloadAll();
  }, [showHidden]);

  useEffect(() => {
    const onHash = () => setFile(fileFromHash(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Claude may be writing while this page is open: look again now and then, so a new file and its badge appear without a reload.
  useEffect(() => {
    const t = setInterval(() => void reloadAll(), 6000);
    return () => clearInterval(t);
  }, [reloadAll]);

  async function toggle(dir: string) {
    setFolder(dir);
    if (open.has(dir)) {
      setOpen((o) => new Set([...o].filter((p) => p !== dir)));
      return;
    }
    if (await load(dir)) setOpen((o) => new Set(o).add(dir));
  }

  const changed = listings[""]?.changed ?? {};
  const needle = filter.trim().toLowerCase();

  function addToChat(files: string[]) {
    handOffFiles(project, files);
    window.location.assign(workspaceHref(project, "chat"));
  }

  function openFile(path: string) {
    setFile(path);
    window.history.replaceState(null, "", fileHref(project, path));
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Files</h1>
          <p className="text-sm opacity-70">The files in the {project} folder. Open them, edit them, and pick the ones to bring into a chat.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm" onClick={() => setCreating(true)}>
            New file
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void reloadAll()}>
            Refresh
          </button>
        </div>
      </header>
      {problem ? (
        <div role="alert" className="alert alert-error">
          {problem}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="rounded-box border border-success/40 bg-success/10 px-3 py-2 text-sm">
          {notice}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-2">
          <div className="flex items-center gap-2">
            <input type="search" className="input input-sm input-bordered min-w-0 flex-1" placeholder="Filter files" aria-label="Filter files" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <label className="label cursor-pointer gap-1 text-xs">
              <input type="checkbox" className="checkbox checkbox-xs" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
              Hidden
            </label>
          </div>
          {selected.size > 0 ? (
            <div className="flex items-center justify-between gap-2 rounded-box bg-primary/10 px-3 py-2 text-xs">
              <span>{selected.size} selected</span>
              <span className="flex gap-1">
                <button type="button" className="btn btn-primary btn-xs" onClick={() => addToChat([...selected])}>
                  Add to chat
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSelected(new Set())}>
                  Clear
                </button>
              </span>
            </div>
          ) : null}
          <div className="max-h-[70vh] overflow-auto rounded-box border border-base-300 bg-base-100 p-1 text-sm" role="tree" aria-label={`${project} files`}>
            {listings[""] === undefined && !problem ? <span className="loading loading-spinner loading-sm m-3" aria-label="Loading" /> : null}
            <Folder dir="" depth={0} listings={listings} open={open} needle={needle} changed={changed} selected={selected} current={file} folder={folder} onToggle={toggle} onOpen={openFile} onSelect={(p) => setSelected((s) => (s.has(p) ? new Set([...s].filter((x) => x !== p)) : new Set(s).add(p)))} />
          </div>
        </aside>

        <section className="min-h-[24rem] min-w-0 rounded-box border border-base-300 bg-base-100">
          {file === null ? (
            <div className="p-10 text-center text-sm opacity-60">
              <p className="font-medium">Pick a file to see it here</p>
              <p>Text, Markdown, pictures and PDFs open in this page. Anything else can be shown in its folder.</p>
            </div>
          ) : (
            <Viewer key={file} project={project} path={file} change={changed[file] ?? null} onChanged={() => void reloadAll()} onAddToChat={() => addToChat([file])} onGone={() => setFile(null)} onNotice={setNotice} />
          )}
        </section>
      </div>

      {creating ? (
        <NewFileDialog
          folder={folder}
          onClose={() => setCreating(false)}
          onCreate={async (path) => {
            await send("PUT", `${base}/file`, { path, content: "", expect_hash: null });
            setCreating(false);
            const dir = parentOf(path);
            // Every folder on the way is shown open, so the new file is in sight.
            setOpen((o) => new Set([...o, "", ...crumbs(dir).map((c) => c.path)]));
            await Promise.all(["", ...crumbs(dir).map((c) => c.path)].map((d) => load(d)));
            openFile(path);
          }}
        />
      ) : null}
    </div>
  );
}

interface FolderProps {
  dir: string;
  depth: number;
  listings: Record<string, Listed>;
  open: Set<string>;
  needle: string;
  changed: Record<string, WorkspaceChangeInfo>;
  selected: Set<string>;
  current: string | null;
  folder: string;
  onToggle(dir: string): void;
  onOpen(path: string): void;
  onSelect(path: string): void;
}

function Folder(props: FolderProps) {
  const { dir, depth, listings, open, needle, changed, selected, current, folder } = props;
  const listing = listings[dir];
  if (!listing) return null;
  const shown = listing.entries.filter((e) => needle === "" || e.type === "dir" || e.name.toLowerCase().includes(needle));
  return (
    <ul role="group" className="min-w-0">
      {shown.length === 0 ? <li className="px-3 py-1 text-xs opacity-60" style={{ paddingLeft: `${depth * 14 + 12}px` }}>{needle ? "No file matches" : "Empty folder"}</li> : null}
      {shown.map((e) => (
        <Row key={e.path} {...props} entry={e} isOpen={open.has(e.path)} isCurrent={current === e.path} isFolder={folder === e.path} isSelected={selected.has(e.path)} change={changed[e.path] ?? null} />
      ))}
      {listing.truncated ? <li className="px-3 py-1 text-xs opacity-60">Only the first {listing.entries.length} are shown</li> : null}
    </ul>
  );
}

function Row(props: FolderProps & { entry: FileEntry; isOpen: boolean; isCurrent: boolean; isFolder: boolean; isSelected: boolean; change: WorkspaceChangeInfo | null }) {
  const { entry: e, depth, isOpen, isCurrent, isSelected, change, onToggle, onOpen, onSelect } = props;
  const pad = { paddingLeft: `${depth * 14 + 4}px` };
  if (e.type === "dir") {
    return (
      <li role="treeitem" aria-expanded={isOpen}>
        <button type="button" className={`flex w-full min-w-0 items-center gap-1 rounded px-1 py-1 text-left hover:bg-base-200 ${props.isFolder ? "font-semibold" : ""}`} style={pad} onClick={() => onToggle(e.path)}>
          <span aria-hidden="true" className="w-4 text-xs opacity-60">
            {isOpen ? "▾" : "▸"}
          </span>
          <span className="truncate">{e.name}</span>
        </button>
        {isOpen ? <Folder dir={e.path} depth={depth + 1} listings={props.listings} open={props.open} needle={props.needle} changed={props.changed} selected={props.selected} current={props.current} folder={props.folder} onToggle={onToggle} onOpen={onOpen} onSelect={onSelect} /> : null}
      </li>
    );
  }
  const blocked = e.protected;
  return (
    <li role="treeitem" aria-selected={isCurrent}>
      <div className={`flex min-w-0 items-center gap-1 rounded px-1 py-1 ${isCurrent ? "bg-primary/10" : "hover:bg-base-200"}`} style={pad}>
        <input type="checkbox" className="checkbox checkbox-xs" aria-label={`Select ${e.name}`} checked={isSelected} disabled={blocked || e.type === "link"} onChange={() => onSelect(e.path)} />
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:opacity-50" disabled={blocked || e.type === "link"} title={blocked ? "Kept private: it can look like it holds a secret" : e.path} onClick={() => onOpen(e.path)}>
          <span className="truncate">{e.name}</span>
          {blocked ? <span className="badge badge-ghost badge-xs">private</span> : null}
          {change ? <span className="badge badge-primary badge-soft badge-xs shrink-0" title={`${change.action === "created" ? "Created" : "Changed"} by Claude`}>by Claude</span> : null}
        </button>
        <span className="shrink-0 text-xs opacity-50">{formatBytes(e.bytes)}</span>
      </div>
    </li>
  );
}

type ViewerState = { file: FileView; media: string | null } | { error: string };

function Viewer({ project, path, change, onChanged, onAddToChat, onGone, onNotice }: { project: string; path: string; change: WorkspaceChangeInfo | null; onChanged(): void; onAddToChat(): void; onGone(): void; onNotice(text: string | null): void }) {
  const base = `/api/files/${enc(project)}`;
  const [state, setState] = useState<ViewerState | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  const read = useCallback(async () => {
    setProblem(null);
    try {
      const { file } = await api<{ file: FileView }>(`${base}/file?path=${enc(path)}`);
      let media: string | null = null;
      if (file.kind === "image" || file.kind === "pdf") media = URL.createObjectURL(await fetchBlob(`${base}/media?path=${enc(path)}`));
      setState((old) => {
        if (old && "media" in old && old.media) URL.revokeObjectURL(old.media);
        return { file, media };
      });
    } catch (err) {
      setState({ error: errorMessage(err) });
    }
  }, [base, path]);

  useEffect(() => {
    void read();
  }, [read]);
  useEffect(
    () => () => {
      setState((old) => {
        if (old && "media" in old && old.media) URL.revokeObjectURL(old.media);
        return old;
      });
    },
    [],
  );

  // What Claude changes while the file is open shows at once, unless the person is in the middle of their own edit.
  const changeId = change?.id ?? null;
  useEffect(() => {
    if (draft === null && state && "file" in state) void read();
    // biome-ignore lint/correctness/useExhaustiveDependencies: only a new change drives this
  }, [changeId]);

  if (state === null) return <div className="p-6"><span className="loading loading-spinner" aria-label="Loading" /></div>;
  if ("error" in state) {
    return (
      <div className="space-y-3 p-6">
        <div role="alert" className="alert alert-warning text-sm">
          {state.error}
        </div>
        <button type="button" className="btn btn-sm" onClick={onGone}>
          Close
        </button>
      </div>
    );
  }
  const { file, media } = state;
  const editable = (file.kind === "text" || file.kind === "markdown") && !file.tooLarge;
  const dirty = draft !== null && draft !== file.text;

  async function save() {
    if (draft === null) return;
    setSaving(true);
    setProblem(null);
    try {
      await send("PUT", `${base}/file`, { path, content: draft, expect_hash: file.hash });
      setDraft(null);
      onNotice(`Saved ${baseName(path)}`);
      await read();
      onChanged();
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function show(mode: "open" | "reveal") {
    setProblem(null);
    try {
      await send("POST", `${base}/open`, { path, mode });
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }

  async function undo() {
    if (!change) return;
    setProblem(null);
    try {
      await send("POST", `${base}/changes/${enc(change.id)}/undo`);
      onNotice(`Put ${baseName(path)} back as it was before Claude's change`);
      await read();
      onChanged();
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }

  return (
    <div className="flex min-w-0 flex-col">
      <div className="space-y-2 border-b border-base-300 p-3">
        <nav aria-label="Where this file is" className="flex flex-wrap items-center gap-1 text-xs opacity-70">
          <span>{project}</span>
          {crumbs(path).map((c, i, all) => (
            <span key={c.path} className="flex items-center gap-1">
              <span aria-hidden="true">/</span>
              <span className={i === all.length - 1 ? "font-semibold opacity-100" : ""}>{c.name}</span>
            </span>
          ))}
        </nav>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 break-all text-lg font-semibold">{file.name}</h2>
          <span className="text-xs opacity-60">{formatBytes(file.bytes)}</span>
          {change ? <span className="badge badge-primary badge-soft badge-sm">{change.action === "created" ? "Created" : "Changed"} by Claude</span> : null}
          <span className="ml-auto flex flex-wrap gap-1">
            {change?.undoable ? (
              <button type="button" className="btn btn-xs" onClick={() => void undo()}>
                Undo Claude's change
              </button>
            ) : null}
            <button type="button" className="btn btn-xs btn-primary btn-soft" onClick={onAddToChat}>
              Add to chat
            </button>
            {file.kind !== "binary" ? (
              <button type="button" className="btn btn-xs" onClick={() => void show("open")}>
                Open
              </button>
            ) : null}
            <button type="button" className="btn btn-xs" onClick={() => void show("reveal")}>
              Show in folder
            </button>
            <button type="button" className="btn btn-xs btn-ghost text-error" onClick={() => setAsking(true)}>
              Delete
            </button>
          </span>
        </div>
      </div>
      {problem ? (
        <div role="alert" className="alert alert-warning m-3 text-sm">
          <span>{problem}</span>
          {problem.includes("changed since") ? (
            <button type="button" className="btn btn-xs" onClick={() => {
              setDraft(null);
              void read();
            }}>
              Reload
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="min-w-0 p-3">
        {file.kind === "image" && media ? <img src={media} alt={file.name} className="mx-auto max-h-[70vh] max-w-full rounded-box border border-base-300 object-contain" /> : null}
        {file.kind === "pdf" && media ? <iframe src={media} title={file.name} className="h-[70vh] w-full rounded-box border border-base-300" /> : null}
        {file.kind === "binary" ? <p className="py-8 text-center text-sm opacity-70">This kind of file cannot be shown here. Use Show in folder to find it.</p> : null}
        {file.tooLarge ? <p className="py-8 text-center text-sm opacity-70">This file is too large to open here ({formatBytes(file.bytes)}). Use Open or Show in folder.</p> : null}
        {editable && file.text !== null ? (
          draft === null ? (
            <div className="space-y-2">
              <button type="button" className="btn btn-xs" onClick={() => setDraft(file.text)}>
                Edit
              </button>
              {file.kind === "markdown" ? (
                <div className="max-h-[65vh] overflow-y-auto rounded-box border border-base-300 p-4">
                  <Markdown source={file.text} />
                </div>
              ) : (
                <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 font-mono text-xs leading-relaxed">{file.text === "" ? "This file is empty." : file.text}</pre>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <textarea className="textarea textarea-bordered h-[60vh] w-full font-mono text-xs leading-relaxed" spellCheck={false} aria-label={`Edit ${file.name}`} value={draft} onChange={(e) => setDraft(e.target.value)} />
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-sm" disabled={saving} onClick={() => setDraft(null)}>
                  {dirty ? "Discard" : "Close editor"}
                </button>
                <button type="button" className="btn btn-sm btn-primary" disabled={!dirty || saving} onClick={() => void save()}>
                  {saving ? "Saving..." : "Save"}
                </button>
              </div>
            </div>
          )
        ) : null}
      </div>
      {asking ? (
        <ConfirmDeleteFile
          name={file.name}
          onCancel={() => setAsking(false)}
          onConfirm={async () => {
            setAsking(false);
            try {
              await send("DELETE", `${base}/file?path=${enc(path)}&hash=${enc(file.hash)}`);
              onNotice(`Deleted ${file.name}`);
              onGone();
              onChanged();
              window.history.replaceState(null, "", workspaceHref(project, "files"));
            } catch (err) {
              setProblem(errorMessage(err));
            }
          }}
        />
      ) : null}
    </div>
  );
}

function ConfirmDeleteFile({ name, onCancel, onConfirm }: { name: string; onCancel(): void; onConfirm(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="modal" aria-labelledby="file-delete-title" onClose={onCancel}>
      <div className="modal-box max-w-md space-y-3">
        <h2 id="file-delete-title" className="text-lg font-bold">
          Delete this file?
        </h2>
        <p className="break-words text-sm">"{name}" is removed from the folder. It does not go to the bin, so it cannot be brought back from here.</p>
        <div className="modal-action">
          <button type="button" className="btn btn-sm" onClick={onCancel}>
            Keep it
          </button>
          <button type="button" className="btn btn-sm btn-error" onClick={onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </dialog>
  );
}

function NewFileDialog({ folder, onClose, onCreate }: { folder: string; onClose(): void; onCreate(path: string): Promise<void> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  const target = useMemo(() => newFilePath(folder, name), [folder, name]);
  async function submit() {
    if ("problem" in target) return setProblem(target.problem);
    setBusy(true);
    setProblem(null);
    try {
      await onCreate(target.path);
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} className="modal" aria-labelledby="file-new-title" onClose={onClose}>
      <form
        className="modal-box max-w-md space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id="file-new-title" className="text-lg font-bold">
          New file
        </h2>
        <p className="text-sm opacity-70">{folder === "" ? "It goes in the top folder of the project." : `It goes in ${folder}.`} A name like docs/notes.md makes the folder too.</p>
        {problem ? (
          <div role="alert" className="alert alert-error text-sm">
            {problem}
          </div>
        ) : null}
        <input className="input input-bordered w-full" aria-label="File name" placeholder="notes.md" value={name} onChange={(e) => setName(e.target.value)} />
        <div className="modal-action">
          <button type="button" className="btn btn-sm" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy || name.trim() === ""}>
            {busy ? "Creating..." : "Create"}
          </button>
        </div>
      </form>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}
