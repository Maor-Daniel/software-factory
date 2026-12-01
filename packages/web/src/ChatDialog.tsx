import type { Chat } from "@factory/core";
import { useEffect, useRef } from "react";
import { ageLabel } from "./chat-ui";
import { ChatThread } from "./ChatThread";

interface Props {
  entry: string;
  directory: string | null;
  chats: Chat[];
  openId: string | null;
  tick: number;
  error: string | null;
  onOpen(id: string): void;
  onNew(): void;
  onAskDelete(chat: Chat): void;
  onError(message: string | null): void;
  onClose(): void;
}

/** The conversations of one entry at full height: the chats down the left, the open one on the right. On a narrow screen the chats are a menu above it. */
export function ChatDialog({ entry, directory, chats, openId, tick, error, onOpen, onNew, onAskDelete, onError, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  return (
    <dialog ref={ref} className="modal" aria-label="Chats" onClose={onClose}>
      <div className="modal-box flex h-[calc(100dvh-2rem)] max-h-none w-11/12 max-w-6xl flex-col gap-0 overflow-hidden p-0">
        <div className="flex items-center gap-2 border-b border-base-300 px-4 py-2">
          <h2 className="text-lg font-bold">Chats</h2>
          <select className="select select-sm min-w-0 flex-1 md:hidden" aria-label="Choose a chat" value={openId ?? ""} onChange={(e) => e.target.value && onOpen(e.target.value)}>
            {openId === null ? <option value="">Choose a chat...</option> : null}
            {chats.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <span className="hidden flex-1 md:block" />
          <button type="button" className="btn btn-sm btn-primary" onClick={onNew}>
            New chat
          </button>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>
        <div className="flex min-h-0 flex-1">
          <nav className="hidden w-64 shrink-0 overflow-y-auto border-r border-base-300 bg-base-200/50 md:block" aria-label="Chats">
            {chats.length === 0 ? <p className="p-4 text-sm opacity-60">No chats yet.</p> : null}
            <ul className="p-2">
              {chats.map((c) => (
                <li key={c.id} className={`group flex items-center rounded-box ${c.id === openId ? "bg-base-300" : "hover:bg-base-300/50"}`}>
                  <button type="button" className="min-w-0 flex-1 px-3 py-2 text-left" onClick={() => onOpen(c.id)} aria-current={c.id === openId ? "true" : undefined}>
                    <span className="block truncate text-sm font-medium">{c.title}</span>
                    <span className="flex items-center gap-2 text-xs opacity-60">
                      {c.status === "running" ? <span className="badge badge-info badge-xs">Working</span> : null}
                      {ageLabel(c.updated_at)}
                    </span>
                  </button>
                  <button type="button" className="btn btn-xs btn-ghost mr-1 opacity-0 focus-visible:opacity-100 group-hover:opacity-100" aria-label={`Delete ${c.title}`} onClick={() => onAskDelete(c)}>
                    &#10005;
                  </button>
                </li>
              ))}
            </ul>
          </nav>
          <section className="flex min-w-0 flex-1 flex-col" aria-label="Conversation">
            {openId ? (
              <ChatThread key={openId} entry={entry} id={openId} directory={directory} tick={tick} onError={onError} />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-base font-medium">{chats.length === 0 ? "Start your first chat" : "Pick a chat"}</p>
                <p className="max-w-sm text-sm opacity-60">A chat is a conversation with Claude that works in this entry&apos;s folder and remembers what was said.</p>
                <button type="button" className="btn btn-sm btn-primary" onClick={onNew}>
                  New chat
                </button>
              </div>
            )}
          </section>
        </div>
        {error ? (
          <div role="alert" className="alert alert-error m-3 text-sm">
            {error}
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
