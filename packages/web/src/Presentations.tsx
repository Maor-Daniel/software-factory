import type { Ask, DeckMessage, DeckMeta, DeckState, DeckWorking, PresentationEvent, SkillHealth } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, getStream, postStream, send } from "./api";
import { AskForm } from "./AskForm";
import { type ChatView, EMPTY_VIEW, applyEvent, endTurn, fromStored, resumeTurn, startTurn, toolLabel } from "./factory-chat-ui";
import { DeckPreview } from "./DeckPreview";
import { Markdown } from "./MarkdownView";
import { NewDeckDialog } from "./NewDeckDialog";
import { type TurnBody, centeredScrollLeft, deckFacts, needsFromYou, stepsFor, visibleText, workingIds } from "./presentation-ui";
import { workspaceHref } from "./route";
import { errorMessage } from "./skills-ui";
import { WorkerSettingsDialog } from "./WorkerSettingsDialog";
import { WorkingBanner } from "./WorkingBanner";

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
  const [working, setWorking] = useState<Record<string, DeckWorking>>({});
  const [skill, setSkill] = useState<SkillHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState(false);

  const load = useCallback(() => {
    api<{ decks: DeckMeta[]; skill: SkillHealth; working?: Record<string, DeckWorking> }>("/api/presentations").then(
      (r) => (setDecks(r.decks), setSkill(r.skill), setWorking(r.working ?? {})),
      (err) => setError(errorMessage(err)),
    );
  }, []);
  useEffect(load, [load]);
  // Only while a deck is working is the list asked again, so an idle page costs nothing.
  const anyWorking = workingIds(working).length > 0;
  useEffect(() => {
    if (!anyWorking) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [anyWorking, load]);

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
                  {working[d.id] ? (
                    <span className="badge badge-sm badge-primary badge-soft" role="status">
                      <span className="loading loading-spinner loading-xs mr-1" aria-hidden="true" />
                      Working
                    </span>
                  ) : null}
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
  const [localSince, setLocalSince] = useState(() => Date.now());
  const [stopping, setStopping] = useState(false);
  // The view of the turn this page is reading. Closing it never stops the work: the server owns that, and only Stop ends it.
  const abort = useRef<AbortController | null>(null);
  const stopped = useRef(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const steps = useRef<HTMLOListElement>(null);

  // Working on the server, or being read here: either way nothing else may start, and the person is told.
  const busyNow = view.busy || data?.state.working != null;

  /** Reads a stream of the turn into the page, and settles what the page shows when it ends. `open` says where the events come from. */
  const follow = useCallback(
    async (open: (onMessage: (m: { event: string; data: string }) => void, signal: AbortSignal) => Promise<unknown>, onRefused?: (err: unknown) => void) => {
      const controller = new AbortController();
      abort.current = controller;
      stopped.current = false;
      let finished = false;
      let failed = false;
      try {
        const opened = await open((m) => {
          if (!EVENTS.has(m.event)) return;
          const event = JSON.parse(m.data) as PresentationEvent;
          if (event.type === "ask") return setAsk(event.ask);
          if (event.type === "deck") return setData({ deck: event.deck, state: event.state });
          if (event.type === "done" || event.type === "error") finished = true;
          setView((v) => applyEvent(v, event));
        }, controller.signal);
        if (opened === false) setView((v) => endTurn(v, null));
        else if (!finished) failed = true;
        if (failed) setData((d) => (d ? { ...d, state: { ...d.state, working: null } } : d));
        if (opened !== false && !finished) setView((v) => endTurn(v, stopped.current ? null : "The connection ended before the answer was complete"));
      } catch (err) {
        if (controller.signal.aborted) setView((v) => endTurn(v, null));
        else {
          failed = true;
          if (onRefused) onRefused(err);
          else {
            setData((d) => (d ? { ...d, state: { ...d.state, working: null } } : d));
            setView((v) => endTurn(v, errorMessage(err)));
          }
        }
      } finally {
        if (abort.current === controller) abort.current = null;
        setStopping(false);
        // Not before the end: what the worker said is only on disk once the turn is over.
        // After a failed or cut stream the page stays as it is: reloading it re-attaches, so a dead connection cannot spin.
        if (!controller.signal.aborted && !failed) await load();
      }
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: `load` and `follow` call each other, and both only depend on `id`
    [id],
  );

  const load = useCallback(async () => {
    try {
      const got = await api<Loaded>(`/api/presentations/${encodeURIComponent(id)}`);
      setData({ deck: got.deck, state: got.state });
      setView((v) => ({ ...fromStored(got.deck.conversation ?? "", got.messages), busy: v.busy }));
      const last = got.messages[got.messages.length - 1];
      setAsk(last?.role === "assistant" ? (last.ask ?? null) : null);
      // The worker was started before this page was opened (a reload, another page, another tab): watch it from its first event.
      if (got.state.working && abort.current === null) {
        setView((v) => resumeTurn({ ...v, busy: true }));
        void follow((onMessage, signal) => getStream(`/api/presentations/${encodeURIComponent(id)}/events`, onMessage, signal));
      }
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }, [id, follow]);

  useEffect(() => {
    void load();
    api<{ skill: SkillHealth }>("/api/presentations").then((r) => setSkill(r.skill), () => undefined);
    // Leaving the page closes this view of the turn. The worker keeps going on the server.
    return () => abort.current?.abort();
  }, [load]);

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [view.messages.length, view.messages[view.messages.length - 1]?.text]);

  // On a narrow screen the steps do not all fit, so the one the deck is at is brought to the middle of the row instead of being left off its edge.
  // Only the row moves, never the page. The row exists once the deck has loaded, which is also when the stage becomes known.
  const stage = data?.state.stage;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the step to show is found in the row itself, and only a new stage should move it
  useEffect(() => {
    const row = steps.current;
    const now = row?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!row || !now) return;
    const box = row.getBoundingClientRect();
    const item = now.getBoundingClientRect();
    row.scrollLeft = centeredScrollLeft({ left: box.left, width: row.clientWidth, scrollLeft: row.scrollLeft, scrollWidth: row.scrollWidth }, { left: item.left, width: item.width });
  }, [stage]);

  // A question that points at a file brings it up beside the question, so the person looks at what they are asked to approve.
  useEffect(() => {
    if (ask?.type === "approve" && ask.preview) setFocus(ask.preview);
  }, [ask]);

  async function turn(body: TurnBody, shown: string) {
    if (busyNow) return;
    setProblem(null);
    setAsk(null);
    setDraft("");
    setLocalSince(Date.now());
    setView((v) => startTurn(v, shown));
    await follow(
      (onMessage, signal) => postStream(`/api/presentations/${encodeURIComponent(id)}/turn`, body, onMessage, signal),
      (err) => {
        // Refused before anything was written: what the person said goes back in the box.
        setView((v) => ({ ...v, busy: false, status: null, messages: v.messages.slice(0, -2) }));
        setDraft(body.prompt ?? "");
        setProblem(errorMessage(err));
      },
    );
  }

  /** The only way to end the worker's turn: it ends the process on the server too. */
  async function stop() {
    stopped.current = true;
    setStopping(true);
    try {
      await send("POST", `/api/presentations/${encodeURIComponent(id)}/stop`);
      if (abort.current === null) setStopping(false);
    } catch (err) {
      setStopping(false);
      setProblem(errorMessage(err));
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
  const needs = needsFromYou(deck, state, ask, busyNow);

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
          <button type="button" className="btn btn-sm btn-ghost text-error" disabled={busyNow} onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      </header>

      <ol ref={steps} className="flex w-full items-start overflow-x-auto pb-1" aria-label="Progress">
        {stepsFor(state.stage).map((s, i, all) => (
          <li key={s.id} className="flex min-w-24 flex-1 flex-col items-center text-center text-xs" aria-current={s.state === "current" ? "step" : undefined} title={s.hint}>
            <div className="flex w-full items-center">
              <span className={`h-0.5 flex-1 ${i === 0 ? "opacity-0" : s.state === "todo" ? "bg-base-300" : "bg-primary"}`} aria-hidden="true" />
              <span
                className={`grid size-6 shrink-0 place-items-center rounded-full text-[0.7rem] font-bold ${s.state === "todo" ? "border border-base-300 bg-base-100" : s.state === "current" ? "bg-primary text-primary-content ring-4 ring-primary/25" : "bg-primary text-primary-content"}`}
                aria-hidden="true"
              >
                {s.state === "done" ? "\u2713" : i + 1}
              </span>
              <span className={`h-0.5 flex-1 ${i === all.length - 1 ? "opacity-0" : s.state === "done" ? "bg-primary" : "bg-base-300"}`} aria-hidden="true" />
            </div>
            <span className={`mt-1 ${s.state === "current" ? "font-semibold" : "opacity-70"}`}>{s.label}</span>
            <span className="sr-only">{s.state === "done" ? " (done)" : s.state === "current" ? " (now)" : " (later)"}</span>
          </li>
        ))}
      </ol>
      {needs.length > 0 ? (
        <section role="status" aria-label="What the worker needs from you" className="rounded-box border border-primary/40 bg-primary/5 p-3 text-sm">
          <h2 className="mb-1 font-semibold">What I need from you</h2>
          <ul className="list-disc space-y-0.5 pl-5">
            {needs.map((n) => (
              <li key={n.id}>{n.text}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {problem ? (
        <div role="alert" className="alert alert-error">
          {problem}
        </div>
      ) : null}
      <SkillNotice skill={skill} />
      {busyNow ? <WorkingBanner since={state.working ? Date.parse(state.working.since) : localSince} activity={runningTool(view) ?? state.working?.activity ?? null} stopping={stopping} onStop={() => void stop()} /> : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <section className="min-w-0 space-y-3" aria-label="Conversation">
          {!started && !busyNow ? (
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
          {ask !== null && !busyNow ? <AskForm key={JSON.stringify(ask)} ask={ask} deck={deck} busy={busyNow} onAnswer={(body, shown) => void turn(body, shown)} onPreview={setFocus} /> : null}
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
                ref={composer}
                aria-label="Message to the worker"
                placeholder={ask ? "Or answer in your own words" : "What should change?"}
                value={draft}
                disabled={busyNow}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (draft.trim() !== "" && !busyNow) void turn({ prompt: draft.trim() }, draft.trim());
                  }
                }}
              />
              <button type="submit" className="btn btn-sm btn-primary" disabled={busyNow || draft.trim() === ""}>
                Send
              </button>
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
          <DeckPreview
            deck={deck}
            state={state}
            focus={focus}
            busy={busyNow}
            onApplied={(r) => setData({ deck: r.deck, state: r.state })}
            onDeckChanged={(r) => setData({ deck: r.deck, state: r.state })}
            onTell={(summary) => void turn({ prompt: summary }, summary)}
            onGate={(body, shown) => void turn(body, shown)}
            topic={deck.topic ?? ""}
            onRequestChange={(prefix) => {
              setDraft((d) => (d.startsWith(prefix) ? d : prefix + d));
              composer.current?.focus();
            }}
          />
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

/** The tool the worker is using in the answer that is being written, if any. */
function runningTool(view: ChatView): string | null {
  const last = view.messages[view.messages.length - 1];
  return last?.tools.find((t) => t.status === "running")?.name ?? null;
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
