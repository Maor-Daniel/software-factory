import type { GeneratedDraft, SkillScope } from "@factory/core";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { send } from "./api";
import { Markdown } from "./MarkdownView";
import { type ChatMessage, type Draft, EXAMPLES, MAX_MESSAGE_CHARS, buildGenerateRequest, canSend, generateErrorText, previewOf, rawSkillMd } from "./skills-generate-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  scope: SkillScope;
  /** The skill was made in the factory. */
  onCreated(name: string): void;
  /** The dialog is closed by whoever owns it. */
  onDone(): void;
  /** The person wants to carry on in the form, with this draft in it. */
  onEditByHand(draft: Draft): void;
}

/** Describe a skill in a chat, see the draft beside it, ask for changes, and make it when it is right. Nothing is made until then. */
export function GenerateSkillPanel({ scope, onCreated, onDone, onEditByHand }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState<GeneratedDraft | null>(null);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"preview" | "raw">("preview");
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const log = useRef<HTMLDivElement>(null);
  // The draft as it is now, with the name the person may have changed, for the next turn.
  const current = useRef<Draft | null>(null);
  current.current = draft ? { name, description: draft.description, body: draft.body } : null;

  // Closing the dialog ends a run that is still going.
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [messages, busy, error]);

  async function run(conversation: ChatMessage[]) {
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ reply: string; draft: GeneratedDraft | null }>("POST", "/api/skills/generate", buildGenerateRequest(scope, conversation, current.current), controller.signal);
      setMessages([...conversation, { role: "assistant", content: res.reply }]);
      if (res.draft) {
        setDraft(res.draft);
        setName(res.draft.name);
        setMakeError(null);
      }
    } catch (err) {
      setError(generateErrorText(controller.signal.aborted ? "Stopped" : errorMessage(err)));
    } finally {
      if (abort.current === controller) abort.current = null;
      setBusy(false);
    }
  }

  function submit(content: string) {
    if (!canSend(content, busy)) return;
    const conversation: ChatMessage[] = [...messages, { role: "user", content: content.trim() }];
    setMessages(conversation);
    setText("");
    void run(conversation);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit(text);
    }
  }

  async function make() {
    if (!draft) return;
    setMaking(true);
    setMakeError(null);
    try {
      await send("POST", "/api/skills", { scope, name, description: draft.description, body: draft.body });
      onCreated(name);
      onDone();
    } catch (err) {
      setMakeError(errorMessage(err));
    } finally {
      setMaking(false);
    }
  }

  const preview = draft ? previewOf(draft, name) : null;
  const lastIsUser = messages[messages.length - 1]?.role === "user";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-2 md:overflow-hidden">
        {/* The chat. */}
        <section className="flex min-h-72 flex-col gap-2 md:min-h-0" aria-label="Chat">
          <div ref={log} role="log" aria-live="polite" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-box border border-base-300 bg-base-200/40 p-3">
            {messages.length === 0 ? (
              <div className="m-auto flex max-w-sm flex-col gap-3 text-center">
                <p className="text-sm">What should the skill do, and when should an agent use it?</p>
                <p className="text-xs opacity-60">Say it the way you would to a colleague. You will see the skill beside this chat, and you can ask for changes until it is right.</p>
                <div className="flex flex-col gap-2">
                  {EXAMPLES.map((ex) => (
                    <button key={ex} type="button" className="btn btn-sm btn-outline h-auto whitespace-normal py-1.5 text-left font-normal" onClick={() => setText(ex)}>
                      {ex}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, i) => (
                <div key={i} className={`chat ${m.role === "user" ? "chat-end" : "chat-start"}`}>
                  <div className={`chat-bubble max-w-full whitespace-pre-wrap break-words text-sm ${m.role === "user" ? "chat-bubble-primary" : ""}`}>{m.content}</div>
                </div>
              ))
            )}
            {busy ? (
              <div className="chat chat-start" role="status">
                <div className="chat-bubble flex items-center gap-2 text-sm">
                  <span className="loading loading-dots loading-sm" />
                  Drafting. This takes about 15 seconds.
                </div>
              </div>
            ) : null}
          </div>

          {error ? (
            <div role="alert" className="alert alert-error flex items-start justify-between gap-2 py-2 text-sm">
              <span className="min-w-0 break-words">{error}</span>
              {lastIsUser ? (
                <button type="button" className="btn btn-xs" onClick={() => void run(messages)}>
                  Retry
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-end gap-2">
            <textarea
              className="textarea textarea-bordered max-h-40 min-h-12 flex-1"
              rows={2}
              placeholder={draft ? "Ask for a change..." : "Describe the skill..."}
              aria-label="Message"
              value={text}
              maxLength={MAX_MESSAGE_CHARS}
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              autoFocus
            />
            {busy ? (
              <button type="button" className="btn btn-sm btn-outline" onClick={() => abort.current?.abort()}>
                Stop
              </button>
            ) : (
              <button type="button" className="btn btn-sm btn-primary" disabled={!canSend(text, busy)} onClick={() => submit(text)}>
                Send
              </button>
            )}
          </div>
          <p className="text-xs opacity-60">Enter sends, Shift+Enter starts a new line.</p>
        </section>

        {/* The skill so far. */}
        <section className="flex min-h-72 flex-col gap-2 md:min-h-0" aria-label="Preview">
          {preview && draft ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden rounded-box border border-base-300 p-3">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium uppercase tracking-wide opacity-60">Name</span>
                <input className={`input input-sm w-full font-mono ${preview.nameProblem ? "input-error" : ""}`} value={name} maxLength={120} spellCheck={false} aria-invalid={preview.nameProblem !== null} onChange={(e) => setName(e.target.value)} />
                {preview.nameProblem ? <span className="text-xs text-error">{preview.nameProblem}</span> : null}
              </label>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium uppercase tracking-wide opacity-60">Used when</span>
                <p className="break-words text-sm">{preview.description}</p>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wide opacity-60">Instructions</span>
                <div role="tablist" className="tabs tabs-box tabs-xs">
                  <button type="button" role="tab" aria-selected={view === "preview"} className={`tab ${view === "preview" ? "tab-active" : ""}`} onClick={() => setView("preview")}>
                    Preview
                  </button>
                  <button type="button" role="tab" aria-selected={view === "raw"} className={`tab ${view === "raw" ? "tab-active" : ""}`} onClick={() => setView("raw")}>
                    SKILL.md
                  </button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto rounded-box bg-base-200/40 p-3">
                {view === "preview" ? <Markdown source={preview.body} /> : <pre className="whitespace-pre-wrap break-words font-mono text-xs">{rawSkillMd({ name, description: draft.description, body: draft.body })}</pre>}
              </div>
              {preview.exists ? (
                <div role="alert" className="alert alert-warning py-2 text-sm">
                  The factory already has a skill called {preview.name}. Pick another name, or ask for one.
                </div>
              ) : null}
              {preview.problems.map((p) => (
                <div key={p} role="alert" className="alert alert-warning py-2 text-sm">
                  {p}
                </div>
              ))}
              {makeError ? (
                <div role="alert" className="alert alert-error py-2 text-sm">
                  {makeError}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="m-auto max-w-xs text-center text-sm opacity-60">The skill shows up here as soon as there is something to show.</div>
          )}
        </section>
      </div>

      <div className="modal-action mt-0">
        <form method="dialog">
          <button type="submit" className="btn btn-sm btn-ghost">
            Cancel
          </button>
        </form>
        <button type="button" className="btn btn-sm btn-ghost" disabled={!draft || busy} onClick={() => current.current && onEditByHand(current.current)}>
          Edit by hand
        </button>
        <button type="button" className="btn btn-sm btn-primary" disabled={!preview?.canCreate || busy || making} onClick={() => void make()}>
          {making ? <span className="loading loading-spinner loading-xs" /> : null}
          Create skill
        </button>
      </div>
    </div>
  );
}
