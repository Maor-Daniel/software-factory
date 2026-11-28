import type { WorkerView } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, fetchBlob, send, subscribe } from "./api";
import { Markdown } from "./MarkdownView";
import { errorMessage } from "./skills-ui";
import { PRESET_OPTIONS, STATUS_BADGE, STATUS_LABEL, type WorkerForm, createBody, formFor, isLive, notesWithAnswer, workerLine } from "./workers-ui";

interface Preflight {
  ready: boolean;
  checks: { id: string; ok: boolean; detail: string }[];
}
interface NamedRow {
  id: string;
  kind: string;
  name: string;
}
interface SkillsInventory {
  rows: { name: string; source: string; valid: boolean; scope: { kind: string } }[];
}

/** The workers of one entry: start one, follow it, read what it made. Everything a worker wrote is shown as plain data, never as markup. */
export function Workers({ entry, notes, onSaveNotes }: { entry: string; notes: string; onSaveNotes: (notes: string) => Promise<void> }) {
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setWorkers((await api<{ workers: WorkerView[] }>(`/api/workspace/${entry}/workers`)).workers);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [entry]);
  useEffect(() => void load(), [load]);

  // The server says when a worker changes, so the list follows without asking again and again.
  useEffect(() => {
    const ctl = new AbortController();
    subscribe(
      (m) => {
        if (m.event !== "worker.updated") return;
        try {
          if ((JSON.parse(m.data) as { entry?: string }).entry === entry) void load();
        } catch {
          // A message that is not ours to read is ignored.
        }
      },
      () => undefined,
      ctl.signal,
    );
    return () => ctl.abort();
  }, [entry, load]);

  async function act(op: "POST" | "DELETE", url: string) {
    setError(null);
    try {
      await send(op, url);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section className="space-y-2" aria-label="Workers">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Workers</h3>
        <button type="button" className="btn btn-sm" onClick={() => setCreating(true)}>
          New worker
        </button>
      </div>
      {workers.length === 0 ? <p className="text-sm opacity-60">No workers yet. A worker does one job for this entry, such as answering a question, researching a topic or writing an email.</p> : null}
      <ul className="space-y-2">
        {workers.map((w) => (
          <li key={w.id} className="rounded-box border border-base-300 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`badge whitespace-nowrap ${STATUS_BADGE[w.status]}`}>{STATUS_LABEL[w.status]}</span>
              <button type="button" className="link min-w-0 flex-1 truncate text-left text-sm font-medium" onClick={() => setOpen(open === w.id ? null : w.id)} aria-expanded={open === w.id}>
                {w.title}
              </button>
              {isLive(w) ? (
                <button type="button" className="btn btn-xs" onClick={() => void act("POST", `/api/workers/${w.id}/cancel`)}>
                  Cancel
                </button>
              ) : (
                <>
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => void act("POST", `/api/workers/${w.id}/rerun`)}>
                    Run again
                  </button>
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => void act("DELETE", `/api/workers/${w.id}`)}>
                    Delete
                  </button>
                </>
              )}
            </div>
            <p className="mt-1 break-words text-xs opacity-70" aria-live={w.status === "running" ? "polite" : "off"}>
              {workerLine(w)}
            </p>
            {open === w.id ? <WorkerDetail w={w} canSave={notesWithAnswer(notes, w) !== null} onSave={() => void onSaveNotes(notesWithAnswer(notes, w) ?? notes).catch((e) => setError(errorMessage(e)))} /> : null}
          </li>
        ))}
      </ul>
      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      {creating ? (
        <NewWorkerDialog
          entry={entry}
          onClose={() => setCreating(false)}
          onStarted={(w) => {
            setCreating(false);
            setOpen(w.id);
            void load();
          }}
        />
      ) : null}
    </section>
  );
}

