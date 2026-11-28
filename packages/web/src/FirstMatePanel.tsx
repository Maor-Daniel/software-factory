import type { FirstMateMessage, FirstMateQuestion, FirstMateView } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { FIRST_MATE_STATE, MAX_MESSAGE, canSendMessage, messageStateText } from "./first-mate-ui";
import { reflowScreenText } from "./pipeline-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  onClose(): void;
  /** Opens a job, so the person can answer the question its worker is waiting on there. */
  onOpenItem(id: string): void;
  /** Tells the page the first mate was turned on or off. */
  onChanged(): void;
}

const POLL_MS = 5000;

/**
 * The first mate: whether it is on, what its workers are waiting on, what the person has told it and what it said back.
 * It never answers a worker for the person. Every answer is given on the job's own screen.
 */
export function FirstMatePanel({ onClose, onOpenItem, onChanged }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<FirstMateView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [text, setText] = useState("");
  const [choosing, setChoosing] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api<FirstMateView>("/api/first-mate"));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      await load();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function choose(option: string) {
    if (!view?.dialog) return;
    setChoosing(option);
    setError(null);
    try {
      await send("POST", "/api/first-mate/screen/answer", { dialog: view.dialog.id, option });
      // It goes on, and may stop at something else a moment later.
      setTimeout(() => void load(), 1500);
      await load();
    } catch (err) {
      setError(errorMessage(err));
      await load();
    } finally {
      setChoosing(null);
    }
  }

  const supervised = view?.supervision === "first-mate";
  const state = view ? FIRST_MATE_STATE[view.state] : null;

  return (
    <dialog ref={ref} className="modal" aria-labelledby="first-mate-title" onClose={onClose}>
      <div className="modal-box flex max-h-[min(90vh,46rem)] w-11/12 max-w-2xl flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <h2 id="first-mate-title" className="text-xl font-bold">
              First mate
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {supervised && state ? <span className={`badge ${state.cls}`}>{state.text}</span> : <span className="badge badge-ghost">The factory supervises</span>}
            </div>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              ✕
            </button>
          </form>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          {loadError ? (
            <div role="alert" className="alert alert-error text-sm">
              {loadError}
            </div>
          ) : null}
          {error ? (
            <div role="alert" className="alert alert-error text-sm">
              {error}
            </div>
          ) : null}
          {!view && !loadError ? (
            <div role="status" className="flex items-center gap-2 text-sm opacity-70">
              <span className="loading loading-spinner loading-xs" />
              Reading how things stand
            </div>
          ) : null}

          {view && !supervised ? <TurnOn view={view} understood={understood} setUnderstood={setUnderstood} busy={busy} onTurnOn={() => void act(() => send("POST", "/api/first-mate/enable", { acknowledge: true }))} /> : null}

          {view && supervised ? (
            <>
              <p className="text-sm opacity-80">
                A Claude Code session supervises the workers. It tidies up finished ones and tells you what needs you, and it never answers a worker for you.
              </p>

              {view.problem ? (
                <div role="alert" className="alert alert-warning alert-soft text-sm">
                  <span>The first mate could not start: {view.problem}</span>
                </div>
              ) : null}

              {view.dialog ? (
                <section aria-labelledby="fm-dialog-title" className="space-y-3 rounded-box border border-warning/50 bg-warning/10 p-4">
                  <h3 id="fm-dialog-title" className="font-semibold">
                    The first mate is stopped at a question
                  </h3>
                  <p className="text-sm opacity-80">It cannot go on until someone answers. This is what its screen says. Choosing an option moves its highlight there and presses Enter for you.</p>
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-100 p-3 text-xs">{reflowScreenText(view.dialog.text)}</pre>
                  <div role="group" aria-label="Options on the first mate's screen" className="flex flex-wrap gap-2">
                    {view.dialog.options.map((o) => (
                      <button key={o.label} type="button" className="btn btn-sm" disabled={choosing !== null} onClick={() => void choose(o.label)}>
                        {choosing === o.label ? <span className="loading loading-spinner loading-xs" /> : null}
                        {o.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs opacity-70">This is the first mate&apos;s own screen, shown as text. Nothing in it is run.</p>
                </section>
              ) : null}

              <Questions questions={view.questions} onOpenItem={(id) => { ref.current?.close(); onOpenItem(id); }} />

              <Messages messages={view.messages} />

              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!canSendMessage(view, text)) return;
                  void act(async () => {
                    await send("POST", "/api/first-mate/messages", { text });
                    setText("");
                  });
                }}
              >
                <label className="text-sm font-semibold" htmlFor="fm-message">
                  Leave a message for the first mate
                </label>
                <textarea
                  id="fm-message"
                  className="textarea h-20 w-full text-sm"
                  value={text}
                  maxLength={MAX_MESSAGE}
                  placeholder="For example: why is the build worker quiet?"
                  onChange={(e) => setText(e.target.value)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !canSendMessage(view, text)}>
                    {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                    Send
                  </button>
                  <span className="text-xs opacity-60">It reads this when it next looks, and starts if it is not running.</span>
                </div>
              </form>
            </>
          ) : null}
        </div>

        {view && supervised ? (
          <div className="flex items-center justify-between gap-2 border-t border-base-300 pt-3">
            <span className="text-xs opacity-60">Turning it off hands supervision back to the factory.</span>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act(() => send("POST", "/api/first-mate/disable"))}>
              Turn off
            </button>
          </div>
        ) : null}
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}

function TurnOn({ view, understood, setUnderstood, busy, onTurnOn }: { view: FirstMateView; understood: boolean; setUnderstood(v: boolean): void; busy: boolean; onTurnOn(): void }) {
  return (
    <section className="space-y-3">
      <p className="text-sm">
        Today the factory supervises the workers itself. A first mate is a Claude Code session that does it instead, the way firstmate is designed to be run.
      </p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>It runs on your claude.ai subscription with shell access, in Claude Code&apos;s auto permission mode. It starts while there is work and stops after ten idle minutes.</li>
        <li>It tears down finished workers when the factory asks, keeps supervision alive, and tells you what needs you.</li>
        <li>It is told never to answer a worker for you, to merge, to push or to edit project files. It is an AI, so that is a request and not a guard, and the factory notes any answer it did not send.</li>
        <li>
          Its own folder is trusted once in Claude Code, which adds an entry to <code>~/.claude.json</code>. The question shows up here the first time.
        </li>
      </ul>
      {view.blockers.length > 0 ? (
        <div role="alert" className="alert alert-warning alert-soft items-start text-left text-sm">
          <div className="space-y-1">
            <div className="font-semibold">It cannot be turned on yet</div>
            <ul className="list-disc space-y-1 pl-5">
              {view.blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
      <label className="flex cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" className="checkbox checkbox-sm" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand and want to turn on the first mate
      </label>
      <button type="button" className="btn btn-sm btn-primary" disabled={!understood || busy || view.blockers.length > 0} onClick={onTurnOn}>
        {busy ? <span className="loading loading-spinner loading-xs" /> : null}
        Turn on the first mate
      </button>
    </section>
  );
}

const VERB: Record<string, string> = { "needs-decision": "Needs a decision", blocked: "Blocked" };

function Questions({ questions, onOpenItem }: { questions: FirstMateQuestion[]; onOpenItem(id: string): void }) {
  return (
    <section aria-labelledby="fm-questions-title" className="space-y-2">
      <h3 id="fm-questions-title" className="font-semibold">
        What the workers are waiting on
      </h3>
      {questions.length === 0 ? (
        <p className="text-sm opacity-70">Nothing right now.</p>
      ) : (
        <ul className="space-y-2">
          {questions.map((q) => (
            <li key={`${q.task}:${q.key}`} className="space-y-1 rounded-box border border-base-300 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="badge badge-sm badge-soft badge-warning">{VERB[q.verb] ?? q.verb}</span>
                <code className="break-all text-xs">{q.task}</code>
              </div>
              {q.summary !== "" ? <p className="whitespace-pre-wrap break-words">{q.summary}</p> : null}
              {q.item ? (
                <button type="button" className="btn btn-xs" onClick={() => onOpenItem(q.item as string)}>
                  Open the job
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {questions.length > 0 ? <p className="text-xs opacity-60">These are the workers&apos; own words, shown as text. Answer on the job&apos;s own screen.</p> : null}
    </section>
  );
}

function Messages({ messages }: { messages: FirstMateMessage[] }) {
  const mine = messages.filter((m) => m.by === "person");
  const asked = messages.filter((m) => m.by === "factory");
  return (
    <section aria-labelledby="fm-messages-title" className="space-y-2">
      <h3 id="fm-messages-title" className="font-semibold">
        Messages
      </h3>
      {mine.length === 0 ? <p className="text-sm opacity-70">None yet.</p> : <MessageList messages={mine} />}
      {asked.length > 0 ? (
        <details className="rounded-box border border-base-300 p-3 text-sm">
          <summary className="cursor-pointer font-semibold">Tidying the web app asked for ({asked.length})</summary>
          <div className="mt-2 space-y-2">
            <p className="text-xs opacity-60">When a plan is saved or a pull request is merged, the web app asks the first mate to tear down the finished worker.</p>
            <MessageList messages={asked} />
          </div>
        </details>
      ) : null}
    </section>
  );
}

function MessageList({ messages }: { messages: FirstMateMessage[] }) {
  return (
    <ul className="space-y-2">
      {messages.map((m) => (
        <li key={m.id} className="space-y-1 rounded-box border border-base-300 p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs opacity-60">{new Date(m.at).toLocaleString()}</span>
            <span className={`badge badge-sm ${m.state === "replied" ? "badge-soft badge-success" : "badge-ghost"}`}>{messageStateText(m.state)}</span>
          </div>
          <p className="whitespace-pre-wrap break-words">{m.text}</p>
          {m.reply !== null ? (
            <div className="space-y-1 rounded-box bg-base-200 p-2">
              <p className="text-xs opacity-60">The first mate replied</p>
              <p className="whitespace-pre-wrap break-words">{m.reply}</p>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
