import type { DeckMeta, DeckState } from "@factory/core";
import { useEffect, useState } from "react";
import { type Applied, BrandEditor } from "./BrandEditor";
import { DeckReview } from "./DeckReview";
import { DocumentPicker } from "./DocumentPicker";
import { SlidePlanView } from "./SlidePlanView";
import { type TurnBody, type BrandDraft, EMPTY_DRAFT, draftIsEmpty, extOf, filePath, previewsFor } from "./presentation-ui";
import { useBlobUrl } from "./useBlobUrl";

type Tab = "documents" | "plan" | "review" | "brand" | "sheet";

/**
 * What the worker has made so far. The deck is the worker's own output and is not trusted: it runs in a frame with no origin (see DeckReview),
 * and the brand book and contact sheet are fetched with the token and shown from a local copy.
 */
export function DeckPreview({ deck, state, focus, busy = false, onApplied, onRequestChange, onDeckChanged, onTell, onGate, topic }: { deck: DeckMeta; state: DeckState; focus: string | null; busy?: boolean; onApplied?(result: Applied): void; onRequestChange?(prefix: string): void; onDeckChanged?(result: { deck: DeckMeta; state: DeckState }): void; onTell?(summary: string): void; onGate?(body: TurnBody, shown: string): void; topic?: string }) {
  const deckId = deck.id;
  const previews = previewsFor(state);
  // How the brand tab shows the brand: the page the worker made, or the editor. A draft outlives a switch between them and a visit to another tab.
  const [brandView, setBrandView] = useState<"page" | "edit">("page");
  const [draft, setDraft] = useState<BrandDraft>(EMPTY_DRAFT);
  const [toast, setToast] = useState<{ text: string; warn: boolean } | null>(null);
  const dirty = !draftIsEmpty(draft);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    if (toast === null) return;
    const t = setTimeout(() => setToast(null), toast.warn ? 9000 : 4000);
    return () => clearTimeout(t);
  }, [toast]);
  const [reviewAt, setReviewAt] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Tab | null>(null);
  const setTab = setChosen;

  // The drafts, oldest first, then the final deck: the newest is shown first.
  const stamps = new Map(state.files.map((f) => [f.path, f.modified]));
  const reviewable = [...previews.versions, ...(previews.deck ? [previews.deck.path] : [])].map((p) => ({ path: p, stamp: stamps.get(p) ?? "" }));
  const available: Record<Tab, boolean> = { documents: true, plan: deck.template_approved || state.stage === "plan", review: reviewable.length > 0, brand: previews.brandBook !== null, sheet: previews.sheet !== null };
  const tabs: { id: Tab; label: string }[] = [
    { id: "documents", label: `Documents${(deck.documents?.length ?? 0) > 0 ? ` (${deck.documents?.length})` : ""}` },
    { id: "brand", label: "Brand book" },
    { id: "plan", label: "Slide plan" },
    { id: "sheet", label: "Contact sheet" },
    { id: "review", label: "Review" },
  ];

  // A question that points at a file brings it up, so the person looks at what they are asked to approve.
  useEffect(() => {
    if (focus === null) return;
    if (focus === previews.brandBook?.path) setTab("brand");
    else if (focus === previews.sheet?.path) setTab("sheet");
    else if (focus === "sources/plan.json") setTab("plan");
    else if (reviewable.some((v) => v.path === focus)) (setTab("review"), setReviewAt(focus));
  }, [focus, previews.brandBook?.path, previews.sheet?.path, reviewable.map((v) => v.path).join("|")]);

  // Until the person picks one, show what the stage is about: the brand book, then the template's sheet, then the deck itself.
  const wanted: Tab = state.stage === "plan" ? "plan" : state.stage === "template" ? "sheet" : state.stage === "content" ? "review" : "brand";
  const first = [wanted, ...tabs.map((t) => t.id)].find((t) => available[t]) ?? "review";
  const shown = chosen !== null && available[chosen] ? chosen : first;
  const file = shown === "brand" ? previews.brandBook : shown === "sheet" ? previews.sheet : null;

  return (
    <section className="space-y-2" aria-label="Previews">
      <div role="tablist" className="tabs tabs-border tabs-sm flex-nowrap overflow-x-auto">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={shown === t.id} disabled={!available[t.id]} className={`tab whitespace-nowrap ${shown === t.id ? "tab-active" : ""}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {!(available.review || available.brand || available.sheet) && shown !== "documents" ? <p className="rounded-box border border-dashed border-base-300 p-6 text-center text-sm opacity-60">Nothing to look at yet. The brand book appears here once the worker has built it.</p> : null}
      {/* Kept while another tab is open, so choices that are not saved yet are not lost by looking at the brand book. */}
      <div hidden={shown !== "documents"}>
        <DocumentPicker deck={deck} busy={busy} {...(topic ? { topic } : {})} {...(onTell ? { onTell } : {})} onSaved={(r) => onDeckChanged?.(r)} />
      </div>
      {shown === "brand" ? (
        <div role="group" aria-label="Brand book view" className="join">
          <button type="button" className={`btn btn-sm join-item ${brandView === "edit" ? "btn-primary" : ""}`} aria-pressed={brandView === "edit"} onClick={() => setBrandView("edit")}>
            Edit{dirty ? " *" : ""}
          </button>
          <button type="button" className={`btn btn-sm join-item ${brandView === "page" ? "btn-primary" : ""}`} aria-pressed={brandView === "page"} onClick={() => setBrandView("page")}>
            Brand book page
          </button>
        </div>
      ) : null}
      {shown === "brand" && brandView === "edit" ? (
        <BrandEditor
          deck={deck}
          draft={draft}
          onDraft={setDraft}
          busy={busy}
          onApplied={(result) => {
            setBrandView("page");
            setToast({ text: result.warnings.length > 0 ? `Brand updated. ${result.warnings.join(" ")}` : "Brand updated", warn: result.warnings.length > 0 });
            onApplied?.(result);
          }}
        />
      ) : shown === "plan" ? (
        <SlidePlanView deck={deck} busy={busy} onGate={(body, shown) => onGate?.(body, shown)} onSaved={(r) => onDeckChanged?.(r)} />
      ) : shown === "review" ? (
        <DeckReview deckId={deckId} versions={reviewable} initialPath={reviewAt} {...(onRequestChange ? { onRequestChange } : {})} />
      ) : file ? (
        <PreviewFile key={`${file.path}:${file.modified}`} deckId={deckId} rel={file.path} />
      ) : null}
      {toast ? (
        <div className="toast toast-end z-50">
          <div role="status" className={`alert max-w-md text-sm ${toast.warn ? "alert-warning" : "alert-success"}`}>
            {toast.text}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function PreviewFile({ deckId, rel }: { deckId: string; rel: string }) {
  const { url, failed } = useBlobUrl(filePath(deckId, rel));
  const ext = extOf(rel);
  if (failed) return <div role="alert" className="alert alert-error text-sm">This file could not be loaded.</div>;
  if (url === null) return <div className="py-10 text-center text-sm opacity-60">Loading...</div>;
  // The brand book page is the worker's output too: it is shown from a local copy in a frame with no permissions at all.
  if (ext === ".html") return <iframe title={rel} src={url} sandbox="" referrerPolicy="no-referrer" className="h-[70vh] w-full rounded-box border border-base-300 bg-white" />;
  if (ext === ".pdf")
    return (
      <a className="btn btn-sm" href={url} target="_blank" rel="noopener noreferrer">
        Open {rel}
      </a>
    );
  return <img src={url} alt={rel} className="max-h-[75vh] w-full rounded-box border border-base-300 bg-white object-contain" />;
}
