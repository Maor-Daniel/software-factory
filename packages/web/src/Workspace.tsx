import type { Reference, WorkspaceEntry, WorkspaceEntryView } from "@factory/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, api, send } from "./api";
import { MarkdownEditor } from "./MarkdownView";
import { NewItemDialog } from "./NewItemDialog";
import { Interview } from "./Interview";
import { Workers } from "./Workers";
import { Chats, WorkingFolder } from "./WorkspaceChats";
import { browserLocal, hashParam } from "./search-ui";
import { errorMessage } from "./skills-ui";
import { DEFAULT_PREFS, STATUS_LABEL, STATUS_OPTIONS, type WorkspacePrefs, filterEntries, loadPrefs, pipelinePrefill, savePrefs } from "./workspace-ui";
import type { Project } from "@factory/core";

export function Workspace() {
  const [entries, setEntries] = useState<WorkspaceEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [prefs, setPrefs] = useState<WorkspacePrefs>(() => loadPrefs(browserLocal()));
  const [noteHits, setNoteHits] = useState<Set<string>>(new Set());
  const [openId] = useState<string | null>(() => hashParam("open") || null);
  const [creating, setCreating] = useState(false);
  // An entry is a page of its own at #/workspace?open=<id>, so the browser's back button and a reload both land where the person was.
  const open = (id: string) => void (window.location.hash = `#/workspace?open=${encodeURIComponent(id)}`);
  const back = () => void (window.location.hash = "#/workspace");

  const load = useCallback(async () => {
    try {
      setEntries((await api<{ entries: WorkspaceEntry[] }>("/api/workspace")).entries);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const change = (next: WorkspacePrefs) => {
    setPrefs(next);
    savePrefs(browserLocal(), next);
  };

  // Words in the notes are found by the server, which is the one that reads them. A newer typing cancels the older question.
  useEffect(() => {
    const q = query.trim();
    if (!prefs.inNotes || q === "") return setNoteHits(new Set());
    const ctl = new AbortController();
    const t = setTimeout(() => {
      api<{ hits: { id: string }[] }>(`/api/search?q=${encodeURIComponent(q)}&sources=workspace&bodies=1&limit=50`, ctl.signal)
        .then((r) => setNoteHits(new Set(r.hits.map((h) => h.id))))
        .catch(() => undefined);
    }, 200);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [query, prefs.inNotes]);

  const linkedProjects = useMemo(() => [...new Set((entries ?? []).flatMap((e) => e.links.projects))].sort(), [entries]);
  const shown = useMemo(() => filterEntries(entries ?? [], query, prefs, noteHits), [entries, query, prefs, noteHits]);

  if (openId !== null || creating) {
    return (
      <EntryPage
        key={openId ?? "new"}
        entry={openId}
        onClose={() => (creating ? setCreating(false) : back())}
        onSaved={(e) => {
          void load();
          // A new entry that was just saved is an entry like any other, so the page goes on from its own address.
          if (creating) open(e.id);
        }}
        onDeleted={back}
      />
    );
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Workspace</h1>
          <p className="text-sm opacity-70">Research, presentations and learning that are not code. Link them to references, or send one to the pipeline when it turns into work.</p>
        </div>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setCreating(true)}>
          New entry
        </button>
      </header>

      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <input type="search" className="input input-sm w-full sm:w-64" placeholder="Search the workspace" aria-label="Search the workspace" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select className="select select-sm w-full sm:w-40" aria-label="Status" value={prefs.status} onChange={(e) => change({ ...prefs, status: e.target.value })}>
          <option value="">Any status</option>
          {STATUS_OPTIONS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        {linkedProjects.length > 0 || prefs.project !== "" ? (
          <select className="select select-sm w-full sm:w-44" aria-label="Project" value={prefs.project} onChange={(e) => change({ ...prefs, project: e.target.value })}>
            <option value="">Any project</option>
            {[...new Set([...linkedProjects, ...(prefs.project ? [prefs.project] : [])])].map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        ) : null}
        <select className="select select-sm w-full sm:w-44" aria-label="Sort" value={prefs.sort} onChange={(e) => change({ ...prefs, sort: e.target.value === "title" ? "title" : "edited" })}>
          <option value="edited">Recently edited</option>
          <option value="title">Title</option>
        </select>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="checkbox checkbox-sm" checked={prefs.inNotes} onChange={(e) => change({ ...prefs, inNotes: e.target.checked })} />
          Search inside notes
        </label>
        <button type="button" className="btn btn-xs btn-ghost" onClick={() => change(DEFAULT_PREFS)}>
          Reset choices
        </button>
      </div>

      {entries === null && !error ? <p className="py-8 text-center text-sm opacity-60">Loading...</p> : null}
      {entries !== null && entries.length === 0 ? (
        <div className="rounded-box bg-base-100 p-8 text-center shadow">
          <p className="font-medium">Nothing in the workspace yet</p>
          <p className="mt-1 text-sm opacity-70">Start a research topic, a talk outline or something you are learning.</p>
        </div>
      ) : entries !== null && shown.length === 0 ? (
        <p className="py-8 text-center text-sm opacity-60">Nothing matches that.</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((e) => (
            <li key={e.id}>
              <button type="button" className="w-full rounded-box bg-base-100 p-4 text-left shadow transition hover:shadow-md" onClick={() => open(e.id)}>
                <span className="block truncate font-semibold">{e.title}</span>
                <span className="mt-1 flex flex-wrap gap-1">
                  <span className="badge badge-sm badge-ghost">{STATUS_LABEL[e.status]}</span>
                  {e.tags.map((t) => (
                    <span key={t} className="badge badge-sm badge-outline">
                      {t}
                    </span>
                  ))}
                </span>
                <span className="mt-2 block text-xs opacity-60">
                  {e.links.references.length} references · {e.links.items.length} work items · {e.links.projects.length} {e.links.projects.length === 1 ? "project" : "projects"}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface PageProps {
  /** An id to open, or null to write a new one. */
  entry: string | null;
  onClose(): void;
  onSaved(entry: WorkspaceEntryView): void;
  onDeleted?(): void;
}

function EntryPage({ entry: id, onClose, onSaved, onDeleted }: PageProps) {
  const [view, setView] = useState<WorkspaceEntryView | null>(null);
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState<string>("open");
  const [tags, setTags] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refs, setRefs] = useState<Reference[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [sending, setSending] = useState(false);

  const fill = useCallback((v: WorkspaceEntryView) => {
    setView(v);
    setTitle(v.title);
    setStatus(v.status);
    setTags(v.tags.join(", "));
    setNotes(v.notes);
  }, []);

  useEffect(() => {
    if (id) api<{ entry: WorkspaceEntryView }>(`/api/workspace/${encodeURIComponent(id)}`).then((r) => fill(r.entry), (err) => setError(errorMessage(err)));
    api<{ references: Reference[] }>("/api/references").then((r) => setRefs(r.references), () => undefined);
    api<{ projects: Project[] }>("/api/projects").then((r) => setProjects(r.projects), () => undefined);
  }, [id, fill]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = { title, status, tags, notes, ...(view ? { expected_updated_at: view.updated_at } : {}) };
      const r = view ? await send<{ entry: WorkspaceEntryView }>("PUT", `/api/workspace/${view.id}`, body) : await send<{ entry: WorkspaceEntryView }>("POST", "/api/workspace", body);
      fill(r.entry);
      onSaved(r.entry);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "workspace-conflict" ? `${err.message}. Go back to the workspace and open the entry again` : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function links(op: "POST" | "DELETE", change: { references?: string[]; items?: string[]; projects?: string[] }) {
    if (!view) return;
    try {
      fill((await send<{ entry: WorkspaceEntryView }>(op, `/api/workspace/${view.id}/links`, change)).entry);
      onSaved(view);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function remove() {
    if (!view || !window.confirm(`Delete "${view.title}"? Its notes go with it.`)) return;
    try {
      await send("DELETE", `/api/workspace/${view.id}`);
      onDeleted?.();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  const linkable = refs.filter((r) => !view?.links.references.includes(r.id));
  const linkableProjects = projects.filter((p) => !view?.links.projects.includes(p.name));
  const prefill = view ? pipelinePrefill({ ...view, notes }) : null;
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <header className="sticky top-0 z-10 -mx-2 flex flex-wrap items-center gap-2 bg-base-200/95 px-2 py-2 backdrop-blur">
        <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
          ← Workspace
        </button>
        <h1 id="entry-title" className="min-w-0 flex-1 truncate text-xl font-bold">
          {view ? title || "Workspace entry" : "New entry"}
        </h1>
        {view ? (
          <>
            <button type="button" className="btn btn-sm btn-ghost btn-error" onClick={() => void remove()}>
              Delete
            </button>
            <button type="button" className="btn btn-sm" disabled={projects.length === 0} title={projects.length === 0 ? "Add a project first" : undefined} onClick={() => setSending(true)}>
              Send to pipeline
            </button>
          </>
        ) : null}
        <button type="submit" form="entry-form" className="btn btn-sm btn-primary" disabled={busy}>
          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
          Save
        </button>
      </header>
      <div className={`grid gap-4 ${view ? "lg:grid-cols-2 lg:items-start" : "max-w-3xl"}`}>
        {/* Only the entry fields live in the form: chats, interview etc. have their own forms, and forms cannot nest. */}
        <form id="entry-form" className="flex flex-col gap-4" onSubmit={(e) => void save(e)}>
          <label className="form-control w-full">
            <span className="mb-1 block text-sm font-medium">Title</span>
            <input className="input w-full" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="form-control">
              <span className="mb-1 block text-sm font-medium">Status</span>
              <select className="select w-full" value={status} onChange={(e) => setStatus(e.target.value)}>
                {STATUS_OPTIONS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-control">
              <span className="mb-1 block text-sm font-medium">Tags</span>
              <input className="input w-full" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="comma, separated" />
            </label>
          </div>
          <div>
            <span className="mb-1 block text-sm font-medium">Notes (Markdown)</span>
            <MarkdownEditor value={notes} onChange={setNotes} label="Notes" startEditing={!view} />
          </div>
        </form>
        {view ? (
          <div className="flex flex-col gap-4 [&>section]:rounded-box [&>section]:bg-base-100 [&>section]:p-4 [&>section]:shadow">
          {view ? (
            <WorkingFolder
              entry={view}
              onChanged={(e) => {
                fill(e);
                onSaved(e);
              }}
            />
          ) : null}
          {view ? <Chats entry={view.id} directory={view.directory ?? null} /> : null}
          {view ? <Interview entry={view.id} onWorker={() => document.querySelector('section[aria-label="Workers"]')?.scrollIntoView({ behavior: "smooth", block: "start" })} /> : null}
          {view ? (
            <Workers
              entry={view.id}
              notes={notes}
              onSaveNotes={async (next) => {
                // Sent with the updated_at this dialog last saw, so it cannot write over a newer edit.
                const r = await send<{ entry: WorkspaceEntryView }>("PUT", `/api/workspace/${view.id}`, { notes: next, expected_updated_at: view.updated_at });
                fill(r.entry);
                onSaved(r.entry);
              }}
            />
          ) : null}
          {view ? (
            <section className="space-y-2" aria-label="Links">
              <h3 className="text-sm font-semibold">Linked references</h3>
              {view.links.references.length === 0 ? <p className="text-sm opacity-60">None yet.</p> : null}
              <ul className="space-y-1 text-sm">
                {view.links.references.map((rid) => (
                  <li key={rid} className="flex items-center justify-between gap-2">
                    <span className="truncate">{refs.find((r) => r.id === rid)?.title ?? "A reference that was removed"}</span>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => void links("DELETE", { references: [rid] })}>
                      Unlink
                    </button>
                  </li>
                ))}
              </ul>
              {linkable.length > 0 ? (
                <select className="select select-sm w-full" aria-label="Link a reference" value="" onChange={(e) => e.target.value && void links("POST", { references: [e.target.value] })}>
                  <option value="">Link a reference...</option>
                  {linkable.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.title}
                    </option>
                  ))}
                </select>
              ) : null}
              <h3 className="text-sm font-semibold">Linked projects</h3>
              {view.links.projects.length === 0 ? <p className="text-sm opacity-60">None yet.</p> : null}
              <ul className="space-y-1 text-sm">
                {view.links.projects.map((name) => (
                  <li key={name} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {name}
                      {projects.some((p) => p.name === name) ? "" : " (not on this machine)"}
                    </span>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => void links("DELETE", { projects: [name] })}>
                      Unlink
                    </button>
                  </li>
                ))}
              </ul>
              {linkableProjects.length > 0 ? (
                <select className="select select-sm w-full" aria-label="Link a project" value="" onChange={(e) => e.target.value && void links("POST", { projects: [e.target.value] })}>
                  <option value="">Link a project...</option>
                  {linkableProjects.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <h3 className="text-sm font-semibold">Work items made from this</h3>
              {view.links.items.length === 0 ? <p className="text-sm opacity-60">None yet.</p> : null}
              <ul className="space-y-1 text-sm">
                {view.links.items.map((iid) => (
                  <li key={iid} className="flex items-center justify-between gap-2">
                    <a className="link" href={`#/pipeline?item=${encodeURIComponent(iid)}`}>
                      {iid}
                    </a>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => void links("DELETE", { items: [iid] })}>
                      Unlink
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          </div>
        ) : null}
        {error ? (
          <div role="alert" className="alert alert-error lg:col-span-2">
            {error}
          </div>
        ) : null}
      </div>
      {sending && view ? (
        <NewItemDialog
          projects={projects}
          defaultProject={projects.some((p) => p.name === prefill?.project) ? (prefill?.project ?? "") : ""}
          prefill={prefill ?? undefined}
          onClose={() => setSending(false)}
          onCreated={(itemId) => {
            setSending(false);
            void links("POST", { items: [itemId] });
          }}
        />
      ) : null}
    </div>
  );
}
