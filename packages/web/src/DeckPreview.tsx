import type { DeckState } from "@factory/core";
import { useEffect, useState } from "react";
import { extOf, filePath, previewsFor } from "./presentation-ui";
import { useBlobUrl } from "./useBlobUrl";

type Tab = "deck" | "brand" | "sheet" | "versions";

/**
 * What the worker has made so far. The deck is the worker's own output and is not trusted: it is fetched with the token and shown from a
 * local copy inside a frame with no permissions at all, so nothing in it can run or reach the page.
 */
export function DeckPreview({ deckId, state, focus }: { deckId: string; state: DeckState; focus: string | null }) {
  const previews = previewsFor(state);
  const [chosen, setChosen] = useState<Tab | null>(null);
  const setTab = setChosen;
  const [version, setVersion] = useState<string | null>(null);

  const available: Record<Tab, boolean> = { deck: previews.deck !== null, brand: previews.brandBook !== null, sheet: previews.sheet !== null, versions: previews.versions.length > 0 };
  const tabs: { id: Tab; label: string }[] = [
    { id: "brand", label: "Brand book" },
    { id: "sheet", label: "Contact sheet" },
    { id: "deck", label: "Deck" },
    { id: "versions", label: `Versions (${previews.versions.length})` },
  ];

  // A question that points at a file brings it up, so the person looks at what they are asked to approve.
  useEffect(() => {
    if (focus === null) return;
    if (focus === previews.brandBook?.path) setTab("brand");
    else if (focus === previews.sheet?.path) setTab("sheet");
    else if (focus === previews.deck?.path) setTab("deck");
    else if (state.versions.includes(focus)) (setTab("versions"), setVersion(focus));
  }, [focus, previews.brandBook?.path, previews.sheet?.path, previews.deck?.path, state.versions]);

  // Until the person picks one, show what the stage is about: the brand book, then the template's sheet, then the deck itself.
  const wanted: Tab = state.stage === "template" ? "sheet" : state.stage === "content" ? "deck" : "brand";
  const first = [wanted, ...tabs.map((t) => t.id)].find((t) => available[t]) ?? "deck";
  const shown = chosen !== null && available[chosen] ? chosen : first;
  const file = shown === "deck" ? previews.deck : shown === "brand" ? previews.brandBook : shown === "sheet" ? previews.sheet : null;
  const versionPath = version ?? previews.versions[previews.versions.length - 1] ?? null;

  return (
    <section className="space-y-2" aria-label="Previews">
      <div role="tablist" className="tabs tabs-border flex-nowrap overflow-x-auto">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={shown === t.id} disabled={!available[t.id]} className={`tab whitespace-nowrap ${shown === t.id ? "tab-active" : ""}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {!Object.values(available).some(Boolean) ? <p className="rounded-box border border-dashed border-base-300 p-6 text-center text-sm opacity-60">Nothing to look at yet. The brand book appears here once the worker has built it.</p> : null}
      {shown === "versions" ? (
        <div className="space-y-2">
          <ul className="flex flex-wrap gap-1">
            {previews.versions.map((v) => (
              <li key={v}>
                <button type="button" className={`btn btn-xs ${versionPath === v ? "btn-primary" : ""}`} onClick={() => setVersion(v)}>
                  {/deck-(v[\d.]+)\.html$/.exec(v)?.[1] ?? v}
                </button>
              </li>
            ))}
          </ul>
          {versionPath ? <PreviewFile deckId={deckId} rel={versionPath} /> : null}
        </div>
      ) : file ? (
        <PreviewFile deckId={deckId} rel={file.path} />
      ) : null}
    </section>
  );
}

function PreviewFile({ deckId, rel }: { deckId: string; rel: string }) {
  const { url, failed } = useBlobUrl(filePath(deckId, rel));
  const ext = extOf(rel);
  if (failed) return <div role="alert" className="alert alert-error text-sm">This file could not be loaded.</div>;
  if (url === null) return <div className="py-10 text-center text-sm opacity-60">Loading...</div>;
  if (ext === ".html") return <iframe title={rel} src={url} sandbox="" referrerPolicy="no-referrer" className="h-[70vh] w-full rounded-box border border-base-300 bg-white" />;
  if (ext === ".pdf")
    return (
      <a className="btn btn-sm" href={url} target="_blank" rel="noopener noreferrer">
        Open {rel}
      </a>
    );
  return <img src={url} alt={rel} className="max-h-[75vh] w-full rounded-box border border-base-300 bg-white object-contain" />;
}
