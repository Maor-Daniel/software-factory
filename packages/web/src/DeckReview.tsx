import { useCallback, useEffect, useRef, useState } from "react";
import { send } from "./api";
import { type ReviewSlide, type ReviewState, clampSlide, parseDeckMessage, slideChangePrefix, slideLabel, versionLabel } from "./presentation-ui";

export interface ReviewVersion {
  path: string;
  /** Changes when the file does, so a frame is made again for a new copy. */
  stamp: string;
}

interface Props {
  deckId: string;
  /** The files that can be looked at, oldest first. The last one is shown first. */
  versions: ReviewVersion[];
  /** Asks for a change on one slide: the page puts the start of the message in the box where the person types. */
  onRequestChange?(prefix: string): void;
  /** The slide the person is on is reported so a question can point at it. */
  initialPath?: string | null;
}

/**
 * The review of a deck: the page the worker made runs in a frame with no origin, and this page drives it. The frame is the worker's own file and is
 * not trusted, so it is framed from a ticketed address (it cannot send the token), cannot reach anything, and what it says is checked.
 */
export function DeckReview({ deckId, versions, onRequestChange, initialPath = null }: Props) {
  const [path, setPath] = useState<string | null>(initialPath);
  const current = versions.find((v) => v.path === path) ?? versions[versions.length - 1] ?? null;
  const frame = useRef<HTMLIFrameElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [slides, setSlides] = useState<ReviewSlide[]>([]);
  const [state, setState] = useState<ReviewState>({ index: 0, total: 0, grid: false, flat: false });
  const [fullscreen, setFullscreen] = useState(false);

  const file = current?.path ?? null;
  const stamp = current?.stamp ?? "";
  useEffect(() => {
    setSrc(null);
    setFailed(false);
    setSlides([]);
    setState({ index: 0, total: 0, grid: false, flat: false });
    if (file === null) return;
    let gone = false;
    send<{ url: string }>("POST", `/api/presentations/${encodeURIComponent(deckId)}/files-ticket`, { path: file })
      .then((r) => !gone && setSrc(r.url))
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
    };
  }, [deckId, file, stamp]);

  const tell = useCallback((message: Record<string, unknown>) => {
    // The frame has no origin, so the only address that reaches it is "*". What is sent is a number or a flag and never anything private.
    frame.current?.contentWindow?.postMessage({ factory: "review", ...message }, "*");
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source === null || e.source !== frame.current?.contentWindow) return;
      const next = parseDeckMessage(e.data);
      if (next === null) return;
      if (next.slides) setSlides(next.slides);
      setState((prev) => ({ ...next, slides: undefined, total: next.total || prev.total }));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === stage.current && stage.current !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const go = (n: number) => tell({ op: "go", index: clampSlide(n, state.total) });
  const slide = slides[state.index];
  const reviewing = !state.flat;

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stage.current?.requestFullscreen?.();
  }

  if (versions.length === 0) return <p className="rounded-box border border-dashed border-base-300 p-6 text-center text-sm opacity-60">There is no deck to review yet. It appears here once the worker has built the template.</p>;

  return (
    <section
      ref={stage}
      aria-label="Deck review"
      className={`space-y-2 bg-base-100 ${fullscreen ? "flex h-screen flex-col p-3" : ""}`}
      onKeyDown={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest("textarea,input,select")) return;
        if (e.key === "ArrowRight" || e.key === "PageDown") (e.preventDefault(), go(state.index + 1));
        else if (e.key === "ArrowLeft" || e.key === "PageUp") (e.preventDefault(), go(state.index - 1));
        else if (e.key === "Home") (e.preventDefault(), go(0));
        else if (e.key === "End") (e.preventDefault(), go(state.total - 1));
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Version" className="join">
          {versions.map((v) => (
            <button key={v.path} type="button" className={`btn btn-xs join-item ${v.path === current?.path ? "btn-primary" : ""}`} aria-pressed={v.path === current?.path} onClick={() => setPath(v.path)}>
              {versionLabel(v.path)}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <div role="group" aria-label="Move through the deck" className="join">
          <button type="button" className="btn btn-xs join-item" disabled={state.index <= 0} aria-label="Previous slide" onClick={() => go(state.index - 1)}>
            Previous
          </button>
          <span className="btn btn-xs join-item pointer-events-none tabular-nums" aria-live="polite">
            {state.total === 0 ? "-" : `${state.index + 1} / ${state.total}`}
          </span>
          <button type="button" className="btn btn-xs join-item" disabled={state.index >= state.total - 1} aria-label="Next slide" onClick={() => go(state.index + 1)}>
            Next
          </button>
        </div>
        <button type="button" className={`btn btn-xs ${state.grid ? "btn-primary" : ""}`} aria-pressed={state.grid} onClick={() => tell({ op: "grid", on: !state.grid })}>
          Grid
        </button>
        <button type="button" className={`btn btn-xs ${state.flat ? "btn-primary" : ""}`} aria-pressed={state.flat} onClick={() => tell({ op: "flat", on: !state.flat })}>
          Flat
        </button>
        <button type="button" className="btn btn-xs" onClick={toggleFullscreen}>
          {fullscreen ? "Exit full screen" : "Full screen"}
        </button>
      </div>

      {failed ? (
        <div role="alert" className="alert alert-error text-sm">
          This file could not be loaded.
        </div>
      ) : src === null ? (
        <div className="py-10 text-center text-sm opacity-60">Loading...</div>
      ) : (
        <iframe
          ref={frame}
          key={src}
          title={`Deck ${current ? versionLabel(current.path) : ""}`}
          src={src}
          // Scripts only, and no `allow-same-origin`: the page has no origin, so no storage, no token and no reach into this page.
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          onLoad={() => tell({ op: "hello" })}
          className={`w-full rounded-box border border-base-300 bg-white ${fullscreen ? "min-h-0 flex-1" : reviewing && !state.grid ? "aspect-video" : "h-[70vh]"}`}
        />
      )}

      {slides.length > 0 ? (
        <>
          <ol aria-label="Slides" className="flex snap-x gap-1 overflow-x-auto pb-1">
            {slides.map((s, i) => (
              <li key={`${s.id}:${i}`} className="snap-start">
                <button
                  type="button"
                  title={slideLabel(s, i)}
                  aria-current={i === state.index ? "true" : undefined}
                  className={`flex h-14 w-28 flex-col items-start justify-between rounded-box border px-2 py-1 text-left text-xs ${i === state.index ? "border-primary bg-primary/10" : "border-base-300 hover:bg-base-200"}`}
                  onClick={() => go(i)}
                >
                  <span className="font-mono opacity-70">{i + 1}</span>
                  <span className="line-clamp-2 w-full break-words leading-tight" dir="auto">
                    {s.title || s.id}
                  </span>
                </button>
              </li>
            ))}
          </ol>
          {slide ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate" dir="auto">
                <span className="opacity-60">Slide {state.index + 1}:</span> {slide.title || slide.id}
              </span>
              {onRequestChange ? (
                <button type="button" className="btn btn-xs btn-outline" onClick={() => onRequestChange(slideChangePrefix(slide.id))}>
                  Request a change
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
