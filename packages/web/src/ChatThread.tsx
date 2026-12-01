import type { ChatView, WorkspaceChatMessage } from "@factory/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { EXAMPLE_PROMPTS, elapsedLabel, isNearBottom, isStoppedNote, MAX_MESSAGE_CHARS, newPending, type PendingMessage, parseDenial, showCounter, threadItems, timeLabel, visiblePending } from "./chat-ui";
import { CopyButton } from "./CopyButton";
import { Markdown } from "./MarkdownView";
import { errorMessage } from "./skills-ui";

interface TerminalResult {
  command: string;
  directory: string;
  opened: boolean;
}

const fullTime = (iso: string) => (Number.isNaN(Date.parse(iso)) ? undefined : new Date(iso).toLocaleString());

function Stamp({ at }: { at: string }) {
  const label = timeLabel(at);
  return label === "" ? null : (
    <time dateTime={at} title={fullTime(at)}>
      {label}
    </time>
  );
}

function DenialCard({ items, canContinue, onContinue }: { items: string[]; canContinue: boolean; onContinue(): void }) {
  return (
    <div className="mx-auto w-full max-w-xl space-y-2 rounded-box border border-warning/40 bg-warning/10 p-3 text-sm">
      <p className="font-medium">Claude needs your permission</p>
      <p className="text-xs opacity-80">A chat here cannot ask for it. It wanted to:</p>
      {items.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-5 text-xs">
          {items.map((d, i) => (
            <li key={i} className="break-words font-mono">
              {d}
            </li>
          ))}
        </ul>
      ) : null}
      {canContinue ? (
        <button type="button" className="btn btn-sm btn-warning" onClick={onContinue}>
          Continue in Terminal
        </button>
      ) : (
        <p className="text-xs opacity-70">Choose a working folder for this entry, then continue in Terminal to allow it.</p>
      )}
    </div>
  );
}

function Note({ message, canContinue, onContinue }: { message: WorkspaceChatMessage; canContinue: boolean; onContinue(): void }) {
  const denial = parseDenial(message.text);
  if (denial) return <DenialCard items={denial.items} canContinue={canContinue} onContinue={onContinue} />;
  if (isStoppedNote(message.text)) {
    return (
      <p className="flex items-center justify-center gap-2 text-xs opacity-70">
        <span aria-hidden="true">&#9632;</span>
        {message.text}
        <Stamp at={message.at} />
      </p>
    );
  }
  return <p className="whitespace-pre-wrap break-words rounded-box bg-warning/10 px-3 py-2 text-xs opacity-90">{message.text}</p>;
}

