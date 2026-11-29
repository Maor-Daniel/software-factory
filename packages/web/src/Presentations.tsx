import type { Ask, DeckMessage, DeckMeta, DeckState, PresentationEvent, SkillHealth } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, postStream, send } from "./api";
import { AskForm } from "./AskForm";
import { type ChatView, EMPTY_VIEW, applyEvent, endTurn, fromStored, startTurn, toolLabel } from "./factory-chat-ui";
import { DeckPreview } from "./DeckPreview";
import { Markdown } from "./MarkdownView";
import { NewDeckDialog } from "./NewDeckDialog";
import { type TurnBody, deckFacts, stepsFor, visibleText } from "./presentation-ui";
import { workspaceHref } from "./route";
import { errorMessage } from "./skills-ui";
import { WorkerSettingsDialog } from "./WorkerSettingsDialog";

const EVENTS = new Set(["session", "status", "text", "tool", "limit", "done", "error", "ask", "deck"]);

/** Presentations in a workspace: the decks made so far, and the worker that makes them. */
export function Presentations({ project, deckId = null }: { project: string; deckId?: string | null }) {
  return deckId === null ? <DeckList project={project} /> : <DeckView key={deckId} project={project} id={deckId} />;
}

function SkillNotice({ skill }: { skill: SkillHealth | null }) {
  if (skill === null || skill.complete) return null;
  return (
    <div role="status" className={`alert alert-soft items-start text-sm ${skill.installed ? "alert-warning" : "alert-error"}`}>
      <div className="min-w-0">
        {skill.installed ? (
          <>
            <b>The skill {skill.name} is incomplete here.</b> The worker can talk about decks, but cannot build one until these files are in {skill.dir}:{" "}
            <span className="break-words font-mono text-xs">{skill.missing.join(", ")}</span>
          </>
        ) : (
          <>
            <b>The skill {skill.name} is not installed.</b> Put it in {skill.dir} first. The worker has nothing to follow without it.
          </>
        )}
      </div>
    </div>
  );
}

function DeckList({ project }: { project: string }) {
  const [decks, setDecks] = useState<DeckMeta[] | null>(null);
  const [skill, setSkill] = useState<SkillHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState(false);

  const load = useCallback(() => {
    api<{ decks: DeckMeta[]; skill: SkillHealth }>("/api/presentations").then(
      (r) => (setDecks(r.decks), setSkill(r.skill)),
      (err) => setError(errorMessage(err)),
    );
  }, []);
  useEffect(load, [load]);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Presentations</h1>
          <p className="text-sm opacity-70">Client decks made with the presentation worker, step by step. They are kept in the factory, not in {project}.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-sm" onClick={() => setSettings(true)}>
            Worker settings
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setCreating(true)}>
            New presentation
          </button>
        </div>
      </header>
      {error ? (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      ) : null}
      <SkillNotice skill={skill} />
      {decks === null && !error ? <div className="py-10 text-center text-sm opacity-60">Loading...</div> : null}
      {decks?.length === 0 ? (
        <section className="card border border-dashed border-base-300 bg-base-100">
          <div className="card-body items-center gap-2 py-10 text-center">
            <h2 className="font-semibold">No presentations yet</h2>
            <p className="max-w-md text-sm opacity-70">Start one with the company and its website. The worker builds the brand book first, then the template, then fills it with you slide by slide.</p>
          </div>
        </section>
      ) : null}
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {(decks ?? []).map((d) => (
          <li key={d.id}>
            <a href={workspaceHref(project, "presentations", d.id)} className="card h-full border border-base-300 bg-base-100 shadow-sm transition hover:border-primary/60">
              <div className="card-body gap-1 p-4">
                <h2 className="card-title break-words text-base" dir="auto">
                  {d.company}
                </h2>
                <p className="text-xs opacity-60" dir="auto">
                  {[d.meeting, d.date].filter((x) => x !== "").join(" - ") || d.website || "No meeting yet"}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  <span className="badge badge-sm badge-ghost">{d.conversation === null ? "Not started" : d.template_approved ? "Content rounds" : d.brand_approved ? "Template" : "Brand book"}</span>
                  <span className="badge badge-sm badge-ghost">{new Date(d.updated_at).toLocaleDateString()}</span>
                </div>
              </div>
            </a>
          </li>
        ))}
      </ul>
      {creating ? <NewDeckDialog onClose={() => setCreating(false)} onCreated={(d) => window.location.assign(workspaceHref(project, "presentations", d.id))} /> : null}
      {settings ? <WorkerSettingsDialog onClose={() => (setSettings(false), load())} /> : null}
    </div>
  );
}

