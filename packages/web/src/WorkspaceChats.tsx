import type { Chat, ChatView, WorkspaceEntryView } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, send } from "./api";
import { useEvents } from "./events";
import { FolderBrowser } from "./FolderBrowser";
import { Markdown } from "./MarkdownView";
import { errorMessage } from "./skills-ui";

interface TerminalResult {
  command: string;
  directory: string;
  opened: boolean;
}

/** Where this entry's chats and Claude Code work. Without one, chats run in a scratch folder and cannot see any of the person's files. */
export function WorkingFolder({ entry, onChanged }: { entry: WorkspaceEntryView; onChanged: (e: WorkspaceEntryView) => void }) {
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<TerminalResult | null>(null);

  async function change(directory: string | null) {
    setBusy(true);
    setError(null);
    try {
      const r = await send<{ entry: WorkspaceEntryView }>("PUT", `/api/workspace/${entry.id}`, { directory, expected_updated_at: entry.updated_at });
      setBrowsing(false);
      setTerminal(null);
      onChanged(r.entry);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function openTerminal() {
    setError(null);
    try {
      setTerminal(await send<TerminalResult>("POST", `/api/workspace/${entry.id}/terminal`, {}));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section className="space-y-2" aria-label="Working folder">
      <h3 className="text-sm font-semibold">Working folder</h3>
      {entry.directory ? (
        <p className="break-all rounded-box bg-base-100 px-3 py-2 font-mono text-xs" title={entry.directory}>
          {entry.directory}
        </p>
      ) : (
        <p className="text-sm opacity-60">None yet. Chats for this entry run in an empty scratch folder. Choose a folder to let Claude work on your files.</p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setBrowsing(!browsing)} aria-expanded={browsing}>
          {entry.directory ? "Change folder" : "Choose folder"}
        </button>
        {entry.directory ? (
          <>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void change(null)}>
              Remove
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void openTerminal()}>
              Open Claude Code in Terminal
            </button>
          </>
        ) : null}
      </div>
      {browsing ? <FolderBrowser start={entry.directory ?? ""} anyFolder onSelect={(chosen) => void change(chosen)} /> : null}
      {terminal ? (
        <div role="status" className="space-y-1 text-xs">
          <p>{terminal.opened ? "Opened Terminal. Claude Code asks before it runs a command or changes a file there." : "This machine could not open Terminal. Run this command yourself:"}</p>
          {terminal.opened ? null : (
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded bg-base-100 px-2 py-1">{terminal.command}</code>
              <button type="button" className="btn btn-xs" onClick={() => void navigator.clipboard?.writeText(terminal.command)}>
                Copy
              </button>
            </div>
          )}
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}
    </section>
  );
}

/** The chats of one entry: a list, and the open one as a thread with a box to write in. Each message is a run of Claude Code in the working folder. */
export function Chats({ entry, directory }: { entry: string; directory: string | null }) {
  const [chats, setChats] = useState<Chat[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setChats((await api<{ chats: Chat[] }>(`/api/workspace/${entry}/chats`)).chats);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [entry]);
  useEffect(() => void load(), [load]);

  // The server says when a chat changes, so the list and the open thread follow without asking again and again.
  const [tick, setTick] = useState(0);
  useEvents((m) => {
    // After a gap the stream does not replay what it missed, so ask again.
    if (m === "reconnected") return void load();
    if (m.event !== "chat.updated" && m.event !== "chat.deleted") return;
    try {
      if ((JSON.parse(m.data) as { entry?: string }).entry === entry) {
        void load();
        setTick((n) => n + 1);
      }
    } catch {
      // A message that is not ours to read is ignored.
    }
  });

  async function create() {
    setError(null);
    try {
      const r = await send<{ chat: ChatView }>("POST", `/api/workspace/${entry}/chats`, {});
      await load();
      setOpenId(r.chat.id);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function remove(id: string) {
    setError(null);
    try {
      await send("DELETE", `/api/workspace/${entry}/chats/${id}`);
      if (openId === id) setOpenId(null);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section className="space-y-2" aria-label="Chats">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Chats</h3>
        <button type="button" className="btn btn-sm" onClick={() => void create()}>
          New chat
        </button>
      </div>
      {chats.length === 0 ? <p className="text-sm opacity-60">No chats yet. A chat is a conversation with Claude that works in this entry&apos;s folder and remembers what was said.</p> : null}
      <ul className="space-y-2">
        {chats.map((c) => (
          <li key={c.id} className="rounded-box border border-base-300 p-3">
            <div className="flex flex-wrap items-center gap-2">
              {c.status === "running" ? <span className="badge badge-info badge-sm whitespace-nowrap">Working</span> : null}
              <button type="button" className="link min-w-0 flex-1 truncate text-left text-sm font-medium" onClick={() => setOpenId(openId === c.id ? null : c.id)} aria-expanded={openId === c.id}>
                {c.title}
              </button>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => void remove(c.id)}>
                Delete
              </button>
            </div>
            {openId === c.id ? <Thread entry={entry} id={c.id} directory={directory} tick={tick} onError={setError} /> : null}
          </li>
        ))}
      </ul>
      {error ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}
    </section>
  );
}

function Thread({ entry, id, directory, tick, onError }: { entry: string; id: string; directory: string | null; tick: number; onError: (m: string | null) => void }) {
  const [chat, setChat] = useState<ChatView | null>(null);
  const [text, setText] = useState("");
  // The message shows at once as a bubble marked "sending" until the server has it.
  const [sending, setSending] = useState<string | null>(null);
  const [terminalNote, setTerminalNote] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stale = false; // only the newest response may land, so an older GET cannot show an old state
    api<{ chat: ChatView }>(`/api/workspace/${entry}/chats/${id}`).then((r) => !stale && setChat(r.chat), (err) => !stale && onError(errorMessage(err)));
    return () => {
      stale = true;
    };
  }, [entry, id, tick, onError]);
  // Scroll the log itself. scrollIntoView would also move the whole page.
  // Braces matter: scrollTo returns a Promise in current browsers, and an effect that returns one crashes React.
  useEffect(() => {
    log.current?.scrollTo?.({ top: log.current.scrollHeight });
  }, [chat?.messages.length, chat?.status, sending]);

  const running = chat?.status === "running";

  async function submit() {
    if (text.trim() === "" || running || sending !== null) return;
    const kept = text;
    setSending(kept);
    setText("");
    onError(null);
    try {
      setChat((await send<{ chat: ChatView }>("POST", `/api/workspace/${entry}/chats/${id}/messages`, { text: kept })).chat);
    } catch (err) {
      onError(errorMessage(err));
      // A refused message is given back, not lost.
      setText((cur) => (cur === "" ? kept : cur));
    } finally {
      setSending(null);
    }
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

  if (!chat) return <div className="mt-2 text-sm opacity-60">Loading...</div>;
  return (
    <div className="mt-3 space-y-2">
      <div ref={log} className="max-h-96 space-y-2 overflow-y-auto rounded-box bg-base-100 p-3" role="log" aria-label="Conversation" aria-live="polite">
        {chat.messages.length === 0 ? <p className="text-sm opacity-60">Write a message below to start.</p> : null}
        {chat.messages.map((m, i) =>
          m.role === "user" ? (
            <div key={i} className="chat chat-end">
              <div className="chat-bubble chat-bubble-primary max-w-[85%] whitespace-pre-wrap break-words text-sm">{m.text}</div>
            </div>
          ) : m.role === "assistant" ? (
            <div key={i} className="chat chat-start">
              <div className="chat-bubble max-w-[92%] break-words text-sm">
                <Markdown source={m.text} />
              </div>
            </div>
          ) : (
            <p key={i} className="whitespace-pre-wrap break-words rounded-box bg-warning/10 px-3 py-2 text-xs opacity-90">
              {m.text}
            </p>
          ),
        )}
        {sending !== null ? (
          <div className="chat chat-end">
            <div className="chat-bubble chat-bubble-primary max-w-[85%] whitespace-pre-wrap break-words text-sm opacity-70">{sending}</div>
            <div className="chat-footer text-xs opacity-60">Sending...</div>
          </div>
        ) : null}
        {running || sending !== null ? (
          <p className="flex items-center gap-2 text-xs opacity-70" role="status">
            <span className="loading loading-spinner loading-xs" />
            {chat.activity ?? "Claude is thinking"}
          </p>
        ) : null}
      </div>
      {/* Not a <form>: this sits inside the entry's own form, and a submit here would also save the entry. */}
      <div className="space-y-2">
        <textarea
          className="textarea w-full"
          rows={3}
          value={text}
          maxLength={20000}
          placeholder={directory ? "Ask about the files in the working folder, or anything else" : "Ask anything. Without a working folder Claude cannot see your files"}
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends and Shift+Enter starts a new line, as in the planning chat.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="flex flex-wrap items-center justify-end gap-2">
          {directory && chat.session_id ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void terminal()}>
              Continue in Terminal
            </button>
          ) : null}
          {running ? (
            <button type="button" className="btn btn-sm" onClick={() => void stop()}>
              Stop
            </button>
          ) : null}
          <button type="button" className="btn btn-sm btn-primary" disabled={running || sending !== null || text.trim() === ""} onClick={() => void submit()}>
            Send
          </button>
        </div>
      </div>
      <p className="text-xs opacity-60">Enter sends, Shift+Enter starts a new line. Claude can read the files in the folder. It is refused anything that needs your permission, such as running a command or changing a file. Continue in Terminal to allow those.</p>
      {terminalNote ? (
        <p role="status" className="break-all text-xs">
          {terminalNote}
        </p>
      ) : null}
    </div>
  );
}