/** One conversation: the messages and the box to write the next one in. Each message is a run of Claude Code in the working folder. */
export function ChatThread({ entry, id, directory, tick, onError }: { entry: string; id: string; directory: string | null; tick: number; onError: (m: string | null) => void }) {
  const [chat, setChat] = useState<ChatView | null>(null);
  const [text, setText] = useState("");
  // The message shows at once as a bubble marked "sending" until the server has it. If it fails the bubble stays, with a way to try again.
  const [pending, setPending] = useState<PendingMessage | null>(null);
  const [terminalNote, setTerminalNote] = useState<string | null>(null);
  // New text below while the person is reading further up, so the view is not yanked down.
  const [behind, setBehind] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const sentAt = useRef(Date.now());

  useEffect(() => {
    let stale = false; // only the newest response may land, so an older GET cannot show an old state
    api<{ chat: ChatView }>(`/api/workspace/${entry}/chats/${id}`).then((r) => !stale && setChat(r.chat), (err) => !stale && onError(errorMessage(err)));
    return () => {
      stale = true;
    };
  }, [entry, id, tick, onError]);

  const messages = chat?.messages ?? [];
  const shown = visiblePending(messages, pending);
  const running = chat?.status === "running";
  const sending = shown?.state === "sending";
  const failed = shown?.state === "failed";

  function toBottom() {
    // Braces matter: scrollTo returns a Promise in current browsers, and an effect that returns one crashes React.
    log.current?.scrollTo?.({ top: log.current.scrollHeight });
    stick.current = true;
    setBehind(false);
  }
  function onScroll() {
    if (!log.current) return;
    stick.current = isNearBottom(log.current);
    if (stick.current) setBehind(false);
  }
  const loaded = chat !== null;
  const count = messages.length + (shown ? 1 : 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when something was added, not when toBottom is recreated
  useEffect(() => {
    if (!loaded) return;
    if (stick.current) toBottom();
    else setBehind(true);
  }, [loaded, count]);

  useEffect(() => {
    if (loaded) box.current?.focus();
  }, [loaded]);

  // The box grows with what is written, up to a limit, then scrolls.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text, loaded]);

  // The clock only ticks while there is a run to time.
  useEffect(() => {
    if (!running && !sending) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running, sending]);

  async function post(body: string) {
    sentAt.current = Date.now();
    setNow(Date.now());
    setPending(newPending(messages, body));
    stick.current = true;
    onError(null);
    try {
      setChat((await send<{ chat: ChatView }>("POST", `/api/workspace/${entry}/chats/${id}/messages`, { text: body })).chat);
      setPending(null);
    } catch (err) {
      onError(errorMessage(err));
      // A refused message is kept, not lost.
      setPending((p) => (p ? { ...p, state: "failed" } : p));
    }
  }

  function submit() {
    if (text.trim() === "" || running || sending || failed) return;
    const kept = text;
    setText("");
    void post(kept);
  }

  function discard() {
    if (pending) setText((cur) => (cur === "" ? pending.text : `${pending.text}\n${cur}`));
    setPending(null);
    box.current?.focus();
  }

  async function stop() {
    try {
      setChat((await send<{ chat: ChatView }>("POST", `/api/workspace/${entry}/chats/${id}/cancel`)).chat);
    } catch (err) {
      onError(errorMessage(err));
    }
  }

  async function terminal() {
    setTerminalNote(null);
    try {
      const r = await send<TerminalResult>("POST", `/api/workspace/${entry}/terminal`, { chat: id });
      setTerminalNote(r.opened ? "Opened Terminal on this conversation." : `Run this yourself: ${r.command}`);
    } catch (err) {
      onError(errorMessage(err));
    }
  }

  if (!chat) {
    return (
      <div className="flex-1 space-y-4 p-4" aria-busy="true" aria-label="Loading the conversation">
        <div className="skeleton ml-auto h-10 w-1/2" />
        <div className="skeleton h-24 w-3/4" />
        <div className="skeleton ml-auto h-10 w-1/3" />
      </div>
    );
  }

  const canContinue = Boolean(directory && chat.session_id);
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const startedAt = sending ? sentAt.current : lastUser && !Number.isNaN(Date.parse(lastUser.at)) ? Date.parse(lastUser.at) : now;
  const empty = messages.length === 0 && !shown;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1">
        <div ref={log} onScroll={onScroll} className="h-full space-y-3 overflow-y-auto px-4 py-3" role="log" aria-label="Conversation" aria-live="polite">
          {empty ? (
            <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-10 text-center">
              <p className="text-base font-medium">What should Claude look at?</p>
              <p className="text-sm opacity-60">{directory ? "Claude can read the files in this entry's working folder." : "No working folder yet, so Claude cannot see your files. Ask anything else."}</p>
              {directory ? (
                <div className="flex flex-wrap justify-center gap-2">
                  {EXAMPLE_PROMPTS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="btn btn-sm btn-outline"
                      onClick={() => {
                        setText(p);
                        box.current?.focus();
                      }}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {threadItems(messages).map((item) => {
            if (item.kind === "day") {
              return (
                <div key={`d-${item.label}`} role="separator" className="divider my-1 text-xs opacity-60">
                  {item.label}
                </div>
              );
            }
            const m = item.message;
            if (m.role === "user") {
              return (
                <div key={item.index} className="chat chat-end">
                  <div className="chat-bubble chat-bubble-primary max-w-[85%] whitespace-pre-wrap break-words text-sm">{m.text}</div>
                  <div className="chat-footer text-xs opacity-60">
                    <Stamp at={m.at} />
                  </div>
                </div>
              );
            }
            if (m.role === "assistant") {
              return (
                <div key={item.index} className="chat chat-start">
                  <div className="chat-bubble max-w-[92%] break-words text-sm">
                    <Markdown source={m.text} copyCode />
                  </div>
                  <div className="chat-footer flex items-center gap-2 text-xs opacity-60">
                    <Stamp at={m.at} />
                    <CopyButton text={m.text} label="Copy answer" className="btn btn-xs btn-ghost -my-1" />
                  </div>
                </div>
              );
            }
            return <Note key={item.index} message={m} canContinue={canContinue} onContinue={() => void terminal()} />;
          })}
          {shown ? (
            <div className="chat chat-end">
              <div className={`chat-bubble max-w-[85%] whitespace-pre-wrap break-words text-sm ${shown.state === "failed" ? "chat-bubble-error" : "chat-bubble-primary opacity-70"}`}>{shown.text}</div>
              <div className="chat-footer flex items-center gap-2 text-xs opacity-70">
                {shown.state === "sending" ? (
                  "Sending..."
                ) : (
                  <>
                    <span>Not sent</span>
                    <button type="button" className="btn btn-xs" onClick={() => void post(shown.text)}>
                      Retry
                    </button>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={discard}>
                      Edit
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : null}
          {running || sending ? (
            <div className="flex items-center gap-2 text-xs opacity-70" role="status">
              <span className="loading loading-dots loading-xs" aria-hidden="true" />
              <span>{running ? (chat.activity ?? "Claude is working") : "Claude is working"}</span>
              <span aria-hidden="true" className="tabular-nums opacity-70">
                {elapsedLabel(startedAt, now)}
              </span>
            </div>
          ) : null}
        </div>
        {behind ? (
          <button type="button" className="btn btn-sm btn-neutral absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-lg" onClick={toBottom}>
            Jump to latest &darr;
          </button>
        ) : null}
      </div>
      {/* Not a <form>: this sits inside the entry's own page, and a submit here would also save the entry. */}
      <div className="space-y-2 border-t border-base-300 bg-base-100 p-3">
        <textarea
          ref={box}
          className="textarea w-full resize-none"
          rows={2}
          value={text}
          maxLength={MAX_MESSAGE_CHARS}
          placeholder={directory ? "Ask about the files in the working folder, or anything else" : "Ask anything. Without a working folder Claude cannot see your files"}
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends and Shift+Enter starts a new line. Cmd or Ctrl with Enter sends too.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-xs opacity-60">
            Enter sends, Shift+Enter starts a new line.
            {showCounter(text.length) ? (
              <span className="ml-2 tabular-nums">
                {text.length.toLocaleString()} / {MAX_MESSAGE_CHARS.toLocaleString()}
              </span>
            ) : null}
          </p>
          {canContinue ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void terminal()}>
              Continue in Terminal
            </button>
          ) : null}
          {running ? (
            <button type="button" className="btn btn-sm" onClick={() => void stop()}>
              Stop
            </button>
          ) : null}
          <button type="button" className="btn btn-sm btn-primary" disabled={running || sending || failed || text.trim() === ""} onClick={submit}>
            Send
          </button>
        </div>
        <p className="text-xs opacity-50">Claude can read the files in the folder. It is refused anything that needs your permission, such as running a command or changing a file. Continue in Terminal to allow those.</p>
        {terminalNote ? (
          <p role="status" className="break-all text-xs">
            {terminalNote}
          </p>
        ) : null}
      </div>
    </div>
  );
}
