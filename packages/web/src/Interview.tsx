import type { InterviewView, WorkerView } from "@factory/core";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, send, sendForm } from "./api";
import { useEvents } from "./events";
import {
  LIST_FIELDS,
  MATERIAL_ACCEPT,
  MATERIAL_HINT,
  MAX_ANSWER_CHARS,
  READINESS_ITEMS,
  STAGE_LABEL,
  TEXT_FIELDS,
  answerBody,
  briefPatch,
  canAnswer,
  chipsFor,
  formatKiB,
  isStopped,
  fromList,
  openQuestions,
  readinessLine,
  togglePick,
} from "./interview-ui";
import { errorMessage } from "./skills-ui";

interface MaterialFile {
  name: string;
  bytes: number;
}
interface NamedRow {
  id: string;
  kind: string;
  name: string;
}

/** Plan a presentation with the coach: add the material, answer a few questions at a time, watch the brief fill in, and hand it to a worker. */
export function Interview({ entry, onWorker }: { entry: string; onWorker: () => void }) {
  const [files, setFiles] = useState<MaterialFile[]>([]);
  const [ivs, setIvs] = useState<InterviewView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [goal, setGoal] = useState("");
  const [agent, setAgent] = useState("");
  const [agents, setAgents] = useState<NamedRow[]>([]);
  const [starting, setStarting] = useState(false);
  const iv = ivs[0] ?? null;

  // The files only change when the person adds or removes one, so a turn's update fetches the interviews alone.
  const load = useCallback(
    async (withFiles = false) => {
      try {
        const [f, i] = await Promise.all([withFiles ? api<{ files: MaterialFile[] }>(`/api/workspace/${entry}/files`) : null, api<{ interviews: InterviewView[] }>(`/api/workspace/${entry}/interviews`)]);
        if (f) setFiles(f.files);
        setIvs(i.interviews);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setLoaded(true);
      }
    },
    [entry],
  );
  useEffect(() => void load(true), [load]);
  useEffect(() => {
    api<{ inventory: { rows: NamedRow[] } }>("/api/claude").then((r) => setAgents(r.inventory.rows.filter((x) => x.kind === "agent")), () => undefined);
  }, []);

  // The server says when a turn ends, so the page follows without asking again and again. The page also follows when the page was reloaded mid-turn.
  useEvents((m) => {
    // After a gap the stream does not replay what it missed, so ask again.
    if (m === "reconnected") return void load();
    if (m.event !== "interview.updated") return;
    try {
      if ((JSON.parse(m.data) as { entry?: string }).entry === entry) void load();
    } catch {
      // A message that is not ours to read is ignored.
    }
  });

  async function upload(list: FileList | null) {
    if (!list || list.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of Array.from(list)) {
        const form = new FormData();
        form.set("file", file);
        await sendForm(`/api/workspace/${entry}/files`, form);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setUploading(false);
      await load(true);
    }
  }

  /** Runs a request, then reloads. Says whether it worked, so a caller can give back what the person typed. */
  async function act(fn: () => Promise<unknown>, files = false): Promise<boolean> {
    setError(null);
    let ok = true;
    try {
      await fn();
    } catch (err) {
      ok = false;
      setError(errorMessage(err));
    }
    await load(files);
    return ok;
  }

  async function start() {
    setStarting(true);
    await act(() => send("POST", `/api/workspace/${entry}/interviews`, { goal: goal.trim() || undefined, agent: agent || null }));
    setStarting(false);
    setGoal("");
  }

  return (
    <section className="space-y-3" aria-label="Plan the presentation">
      <h3 className="text-sm font-semibold">Plan the presentation</h3>
      <div className="space-y-2 rounded-box border border-base-300 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">Material</span>
          <label className={`btn btn-xs ${uploading ? "btn-disabled" : ""}`}>
            {uploading ? <span className="loading loading-spinner loading-xs" /> : null}
            Add files
            <input type="file" className="hidden" multiple accept={MATERIAL_ACCEPT} disabled={uploading} onChange={(e) => void upload(e.target.files).then(() => (e.target.value = ""))} aria-label="Add material files" />
          </label>
        </div>
        <p className="text-xs opacity-70">{MATERIAL_HINT}</p>
        {files.length === 0 ? <p className="text-sm opacity-60">No files yet. Add the data the presentation is about, for example a risk assessment, and the coach reads it and asks about it.</p> : null}
        <ul className="space-y-1 text-sm">
          {files.map((f) => {
            const seen = iv?.material.find((m) => m.name === f.name && m.source === "entry");
            return (
              <li key={f.name} className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all">
                  {f.name} <span className="text-xs opacity-60">{formatKiB(f.bytes)}</span>
                </span>
                {iv ? <span className={`badge badge-sm ${seen?.read ? "badge-success" : "badge-ghost"}`}>{seen?.read ? "read" : "not read yet"}</span> : null}
                <button type="button" className="btn btn-xs btn-ghost" aria-label={`Remove ${f.name}`} onClick={() => void act(() => send("DELETE", `/api/workspace/${entry}/files/${encodeURIComponent(f.name)}`), true)}>
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
        <p className="text-xs opacity-60">Files stay in this entry. What the coach finds in them stays on this machine only, and the brief is kept with the entry.</p>
      </div>

      {!loaded ? (
        <div className="skeleton h-24 w-full" role="status" aria-label="Loading the plan" />
      ) : iv === null ? (
        <div className="space-y-2 rounded-box border border-base-300 p-3">
          <label className="form-control">
            <span className="mb-1 block text-sm font-medium">What is the presentation about? (optional)</span>
            <textarea className="textarea w-full" rows={2} value={goal} maxLength={MAX_ANSWER_CHARS} placeholder="For example: the Q3 risk assessment results, for the customer" onChange={(e) => setGoal(e.target.value)} />
          </label>
          <label className="form-control">
            <span className="mb-1 block text-sm font-medium">Your presentation agent (optional)</span>
            <select className="select select-sm w-full" value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">No agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn btn-sm btn-primary" disabled={starting} onClick={() => void start()}>
            {starting ? <span className="loading loading-spinner loading-xs" /> : null}
            Plan this presentation with me
          </button>
        </div>
      ) : (
        <Session iv={iv} act={act} onWorker={onWorker} />
      )}
      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}
    </section>
  );
}

function Session({ iv, act, onWorker }: { iv: InterviewView; act: (fn: () => Promise<unknown>) => Promise<boolean>; onWorker: () => void }) {
  const [picks, setPicks] = useState<string[]>([]);
  const [text, setText] = useState("");
  // The answer shows at once as a bubble marked "sending" until the server has it.
  const [sending, setSending] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const busy = iv.status === "thinking";
  const questions = openQuestions(iv);
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [iv.messages.length, busy, sending]);
  // A new question starts with nothing picked.
  const lastId = iv.messages[iv.messages.length - 1]?.id;
  useEffect(() => setPicks([]), [lastId]);

  function submit() {
    if (!canAnswer(picks, text, busy)) return;
    const body = answerBody(picks, text);
    const kept = { picks, text };
    setPicks([]);
    setText("");
    setSending([...body.picks, body.text].filter((s) => s !== "").join("\n"));
    void act(() => send("POST", `/api/interviews/${iv.id}/answer`, body)).then((ok) => {
      setSending(null);
      // A refused answer is given back, not lost.
      if (!ok) {
        setPicks(kept.picks);
        setText((cur) => (cur === "" ? kept.text : cur));
      }
    });
  }
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2" aria-label="Chat">
          <p className="text-xs font-medium uppercase tracking-wide opacity-60">{STAGE_LABEL[iv.stage]}</p>
          <div ref={log} role="log" aria-live="polite" className="flex max-h-96 min-h-48 flex-col gap-2 overflow-y-auto rounded-box border border-base-300 bg-base-200/40 p-3">
            {iv.messages.map((m) => (
              <div key={m.id} className={`chat ${m.role === "user" ? "chat-end" : "chat-start"}`}>
                <div className={`chat-bubble max-w-full whitespace-pre-wrap break-words text-sm ${m.role === "user" ? "chat-bubble-primary" : ""}`}>{m.text}</div>
              </div>
            ))}
            {sending !== null ? (
              <div className="chat chat-end">
                <div className="chat-bubble chat-bubble-primary max-w-full whitespace-pre-wrap break-words text-sm opacity-70">{sending}</div>
                <div className="chat-footer text-xs opacity-60">Sending...</div>
              </div>
            ) : null}
            {busy ? (
              <div className="chat chat-start" role="status">
                <div className="chat-bubble flex items-center gap-2 text-sm">
                  <span className="loading loading-dots loading-sm" />
                  Reading and thinking. A big PDF can take a minute.
                </div>
              </div>
            ) : null}
          </div>

          {isStopped(iv) ? (
            <div role="status" className="flex items-center justify-between gap-2 rounded-box bg-base-200 px-3 py-2 text-sm">
              <span className="min-w-0 break-words">Stopped. Your answer is kept.</span>
              <button type="button" className="btn btn-xs" onClick={() => void act(() => send("POST", `/api/interviews/${iv.id}/retry`))}>
                Continue
              </button>
            </div>
          ) : iv.status === "failed" ? (
            <div role="alert" className="alert alert-error flex items-start justify-between gap-2 py-2 text-sm">
              <span className="min-w-0 break-words">{iv.error}</span>
              <button type="button" className="btn btn-xs" onClick={() => void act(() => send("POST", `/api/interviews/${iv.id}/retry`))}>
                Retry
              </button>
            </div>
          ) : null}

          {questions.length > 0 ? (
            <div className="space-y-2">
              {questions.map((q) => (
                <div key={q.id} className="space-y-1">
                  <p className="text-sm font-medium">{q.text}</p>
                  {q.why ? <p className="text-xs opacity-60">{q.why}</p> : null}
                  <div className="flex flex-wrap gap-1" role="group" aria-label={q.text}>
                    {chipsFor(q).map((o) => (
                      <button key={o} type="button" className={`btn btn-xs h-auto whitespace-normal py-1 text-left ${picks.includes(o) ? "btn-primary" : "btn-outline"}`} aria-pressed={picks.includes(o)} onClick={() => setPicks(togglePick(picks, o))}>
                        {o}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <div className="flex items-end gap-2">
            <textarea className="textarea max-h-40 min-h-12 flex-1" rows={2} aria-label="Your answer" placeholder="Type an answer, or pick one above..." value={text} maxLength={MAX_ANSWER_CHARS} disabled={busy} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} />
            {busy ? (
              <button type="button" className="btn btn-sm btn-outline" onClick={() => void act(() => send("POST", `/api/interviews/${iv.id}/cancel`))}>
                Stop
              </button>
            ) : (
              <button type="button" className="btn btn-sm btn-primary" disabled={!canAnswer(picks, text, busy)} onClick={submit}>
                Send
              </button>
            )}
          </div>
          <p className="text-xs opacity-60">Enter sends, Shift+Enter starts a new line.</p>
        </div>

        <BriefCard iv={iv} act={act} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-sm btn-ghost btn-error" disabled={busy} onClick={() => void act(() => send("DELETE", `/api/interviews/${iv.id}`))}>
          Start over
        </button>
        {iv.worker ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={onWorker}>
            The slides are being written. See the workers
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-sm btn-primary ml-auto"
          disabled={busy}
          onClick={() => void act(async () => {
            await send<{ worker: WorkerView }>("POST", `/api/interviews/${iv.id}/finish`);
            onWorker();
          })}
        >
          {iv.worker ? "Make the slides again" : iv.readiness.ready ? "Make the slides" : "Make the slides anyway"}
        </button>
      </div>
    </div>
  );
}

function BriefCard({ iv, act }: { iv: InterviewView; act: (fn: () => Promise<unknown>) => Promise<boolean> }) {
  const { brief, readiness } = iv;
  const busy = iv.status === "thinking";
  const save = (key: keyof typeof brief, value: string) => {
    const patch = briefPatch(brief, key, value);
    if (patch) void act(() => send("PUT", `/api/interviews/${iv.id}/brief`, patch));
  };
  // A single line field must not send the entry's own form when Enter is pressed in it.
  const noSubmit = (e: KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && e.preventDefault();
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-box border border-base-300 p-3" aria-label="Brief">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide opacity-60">Brief</span>
        <ul className="flex flex-wrap gap-1" aria-label="Readiness">
          {READINESS_ITEMS.map((i) => (
            <li key={i.key} className={`badge badge-sm ${readiness[i.key] ? "badge-success" : "badge-ghost"}`}>
              {i.label}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-xs opacity-70">{readinessLine(readiness)}</p>
      {TEXT_FIELDS.map((f) => (
        <label key={`${f.key}:${brief[f.key]}`} className="form-control">
          <span className="mb-1 block text-xs font-medium">{f.label}</span>
          <input className="input input-sm w-full" defaultValue={brief[f.key]} maxLength={600} disabled={busy} onKeyDown={noSubmit} onBlur={(e) => save(f.key, e.target.value)} />
        </label>
      ))}
      {LIST_FIELDS.map((f) => (
        <label key={`${f.key}:${fromList(brief[f.key])}`} className="form-control">
          <span className="mb-1 block text-xs font-medium">{f.label}</span>
          <textarea className="textarea textarea-sm w-full" rows={Math.max(2, Math.min(6, brief[f.key].length + 1))} defaultValue={fromList(brief[f.key])} placeholder={f.hint} disabled={busy} onBlur={(e) => save(f.key, e.target.value)} />
        </label>
      ))}
      <div className="space-y-1">
        <span className="block text-xs font-medium">Outline</span>
        {brief.outline.length === 0 ? <p className="text-sm opacity-60">The outline shows up when the story takes shape.</p> : null}
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          {brief.outline.map((s, n) => (
            <li key={`${n}:${s.title}`} className="break-words">
              {s.title}
              {s.points.length > 0 ? <ul className="list-disc pl-4 text-xs opacity-80">{s.points.map((p) => <li key={p}>{p}</li>)}</ul> : null}
              {s.sources.length > 0 ? <p className="text-xs opacity-60">Source: {s.sources.join("; ")}</p> : null}
            </li>
          ))}
        </ol>
      </div>
      {brief.facts.length > 0 ? (
        <div className="space-y-1">
          <span className="block text-xs font-medium">Facts and where they came from</span>
          <ul className="space-y-1 text-sm">
            {brief.facts.map((f) => (
              <li key={`${f.text}|${f.source}`} className="break-words">
                {f.text} {f.source ? <span className="text-xs opacity-60">({f.source})</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