function WorkerDetail({ w, canSave, onSave }: { w: WorkerView; canSave: boolean; onSave: () => void }) {
  async function download(path: string) {
    const blob = await fetchBlob(`/api/workers/${w.id}/files/${path.split("/").map(encodeURIComponent).join("/")}`);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = path.split("/").pop() ?? "file";
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div className="mt-2 space-y-3 border-t border-base-300 pt-2">
      <p className="whitespace-pre-wrap break-words text-xs opacity-70">{w.prompt}</p>
      {w.result ? (
        <div>
          <Markdown source={w.result} />
          {canSave ? (
            <button type="button" className="btn btn-xs mt-2" onClick={onSave}>
              Add the answer to the notes
            </button>
          ) : null}
        </div>
      ) : null}
      {w.status === "failed" && w.error ? (
        <div role="alert" className="alert alert-error text-sm">
          {w.error.summary}
        </div>
      ) : null}
      {w.files.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {w.files.map((f) => (
            <li key={f.path} className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-xs">{f.path}</span>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => void download(f.path)}>
                Download
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {w.kept_private.length > 0 ? <p className="break-words text-xs opacity-70">Kept on this machine only: {w.kept_private.join("; ")}</p> : null}
    </div>
  );
}

function NewWorkerDialog({ entry, onClose, onStarted }: { entry: string; onClose: () => void; onStarted: (w: WorkerView) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState<WorkerForm>(() => formFor("ask"));
  const [agents, setAgents] = useState<NamedRow[]>([]);
  const [skills, setSkills] = useState<string[]>([]);
  const [pre, setPre] = useState<Preflight | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  useEffect(() => {
    api<{ inventory: { rows: NamedRow[] } }>("/api/claude").then((r) => setAgents(r.inventory.rows.filter((x) => x.kind === "agent")), () => undefined);
    api<SkillsInventory>("/api/skills").then((inv) => setSkills([...new Set(inv.rows.filter((r) => r.source === "factory" && r.valid && r.scope.kind === "global").map((r) => r.name))].sort()), () => undefined);
    api<Preflight>("/api/workers/preflight").then(setPre, () => undefined);
  }, []);

  const set = (patch: Partial<WorkerForm>) => setForm((f) => ({ ...f, ...patch }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const made = createBody(form);
    if (!made.ok) return setError(made.why);
    setBusy(true);
    setError(null);
    try {
      onStarted((await send<{ worker: WorkerView }>("POST", `/api/workspace/${entry}/workers`, made.body)).worker);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const blocked = pre?.checks.filter((c) => !c.ok) ?? [];
  return (
    <dialog ref={ref} className="modal" aria-labelledby="worker-title" onClose={onClose}>
      <form className="modal-box flex max-h-[90vh] w-11/12 max-w-2xl flex-col gap-3 overflow-y-auto" onSubmit={(e) => void submit(e)}>
        <h2 id="worker-title" className="text-xl font-bold">
          New worker
        </h2>
        <div className="flex flex-wrap gap-2" role="group" aria-label="What kind of job">
          {PRESET_OPTIONS.map((p) => (
            <button key={p.id} type="button" className={`btn btn-sm ${form.preset === p.id ? "btn-primary" : ""}`} aria-pressed={form.preset === p.id} onClick={() => setForm(formFor(p.id))}>
              {p.label}
            </button>
          ))}
        </div>
        {form.preset === "presentation" ? <p className="text-xs opacity-70">Plan it first: use "Plan this presentation with me" in the entry, and the slides are written from your answers.</p> : null}
        <label className="form-control">
          <span className="mb-1 block text-sm font-medium">What should it do?</span>
          <textarea className="textarea h-36 w-full" value={form.prompt} onChange={(e) => set({ prompt: e.target.value })} maxLength={20000} required />
        </label>
        <label className="form-control">
          <span className="mb-1 block text-sm font-medium">Agent (optional)</span>
          <select className="select w-full" value={form.agent} onChange={(e) => set({ agent: e.target.value })}>
            <option value="">No agent</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        {skills.length > 0 ? (
          <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-medium">Skills to follow</legend>
            {skills.map((s) => (
              <label key={s} className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="checkbox checkbox-sm" checked={form.skills.includes(s)} onChange={() => set({ skills: form.skills.includes(s) ? form.skills.filter((x) => x !== s) : [...form.skills, s] })} />
                {s}
              </label>
            ))}
          </fieldset>
        ) : null}
        <fieldset className="space-y-1">
          <legend className="mb-1 text-sm font-medium">What it can use</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm" checked={form.notes} onChange={(e) => set({ notes: e.target.checked })} /> The notes of this entry
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm" checked={form.references} onChange={(e) => set({ references: e.target.checked })} /> The linked references
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm" checked={form.web} onChange={(e) => set({ web: e.target.checked })} /> Search and read the web
          </label>
          <p className="text-xs opacity-70">A worker can read, and write files in its own working folder. It cannot run commands.</p>
        </fieldset>
        {blocked.map((c) => (
          <div key={c.id} role="alert" className="alert alert-warning text-sm">
            {c.detail}
          </div>
        ))}
        {error ? (
          <div role="alert" className="alert alert-error">
            {error}
          </div>
        ) : null}
        <div className="modal-action">
          <button type="button" className="btn btn-ghost" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || blocked.length > 0}>
            {busy ? <span className="loading loading-spinner loading-xs" /> : null}
            Start
          </button>
        </div>
      </form>
    </dialog>
  );
}
