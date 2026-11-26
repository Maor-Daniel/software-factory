import { codeParts } from "./text-ui";

/** A message whose commands are between backticks, with each command shown as code that is easy to select. Nothing in it is read as HTML. */
export function CodeText({ text }: { text: string }) {
  return (
    <>
      {codeParts(text).map((part, i) =>
        part.code ? (
          <code key={i} className="rounded bg-base-300 px-1.5 py-0.5 font-mono text-xs break-words text-base-content select-all">
            {part.text}
          </code>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}
