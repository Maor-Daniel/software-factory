import type { Board, GateContinuation, ItemView, ScreenDialog, StageId } from "@factory/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, send } from "./api";
import { CodeText } from "./CodeText";
import { workspaceHref } from "./route";
import { EnableRealWorkersDialog } from "./EnableRealWorkersDialog";
import { GatePanel } from "./GatePanel";
import { Markdown } from "./MarkdownView";
import { PlanView } from "./PlanView";
import { SCREEN_POLL_MS, STAGE_ORDER, STAGE_TITLE, STATUS, canContinue, canRestartPlan, continueHint, deleteWarning, GATE_BY_HAND, continueText, isConsentError, lostHint, onItemEvents, reflowScreenText, safeBoardUrl, safePrUrl, stageBadge, waitsForDecision } from "./pipeline-ui";
import { errorMessage } from "./skills-ui";

type Tab = "pipeline" | "plan" | "gate" | "activity";

const QUICK_REPLIES = ["Yes", "No", "Continue"];

function askedAgo(at: number): string {
  const minutes = Math.max(0, Math.round((Date.now() / 1000 - at) / 60));
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

interface Props {
  id: string;
  onClose(): void;
  onChanged(): void;
}

export function ItemDialog({ id, onClose, onChanged }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<ItemView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("pipeline");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The action that was refused because real workers are off, kept so it can go ahead once they are on.
  const [refused, setRefused] = useState<{ label: string; work: () => Promise<unknown> } | null>(null);
  const [enabling, setEnabling] = useState(false);
  const [rejecting, setRejecting] = useState<StageId | null>(null);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [answer, setAnswer] = useState("");
  const [changes, setChanges] = useState("");
  const [peek, setPeek] = useState<string | null>(null);
  const [peeking, setPeeking] = useState(false);
  // What the worker wrote, when it is waiting for a decision. Undefined until it has been asked for.
  const [report, setReport] = useState<string | null | undefined>(undefined);
  const [reporting, setReporting] = useState(false);
  // The question a worker is stopped at in its terminal, when it is stopped at one, and the option that was just chosen on it.
  const [screen, setScreen] = useState<ScreenDialog | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  // The Lavish page the worker has open for the person to review, when it has one.
  const [board, setBoard] = useState<Board | null>(null);
  // Whether the plan scout left an HTML page for review. It stays after the scout is gone.
  const [planPage, setPlanPage] = useState(false);
  const [openingPlan, setOpeningPlan] = useState(false);
  const [planPageError, setPlanPageError] = useState<string | null>(null);
  // Throwing the plan scout away needs a second click.
  const [confirmingRestart, setConfirmingRestart] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Starting a worker again whose terminal is gone also needs a second click, because the old one is torn down.
  const [confirmingWorker, setConfirmingWorker] = useState(false);
  const confirmWorkerRef = useRef<HTMLDivElement>(null);
  // For a gate whose worker is gone: whether it can be gone on from the pull request the gate opened. Null until it has been read, or when it could not be.
  const [continuation, setContinuation] = useState<GateContinuation | null>(null);

  const base = `/api/items/${encodeURIComponent(id)}`;

  const reload = useCallback(async () => {
    try {
      setView(await api<ItemView>(base));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [base]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Looking for the plan page only reads. It is looked for again when the item's log grows, since the scout writes it while it works.
  const logLength = view?.events.length ?? 0;
  useEffect(() => {
    let live = true;
    api<{ exists: boolean }>(`${base}/plan/page`)
      .then((r) => live && setPlanPage(r.exists))
      .catch(() => live && setPlanPage(false));
    return () => {
      live = false;
    };
  }, [base, logLength]);

  // The blank window is opened inside the click, before anything is awaited, so a pop-up blocker allows it. It is sent to Lavish when the address is known.
  async function openPlanInLavish() {
    const win = window.open("", "_blank");
    if (win) win.opener = null;
    setOpeningPlan(true);
    setPlanPageError(null);
    try {
      const { url } = await send<{ url: string }>("POST", `${base}/plan/page/open`);
      const safe = safeBoardUrl(url);
      if (!safe) throw new Error("Lavish gave an address that is not a local session");
      if (win) win.location.href = safe;
      else window.open(safe, "_blank", "noopener,noreferrer");
    } catch (err) {
      win?.close();
      setPlanPageError(errorMessage(err));
    } finally {
      setOpeningPlan(false);
    }
  }

  useEffect(() => onItemEvents((changed) => changed === id && void reload()), [id, reload]);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  // Looking at the gate's own run and at GitHub only reads. It is looked at again when the item's log grows.
  const gateLostTask = view?.lost && !view.lost.restartable ? view.lost.task : null;
  useEffect(() => {
    if (!gateLostTask) {
      setContinuation(null);
      return;
    }
    let live = true;
    api<GateContinuation>(`${base}/gate/continue`)
      .then((c) => live && setContinuation(c))
      .catch(() => live && setContinuation(null));
    return () => {
      live = false;
    };
  }, [base, gateLostTask, logLength]);

  // The question comes up below the fold on a short window, with its buttons cut off, so it is brought into view.
  useEffect(() => {
    if (confirmingWorker) confirmWorkerRef.current?.scrollIntoView({ block: "nearest" });
  }, [confirmingWorker]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  async function act(label: string, work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    setRefused(null);
    try {
      await work();
      // Whatever was half done (a reject being typed out) is over once an action went through.
      setRejecting(null);
      setReason("");
      setNotice(label);
      onChanged();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
      if (isConsentError(err)) setRefused({ label, work });
    } finally {
      setBusy(false);
    }
  }

  async function deleteItem() {
    setBusy(true);
    setError(null);
    try {
      await send("DELETE", base);
    } catch (err) {
      // Already gone, for instance deleted from another tab: the same result.
      if (!(err instanceof ApiError && err.status === 404)) {
        setError(errorMessage(err));
        setBusy(false);
        return;
      }
    }
    onChanged();
    onClose();
  }

  async function showPeek() {
    setPeeking(true);
    setError(null);
    try {
      setPeek((await api<{ text: string }>(`${base}/peek?lines=60`)).text);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPeeking(false);
    }
  }

  const state = view?.state;
  const current = state?.current ?? null;
  const cur = current && state ? state.stages[current] : null;
  const pr = safePrUrl(state?.pr);
  // A worker whose terminal is gone cannot be messaged, looked at or interrupted, so nothing that talks to it is shown.
  const lost = view?.lost ?? null;
  const hasWorker = cur !== null && (cur.status === "running" || cur.status === "needs-human") && current !== "brief" && lost === null;
  const awaiting = current && cur?.status === "awaiting-approval" ? current : null;
  const gateOpen = state?.stages.gate.status === "needs-human" && state.stages.gate.gate_key !== null;
  const rejected = state?.stopped ? state.rejected : null;
  const decision = waitsForDecision(current, cur?.status, gateOpen);

  async function loadReport() {
    setReporting(true);
    try {
      setReport((await api<{ text: string | null }>(`${base}/report`)).text);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setReporting(false);
    }
  }

  const loadScreen = useCallback(async () => {
    try {
      setScreen((await api<{ dialog: ScreenDialog | null }>(`${base}/screen`)).dialog);
    } catch {
      // A worker that is gone or cannot be read has nothing to answer. Looking again is quiet, so an error here is not shown.
      setScreen(null);
    }
  }, [base]);

  const loadBoard = useCallback(async () => {
    try {
      setBoard((await api<{ board: Board | null }>(`${base}/board`)).board);
    } catch {
      // Same as the screen: a worker that is gone has no page to show, and looking again is quiet.
      setBoard(null);
    }
  }, [base]);

  // A worker can stop at a question in its own terminal, such as a folder to trust, or have a Lavish page open for review, and nothing else says
  // so. Looking is read-only.
  useEffect(() => {
    if (!hasWorker) {
      setScreen(null);
      setBoard(null);
      return;
    }
    const look = () => {
      void loadScreen();
      void loadBoard();
    };
    look();
    const timer = setInterval(() => {
      if (!document.hidden) look();
    }, SCREEN_POLL_MS);
    return () => clearInterval(timer);
  }, [hasWorker, loadScreen, loadBoard]);

  async function chooseOnScreen(option: string) {
    if (!screen) return;
    setChoosing(option);
    setError(null);
    try {
      await send("POST", `${base}/screen/answer`, { dialog: screen.id, option });
      setNotice("Answered");
      setScreen(null);
      onChanged();
      await reload();
      // The worker goes on, and may stop at the next question a moment later.
      setTimeout(() => void loadScreen(), 1500);
    } catch (err) {
      setError(errorMessage(err));
      await loadScreen();
    } finally {
      setChoosing(null);
    }
  }

  // A worker that has stopped for a decision has written down what it asks, so it is shown without having to be asked for.
  useEffect(() => {
    if (!decision) {
      setReport(undefined);
      return;
    }
    void loadReport();
  }, [decision, current]);

  return (
    <>
      <dialog ref={ref} className="modal" aria-labelledby="item-title" onClose={onClose}>
        <div className="modal-box flex h-[min(90vh,48rem)] w-11/12 max-w-3xl flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 id="item-title" className="truncate text-xl font-bold">
                {view?.item.title ?? "Item"}
              </h2>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                {view ? <span className="badge badge-ghost">{view.item.project}</span> : null}
                {view?.item.program ? (
                  <a className="badge badge-soft badge-info" href={workspaceHref(view.item.project, "programs", view.item.program.id)}>
                    Program chunk {view.item.program.chunk}
                  </a>
                ) : null}
                {cur && current ? <span className={`badge ${stageBadge(cur.status, lost?.stage === current).cls}`}>{STAGE_TITLE[current]}: {stageBadge(cur.status, lost?.stage === current).text}</span> : null}
                {state && current === null ? <span className="badge badge-soft badge-success">Merged</span> : null}
                {state && state.round > 1 ? <span className="badge badge-soft badge-info">Round {state.round}</span> : null}
                {state?.stopped ? <span className="badge badge-soft badge-error">Stopped</span> : null}
                {pr ? (
                  <a className="link link-primary" href={pr} target="_blank" rel="noopener noreferrer">
                    Pull request
                  </a>
                ) : null}
              </div>
            </div>
            <form method="dialog">
              <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
                &#10005;
              </button>
            </form>
          </div>

          {loadError ? (
            <div role="alert" className="alert alert-error">
              {loadError}
            </div>
          ) : null}
          {!view && !loadError ? <div className="py-10 text-center text-sm opacity-60">Loading...</div> : null}

          {view && state ? (
            <>
              <div role="tablist" className="tabs tabs-border">
                <TabButton id="pipeline" tab={tab} setTab={setTab}>
                  Pipeline
                </TabButton>
                <TabButton id="plan" tab={tab} setTab={setTab}>
                  Plan{view.plan ? "" : " (none yet)"}
                </TabButton>
                <TabButton id="gate" tab={tab} setTab={setTab}>
                  Gate
                  {gateOpen ? <span role="img" aria-label="Needs you" title="Needs you" className="status status-warning ml-2" /> : null}
                </TabButton>
                <TabButton id="activity" tab={tab} setTab={setTab}>
                  Activity <span className="badge badge-sm badge-ghost ml-2">{view.events.length}</span>
                </TabButton>
              </div>

              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
                {tab === "pipeline" ? (
                  <>
                    <ol className="space-y-1">
                      {STAGE_ORDER.map((stage) => {
                        const s = state.stages[stage];
                        return (
                          <li key={stage} className={`flex flex-wrap items-center gap-3 rounded-box px-3 py-2 ${stage === current ? "bg-base-200" : ""}`}>
                            <span className="w-20 text-sm font-medium">{STAGE_TITLE[stage]}</span>
                            <span className={`badge badge-sm ${stageBadge(s.status, lost?.stage === stage).cls}`}>{stageBadge(s.status, lost?.stage === stage).text}</span>
                            <span className="min-w-0 flex-1 text-xs opacity-70">{lost?.stage === stage ? "Its terminal is gone" : s.detail}</span>
                          </li>
                        );
                      })}
                    </ol>

                    {lost ? (
                      <div role="group" aria-labelledby="lost-title" className="rounded-box border border-error/40 bg-error/10 p-4">
                        <h3 id="lost-title" className="font-semibold">{lost.restartable ? "The worker is gone" : "The gate worker is gone"}</h3>
                        <p className="mt-1 text-sm opacity-80">{lostHint(lost, state.round)}</p>
                        {!lost.restartable && continuation === null ? <p className="mt-1 text-sm opacity-80">{GATE_BY_HAND}</p> : null}
                        {!lost.restartable && continueText(continuation) ? (
                          <div className="mt-3 space-y-2 rounded-box border border-base-300 bg-base-100 p-3 text-sm">
                            <p>{continueText(continuation)}</p>
                            {safePrUrl(continuation?.pr) ? (
                              <a className="link link-primary break-all text-xs" href={safePrUrl(continuation?.pr) ?? undefined} target="_blank" rel="noopener noreferrer">
                                {continuation?.pr}
                              </a>
                            ) : null}
                            {continuation?.available ? (
                              <div>
                                <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void act("Continued from the pull request", () => send("POST", `${base}/gate/continue`))}>
                                  {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                                  Continue from the pull request
                                </button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {!lost.restartable && lost.worktree ? (
                          <p className="mt-2 break-all text-xs opacity-70">
                            Its checkout: <code>{lost.worktree}</code>
                          </p>
                        ) : null}
                        {lost.restartable && !confirmingWorker ? (
                          <button type="button" className="btn btn-sm btn-primary mt-3" disabled={busy} onClick={() => setConfirmingWorker(true)}>
                            Restart the worker
                          </button>
                        ) : null}
                        {lost.restartable && confirmingWorker ? (
                          <div ref={confirmWorkerRef} className="mt-3 space-y-2 rounded-box border border-error/40 bg-base-100 p-3 text-sm">
                            <p>{lost.stage === "plan" ? "Stop the old scout and start a new one?" : "Save the old worker's changes, stop it and start a new worker?"} This can take a few minutes.</p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                className="btn btn-sm btn-error"
                                disabled={busy}
                                onClick={() =>
                                  void act("Worker restarted", async () => {
                                    await send("POST", `${base}/worker/restart`);
                                    setConfirmingWorker(false);
                                  })
                                }
                              >
                                {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                                Yes, restart
                              </button>
                              <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setConfirmingWorker(false)}>
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {current === "plan" && (cur?.status === "pending" || cur?.status === "failed") && !state.stopped ? (
                      <div className="rounded-box border border-base-300 p-4">
                        <p className="mb-3 text-sm">A scout reads the repository and writes a plan. Nothing is changed in your code.</p>
                        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void act("Plan started", () => send("POST", `${base}/start`))}>
                          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                          Start plan
                        </button>
                      </div>
                    ) : null}

                    {awaiting && !state.stopped ? (
                      <div className="rounded-box border border-warning/50 bg-warning/10 p-4">
                        <h3 className="font-semibold">{awaiting === "build" ? "Approve the plan to start building" : "Approve to merge the PR"}</h3>
                        <p className="mt-1 text-sm opacity-80">
                          {awaiting === "build" ? "Read the Plan tab first. Approving starts a worker that writes the code." : "The PR is ready and its checks are green. Approving merges it."}
                        </p>
                        {rejecting === awaiting ? (
                          <div className="mt-3 space-y-2">
                            <input className="input input-sm w-full" placeholder="Why? (optional)" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                            <div className="flex gap-2">
                              <button type="button" className="btn btn-sm btn-error" disabled={busy} onClick={() => void act("Rejected", () => send("POST", `${base}/reject`, { stage: awaiting, reason: reason || undefined }))}>
                                Confirm reject
                              </button>
                              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRejecting(null)}>
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="mt-3 flex gap-2">
                            <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void act(awaiting === "build" ? "Worker started" : "Merge started", () => send("POST", `${base}/approve`, { stage: awaiting }))}>
                              {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                              {awaiting === "build" ? "Approve and build" : "Approve and merge"}
                            </button>
                            <button type="button" className="btn btn-sm btn-ghost text-error" disabled={busy} onClick={() => setRejecting(awaiting)}>
                              Reject
                            </button>
                          </div>
                        )}
                      </div>
                    ) : null}

                    {canContinue(state.stages.merge.status, state.stopped) ? (
                      <section aria-labelledby="continue-title" className="space-y-3 rounded-box border border-base-300 p-4">
                        <h3 id="continue-title" className="font-semibold">Ask for changes</h3>
                        <p className="text-sm opacity-80">{continueHint(state.stages.merge.status)}</p>
                        <textarea className="textarea h-20 w-full text-sm" aria-label="What should change" value={changes} maxLength={4000} onChange={(e) => setChanges(e.target.value)} placeholder="For example: rename the button to Save, and add a test for the empty case" />
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy || changes.trim() === ""}
                          onClick={() => void act("Changes requested", async () => { await send("POST", `${base}/continue`, { text: changes }); setChanges(""); })}
                        >
                          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                          Ask for changes
                        </button>
                      </section>
                    ) : null}

                    {rejected ? (
                      <div className="rounded-box border border-error/40 bg-error/10 p-4">
                        <h3 className="font-semibold">Rejected at {STAGE_TITLE[rejected]}</h3>
                        <p className="mt-1 text-sm opacity-80">
                          Nothing moves until you reopen it. Reopening puts {STAGE_TITLE[rejected]} back to waiting for your approval.
                        </p>
                        <button
                          type="button"
                          className="btn btn-sm mt-3"
                          disabled={busy}
                          onClick={() => void act("Reopened", () => send("POST", `${base}/reopen`, { stage: rejected }))}
                        >
                          {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                          Reopen
                        </button>
                      </div>
                    ) : null}

                    {gateOpen ? (
                      <div className="rounded-box border border-warning/50 bg-warning/10 p-4">
                        <h3 className="font-semibold">The review gate needs a decision</h3>
                        <p className="mt-1 text-sm opacity-80">The findings and the choices are in the Gate tab, which sends the worker the exact command to run. An answer in your own words below can be misread, and then the worker asks again.</p>
                        <button type="button" className="btn btn-sm btn-primary mt-3" onClick={() => setTab("gate")}>
                          Review and decide
                        </button>
                      </div>
                    ) : null}

                    {hasWorker && board && safeBoardUrl(board.url) ? (
                      <section aria-labelledby="board-title" className="space-y-2 rounded-box border border-info/40 bg-info/10 p-4">
                        <h3 id="board-title" className="font-semibold">
                          A Lavish page is open for you to review
                        </h3>
                        <p className="text-sm opacity-80">
                          The worker made <b className="break-all">{board.page}</b> for you to read and annotate. The notes you send from that page go back to the worker.
                        </p>
                        <a className="btn btn-sm btn-primary" href={safeBoardUrl(board.url) ?? undefined} target="_blank" rel="noopener noreferrer">
                          Open the Lavish page
                        </a>
                      </section>
                    ) : null}

                    {hasWorker && screen ? (
                      <section aria-labelledby="screen-title" className="space-y-3 rounded-box border border-warning/50 bg-warning/10 p-4">
                        <h3 id="screen-title" className="font-semibold">
                          The worker is stopped at a question in its terminal
                        </h3>
                        <p className="text-sm opacity-80">It cannot go on until someone answers. This is what its screen says. Choosing an option moves its highlight there and presses Enter for you.</p>
                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-100 p-3 text-xs">{reflowScreenText(screen.text)}</pre>
                        <div role="group" aria-label="Options on the worker's screen" className="flex flex-wrap gap-2">
                          {screen.options.map((o) => (
                            <button key={o.label} type="button" className="btn btn-sm" disabled={choosing !== null} onClick={() => void chooseOnScreen(o.label)}>
                              {choosing === o.label ? <span className="loading loading-spinner loading-xs" /> : null}
                              {o.label}
                            </button>
                          ))}
                        </div>
                        <p className="text-xs opacity-70">This is the worker&apos;s own screen, shown as text. Nothing in it is run.</p>
                      </section>
                    ) : null}

                    {decision ? (
                      <div className="space-y-3 rounded-box border border-warning/50 bg-warning/10 p-4">
                        <h3 className="font-semibold">The worker is waiting for your decision</h3>
                        <p className="text-sm opacity-80">It has stopped and asked for something only you can decide. What it wrote is below, and your answer goes in the box under it.</p>
                        {reporting && report === undefined ? (
                          <div role="status" className="flex items-center gap-2 text-sm opacity-70">
                            <span className="loading loading-spinner loading-xs" />
                            Reading what it wrote
                          </div>
                        ) : null}
                        {report !== undefined ? (
                          <div className="space-y-2">
                            <div className="max-h-72 overflow-y-auto rounded-box bg-base-100 p-3 text-sm">
                              {report !== null && report.trim() !== "" ? <Markdown source={report} /> : <p className="opacity-70">It has not written a report. Show its terminal below to see what it says.</p>}
                            </div>
                            <div className="flex flex-wrap items-center gap-3 text-xs opacity-70">
                              <span>This is the worker&apos;s own report, shown as text. Nothing in it is run.</span>
                              <button type="button" className="btn btn-xs" disabled={reporting} onClick={() => void loadReport()}>
                                Refresh
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {view.ask && !gateOpen ? (
                      <div role="group" aria-labelledby="ask-title" className="rounded-box border border-warning/50 bg-warning/10 p-4">
                        <h3 id="ask-title" className="font-semibold">
                          {view.ask.kind === "blocked" ? "The worker is blocked and waiting for you" : "The worker is waiting for your answer"}
                        </h3>
                        <p className="mt-1 text-xs opacity-60">Worker said, {askedAgo(view.ask.at)}. Shown as plain text, so check it before you agree to anything.</p>
                        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-100 p-3 text-sm">{view.ask.text || "(no text)"}</pre>
                        <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Quick replies">
                          {QUICK_REPLIES.map((reply) => (
                            <button key={reply} type="button" className="btn btn-sm" disabled={busy} onClick={() => void act("Answer sent", () => send("POST", `${base}/steer`, { text: reply, answers_ask: true }))}>
                              {reply}
                            </button>
                          ))}
                        </div>
                        <label className="mt-3 block text-sm">
                          <span className="opacity-70">Or answer in your own words</span>
                          <textarea className="textarea mt-1 h-20 w-full text-sm" value={answer} maxLength={3900} onChange={(e) => setAnswer(e.target.value)} />
                        </label>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary mt-2"
                          disabled={busy || answer.trim() === ""}
                          onClick={() => void act("Answer sent", async () => { await send("POST", `${base}/steer`, { text: answer, answers_ask: true }); setAnswer(""); })}
                        >
                          Send answer
                        </button>
                      </div>
                    ) : null}

                    {hasWorker ? (
                      <div className={`space-y-3 rounded-box border p-4 ${decision ? "border-warning/50" : "border-base-300"}`}>
                        <h3 className="font-semibold">{gateOpen ? "Answer the gate" : decision ? "Your answer to the worker" : "Message the worker"}</h3>
                        <textarea className="textarea h-20 w-full text-sm" aria-label="Message to the worker" value={message} maxLength={4000} onChange={(e) => setMessage(e.target.value)} placeholder={gateOpen ? "For example: fix the first finding and ignore the second" : decision ? "Answer what it asks, for example: 1. Off by default. 2. Wait for the answers. 3. Keep the cap at 12." : "Steer the worker, or answer a question it asked"} />
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy || message.trim() === ""}
                            onClick={() => void act("Sent", async () => { await send("POST", `${base}/steer`, { text: message, answers_gate: gateOpen || undefined }); setMessage(""); })}
                          >
                            {gateOpen ? "Send answer to the gate" : decision ? "Send my answer" : "Send"}
                          </button>
                          <button type="button" className="btn btn-sm" disabled={peeking} onClick={() => void showPeek()}>
                            {peeking ? <span className="loading loading-spinner loading-xs" /> : null}
                            {peek === null ? "Show worker terminal" : "Refresh terminal"}
                          </button>
                          <button type="button" className="btn btn-sm btn-ghost text-error" disabled={busy} onClick={() => void act("Interrupted", () => send("POST", `${base}/control`, { action: "interrupt" }))}>
                            Interrupt
                          </button>
                          {canRestartPlan(current, cur?.status) ? (
                            <button type="button" className="btn btn-sm btn-ghost" disabled={busy || confirmingRestart} onClick={() => setConfirmingRestart(true)}>
                              Start the plan over
                            </button>
                          ) : null}
                        </div>
                        {confirmingRestart && canRestartPlan(current, cur?.status) ? (
                          <div className="space-y-2 rounded-box border border-error/40 bg-error/10 p-3 text-sm">
                            <p>Stop this scout and start a new one from your idea? What it wrote so far is set aside and not used. Nothing in your code changes.</p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                className="btn btn-sm btn-error"
                                disabled={busy}
                                onClick={() =>
                                  void act("Plan started over", async () => {
                                    await send("POST", `${base}/plan/restart`);
                                    setConfirmingRestart(false);
                                    setPeek(null);
                                  })
                                }
                              >
                                {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                                Yes, start over
                              </button>
                              <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setConfirmingRestart(false)}>
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : null}
                        {peek !== null ? (
                          <>
                            <p className="text-xs opacity-60">Output from the worker, shown as plain text.</p>
                            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-xs">{peek || "(nothing yet)"}</pre>
                          </>
                        ) : null}
                      </div>
                    ) : null}

                    {current === null ? <p className="text-sm opacity-70">Every stage is done.</p> : null}
                  </>
                ) : null}

                {tab === "plan" ? (
                  <div className="space-y-3">
                    {hasWorker && board && safeBoardUrl(board.url) ? (
                      <a className="btn btn-sm btn-primary" href={safeBoardUrl(board.url) ?? undefined} target="_blank" rel="noopener noreferrer">
                        Open the plan in Lavish
                      </a>
                    ) : planPage ? (
                      <button type="button" className="btn btn-sm btn-primary" disabled={openingPlan} onClick={() => void openPlanInLavish()}>
                        {openingPlan ? "Opening..." : "Open the plan in Lavish"}
                      </button>
                    ) : null}
                    {planPageError ? (
                      <p role="alert" className="text-sm text-error">
                        {planPageError}
                      </p>
                    ) : null}
                    {view.plan ? (
                      <PlanView source={view.plan} />
                    ) : (
                      <p className="py-6 text-center text-sm opacity-60">The scout has not written a plan yet.</p>
                    )}
                  </div>
                ) : null}

                {tab === "gate" ? <GatePanel base={base} refreshKey={view.events.length} onChanged={onChanged} /> : null}

                {tab === "activity" ? (
                  <ul className="divide-y divide-base-200 text-sm">
                    {view.events.map((e, i) => (
                      <li key={i} className="flex flex-wrap gap-x-3 gap-y-1 py-2">
                        <span className="w-40 shrink-0 text-xs opacity-60">{new Date(e.ts).toLocaleString()}</span>
                        <span className="min-w-0 flex-1">
                          {e.type === "stage.status" ? (
                            <>
                              <b>{STAGE_TITLE[e.stage]}</b> {STATUS[e.status].text.toLowerCase()}
                              {e.detail ? <span className="opacity-70">: {e.detail}</span> : null}
                            </>
                          ) : e.type === "approval" ? (
                            <>
                              <b>{STAGE_TITLE[e.stage]}</b> {e.decision}
                              {e.reason ? <span className="opacity-70">: {e.reason}</span> : null}
                            </>
                          ) : e.type === "round.started" ? (
                            <b>Round {e.round} started</b>
                          ) : (
                            <span className="opacity-80">{e.text}</span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>

              {error ? (
                <div role="alert" className="alert alert-error text-sm">
                  <div className="min-w-0 space-y-2">
                    <div className="break-words">
                      <CodeText text={error} />
                    </div>
                    {refused ? (
                      <button type="button" className="btn btn-sm" onClick={() => setEnabling(true)}>
                        Review and enable real workers
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {notice ? (
                <div role="status" className="alert alert-success alert-soft text-sm">
                  {notice}
                </div>
              ) : null}
            </>
          ) : null}

          {view ? (
            <div className="space-y-2">
              {confirmingDelete ? (
                <div className="space-y-2 rounded-box border border-error/40 bg-error/10 p-3 text-sm">
                  <p>{deleteWarning(view.state.current, view.state.stages.plan.status)}</p>
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-sm btn-error" disabled={busy} onClick={() => void deleteItem()}>
                      {busy ? <span className="loading loading-spinner loading-xs" /> : null}
                      Yes, delete
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setConfirmingDelete(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className="btn btn-sm btn-ghost text-error" disabled={busy} onClick={() => setConfirmingDelete(true)}>
                  Delete item
                </button>
              )}
            </div>
          ) : null}

          <div className="modal-action mt-0">
            <form method="dialog">
              <button type="submit" className="btn btn-sm">
                Close
              </button>
            </form>
          </div>
        </div>
        <form method="dialog" className="modal-backdrop">
          <button type="submit" aria-label="Close dialog">
            close
          </button>
        </form>
      </dialog>

      {enabling ? (
        <EnableRealWorkersDialog
          onClose={() => setEnabling(false)}
          onEnabled={() => {
            setEnabling(false);
            const again = refused;
            setRefused(null);
            // The person asked for this action before it was refused, and has now said yes to the warning, so it goes ahead.
            if (again) void act(again.label, again.work);
          }}
        />
      ) : null}
    </>
  );
}

function TabButton({ id, tab, setTab, children }: { id: Tab; tab: Tab; setTab(t: Tab): void; children: React.ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={tab === id} className={`tab px-2 sm:px-3 ${tab === id ? "tab-active" : ""}`} onClick={() => setTab(id)}>
      {children}
    </button>
  );
}
