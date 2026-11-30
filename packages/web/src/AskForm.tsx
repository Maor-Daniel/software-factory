import type { Ask, DeckMeta } from "@factory/core";
import { DocumentPicker } from "./DocumentPicker";
import { useState } from "react";
import { type Answer, type TurnBody, answerFor, optionsOf } from "./presentation-ui";

interface Props {
  ask: Ask;
  busy: boolean;
  onAnswer(body: TurnBody, shown: string): void;
  /** Looks at the file this question points at, for example the brand book page. */
  onPreview?(path: string): void;
  /** For a question about documents: the deck whose library choices the form saves. */
  deck?: DeckMeta;
  /** More buttons beside the answer button, such as "Not sure". */
  actions?: React.ReactNode;
}

/** The worker's question as a form. Every answer goes back as the next turn, in the person's own words. */
export function AskForm({ ask, busy, onAnswer, onPreview, actions, deck }: Props) {
  const [picked, setPicked] = useState<string[]>([]);
  const [other, setOther] = useState("");
  const [text, setText] = useState("");
  const [changing, setChanging] = useState(false);
  const [changes, setChanges] = useState("");

  const options = optionsOf(ask);
  const answer: Answer | null =
    ask.type === "single" || ask.type === "multi" ? { picked, other } : ask.type === "text" ? { text } : changing ? { changes } : null;
  const ready = answer !== null && answerFor(ask, answer) !== null;

  function submit(a: Answer) {
    const made = answerFor(ask, a);
    if (made && !busy) onAnswer(made.body, made.shown);
  }

  function toggle(label: string) {
    if (ask.type === "single") setPicked([label]);
    else setPicked((p) => (p.includes(label) ? p.filter((x) => x !== label) : [...p, label]));
  }

  if (ask.type === "documents") {
    return (
      <div className="space-y-3 rounded-box border border-primary/40 bg-primary/5 p-3" aria-label="The worker asks">
        <p className="font-medium" dir="auto">
          {ask.question}
        </p>
        {deck ? (
          <DocumentPicker deck={deck} busy={busy} answers {...(ask.topic ? { topic: ask.topic } : {})} onTell={(summary) => onAnswer({ prompt: summary }, summary)} />
        ) : (
          <p className="text-sm opacity-70">Open the Documents tab to choose.</p>
        )}
        <div className="flex gap-2">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onAnswer({ prompt: "I will not choose documents. Use only what I tell you." }, "No documents")}>
            Skip documents
          </button>
          {actions}
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-3 rounded-box border border-primary/40 bg-primary/5 p-3"
      aria-label="The worker asks"
      onSubmit={(e) => {
        e.preventDefault();
        if (answer) submit(answer);
      }}
    >
      <p className="font-medium" dir="auto">
        {ask.question}
      </p>

      {options.length > 0 ? (
        <fieldset className="space-y-1" disabled={busy}>
          <legend className="sr-only">{ask.question}</legend>
          {options.map((o) => (
            <label key={o.label} className="flex cursor-pointer items-start gap-2 rounded-box p-1.5 hover:bg-base-200">
              <input
                type={ask.type === "single" ? "radio" : "checkbox"}
                name="ask-option"
                className={ask.type === "single" ? "radio radio-sm mt-0.5" : "checkbox checkbox-sm mt-0.5"}
                checked={picked.includes(o.label)}
                onChange={() => toggle(o.label)}
              />
              <span className="min-w-0 text-sm" dir="auto">
                {o.label}
                {o.description ? <span className="block text-xs opacity-60">{o.description}</span> : null}
              </span>
            </label>
          ))}
          {(ask.type === "single" || ask.type === "multi") && ask.allowOther ? (
            <input className="input input-sm w-full" dir="auto" placeholder="Something else" aria-label="Something else" value={other} onChange={(e) => setOther(e.target.value)} />
          ) : null}
        </fieldset>
      ) : null}

      {ask.type === "text" ? (
        <textarea className="textarea w-full" dir="auto" rows={3} placeholder={ask.placeholder ?? "Your answer"} aria-label={ask.question} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
      ) : null}

      {ask.type === "approve" ? (
        <div className="space-y-2">
          {ask.preview && onPreview ? (
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => onPreview(ask.preview as string)}>
              Look at {ask.preview}
            </button>
          ) : null}
          {changing ? <textarea className="textarea w-full" dir="auto" rows={3} placeholder="What should change?" aria-label="What should change" value={changes} disabled={busy} onChange={(e) => setChanges(e.target.value)} /> : null}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {ask.type === "approve" ? (
          <>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || changing} onClick={() => submit({ approve: true })}>
              Approve
            </button>
            {changing ? (
              <>
                <button type="submit" className="btn btn-sm" disabled={busy || !ready}>
                  Send changes
                </button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setChanging(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setChanging(true)}>
                Request changes
              </button>
            )}
          </>
        ) : (
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !ready}>
            Answer
          </button>
        )}
        {actions}
      </div>
    </form>
  );
}
