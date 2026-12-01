import type { CritiqueRun } from "@factory/core";
import { send } from "./api";
import { ASKED_STATUS, FEATURE_RUN_STATUS, SEVERITY, canOpenBoard, itemsOfRun, reviewsStarted, severityCounts, topFinding } from "./features-ui";
import { itemHref } from "./route";

export type Act = (what: string, call: () => Promise<unknown>, ok?: string) => Promise<void>;

/** One critique run: what the person told the critiquer, the review of each feature, and the way into the Lavish board where findings are picked. */
export function RunResults({ project, run, working, busy, base, act }: { project: string; run: CritiqueRun; working: boolean; busy: string | null; base: string; act: Act }) {
  const items = itemsOfRun(run.sent);
  const cost = run.critiques.reduce((n, c) => n + c.cost, 0) + (run.intent?.cost ?? 0);
  const awaiting = run.intent?.status === "awaiting";
  const started = reviewsStarted(run);
  const openBoard = () =>
    void act(
      "board",
      async () => {
        const r = await send<{ url: string }>("POST", `${base}/runs/${run.id}/board`);
        window.open(r.url, "_blank", "noopener");
      },
      awaiting ? "The popup is open in Lavish. Answer there, queue your answers and press Send to Agent. The reviews start after that." : "The board is open in Lavish. Tick findings there, queue your picks and press Send to Agent.",
    );
  return (
    <div className="space-y-3">
      <p className="text-xs opacity-60">
        Run <code>{run.id}</code> at <code>{run.commit.slice(0, 10)}</code>
        {run.from ? <>, made from <code>{run.from}</code> with a changed intent</> : null}
        {cost > 0 ? `, about $${cost.toFixed(2)} so far` : ""}.
      </p>
      <IntentPanel run={run} busy={busy} base={base} act={act} openBoard={openBoard} />
      <ul className="space-y-2" aria-label="Reviews">
        {run.critiques.map((c) => {
          const top = topFinding(c.findings);
          return (
            <li key={c.feature} className="rounded-box border border-base-300 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{c.title}</span>
                <span className={`badge badge-sm ${FEATURE_RUN_STATUS[c.status].cls}`}>{c.status === "running" ? <span className="loading loading-spinner loading-xs mr-1" /> : null}{FEATURE_RUN_STATUS[c.status].text}</span>
              </div>
              {c.status === "done" ? (
                <div className="mt-2 space-y-1 text-sm">
                  <div className="flex flex-wrap gap-1">
                    {severityCounts(c.findings).map(([s, n]) => <span key={s} className={`badge badge-sm ${SEVERITY[s].cls}`}>{n} {SEVERITY[s].text.toLowerCase()}</span>)}
                    {c.findings.length === 0 ? <span className="opacity-60">No findings</span> : null}
                  </div>
                  {top ? <p className="break-words opacity-80">Top: {top.title}</p> : null}
                </div>
              ) : null}
              {c.status === "failed" ? (
                <div className="mt-2 space-y-2">
                  <p role="alert" className="break-words text-sm text-error">{c.error}</p>
                  <button type="button" className="btn btn-xs" disabled={working || busy !== null} onClick={() => void act("retry", () => send("POST", `${base}/runs/${run.id}/retry/${c.feature}`))}>Retry this feature</button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        {started ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={!canOpenBoard(run) || busy !== null} onClick={openBoard}>
            Review on Lavish board
          </button>
        ) : null}
        {working ? <button type="button" className="btn btn-sm" onClick={() => void act("stop", () => send("POST", `${base}/runs/${run.id}/stop`))}>Stop</button> : null}
        {started ? <span className="text-xs opacity-60">Nothing goes to the pipeline until you pick findings on the board.</span> : null}
      </div>
      {items.length > 0 ? (
        <div className="space-y-1 border-t border-base-300 pt-3">
          <h3 className="text-sm font-semibold">Sent to the pipeline</h3>
          <ul className="space-y-1 text-sm">
            {items.map((i) => (
              <li key={i.item} className="break-words">
                <a className="link link-primary" href={itemHref(project, i.item)}>{i.item}</a> <span className="opacity-60">from {i.findings.join(", ")}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the critiquer asked about the person's goal, and where that stands. The questions themselves are answered in the Lavish popup, never here,
 * so a goal is always something the person wrote and sent. The questions the person asked are listed with their answers.
 */
function IntentPanel({ run, busy, base, act, openBoard }: { run: CritiqueRun; busy: string | null; base: string; act: Act; openBoard: () => void }) {
  const i = run.intent;
  if (!i) return null;
  const skip = () => void act("skip", () => send("POST", `${base}/runs/${run.id}/intent/skip`));
  const asked =
    i.asked.length > 0 ? (
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">Your questions</h3>
        <ul className="space-y-2" aria-label="Your questions">
          {i.asked.map((a) => (
            <li key={a.id} className="rounded-box border border-base-300 p-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words font-medium">{a.question}</span>
                <span className={`badge badge-sm ${ASKED_STATUS[a.status].cls}`}>{a.status === "pending" ? <span className="loading loading-spinner loading-xs mr-1" /> : null}{ASKED_STATUS[a.status].text}</span>
              </div>
              {a.status === "answered" ? <p className="mt-1 whitespace-pre-wrap break-words opacity-80">{a.answer}</p> : null}
              {a.status === "failed" ? <p role="alert" className="mt-1 break-words text-error">{a.error}</p> : null}
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  if (i.status === "preparing") {
    return (
      <p role="status" className="flex items-center gap-2 rounded-box border border-base-300 p-3 text-sm">
        <span className="loading loading-spinner loading-xs" />
        Reading the code to prepare questions about what you are trying to achieve. This takes a minute or two.
      </p>
    );
  }
  if (i.status === "awaiting") {
    return (
      <div role="status" className="alert alert-info items-start text-sm">
        <div className="space-y-2">
          <p>
            <strong>Your goal is needed first.</strong> Open the Lavish popup, check the goal the critiquer guessed{i.questions.length > 0 ? `, answer its ${i.questions.length} question${i.questions.length === 1 ? "" : "s"}` : ""}, add anything else, then queue your answers and press Send to Agent. The reviews start after that.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={openBoard}>Open the Lavish popup</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={skip}>Review without questions</button>
          </div>
        </div>
      </div>
    );
  }
  if (i.status === "failed") {
    return (
      <div role="alert" className="alert alert-error items-start text-sm">
        <div className="space-y-2">
          <p className="break-words">The questions could not be prepared: {i.error}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void act("intent-retry", () => send("POST", `${base}/runs/${run.id}/intent/retry`))}>Prepare them again</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={skip}>Review without questions</button>
          </div>
        </div>
      </div>
    );
  }
  if (i.status === "skipped") {
    return (
      <div className="space-y-2">
        <p className="rounded-box border border-base-300 p-3 text-sm opacity-80">Reviewed without your goal: each review says which goal it assumed. Open the Lavish board to add your goal and review again.</p>
        {asked}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <details className="rounded-box border border-base-300 p-3 text-sm">
        <summary className="cursor-pointer font-medium">Your intent</summary>
        <dl className="mt-2 space-y-2">
          <div>
            <dt className="text-xs uppercase opacity-60">End goal</dt>
            <dd className="whitespace-pre-wrap break-words">{i.goal}</dd>
          </div>
          {i.details ? (
            <div>
              <dt className="text-xs uppercase opacity-60">More from you</dt>
              <dd className="whitespace-pre-wrap break-words">{i.details}</dd>
            </div>
          ) : null}
          {i.questions.filter((q) => q.answer).map((q) => (
            <div key={q.id}>
              <dt className="break-words text-xs opacity-60">{q.question}</dt>
              <dd className="whitespace-pre-wrap break-words">{q.answer}</dd>
            </div>
          ))}
        </dl>
      </details>
      {asked}
    </div>
  );
}
