import type { DeckMeta } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { send } from "./api";
import { errorMessage } from "./skills-ui";

interface Props {
  onClose(): void;
  onCreated(deck: DeckMeta): void;
}

/**
 * The worker's first question, as a form: the skill asks which company and for its website, and a form says it once and for all,
 * so the worker starts with the answers and does not open with an interview.
 */
export function NewDeckDialog({ onClose, onCreated }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [company, setCompany] = useState("");
  const [website, setWebsite] = useState("");
  const [meeting, setMeeting] = useState("");
  const [topic, setTopic] = useState("");
  const [date, setDate] = useState("");
  const [language, setLanguage] = useState<"he" | "en">("he");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const { deck } = await send<{ deck: DeckMeta }>("POST", "/api/presentations", { company, website, meeting, topic, date, language });
      onCreated(deck);
      ref.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="new-deck-title" onClose={onClose}>
      <form
        className="modal-box w-11/12 max-w-lg space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (company.trim() !== "" && !busy) void create();
        }}
      >
        <h2 id="new-deck-title" className="text-xl font-bold">
          New presentation
        </h2>
        <p className="text-sm opacity-70">Which company is the deck for? The worker starts from this and does not ask again. Without a website, it will ask for a logo and the brand colours.</p>
        {error ? (
          <div role="alert" className="alert alert-error text-sm">
            {error}
          </div>
        ) : null}
        <label className="form-control block">
          <span className="label-text text-sm font-medium">Company</span>
          <input className="input w-full" dir="auto" value={company} maxLength={120} required onChange={(e) => setCompany(e.target.value)} />
        </label>
        <label className="form-control block">
          <span className="label-text text-sm font-medium">Website</span>
          <input className="input w-full" dir="ltr" inputMode="url" placeholder="https://" value={website} onChange={(e) => setWebsite(e.target.value)} />
        </label>
        <label className="form-control block">
          <span className="label-text text-sm font-medium">Topic (optional)</span>
          <input className="input w-full" dir="auto" maxLength={200} placeholder="What the deck is about, in a few words" value={topic} onChange={(e) => setTopic(e.target.value)} />
          <span className="label-text-alt opacity-70">Documents from your library are suggested by this topic.</span>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="form-control block">
            <span className="label-text text-sm font-medium">Meeting (optional)</span>
            <input className="input w-full" dir="auto" value={meeting} onChange={(e) => setMeeting(e.target.value)} />
          </label>
          <label className="form-control block">
            <span className="label-text text-sm font-medium">Date (optional)</span>
            <input className="input w-full" dir="auto" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        <fieldset className="flex items-center gap-4 text-sm">
          <legend className="mb-1 font-medium">Deck language</legend>
          {(["he", "en"] as const).map((l) => (
            <label key={l} className="flex items-center gap-1.5">
              <input type="radio" name="language" className="radio radio-sm" checked={language === l} onChange={() => setLanguage(l)} />
              {l === "he" ? "Hebrew" : "English"}
            </label>
          ))}
        </fieldset>
        <div className="modal-action">
          <button type="button" className="btn btn-ghost" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || company.trim() === ""}>
            {busy ? "Creating..." : "Create"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
