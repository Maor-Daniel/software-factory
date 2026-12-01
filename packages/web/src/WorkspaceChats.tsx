import type { Chat, ChatView, WorkspaceEntryView } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { ActionDialog } from "./ActionDialog";
import { api, send } from "./api";
import { ChatDialog } from "./ChatDialog";
import { ageLabel } from "./chat-ui";
import { useEvents } from "./events";
import { FolderBrowser } from "./FolderBrowser";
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

/** The chats of one entry, shortly: the latest few and a way to start one. A conversation itself opens in a full-height dialog. */
export function Chats({ entry, directory }: { entry: string; directory: string | null }) {
  const [chats, setChats] = useState<Chat[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Chat | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setChats((await api<{ chats: Chat[] }>(`/api/workspace/${entry}/chats`)).chats);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoaded(true);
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

  function show(id: string | null) {
    setError(null);
    setOpenId(id);
    setOpen(true);
  }

  async function create() {
    setError(null);
    try {
      const r = await send<{ chat: ChatView }>("POST", `/api/workspace/${entry}/chats`, {});
      await load();
      show(r.chat.id);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function remove(id: string) {
    await send("DELETE", `/api/workspace/${entry}/chats/${id}`);
    if (openId === id) setOpenId(null);
    await load();
  }

  const recent = chats.slice(0, 4);
  return (
    <section className="space-y-2" aria-label="Chats">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Chats</h3>
        <div className="flex gap-2">
          {chats.length > 0 ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => show(openId ?? chats[0]?.id ?? null)}>
              Open chats
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={() => void create()}>
            New chat
          </button>
        </div>
      </div>
      {loaded && chats.length === 0 ? <p className="text-sm opacity-60">No chats yet. A chat is a conversation with Claude that works in this entry&apos;s folder and remembers what was said.</p> : null}
      <ul className="space-y-1">
        {recent.map((c) => (
          <li key={c.id}>
            <button type="button" className="flex w-full items-center gap-2 rounded-box px-3 py-2 text-left hover:bg-base-200" onClick={() => show(c.id)}>
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{c.title}</span>
              {c.status === "running" ? <span className="badge badge-info badge-sm">Working</span> : <span className="text-xs opacity-60">{ageLabel(c.updated_at)}</span>}
            </button>
          </li>
        ))}
      </ul>
      {chats.length > recent.length ? <p className="px-3 text-xs opacity-60">and {chats.length - recent.length} more in Open chats</p> : null}
      {error && !open ? (
        <div role="alert" className="alert alert-error text-sm">
          {error}
        </div>
      ) : null}
      {open ? <ChatDialog entry={entry} directory={directory} chats={chats} openId={openId} tick={tick} error={error} onOpen={(id) => setOpenId(id)} onNew={() => void create()} onAskDelete={setDeleting} onError={setError} onClose={() => setOpen(false)} /> : null}
      {deleting ? (
        <ActionDialog
          title="Delete this chat?"
          confirmLabel="Delete chat"
          run={() => remove(deleting.id)}
          onDone={() => setDeleting(null)}
          onClose={() => setDeleting(null)}
        >
          <p className="text-sm">
            &quot;{deleting.title}&quot; and everything said in it will be removed. This cannot be undone.
          </p>
        </ActionDialog>
      ) : null}
    </section>
  );
}