interface Loaded {
  deck: DeckMeta;
  state: DeckState;
  messages: DeckMessage[];
}

function DeckView({ project, id }: { project: string; id: string }) {
  const [data, setData] = useState<{ deck: DeckMeta; state: DeckState } | null>(null);
  const [view, setView] = useState<ChatView>(EMPTY_VIEW);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [skill, setSkill] = useState<SkillHealth | null>(null);
  const [settings, setSettings] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const got = await api<Loaded>(`/api/presentations/${encodeURIComponent(id)}`);
      setData({ deck: got.deck, state: got.state });
      setView((v) => ({ ...fromStored(got.deck.conversation ?? "", got.messages), busy: v.busy }));
      const last = got.messages[got.messages.length - 1];
      setAsk(last?.role === "assistant" ? (last.ask ?? null) : null);
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }, [id]);

  useEffect(() => {
    void load();
    api<{ skill: SkillHealth }>("/api/presentations").then((r) => setSkill(r.skill), () => undefined);
    // Leaving the page ends the turn, and the process behind it.
    return () => abort.current?.abort();
  }, [load]);

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [view.messages.length, view.messages[view.messages.length - 1]?.text]);

  // A question that points at a file brings it up beside the question, so the person looks at what they are asked to approve.
  useEffect(() => {
    if (ask?.type === "approve" && ask.preview) setFocus(ask.preview);
  }, [ask]);

  async function turn(body: TurnBody, shown: string) {
    if (view.busy) return;
    setProblem(null);
    setAsk(null);
    setDraft("");
    const controller = new AbortController();
    abort.current = controller;
    setView((v) => startTurn(v, shown));
    let finished = false;
    try {
      await postStream(
        `/api/presentations/${encodeURIComponent(id)}/turn`,
        body,
        (m) => {
          if (!EVENTS.has(m.event)) return;
          const event = JSON.parse(m.data) as PresentationEvent;
          if (event.type === "ask") return setAsk(event.ask);
          if (event.type === "deck") return setData({ deck: event.deck, state: event.state });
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
        setDraft(body.prompt ?? "");
        setProblem(errorMessage(err));
      }
    } finally {
      if (abort.current === controller) abort.current = null;
      await load();
    }
  }

  async function remove() {
    try {
      await send("DELETE", `/api/presentations/${encodeURIComponent(id)}`);
      window.location.assign(workspaceHref(project, "presentations"));
    } catch (err) {
      setProblem(errorMessage(err));
      setDeleting(false);
    }
  }

  if (data === null) {
    return problem ? (
      <div role="alert" className="alert alert-error">
        {problem} <a className="link" href={workspaceHref(project, "presentations")}>Back to presentations</a>
      </div>
    ) : (
      <div className="py-10 text-center text-sm opacity-60">Loading...</div>
    );
  }
  const { deck, state } = data;
  const started = deck.conversation !== null;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <a href={workspaceHref(project, "presentations")} className="link link-hover text-sm opacity-70">
            All presentations
          </a>
          <h1 className="break-words text-2xl font-bold" dir="auto">
            {deck.company}
          </h1>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-sm" onClick={() => setSettings(true)}>
            Worker settings
          </button>
          <button type="button" className="btn btn-sm btn-ghost text-error" disabled={view.busy} onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      </header>

      <ol className="steps w-full text-xs" aria-label="Progress">
        {stepsFor(state.stage).map((s) => (
          <li key={s.id} className={`step ${s.state === "todo" ? "" : "step-primary"}`} aria-current={s.state === "current" ? "step" : undefined} title={s.hint}>
            {s.label}
          </li>
        ))}
      </ol>

      {problem ? (
        <div role="alert" className="alert alert-error">
          {problem}
        </div>
      ) : null}
      <SkillNotice skill={skill} />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <section className="min-w-0 space-y-3" aria-label="Conversation">
          {!started && !view.busy ? (
            <div className="rounded-box border border-dashed border-base-300 p-6 text-center">
              <p className="mb-3 text-sm opacity-70">Everything the worker needs to begin is in the panel. It will follow the skill and come back with questions.</p>
              <button type="button" className="btn btn-primary" onClick={() => void turn({}, `Start the deck for ${deck.company}`)}>
                Start
              </button>
            </div>
          ) : null}
          <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1" aria-live="polite">
            {view.messages.map((m) => (
              <DeckBubble key={m.key} message={m} status={view.status} />
            ))}
            <div ref={end} />
          </div>
          {ask !== null && !view.busy ? <AskForm key={JSON.stringify(ask)} ask={ask} busy={view.busy} onAnswer={(body, shown) => void turn(body, shown)} onPreview={setFocus} /> : null}
          {started ? (
            <form
              className="flex items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.trim() !== "") void turn({ prompt: draft.trim() }, draft.trim());
              }}
            >
              <textarea
                className="textarea min-h-12 flex-1"
                dir="auto"
                rows={2}
                aria-label="Message to the worker"
                placeholder={ask ? "Or answer in your own words" : "What should change?"}
                value={draft}
                disabled={view.busy}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (draft.trim() !== "" && !view.busy) void turn({ prompt: draft.trim() }, draft.trim());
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
          ) : null}
        </section>

        <aside className="min-w-0 space-y-4">
          <section className="card bg-base-100 shadow" aria-label="Deck so far">
            <div className="card-body gap-2 p-4">
              <h2 className="card-title text-base">Deck so far</h2>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
                {deckFacts(deck, state).map((f) => (
                  <div key={f.label} className="contents">
                    <dt className="opacity-60">{f.label}</dt>
                    <dd className="break-words">
                      <bdi>{f.value}</bdi>
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </section>
          <DeckPreview deck={deck} state={state} focus={focus} busy={view.busy} onApplied={(r) => setData({ deck: r.deck, state: r.state })} />
        </aside>
      </div>

      {settings ? <WorkerSettingsDialog onClose={() => setSettings(false)} /> : null}
      {deleting ? (
        <dialog className="modal modal-open" aria-labelledby="deck-delete-title">
          <div className="modal-box max-w-md space-y-3">
            <h2 id="deck-delete-title" className="text-lg font-bold">
              Delete this presentation?
            </h2>
            <p className="break-words text-sm">The project folder for {deck.company} and its conversation are removed from this machine.</p>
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

/** A message in a worker's conversation. `visible` says how much of a streaming message to show: a worker hides its own fenced blocks. */
export function DeckBubble({ message, status, visible = visibleText }: { message: ChatView["messages"][number]; status: string | null; visible?: (partial: string) => string }) {
  if (message.role === "user") {
    return (
      <div className="chat chat-end">
        <div className="chat-bubble whitespace-pre-wrap break-words text-sm" dir="auto">
          {message.text}
        </div>
      </div>
    );
  }
  const text = visible(message.text);
  return (
    <div className="space-y-2">
      {message.tools.length > 0 ? (
        <ul className="flex flex-wrap gap-1" aria-label="What the worker used">
          {message.tools.map((t) => (
            <li key={t.id} className={`badge badge-sm ${t.status === "failed" ? "badge-error badge-soft" : "badge-soft"}`}>
              {t.status === "running" ? <span className="loading loading-spinner loading-xs mr-1" aria-hidden="true" /> : null}
              {toolLabel(t.name)}
              {t.status === "failed" ? " (failed)" : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {text !== "" ? (
        <div dir="auto">
          <Markdown source={text} />
        </div>
      ) : null}
      {message.streaming && text === "" ? (
        <p className="flex items-center gap-2 text-sm opacity-60">
          <span className="loading loading-dots loading-sm" aria-hidden="true" />
          {status === "requesting" || status === null ? "Working" : status}
        </p>
      ) : null}
      {message.error ? (
        <div role="alert" className="alert alert-error py-2 text-sm">
          {message.error}
        </div>
      ) : null}
    </div>
  );
}
