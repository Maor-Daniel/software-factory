import type { ApprovalView, ChatEvent, ChatMeta, ChatSkill, ChatWorking, FactoryChatMessage, Project } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, getStream, postStream, send } from "./api";
import { ApprovalCard } from "./ApprovalCard";
import { type ChatView, EMPTY_VIEW, TOOL_CHOICES, type ToolChoice, applyEvent, costText, endTurn, fromStored, matchSkills, nearBottom, resumeTurn, slashQuery, startTurn, toolChoicesFor, toolLabel, waitingCount, withPending } from "./factory-chat-ui";
import { FilePicker } from "./FilePicker";
import { baseName, fileHref, takeHandedOffFiles } from "./files-ui";
import { Markdown, MarkdownEditor } from "./MarkdownView";
import { errorMessage } from "./skills-ui";
import { WorkingBanner } from "./WorkingBanner";

/** A conversation as the list gives it: with what it is doing now, when it is generating. */
type Listed = ChatMeta & { working?: ChatWorking | null };

interface ProjectsResponse {
  projects: Project[];
  checkouts: Record<string, string>;
}

const EVENTS = new Set(["session", "status", "text", "tool", "limit", "approval", "approval_resolved", "done", "error"]);

/** The most project files one message can carry. The server holds the same limit. */
const MAX_FILES = 10;

interface ChatProps {
  /** The workspace (project) this chat belongs to. Without one this is the factory-wide chat, which picks its own project. */
  workspace?: string;
  /** The conversation the address names, inside a workspace. */
  conversationId?: string | null;
  /** Called when the open conversation changes, so a workspace can keep the address in step. */
  onNavigate?(id: string | null): void;
}

