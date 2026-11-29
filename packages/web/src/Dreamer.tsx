import type { Ask, DreamBrief, DreamEvent, DreamMessage, DreamMeta, DreamView as DreamViewData, PromoteResult } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, postStream, send } from "./api";
import { AskForm } from "./AskForm";
import { type ChatView, EMPTY_VIEW, applyEvent, endTurn, fromStored, startTurn } from "./factory-chat-ui";
import { BRIEF_FIELDS, COVERAGE_LABEL, NOT_SURE_PHRASE, VERDICT_LABEL, VERDICT_STYLE, briefIsEmpty, canPromote, coverageSummary, dreamName, linesOf, topicDots, visibleText } from "./dreamer-ui";
import { DreamerPromptDialog } from "./DreamerPromptDialog";
import { PromoteDialog } from "./PromoteDialog";
import { DeckBubble } from "./Presentations";
import { dreamerHref, itemHref } from "./route";
import { errorMessage } from "./skills-ui";

const EVENTS = new Set(["session", "status", "text", "tool", "limit", "done", "error", "ask", "dream"]);

/** Dreamer: shape a loose idea into a brief with a guided conversation, see if it looks feasible, and bring it to a project's pipeline. */
export function Dreamer({ id = null }: { id?: string | null }) {
  return id === null ? <DreamList /> : <DreamView key={id} id={id} />;
}

function StateBadges({ dream }: { dream: DreamMeta }) {
  return (
    <>
      {dream.feasibility ? <span className={`badge badge-sm badge-soft ${VERDICT_STYLE[dream.feasibility.verdict]}`}>{VERDICT_LABEL[dream.feasibility.verdict]}</span> : null}
      {dream.promoted ? <span className="badge badge-sm badge-success badge-soft">In the pipeline</span> : dream.ready ? <span className="badge badge-sm badge-primary badge-soft">Ready</span> : null}
    </>
  );
}

