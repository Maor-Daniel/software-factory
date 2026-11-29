import type { Chunk, ChunkView, ProgramSummary, ProgramView } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { CHUNK_STATUS, acceptanceToText, isLaunched, launchAction, newChunk, onProgramEvents, removeChunk, splitChunk, textToAcceptance } from "./programs-ui";
import { workspaceHref } from "./route";
import { errorMessage } from "./skills-ui";

/** Programs of one project: a big change broken into connected chunks, each launched as an ordinary pipeline item. */
export function Programs({ project, programId }: { project: string; programId: string | null }) {
  return programId ? <ProgramDetail project={project} id={programId} /> : <ProgramList project={project} />;
}

function ProgramList({ project }: { project: string }) {
  const [programs, setPrograms] = useState<ProgramSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    api<{ programs: ProgramSummary[] }>(`/api/programs?project=${encodeURIComponent(project)}`).then(
      (r) => {
        setPrograms(r.programs);
        setError(null);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [project]);
  useEffect(() => {
    load();
    return onProgramEvents(() => load());
  }, [load]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-sm opacity-70">
          For a change too big for one session. Write the goal, let the planner break it into chunks that depend on each other, edit them, then launch each one into the pipeline. Nothing is lost if a session ends: what is done is read from the pipeline.
        </p>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
          New program
        </button>
      </div>
      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      {programs?.length === 0 ? <div className="py-10 text-center text-sm opacity-60">No programs yet.</div> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        {programs?.map(({ program, counts }) => (
          <a key={program.id} href={workspaceHref(project, "programs", program.id)} className="block rounded-box border border-base-300 bg-base-100 p-4 shadow-sm transition hover:border-primary/60">
            <div className="flex items-start justify-between gap-2">
              <div className="line-clamp-2 font-semibold">{program.title}</div>
              <span className={`badge badge-sm ${program.status === "approved" ? "badge-soft badge-success" : "badge-ghost"}`}>{program.status === "approved" ? "Approved" : "Draft"}</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1 text-xs">
              {(Object.entries(counts) as [keyof typeof CHUNK_STATUS, number][])
                .filter(([, n]) => n > 0)
                .map(([k, n]) => (
                  <span key={k} className={`badge badge-sm ${CHUNK_STATUS[k].cls}`}>
                    {n} {CHUNK_STATUS[k].text.toLowerCase()}
                  </span>
                ))}
              {Object.values(counts).every((n) => n === 0) ? <span className="opacity-60">No chunks yet</span> : null}
            </div>
          </a>
        ))}
      </div>
      {creating ? <NewProgramDialog project={project} onClose={() => setCreating(false)} onCreated={(id) => (window.location.hash = workspaceHref(project, "programs", id))} /> : null}
    </div>
  );
}

function NewProgramDialog({ project, onClose, onCreated }: { project: string; onClose(): void; onCreated(id: string): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [context, setContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  const submit = async () => {
    setBusy(true);
    try {
      const v = await send<ProgramView>("POST", "/api/programs", { project, title, goal, ...(context.trim() ? { context } : {}) });
      onCreated(v.program.id);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <dialog ref={ref} className="modal" aria-labelledby="np-title" onClose={onClose}>
      <form
        method="dialog"
        className="modal-box w-11/12 max-w-2xl space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id="np-title" className="text-lg font-bold">
          New program
        </h2>
        <label className="form-control block">
          <span className="label-text text-sm">Title</span>
          <input className="input input-bordered w-full" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required />
        </label>
        <label className="form-control block">
          <span className="label-text text-sm">Goal. What should exist when everything is merged?</span>
          <textarea className="textarea textarea-bordered h-40 w-full" value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={20000} required />
        </label>
        <label className="form-control block">
          <span className="label-text text-sm">Shared context for every chunk (optional). Conventions, constraints, links.</span>
          <textarea className="textarea textarea-bordered h-24 w-full" value={context} onChange={(e) => setContext(e.target.value)} maxLength={20000} />
        </label>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        <div className="modal-action">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || title.trim() === "" || goal.trim() === ""}>
            {busy ? "Creating..." : "Create"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function ProgramDetail({ project, id }: { project: string; id: string }) {
  const [view, setView] = useState<ProgramView | null>(null);
  const [draft, setDraft] = useState<Chunk[] | null>(null);
  const [context, setContext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const dirty = useRef(false);

  const adopt = useCallback((v: ProgramView) => {
    setView(v);
    // Edits in progress are not thrown away by a refresh from an event.
    if (!dirty.current) {
      setDraft(v.chunks);
      setContext(v.context);
    }
  }, []);
  const load = useCallback(() => {
    api<ProgramView>(`/api/programs/${id}`).then(
      (v) => {
        adopt(v);
        setError(null);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [id, adopt]);
  useEffect(() => {
    load();
    return onProgramEvents(() => load());
  }, [load]);

  const run = async (what: string, call: () => Promise<ProgramView | { view: ProgramView; launched: boolean }>, ok?: string) => {
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      const r = await call();
      const v = "view" in r ? r.view : r;
      dirty.current = false;
      adopt(v);
      if ("launched" in r && !r.launched) setNotice("Not started yet: there is no free worktree. The chunk stays ready and starts when one is free.");
      else if (ok) setNotice(ok);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  if (!view || !draft) {
    return error ? (
      <div role="alert" className="alert alert-error">
        {error}
      </div>
    ) : (
      <div className="py-10 text-center text-sm opacity-60">Loading...</div>
    );
  }
  const { program } = view;
  const base = `/api/programs/${id}`;
  const edit = (next: Chunk[]) => {
    dirty.current = true;
    setDraft(next);
  };
  const patch = (cid: string, change: Partial<Chunk>) => edit(draft.map((c) => (c.id === cid ? { ...c, ...change } : c)));
  const live = new Map(view.chunks.map((c) => [c.id, c] as const));
  const anyLaunched = view.chunks.some(isLaunched);
  const ctxDirty = context !== view.context;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <a href={workspaceHref(project, "programs")} className="link link-hover text-sm opacity-70">
            All programs
          </a>
          <h2 className="break-words text-xl font-bold">{program.title}</h2>
          <p className="mt-1 max-w-3xl whitespace-pre-wrap text-sm opacity-80">{program.goal}</p>
        </div>
        <span className={`badge ${program.status === "approved" ? "badge-soft badge-success" : "badge-ghost"}`}>{program.status === "approved" ? "Approved" : "Draft"}</span>
      </div>

      {view.pool ? (
        <div role="status" className="alert alert-warning text-sm">
          <div>
            <div className="font-semibold">Waiting for a free worktree</div>
            <div>{view.pool}</div>
          </div>
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="alert alert-info text-sm">
          {notice}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {!anyLaunched ? (
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void run("decompose", () => send<ProgramView>("POST", `${base}/decompose`), "The planner wrote the chunks. Read them, edit what is off, then approve.")}>
            {busy === "decompose" ? "Planning..." : view.chunks.length > 0 ? "Break down again" : "Break it down"}
          </button>
        ) : (
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void run("replan", () => send<ProgramView>("POST", `${base}/replan`), "The remaining chunks were planned again. Launched chunks were not touched.")}>
            {busy === "replan" ? "Planning..." : "Replan remaining"}
          </button>
        )}
        <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null || dirty.current || program.status === "approved" || view.chunks.length === 0} onClick={() => void run("approve", () => send<ProgramView>("POST", `${base}/approve`, { version: program.version }), "Approved. Launch the chunks that are ready.")}>
          Approve plan
        </button>
        <button type="button" className="btn btn-sm" disabled={busy !== null || program.status !== "approved" || !view.chunks.some((c) => c.status === "ready")} onClick={() => void run("all", () => send<ProgramView>("POST", `${base}/launch-ready`), "Ready chunks are queued. Each starts when a worker slot and a worktree are free.")}>
          Launch all ready
        </button>
        <label className="ml-auto flex items-center gap-2 text-sm">
          At most
          <input
            type="number"
            min={1}
            max={10}
            className="input input-bordered input-sm w-16"
            defaultValue={program.max_running}
            key={program.version}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (n >= 1 && n <= 10 && n !== program.max_running) void run("max", () => send<ProgramView>("PUT", base, { version: program.version, max_running: n }));
            }}
          />
          running at once
        </label>
      </div>
      {program.status === "draft" && view.chunks.length > 0 ? <p className="text-sm opacity-70">Nothing can launch until you approve the plan. Saving edits sets it back to draft.</p> : null}

      <section aria-label="Chunks" className="space-y-3">
        {draft.map((c) => (
          <ChunkCard
            key={c.id}
            chunk={c}
            view={live.get(c.id)}
            others={draft.filter((o) => o.id !== c.id)}
            project={project}
            busy={busy !== null}
            onChange={(change) => patch(c.id, change)}
            onRemove={() => edit(removeChunk(draft, c.id))}
            onSplit={() => edit(splitChunk(draft, c.id))}
            onLaunch={(kind) => void run(`launch-${c.id}`, () => send<{ view: ProgramView; launched: boolean }>("POST", `${base}/chunks/${encodeURIComponent(c.id)}/${kind}`))}
          />
        ))}
        {draft.length === 0 ? <div className="py-6 text-center text-sm opacity-60">No chunks yet. Break the goal down, or add one yourself.</div> : null}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => edit([...draft, newChunk(draft)])}>
            Add chunk
          </button>
          {dirty.current ? (
            <>
              <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null} onClick={() => void run("save", () => send<ProgramView>("PUT", `${base}/chunks`, { version: program.version, chunks: draft }), "Saved.")}>
                Save chunks
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  dirty.current = false;
                  setDraft(view.chunks);
                }}
              >
                Discard edits
              </button>
            </>
          ) : null}
        </div>
      </section>

      <section aria-label="Shared context" className="space-y-2">
        <h3 className="text-sm font-semibold">Shared context</h3>
        <textarea className="textarea textarea-bordered h-28 w-full text-sm" value={context} maxLength={20000} onChange={(e) => setContext(e.target.value)} aria-label="Shared context" />
        <button type="button" className="btn btn-sm" disabled={busy !== null || !ctxDirty} onClick={() => void run("context", () => send<ProgramView>("PUT", base, { version: program.version, context }), "Context saved.")}>
          Save context
        </button>
      </section>

      {view.history.length > 0 ? (
        <section aria-label="History">
          <h3 className="mb-1 text-sm font-semibold">History</h3>
          <ul className="space-y-0.5 text-xs opacity-70">
            {[...view.history].reverse().map((h) => (
              <li key={`${h.ts}${h.text}`}>
                {new Date(h.ts).toLocaleString()}: {h.text}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div>
        <button
          type="button"
          className="btn btn-sm btn-ghost text-error"
          disabled={busy !== null}
          onClick={() => {
            if (window.confirm("Delete this program? The items it launched stay in the pipeline.")) {
              void send("DELETE", base).then(() => {
                window.location.hash = workspaceHref(project, "programs");
              }, (e) => setError(errorMessage(e)));
            }
          }}
        >
          Delete program
        </button>
      </div>
    </div>
  );
}

function ChunkCard({
  chunk,
  view,
  others,
  project,
  busy,
  onChange,
  onRemove,
  onSplit,
  onLaunch,
}: {
  chunk: Chunk;
  view: ChunkView | undefined;
  others: Chunk[];
  project: string;
  busy: boolean;
  onChange(change: Partial<Chunk>): void;
  onRemove(): void;
  onSplit(): void;
  onLaunch(kind: "launch" | "relaunch"): void;
}) {
  const [open, setOpen] = useState(false);
  const launched = isLaunched(chunk);
  const status = view?.status;
  const action = status ? launchAction(status) : null;
  return (
    <article className="rounded-box border border-base-300 bg-base-100 p-3 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs opacity-60">{chunk.id}</div>
          <div className="font-semibold">{chunk.title}</div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {status ? <span className={`badge badge-sm ${CHUNK_STATUS[status].cls}`}>{CHUNK_STATUS[status].text}</span> : <span className="badge badge-sm badge-ghost">Not saved yet</span>}
          {view?.item_state?.pr ? <span className="badge badge-sm badge-ghost">PR</span> : null}
        </div>
      </div>
      {view && view.blocked_by.length > 0 ? <div className="mt-1 text-xs opacity-70">Waits for: {view.blocked_by.join(", ")}</div> : null}
      {chunk.summary ? <div className="mt-1 text-xs opacity-70">{chunk.summary}</div> : null}
      {chunk.waiting && (status === "ready" || status === "queued") ? <div className="mt-1 text-xs text-warning">Waiting for a free worktree</div> : null}
      {chunk.launch_error && (status === "ready" || status === "queued") ? <div className="mt-1 text-xs text-error">Launch failed: {chunk.launch_error}</div> : null}
      {open ? (
        <div className="mt-3 space-y-2">
          <label className="form-control block">
            <span className="label-text text-xs">Title</span>
            <input className="input input-bordered input-sm w-full" value={chunk.title} disabled={launched} maxLength={200} onChange={(e) => onChange({ title: e.target.value })} />
          </label>
          <label className="form-control block">
            <span className="label-text text-xs">Spec</span>
            <textarea className="textarea textarea-bordered h-28 w-full text-sm" value={chunk.spec} disabled={launched} maxLength={8000} onChange={(e) => onChange({ spec: e.target.value })} />
          </label>
          <label className="form-control block">
            <span className="label-text text-xs">Done when (one check per line)</span>
            <textarea className="textarea textarea-bordered h-20 w-full text-sm" defaultValue={acceptanceToText(chunk.acceptance)} onBlur={(e) => onChange({ acceptance: textToAcceptance(e.target.value) })} />
          </label>
          <fieldset disabled={launched}>
            <legend className="label-text text-xs">Waits for</legend>
            <div className="flex flex-wrap gap-3 pt-1">
              {others.length === 0 ? <span className="text-xs opacity-60">No other chunks</span> : null}
              {others.map((o) => (
                <label key={o.id} className="flex items-center gap-1 text-xs">
                  <input
                    type="checkbox"
                    className="checkbox checkbox-xs"
                    checked={chunk.depends_on.includes(o.id)}
                    onChange={(e) => onChange({ depends_on: e.target.checked ? [...chunk.depends_on, o.id] : chunk.depends_on.filter((d) => d !== o.id) })}
                  />
                  {o.id}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {action ? (
          <button type="button" className="btn btn-xs btn-primary" disabled={busy} onClick={() => onLaunch(action)}>
            {action === "relaunch" ? "Launch again" : status === "queued" ? "Launch now" : "Launch"}
          </button>
        ) : null}
        {chunk.item ? (
          <a className="btn btn-xs btn-ghost" href={`${workspaceHref(project, "pipeline")}?item=${chunk.item}`}>
            Open item
          </a>
        ) : null}
        <button type="button" className="btn btn-xs btn-ghost" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "Close" : launched ? "Details" : "Edit"}
        </button>
        {!launched ? (
          <>
            <button type="button" className="btn btn-xs btn-ghost" onClick={onSplit}>
              Split
            </button>
            <button type="button" className="btn btn-xs btn-ghost text-error" onClick={onRemove}>
              Remove
            </button>
          </>
        ) : null}
      </div>
    </article>
  );
}