export function Chat({ workspace, conversationId = null, onNavigate }: ChatProps = {}) {
  const [conversations, setConversations] = useState<Listed[]>([]);
  const [view, setView] = useState<ChatView>(EMPTY_VIEW);
  const [draft, setDraft] = useState("");
  const [projects, setProjects] = useState<string[]>([]);
  const [chosenProject, setProject] = useState("");
  const [checkoutsKnown, setCheckoutsKnown] = useState(false);
  const project = workspace ?? chosenProject;
  const [tools, setTools] = useState<ToolChoice>("read-only");
  const [meta, setMeta] = useState<ChatMeta | null>(null);
  const [skills, setSkills] = useState<ChatSkill[]>([]);
  // The skill for the next message only: turns resume one session, so it belongs to a message, not to the conversation.
  const [skill, setSkill] = useState<ChatSkill | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Project files for the next message only, like the skill: picked here, or handed over from the Files page.
  const [files, setFiles] = useState<string[]>(() => (workspace === undefined ? [] : takeHandedOffFiles(workspace)));
  const [filesOpen, setFilesOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<Listed | null>(null);
  // The view of the turn this page is reading. Closing it never stops the work: the server owns that, and only Stop ends it.
  const abort = useRef<AbortController | null>(null);
  const stopped = useRef(false);
  const [stopping, setStopping] = useState(false);
  // When the turn on screen began, for the banner. The server's time when it is known, else the moment this page started it.
  const [since, setSince] = useState(() => Date.now());
  const [activity, setActivity] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Words arrive far faster than a screen can use them. They are gathered here and shown once per frame.
  const pending = useRef<ChatEvent[]>([]);
  const frame = useRef<number | null>(null);

  const loadList = useCallback(async () => {
    try {
      setConversations((await api<{ conversations: Listed[] }>("/api/chat/conversations")).conversations);
    } catch (err) {
      setProblem(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadList();
    api<ProjectsResponse>("/api/projects")
      .then((r) => {
        setProjects(r.projects.map((p) => p.name).filter((name) => r.checkouts[name] !== undefined));
        setCheckoutsKnown(true);
      })
      .catch(() => setProjects([]));
    return () => {
      abort.current?.abort();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [loadList]);

  // Sessions that go on while this page is elsewhere: keep the markers in the list fresh until none is left.
  const anyWorking = conversations.some((c) => c.working);
  useEffect(() => {
    if (!anyWorking) return;
    const t = setInterval(() => void loadList(), 3000);
    return () => clearInterval(t);
  }, [anyWorking, loadList]);

  const skillProject = meta ? meta.project : project || null;
  useEffect(() => {
    let current = true;
    api<{ skills: ChatSkill[] }>(`/api/chat/skills${skillProject ? `?project=${encodeURIComponent(skillProject)}` : ""}`).then(
      (r) => {
        if (!current) return;
        setSkills(r.skills);
        setSkill((s) => (s && r.skills.some((k) => k.name === s.name) ? s : null));
      },
      () => current && setSkills([]),
    );
    return () => {
      current = false;
    };
  }, [skillProject]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [view]);

  const flush = useCallback(() => {
    frame.current = null;
    const events = pending.current.splice(0);
    if (events.length > 0) setView((v) => events.reduce(applyEvent, v));
  }, []);
  const queue = (event: ChatEvent) => {
    pending.current.push(event);
    if (event.type !== "text") {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      flush();
    } else if (frame.current === null) frame.current = requestAnimationFrame(flush);
  };

  // The address changes as a conversation is opened, which asks for the same conversation again before the first read is back: one open at a time.
  const opening = useRef<string | null>(null);
  async function open(id: string) {
    if (opening.current === id) return;
    opening.current = id;
    try {
      await openConversation(id);
    } finally {
      if (opening.current === id) opening.current = null;
    }
  }

  async function openConversation(id: string) {
    abort.current?.abort();
    setProblem(null);
    if (workspace !== undefined && conversationId !== id) onNavigate?.(id);
    try {
      const got = await api<{ conversation: ChatMeta; working: ChatWorking | null; messages: FactoryChatMessage[]; approvals?: ApprovalView[] }>(`/api/chat/conversations/${encodeURIComponent(id)}`);
      stick.current = true;
      setMeta(got.conversation);
      setView(fromStored(id, got.messages));
      // It was started before this page was opened (another page, a reload, another tab): watch it from its first event.
      if (got.working) {
        setSince(Date.parse(got.working.since));
        setActivity(got.working.activity);
        // The server knows what is waiting for an answer, whatever this page saw of the stream: a reload does not lose the card.
        setView((v) => withPending(resumeTurn(v), got.approvals ?? []));
        void follow(id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "chat-not-found") {
        // The address names a conversation that is gone: fall back to a new chat instead of a dead page.
        setMeta(null);
        setView(EMPTY_VIEW);
        onNavigate?.(null);
        setProblem("That conversation is gone. Send a message to start a new one.");
      } else setProblem(errorMessage(err));
    }
  }

  /** Reads the turn that is running for a conversation into the page, from its first event. Ending the read leaves the turn alone. */
  async function follow(id: string) {
    const controller = new AbortController();
    abort.current = controller;
    stopped.current = false;
    let finished = false;
    try {
      const opened = await getStream(
        `/api/chat/conversations/${encodeURIComponent(id)}/events`,
        (m) => {
          if (!EVENTS.has(m.event)) return;
          const event = JSON.parse(m.data) as ChatEvent;
          if (event.type === "done" || event.type === "error") finished = true;
          if (event.type === "tool") setActivity(event.status === "running" ? event.name : null);
          if (event.type === "approval" || event.type === "approval_resolved") void loadList();
          queue(event);
        },
        controller.signal,
      );
      flush();
      if (opened === false) {
        // It finished between the page loading and this read: what it said is on disk now.
        const got = await api<{ conversation: ChatMeta; messages: FactoryChatMessage[] }>(`/api/chat/conversations/${encodeURIComponent(id)}`);
        setMeta(got.conversation);
        setView(fromStored(id, got.messages));
      } else if (!finished) setView((v) => endTurn(v, stopped.current ? null : "The connection ended before the answer was complete"));
    } catch (err) {
      flush();
      if (controller.signal.aborted) setView((v) => endTurn(v, null));
      else setView((v) => endTurn(v, errorMessage(err)));
    } finally {
      if (abort.current === controller) abort.current = null;
      setStopping(false);
      void loadList();
    }
  }

  /** The only way to end a turn by hand: it ends the process on the server too. */
  async function stop() {
    if (view.conversation === null) return;
    stopped.current = true;
    setStopping(true);
    try {
      await send("POST", `/api/chat/conversations/${encodeURIComponent(view.conversation)}/stop`);
    } catch (err) {
      setStopping(false);
      setProblem(errorMessage(err));
    }
  }

  // A workspace address names the conversation. Follow it unless it is the one already on screen (a new chat that just got its id).
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (workspace === undefined) return;
    if (conversationId === null) {
      if (view.conversation !== null && !view.busy) {
        setMeta(null);
        setView(EMPTY_VIEW);
      }
    } else if (conversationId !== view.conversation) void openRef.current(conversationId);
    // biome-ignore lint/correctness/useExhaustiveDependencies: only the address drives this
  }, [workspace, conversationId]);

  function fresh() {
    onNavigate?.(null);
    abort.current?.abort();
    setMeta(null);
    setView(EMPTY_VIEW);
    setProblem(null);
  }

  async function submit() {
    const prompt = draft.trim();
    if (prompt === "" || view.busy || (workspace !== undefined && checkoutsKnown && !projects.includes(workspace) && view.conversation === null)) return;
    const chosen = skill;
    const attached = files;
    setDraft("");
    setSkill(null);
    setFiles([]);
    setFilesOpen(false);
    setPickerOpen(false);
    setProblem(null);
    stick.current = true;
    const controller = new AbortController();
    abort.current = controller;
    stopped.current = false;
    setSince(Date.now());
    setActivity(null);
    setView((v) => startTurn(v, prompt, chosen?.name ?? null, attached));
    let finished = false;
    let started: string | null = null;
    try {
      await postStream(
        "/api/chat",
        { prompt, ...(chosen ? { skill: chosen.name } : {}), ...(attached.length > 0 ? { files: attached } : {}), ...(view.conversation ? { conversation: view.conversation } : { tools, ...(project ? { project } : {}) }) },
        (m) => {
          if (!EVENTS.has(m.event)) return;
          const event = JSON.parse(m.data) as ChatEvent;
          if (event.type === "done" || event.type === "error") finished = true;
          if (event.type === "session") {
            started = event.conversation;
            // The conversation exists now: it joins the list while it works, so the sidebar can say when it needs the person.
            void loadList();
          }
          if (event.type === "tool") setActivity(event.status === "running" ? event.name : null);
          if (event.type === "approval" || event.type === "approval_resolved") void loadList();
          queue(event);
        },
        controller.signal,
      );
      if (!finished && !stopped.current) queue({ type: "error", code: "chat-failed", message: "The connection ended before the answer was complete" });
      else if (!finished) {
        flush();
        setView((v) => endTurn(v, null));
      }
    } catch (err) {
      if (controller.signal.aborted) {
        flush();
        setView((v) => endTurn(v, null));
      } else {
        // Refused before anything was written (not signed in, busy, a bad message): the question goes back in the box.
        flush();
        setView((v) => {
          const kept = v.messages.slice(0, -2);
          return { ...v, busy: false, status: null, messages: kept };
        });
        setDraft(prompt);
        setSkill(chosen);
        setFiles(attached);
        if (err instanceof ApiError && err.code === "chat-not-found" && view.conversation) {
          // ponytail: stale conversation id (deleted or other home); drop it so the kept draft starts a new chat.
          setMeta(null);
          setView((v) => ({ ...v, conversation: null }));
          onNavigate?.(null);
          setProblem("That conversation is gone. Your message is kept, send it to start a new one.");
        } else setProblem(errorMessage(err));
      }
    } finally {
      if (abort.current === controller) abort.current = null;
      setStopping(false);
      void loadList();
      if (started !== null && onNavigate) onNavigate(started);
      if (started !== null && meta?.id !== started) {
        api<{ conversation: ChatMeta }>(`/api/chat/conversations/${encodeURIComponent(started)}`).then((r) => setMeta(r.conversation), () => undefined);
      }
    }
  }

  async function remove(c: Listed) {
    try {
      await send("DELETE", `/api/chat/conversations/${encodeURIComponent(c.id)}`);
      if (view.conversation === c.id) fresh();
      setDeleting(null);
      await loadList();
    } catch (err) {
      setProblem(errorMessage(err));
      setDeleting(null);
    }
  }

  const typed = slashQuery(draft);
  const matches = matchSkills(skills, typed ?? "");
  function choose(s: ChatSkill) {
    setSkill(s);
    setPickerOpen(false);
    // The slash the person typed to open the list was only a way of asking for it.
    if (typed !== null) setDraft("");
  }

  const shownList = workspace === undefined ? conversations : conversations.filter((c) => c.project === workspace);
  const noCheckout = workspace !== undefined && checkoutsKnown && !projects.includes(workspace);
  const locked = view.conversation !== null;
  const shownProject = meta ? meta.project : project || null;
  const shownTools = meta ? meta.tools : tools;
  const waiting = waitingCount(view);
  const toolChoices = toolChoicesFor(workspace !== undefined);

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Chat</h1>
          <p className="text-sm opacity-70">
            {workspace === undefined
              ? "Ask Claude anything, with your own CLAUDE.md, skills and agents. It runs on your Claude subscription through Claude Code."
              : `Research and think out loud in the ${workspace} folder. Claude can read the project, and runs on your Claude subscription through Claude Code.`}
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => setEditing(true)}>
          Chat instructions
        </button>
      </header>

      {problem ? (
        <div role="alert" className="alert alert-error">
          {problem}
        </div>
      ) : null}

      {noCheckout ? (
        <div role="status" className="alert alert-warning alert-soft text-sm">
          {workspace} has no local checkout on this machine, so there is no folder for Claude to work in. Map it on the Projects page first. Earlier conversations are still readable.
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-2">
          <button type="button" className="btn btn-sm btn-primary w-full" onClick={fresh}>
            New chat
          </button>
          <ul className="menu menu-sm block max-h-[60vh] w-full overflow-y-auto rounded-box bg-base-100 p-1">
            {shownList.length === 0 ? <li className="px-3 py-2 text-xs opacity-60">No conversations yet</li> : null}
            {shownList.map((c) => (
              <li key={c.id}>
                <div className="flex w-full min-w-0 items-center justify-between gap-1">
                  <button type="button" className={`min-w-0 flex-1 truncate text-left ${view.conversation === c.id ? "menu-active" : ""}`} aria-current={view.conversation === c.id ? "true" : undefined} onClick={() => void open(c.id)} title={c.title}>
                    {c.working && c.working.approvals > 0 ? (
                      <span className="badge badge-warning badge-xs mr-2 shrink-0 align-middle text-[0.65rem]" role="img" aria-label="Needs you" title="Claude is waiting for your answer">
                        Needs you
                      </span>
                    ) : c.working ? (
                      <span className="loading loading-spinner loading-xs mr-1 align-middle text-primary" role="img" aria-label="Working" title="Working" />
                    ) : null}
                    {c.title}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" aria-label={`Delete ${c.title}`} disabled={Boolean(c.working)} title={c.working ? "Stop it first" : undefined} onClick={() => setDeleting(c)}>
                    ✕
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </aside>

        <section className="flex min-h-[28rem] flex-col rounded-box border border-base-300 bg-base-100">
          <div
            ref={scroller}
            className="max-h-[60vh] flex-1 space-y-4 overflow-y-auto p-4"
            aria-live="polite"
            onScroll={(e) => {
              stick.current = nearBottom(e.currentTarget);
            }}
          >
            {view.messages.length === 0 ? (
              <div className="py-10 text-center text-sm opacity-60">
                <p className="font-medium">Start a conversation</p>
                <p>Your global instructions, skills and agents are loaded the way they are in Claude Code.</p>
              </div>
            ) : null}
            {view.messages.map((m) => (
              <Message key={m.key} message={m} status={m.streaming ? view.status : null} project={shownProject} conversation={view.conversation} />
            ))}
          </div>

          <div className="space-y-2 border-t border-base-300 p-3">
            {view.busy && waiting > 0 ? (
              <div role="status" className="rounded-box border border-warning/60 bg-warning/10 px-3 py-2 text-sm">
                Claude is waiting for your answer on {waiting === 1 ? "a change" : `${waiting} changes`} above. Nothing is saved until you allow it, and you can leave this page: it will wait.
              </div>
            ) : view.busy ? (
              <WorkingBanner since={since} activity={activity} stopping={stopping} />
            ) : null}
            {view.limit ? (
              <div role="status" className="alert alert-warning py-2 text-sm">
                {view.limit}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {locked ? (
                <>
                  <span className="badge badge-soft">{shownProject ? `Project: ${shownProject}` : "No project"}</span>
                  <span className="badge badge-soft">{TOOL_CHOICES.find((t) => t.id === shownTools)?.label}</span>
                </>
              ) : workspace !== undefined ? (
                <>
                  <span className="badge badge-soft">Project: {workspace}</span>
                  <select className="select select-xs w-56" aria-label="What Claude may use" value={tools} onChange={(e) => setTools(e.target.value as ToolChoice)}>
                    {toolChoices.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <>
                  <select className="select select-xs w-44" aria-label="Project to run in" value={chosenProject} onChange={(e) => setProject(e.target.value)}>
                    <option value="">No project</option>
                    {projects.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                  <select className="select select-xs w-56" aria-label="What Claude may use" value={tools} onChange={(e) => setTools(e.target.value as ToolChoice)}>
                    {toolChoices.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </>
              )}
              <button
                type="button"
                className={`btn btn-xs ${pickerOpen ? "btn-active" : ""}`}
                aria-haspopup="listbox"
                aria-expanded={pickerOpen}
                disabled={view.busy}
                onClick={() => {
                  setHighlight(0);
                  setPickerOpen((o) => !o);
                }}
              >
                {skill ? `Skill: ${skill.name}` : "Skill"}
              </button>
              {workspace !== undefined && shownProject !== null ? (
                <button type="button" className={`btn btn-xs ${filesOpen ? "btn-active" : ""}`} aria-haspopup="dialog" aria-expanded={filesOpen} disabled={view.busy} onClick={() => setFilesOpen((o) => !o)}>
                  {files.length > 0 ? `Files (${files.length})` : "Files"}
                </button>
              ) : null}
              {costText(view.cost_usd) ? <span className="ml-auto opacity-60">This answer: {costText(view.cost_usd)} of subscription use</span> : null}
            </div>
            {skill ? (
              <div className="flex items-center gap-2 text-xs">
                <span className="badge badge-primary badge-soft gap-1" title={skill.description}>
                  Skill: {skill.name}
                  <button type="button" className="ml-1 cursor-pointer" aria-label={`Remove the ${skill.name} skill`} onClick={() => setSkill(null)}>
                    ✕
                  </button>
                </span>
                <span className="truncate opacity-60">Runs on the next message only</span>
              </div>
            ) : null}
            {files.length > 0 ? (
              <ul className="flex flex-wrap items-center gap-1 text-xs" aria-label="Attached files">
                {files.map((f) => (
                  <li key={f} className="badge badge-soft gap-1" title={f}>
                    {baseName(f)}
                    <button type="button" className="ml-1 cursor-pointer" aria-label={`Remove ${f}`} onClick={() => setFiles((all) => all.filter((x) => x !== f))}>
                      ✕
                    </button>
                  </li>
                ))}
                <li className="opacity-60">Sent with the next message only</li>
              </ul>
            ) : null}
            {filesOpen && workspace !== undefined ? <FilePicker project={workspace} chosen={files} limit={MAX_FILES} onPick={(p) => setFiles((all) => (all.includes(p) || all.length >= MAX_FILES ? all : [...all, p]))} onClose={() => setFilesOpen(false)} /> : null}
            {pickerOpen ? (
              <ul className="menu menu-sm max-h-60 w-full overflow-y-auto rounded-box border border-base-300 bg-base-100 p-1" role="listbox" aria-label="Skills">
                {matches.length === 0 ? (
                  <li className="px-3 py-2 text-xs opacity-60">{skills.length === 0 ? "No installed skills here. Add one on the Skills page" : "No skill matches"}</li>
                ) : null}
                {matches.map((s, i) => (
                  <li key={s.name} role="option" aria-selected={i === highlight}>
                    <button type="button" className={`flex w-full min-w-0 items-baseline gap-2 text-left ${i === highlight ? "menu-active" : ""}`} onMouseEnter={() => setHighlight(i)} onClick={() => choose(s)}>
                      <span className="font-medium">/{s.name}</span>
                      <span className="min-w-0 flex-1 truncate text-xs opacity-60">{s.description}</span>
                      <span className="badge badge-ghost badge-xs">{s.scope === "project" ? "project" : "global"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <form
              className="flex items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <textarea
                className="textarea textarea-bordered min-h-12 flex-1"
                rows={2}
                placeholder="Ask something. Enter sends, Shift+Enter adds a line."
                aria-label="Message"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setHighlight(0);
                  setPickerOpen(slashQuery(e.target.value) !== null);
                }}
                onKeyDown={(e) => {
                  if (pickerOpen && !e.nativeEvent.isComposing) {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const n = matches.length;
                      if (n > 0) setHighlight((h) => (h + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
                      return;
                    }
                    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                      const picked = matches[highlight];
                      if (picked) {
                        e.preventDefault();
                        choose(picked);
                        return;
                      }
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setPickerOpen(false);
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              {view.busy ? (
                <button type="button" className="btn btn-outline" disabled={stopping} onClick={() => void stop()}>
                  Stop
                </button>
              ) : (
                <button type="submit" className="btn btn-primary" disabled={draft.trim() === "" || (noCheckout && view.conversation === null)}>
                  Send
                </button>
              )}
            </form>
          </div>
        </section>
      </div>

      {editing ? <InstructionsDialog onClose={() => setEditing(false)} /> : null}
      {deleting ? (
        <ConfirmDelete title={deleting.title} onCancel={() => setDeleting(null)} onConfirm={() => void remove(deleting)} />
      ) : null}
    </div>
  );
}

function Message({ message, status, project, conversation }: { message: ChatView["messages"][number]; status: string | null; project: string | null; conversation: string | null }) {
  const [copied, setCopied] = useState(false);
  if (message.role === "user") {
    return (
      <div className="chat chat-end">
        <div className="chat-bubble whitespace-pre-wrap break-words text-sm">
          {message.skill ? <span className="badge badge-sm badge-neutral mr-2 align-middle">/{message.skill}</span> : null}
          {message.text}
          {message.files.length > 0 ? (
            <ul className="mt-2 flex flex-wrap gap-1" aria-label="Attached files">
              {message.files.map((f) => (
                <li key={f}>
                  {project ? (
                    <a className="badge badge-sm badge-neutral badge-outline" href={fileHref(project, f)} title={f}>
                      {baseName(f)}
                    </a>
                  ) : (
                    <span className="badge badge-sm badge-neutral badge-outline">{baseName(f)}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div className="group space-y-2">
      {message.tools.length > 0 ? (
        <ul className="flex flex-wrap gap-1" aria-label="What Claude used">
          {message.tools.map((t) => (
            <li key={t.id} className={`badge badge-sm ${t.status === "failed" ? "badge-error badge-soft" : "badge-soft"}`}>
              {t.status === "running" ? <span className="loading loading-spinner loading-xs mr-1" aria-hidden="true" /> : null}
              {toolLabel(t.name)}
              {t.status === "failed" ? " (failed)" : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {message.approvals.length > 0 && conversation !== null ? (
        <div className="space-y-2" aria-label="Changes Claude asked to make">
          {message.approvals.map((a) => (
            <ApprovalCard key={a.id} approval={a} project={project} conversation={conversation} />
          ))}
        </div>
      ) : null}
      {message.text !== "" ? <Markdown source={message.text} /> : null}
      {message.streaming && message.text === "" && message.approvals.every((a) => a.outcome !== null) ? (
        <p className="flex items-center gap-2 text-sm opacity-60">
          <span className="loading loading-dots loading-sm" aria-hidden="true" />
          {status === "requesting" || status === null ? "Thinking" : status}
        </p>
      ) : null}
      {message.error ? (
        <div role="alert" className="alert alert-error py-2 text-sm">
          {message.error}
        </div>
      ) : null}
      {message.text !== "" && !message.streaming ? (
        <button
          type="button"
          className="btn btn-ghost btn-xs -ml-2"
          onClick={() => {
            void navigator.clipboard?.writeText(message.text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      ) : null}
    </div>
  );
}

function ConfirmDelete({ title, onCancel, onConfirm }: { title: string; onCancel: () => void; onConfirm: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="modal" aria-labelledby="chat-delete-title" onClose={onCancel}>
      <div className="modal-box max-w-md space-y-3">
        <h2 id="chat-delete-title" className="text-lg font-bold">
          Delete this conversation?
        </h2>
        <p className="break-words text-sm">"{title}" is removed from this machine. Claude Code keeps its own copy of the session in its folder.</p>
        <div className="modal-action">
          <button type="button" className="btn btn-sm" onClick={onCancel}>
            Keep it
          </button>
          <button type="button" className="btn btn-sm btn-error" onClick={onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </dialog>
  );
}

function InstructionsDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
    api<{ content: string }>("/api/chat/instructions").then(
      (r) => {
        setText(r.content);
        setSaved(r.content);
      },
      (err) => setError(errorMessage(err)),
    );
  }, []);

  async function save() {
    if (text === null) return;
    setSaving(true);
    setError(null);
    try {
      const r = await send<{ content: string }>("PUT", "/api/chat/instructions", { content: text });
      setSaved(r.content);
      setText(r.content);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="chat-instructions-title" onClose={onClose}>
      <div className="modal-box flex max-h-[90vh] w-11/12 max-w-2xl flex-col gap-3 overflow-y-auto">
        <h2 id="chat-instructions-title" className="text-xl font-bold">
          Chat instructions
        </h2>
        <p className="text-sm opacity-70">
          Added to every chat, on top of your global CLAUDE.md. Write how you want answers: tone, format, what to assume. This file is exported with the factory, so it must not hold secrets.
        </p>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        {text === null ? <span className="loading loading-spinner" aria-label="Loading" /> : <MarkdownEditor label="Chat instructions" value={text} onChange={setText} startEditing />}
        <div className="modal-action mt-0">
          <button type="button" className="btn btn-sm" onClick={() => ref.current?.close()}>
            Close
          </button>
          <button type="button" className="btn btn-sm btn-primary" disabled={text === null || text === saved || saving} onClick={() => void save()}>
            {saving ? "Saving..." : "Save"}
          </button>
        </div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}
