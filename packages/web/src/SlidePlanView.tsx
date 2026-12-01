import type { DeckMeta, DeckState, Plan, PlanSlide } from "@factory/core";
import { useCallback, useEffect, useState } from "react";
import { api, send } from "./api";
import { editsFor, moveWithinStation, planChanged, planStats, sourceLabel, sourceState, stationsOf, toggleIncluded } from "./slide-plan-ui";
import type { TurnBody } from "./presentation-ui";
import { errorMessage } from "./skills-ui";

interface Props {
  deck: DeckMeta;
  busy?: boolean;
  /** Approve, or ask for changes, as the next turn. The same gate buttons the brand book and the template have. */
  onGate(body: TurnBody, shown: string): void;
  onSaved?(result: { deck: DeckMeta; state: DeckState }): void;
}

interface Loaded {
  plan: Plan | null;
  problem: string | null;
  approved: boolean;
}

/**
 * The deck's slide plan as a journey: each chapter is a station, each slide a card on the way, with where its facts come from. The person can
 * move slides inside a station and leave some out, then approve it or ask for changes. The plan is the worker's file and is not trusted: it
 * is validated on the server, and only the order and which slides are in can be changed from here.
 */
export function SlidePlanView({ deck, busy = false, onGate, onSaved }: Props) {
  const base = `/api/presentations/${encodeURIComponent(deck.id)}/plan`;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [slides, setSlides] = useState<PlanSlide[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [changes, setChanges] = useState("");
  const [saving, setSaving] = useState(false);
  const picks = deck.documents ?? [];

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const got = await api<Loaded>(base, signal);
        setLoaded(got);
        setSlides(got.plan?.slides ?? []);
        setProblem(null);
      } catch (err) {
        if (!signal?.aborted) setProblem(errorMessage(err));
      }
    },
    [base],
  );
  // The plan is read again when the deck changes under it: the worker may have written a new one.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, deck.updated_at]);

  if (loaded === null) return problem ? <div role="alert" className="alert alert-error text-sm">{problem}</div> : <p className="py-6 text-center text-sm opacity-60">Loading the plan...</p>;
  if (loaded.plan === null)
    return (
      <p className="rounded-box border border-dashed border-base-300 p-6 text-center text-sm opacity-70">
        {loaded.problem ?? "There is no slide plan yet. The worker writes it after the template is approved, and it appears here."}
      </p>
    );

  const saved = loaded.plan;
  const dirty = planChanged(saved, slides);
  const stats = planStats(slides, picks);
  const locked = loaded.approved || busy;
  const stations = stationsOf(slides);

  async function persist(): Promise<boolean> {
    if (!dirty) return true;
    setSaving(true);
    try {
      const res = await send<{ deck: DeckMeta; state: DeckState; plan: Plan }>("PUT", base, editsFor(slides));
      setLoaded({ plan: res.plan, problem: null, approved: false });
      onSaved?.({ deck: res.deck, state: res.state });
      return true;
    } catch (err) {
      setProblem(errorMessage(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3" aria-label="Slide plan">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="badge badge-primary badge-soft">{stats.included} of {stats.total} slides in</span>
        {stats.unsourced > 0 ? <span className="badge badge-error badge-soft">{stats.unsourced} with no source</span> : null}
        {stats.missing > 0 ? <span className="badge badge-warning badge-soft">{stats.missing} use a document you did not choose</span> : null}
        {loaded.approved ? <span className="badge badge-success">Approved</span> : null}
        {dirty ? <span className="badge badge-info badge-soft">Unsaved changes</span> : null}
      </div>
      {problem ? <div role="alert" className="alert alert-error text-sm">{problem}</div> : null}

      <ol className="grid gap-x-4 gap-y-5 sm:grid-cols-2" aria-label="Chapters of the deck">
        {stations.map((station, n) => (
          <li key={`${station.name}:${n}`} className="min-w-0">
            <div className="relative mb-2 flex items-center gap-2" aria-hidden="true">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-xs font-bold text-primary-content">{n + 1}</span>
              <span className="h-0.5 flex-1 rounded bg-primary/30" />
            </div>
            <h3 className="mb-2 text-sm font-semibold" dir="auto">
              {station.name || "Not placed in a chapter"}
            </h3>
            <ul className="space-y-2">
              {station.slides.map(({ slide, index }) => (
                <li key={slide.id} className={`rounded-box border p-2 text-sm ${slide.included ? "border-base-300 bg-base-100" : "border-dashed border-base-300 bg-base-200/60 opacity-60"}`}>
                  <div className="flex items-start gap-2">
                    <span className="font-mono text-xs opacity-60">{index + 1}</span>
                    <div className="min-w-0 flex-1">
                      <p className={`break-words font-medium ${slide.included ? "" : "line-through"}`} dir="auto">
                        {slide.title}
                      </p>
                      <p className="text-xs opacity-60">
                        <span className="font-mono">{slide.id}</span> - {slide.type}
                      </p>
                    </div>
                  </div>
                  <ul className="mt-1 flex flex-wrap gap-1" aria-label={`Sources of ${slide.title}`}>
                    {slide.sources.length === 0 ? <li className="badge badge-error badge-soft badge-sm">No source</li> : null}
                    {slide.sources.map((s) => {
                      const state = sourceState(s, picks);
                      return (
                        <li key={s} title={s} className={`badge badge-sm max-w-full ${state === "document" ? "badge-success badge-soft" : state === "missing" ? "badge-warning badge-soft" : "badge-ghost"}`}>
                          <span className="truncate" dir="auto">
                            {sourceLabel(s)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  {!loaded.approved ? (
                    <div className="mt-2 flex items-center gap-1">
                      <button type="button" className="btn btn-xs btn-ghost" disabled={locked} aria-label={`Move ${slide.title} up`} onClick={() => setSlides((s) => moveWithinStation(s, slide.id, -1))}>
                        Up
                      </button>
                      <button type="button" className="btn btn-xs btn-ghost" disabled={locked} aria-label={`Move ${slide.title} down`} onClick={() => setSlides((s) => moveWithinStation(s, slide.id, 1))}>
                        Down
                      </button>
                      <label className="ml-auto flex items-center gap-1 text-xs">
                        <input type="checkbox" className="toggle toggle-xs" disabled={locked} checked={slide.included} aria-label={`Keep ${slide.title} in the deck`} onChange={() => setSlides((s) => toggleIncluded(s, slide.id))} />
                        In
                      </label>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>

      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs opacity-70" aria-label="Legend">
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-success/50" aria-hidden="true" />a document you chose</span>
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-warning/60" aria-hidden="true" />a document you did not choose</span>
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-base-300" aria-hidden="true" />a note: from you or the worker</span>
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-error/50" aria-hidden="true" />no source given</span>
      </p>

      {!loaded.approved ? (
        <div className="space-y-2 rounded-box border border-primary/40 bg-primary/5 p-3">
          <p className="text-sm font-medium">Is this the deck you want?</p>
          {changing ? (
            <textarea className="textarea w-full" dir="auto" rows={3} aria-label="What should change in the plan?" placeholder="What should change in the plan?" value={changes} onChange={(e) => setChanges(e.target.value)} />
          ) : null}
          <div className="flex flex-wrap gap-2">
            {changing ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={locked || saving || changes.trim() === ""}
                  onClick={async () => {
                    if (await persist()) onGate({ changes: "plan", prompt: changes.trim() }, changes.trim());
                  }}
                >
                  Send changes
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setChanging(false)}>
                  Back
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={locked || saving}
                  onClick={async () => {
                    if (await persist()) onGate({ approve: "plan" }, "Approved");
                  }}
                >
                  {dirty ? "Save and approve the plan" : "Approve the plan"}
                </button>
                <button type="button" className="btn btn-sm" disabled={locked} onClick={() => setChanging(true)}>
                  Request changes
                </button>
                {dirty ? (
                  <>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={saving || locked} onClick={() => void persist()}>
                      Save
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={saving} onClick={() => setSlides(saved.slides)}>
                      Undo
                    </button>
                  </>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