function DreamList() {
  const [dreams, setDreams] = useState<DreamMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState(false);

  useEffect(() => {
    api<{ dreams: DreamMeta[] }>("/api/dreams").then(
      (r) => setDreams(r.dreams),
      (err) => setError(errorMessage(err)),
    );
  }, []);

  async function create() {
    setCreating(true);
    setError(null);
    try {
      const view = await send<DreamViewData>("POST", "/api/dreams", {});
      window.location.assign(dreamerHref(view.dream.id));
    } catch (err) {
      setError(errorMessage(err));
      setCreating(false);
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Dreamer</h1>
          <p className="max-w-2xl text-sm opacity-70">
            Tell Dreamer an idea. It asks one question at a time, keeps a short brief, says whether the idea looks feasible, and then you can bring it to a project's pipeline. Dreams are kept on this machine and are never exported.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-sm" onClick={() => setSettings(true)}>
            Dreamer prompt
          </button>
          <button type="button" className="btn btn-sm btn-primary" disabled={creating} onClick={() => void create()}>
            {creating ? <span className="loading loading-spinner loading-xs" /> : null}
            New dream
          </button>
        </div>
      </header>
      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      {dreams === null && !error ? <div className="py-10 text-center text-sm opacity-60">Loading...</div> : null}
      {dreams?.length === 0 ? (
        <section className="card border border-dashed border-base-300 bg-base-100">
          <div className="card-body items-center gap-2 py-10 text-center">
            <h2 className="font-semibold">No dreams yet</h2>
            <p className="max-w-md text-sm opacity-70">Start one and answer a few questions. You do not need to know what you want to build yet.</p>
          </div>
        </section>
      ) : null}
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {(dreams ?? []).map((d) => (
          <li key={d.id}>
            <a href={dreamerHref(d.id)} className="card h-full border border-base-300 bg-base-100 shadow-sm transition hover:border-primary/60">
              <div className="card-body gap-1 p-4">
                <h2 className="card-title break-words text-base" dir="auto">
                  {dreamName(d)}
                </h2>
                <p className="text-xs opacity-60">{coverageSummary(d)}</p>
                <div className="mt-1 flex flex-wrap gap-1">
                  <StateBadges dream={d} />
                  <span className="badge badge-sm badge-ghost">{new Date(d.updated_at).toLocaleDateString()}</span>
                </div>
              </div>
            </a>
          </li>
        ))}
      </ul>
      {settings ? <DreamerPromptDialog onClose={() => setSettings(false)} /> : null}
    </div>
  );
}

/** The seven topics as a strip: filled when covered, hollow when assumed, empty when not discussed. */
function CoverageStrip({ dream }: { dream: DreamMeta }) {
  return (
    <section aria-label="Discovery checklist" className="space-y-1">
      <ol className="flex flex-wrap gap-x-4 gap-y-1">
        {topicDots(dream).map((d) => (
          <li key={d.topic} className="flex items-center gap-1.5 text-sm" title={d.title}>
            <span
              aria-hidden="true"
              className={`inline-block size-3 rounded-full border-2 ${d.state === "covered" ? "border-primary bg-primary" : d.state === "assumed" ? "border-primary border-dashed bg-transparent" : "border-base-content/30"}`}
            />
            <span className={d.state === "open" ? "opacity-60" : ""}>
              {d.label}
              <span className="sr-only">: {COVERAGE_LABEL[d.state].toLowerCase()}</span>
            </span>
          </li>
        ))}
      </ol>
      <p className="text-xs opacity-60">
        {coverageSummary(dream)}. A hollow dot is an assumption Dreamer proposed: check it.
      </p>
    </section>
  );
}

function BriefCard({ dream, busy, onSaved }: { dream: DreamMeta; busy: boolean; onSaved(view: DreamViewData): void }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<DreamBrief>(dream.brief);
  const [questions, setQuestions] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function edit() {
    setForm(dream.brief);
    setQuestions(dream.brief.open_questions.join("\n"));
    setError(null);
    setEditing(true);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      onSaved(await send<DreamViewData>("PUT", `/api/dreams/${encodeURIComponent(dream.id)}/brief`, { ...form, open_questions: linesOf(questions) }));
      setEditing(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const b = dream.brief;
  return (
    <section className="card bg-base-100 shadow" aria-label="Brief">
      <div className="card-body gap-2 p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="card-title text-base">Brief</h2>
          {!editing ? (
            <button type="button" className="btn btn-xs" disabled={busy} onClick={edit}>
              Edit
            </button>
          ) : null}
        </div>
        {editing ? (
          <form className="space-y-2" onSubmit={(e) => void save(e)}>
            {BRIEF_FIELDS.map((f) => (
              <label key={f.key} className="form-control block">
                <span className="mb-0.5 block text-xs font-medium opacity-70">{f.label}</span>
                <textarea className="textarea w-full text-sm" dir="auto" rows={f.rows} value={form[f.key]} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
              </label>
            ))}
            <label className="form-control block">
              <span className="mb-0.5 block text-xs font-medium opacity-70">Open questions, one per line</span>
              <textarea className="textarea w-full text-sm" dir="auto" rows={3} value={questions} onChange={(e) => setQuestions(e.target.value)} />
            </label>
            {error ? (
              <div role="alert" className="alert alert-error py-2 text-sm">
                {error}
              </div>
            ) : null}
            <div className="flex gap-2">
              <button type="submit" className="btn btn-sm btn-primary" disabled={saving}>
                Save brief
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : briefIsEmpty(b) ? (
          <p className="text-sm opacity-60">Nothing yet. The brief fills in as you answer, and you can edit it any time.</p>
        ) : (
          <dl className="space-y-2 text-sm">
            {BRIEF_FIELDS.filter((f) => f.key !== "title" && b[f.key] !== "").map((f) => (
              <div key={f.key}>
                <dt className="text-xs font-medium uppercase tracking-wide opacity-60">{f.label}</dt>
                <dd className="whitespace-pre-wrap break-words" dir="auto">
                  {b[f.key]}
                  {f.key in dream.coverage && dream.coverage[f.key as keyof DreamMeta["coverage"]] === "assumed" ? <span className="badge badge-xs badge-outline ml-2">assumed</span> : null}
                </dd>
              </div>
            ))}
            {b.open_questions.length > 0 ? (
              <div>
                <dt className="text-xs font-medium uppercase tracking-wide opacity-60">Open questions</dt>
                <dd>
                  <ul className="list-disc pl-5" dir="auto">
                    {b.open_questions.map((q) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            ) : null}
          </dl>
        )}
      </div>
    </section>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="text-xs font-medium uppercase tracking-wide opacity-60">{title}</h3>
      <ul className="list-disc pl-5 text-sm" dir="auto">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}

function FeasibilityCard({ dream }: { dream: DreamMeta }) {
  const f = dream.feasibility;
  return (
    <section className="card bg-base-100 shadow" aria-label="Feasibility">
      <div className="card-body gap-2 p-4">
        <h2 className="card-title text-base">Feasibility</h2>
        {f === null ? (
          <p className="text-sm opacity-60">Dreamer gives a read once the main topics are clear. It is an opinion from a conversation, never a promise.</p>
        ) : (
          <>
            <p>
              <span className={`badge badge-soft ${VERDICT_STYLE[f.verdict]}`}>{VERDICT_LABEL[f.verdict]}</span>
            </p>
            <List title="Why" items={f.reasons} />
            <List title="Risks" items={f.risks} />
            <List title="Assumptions" items={f.assumptions} />
            <List title="Find out first" items={f.next_checks} />
            <p className="text-xs opacity-60">Based on what you said and what Dreamer could look up. Check it before you rely on it.</p>
          </>
        )}
      </div>
    </section>
  );
}

function DreamView({ id }: { id: string }) {
  const [data, setData] = useState<{ dream: DreamMeta; draft: DreamViewData["draft"] } | null>(null);
  const [view, setView] = useState<ChatView>(EMPTY_VIEW);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);

  const apply = useCallback((got: { dream: DreamMeta; messages: DreamMessage[]; draft: DreamViewData["draft"] }) => {
    setData({ dream: got.dream, draft: got.draft });
    setView((v) => ({ ...fromStored(got.dream.conversation, got.messages), busy: v.busy }));
    const last = got.messages[got.messages.length - 1];
    setAsk(last?.role === "assistant" ? (last.ask ?? null) : null);
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await api<DreamViewData>(`/api/dreams/${encodeURIComponent(id)}`));
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }, [id, apply]);

  useEffect(() => {
    void load();
    // Leaving the page ends the turn, and the process behind it.
    return () => abort.current?.abort();
  }, [load]);

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [view.messages.length, view.messages[view.messages.length - 1]?.text]);

  async function turn(prompt: string) {
    if (view.busy || prompt.trim() === "") return;
    setProblem(null);
    setNote(null);
    setAsk(null);
    setDraft("");
    const controller = new AbortController();
    abort.current = controller;
    setView((v) => startTurn(v, prompt));
    let finished = false;
    try {
      await postStream(
        `/api/dreams/${encodeURIComponent(id)}/turn`,
        { prompt },
        (m) => {
          if (!EVENTS.has(m.event)) return;
          const event = JSON.parse(m.data) as DreamEvent;
          if (event.type === "ask") return setAsk(event.ask);
          if (event.type === "dream") {
            setData((d) => (d ? { ...d, dream: event.dream } : d));
            return setNote(event.problem);
          }
          if (event.type === "done" || event.type === "error") finished = true;
          setView((v) => applyEvent(v, event));
        },
        controller.signal,
      );
      if (!finished) setView((v) => endTurn(v, "The connection ended before the answer was complete"));
    } catch (err) {
      if (controller.signal.aborted) setView((v) => endTurn(v, null));
      else {
        // Refused before anything was written: what the person said goes back in the box.
        setView((v) => ({ ...v, busy: false, status: null, messages: v.messages.slice(0, -2) }));
        setDraft(prompt);
        setProblem(errorMessage(err));
      }
    } finally {
      if (abort.current === controller) abort.current = null;
      await load();
    }
  }

  async function remove() {
    try {
      await send("DELETE", `/api/dreams/${encodeURIComponent(id)}`);
      window.location.assign(dreamerHref());
    } catch (err) {
      setProblem(errorMessage(err));
      setDeleting(false);
    }
  }

  if (data === null) {
    return problem ? (
      <div role="alert" className="alert alert-error">
        {problem} <a className="link" href={dreamerHref()}>Back to Dreamer</a>
      </div>
    ) : (
      <div className="py-10 text-center text-sm opacity-60">Loading...</div>
    );
  }
  const { dream } = data;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <a href={dreamerHref()} className="link link-hover text-sm opacity-70">
            All dreams
          </a>
          <h1 className="break-words text-2xl font-bold" dir="auto">
            {dreamName(dream)}
          </h1>
          <div className="mt-1 flex flex-wrap gap-1">
            <StateBadges dream={dream} />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {dream.promoted ? (
            <a className="btn btn-sm btn-success" href={itemHref(dream.promoted.project, dream.promoted.item)}>
              Open work item
            </a>
          ) : (
            <button type="button" className="btn btn-sm btn-primary" disabled={!canPromote(dream) || view.busy} title={canPromote(dream) ? undefined : "Available when every topic is covered or assumed"} onClick={() => setPromoting(true)}>
              Bring to the pipeline
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={() => setSettings(true)}>
            Dreamer prompt
          </button>
          <button type="button" className="btn btn-sm btn-ghost text-error" disabled={view.busy} onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      </header>

      <CoverageStrip dream={dream} />

      {problem ? (
        <div role="alert" className="alert alert-error">
          {problem}
        </div>
      ) : null}
      {note ? (
        <div role="status" className="alert alert-soft alert-info text-sm">
          Dreamer's last update could not be used in full, so the checklist and brief may be behind: {note}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="min-w-0 space-y-3" aria-label="Conversation">
          <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1" aria-live="polite">
            {view.messages.map((m) => (
              <DeckBubble key={m.key} message={m} status={view.status} visible={visibleText} />
            ))}
            <div ref={end} />
          </div>
          {ask !== null && !view.busy ? (
            <AskForm
              key={JSON.stringify(ask)}
              ask={ask}
              busy={view.busy}
              onAnswer={(body, shown) => void turn(body.prompt ?? shown)}
              actions={
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => void turn(NOT_SURE_PHRASE)}>
                  Not sure, suggest something
                </button>
              }
            />
          ) : null}
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void turn(draft.trim());
            }}
          >
            <textarea
              className="textarea min-h-12 flex-1"
              dir="auto"
              rows={2}
              aria-label="Message to Dreamer"
              placeholder={ask ? "Or answer in your own words" : "Say more, or ask Dreamer something"}
              value={draft}
              disabled={view.busy}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void turn(draft.trim());
                }
              }}
            />
            {view.busy ? (
              <button type="button" className="btn btn-sm" onClick={() => abort.current?.abort()}>
                Stop
              </button>
            ) : (
              <button type="submit" className="btn btn-sm btn-primary" disabled={draft.trim() === ""}>
                Send
              </button>
            )}
          </form>
          <p className="text-xs opacity-60">Dreamer can search the web for general facts. Do not paste names, company details or secrets you would not want in a search.</p>
        </section>

        <aside className="min-w-0 space-y-4">
          <BriefCard dream={dream} busy={view.busy} onSaved={apply} />
          <FeasibilityCard dream={dream} />
        </aside>
      </div>

      {settings ? <DreamerPromptDialog onClose={() => setSettings(false)} /> : null}
      {promoting ? (
        <PromoteDialog
          dream={dream}
          draft={data.draft}
          onClose={() => setPromoting(false)}
          onPromoted={(result: PromoteResult) => window.location.assign(itemHref(result.project, result.item))}
        />
      ) : null}
      {deleting ? (
        <dialog className="modal modal-open" aria-labelledby="dream-delete-title">
          <div className="modal-box max-w-md space-y-3">
            <h2 id="dream-delete-title" className="text-lg font-bold">
              Delete this dream?
            </h2>
            <p className="break-words text-sm">
              The conversation and the brief are removed from this machine.{dream.promoted ? " The work item already in the pipeline stays." : ""}
            </p>
            <div className="modal-action">
              <button type="button" className="btn btn-sm" onClick={() => setDeleting(false)}>
                Keep it
              </button>
              <button type="button" className="btn btn-sm btn-error" onClick={() => void remove()}>
                Delete
              </button>
            </div>
          </div>
        </dialog>
      ) : null}
    </div>
  );
}
