import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { CopyButton } from "./CopyButton";
import { type Block, type Inline, parseMarkdown } from "./markdown";

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return n.text;
      case "code":
        return (
          <code key={i} className="rounded bg-base-200 px-1 font-mono text-[0.85em]">
            {n.text}
          </code>
        );
      case "strong":
        return <strong key={i}>{inline(n.children)}</strong>;
      case "em":
        return <em key={i}>{inline(n.children)}</em>;
      case "del":
        return <del key={i}>{inline(n.children)}</del>;
      case "link":
        return (
          <a key={i} className="link link-primary" href={n.href} target="_blank" rel="noopener noreferrer">
            {inline(n.children)}
          </a>
        );
    }
  });
}

const HEADING = ["text-2xl font-bold", "text-xl font-bold", "text-lg font-semibold", "text-base font-semibold", "text-sm font-semibold", "text-sm font-semibold opacity-70"] as const;

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case "heading": {
      const Tag = `h${b.level}` as "h1";
      return (
        <Tag key={i} className={`${HEADING[b.level - 1]} mt-4 first:mt-0`}>
          {inline(b.children)}
        </Tag>
      );
    }
    case "paragraph":
      return <p key={i}>{inline(b.children)}</p>;
    case "code":
      return <CodeBlock key={i} text={b.text} lang={b.lang} />;
    case "quote":
      return (
        <blockquote key={i} className="space-y-2 border-l-4 border-base-300 pl-3 opacity-80">
          {b.blocks.map(block)}
        </blockquote>
      );
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag key={i} start={b.ordered ? b.start : undefined} className={`space-y-1 pl-6 ${b.ordered ? "list-decimal" : "list-disc"}`}>
          {b.items.map((item, j) => (
            <li key={j} className="space-y-1">
              {item.map(block)}
            </li>
          ))}
        </Tag>
      );
    }
    case "rule":
      return <hr key={i} className="border-base-300" />;
    case "table":
      return (
        <div key={i} className="overflow-x-auto">
          <table className="table table-sm">
            <thead>
              <tr>
                {b.head.map((h, c) => (
                  <th key={c} style={{ textAlign: b.align[c] ?? undefined }}>
                    {inline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c} style={{ textAlign: b.align[c] ?? undefined }}>
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "frontmatter":
      return (
        <dl key={i} className="grid gap-x-4 gap-y-1 rounded-box bg-base-200 p-3 text-xs sm:grid-cols-[8rem_1fr]">
          {b.entries.map((e, j) => (
            <div key={j} className="contents">
              <dt className="font-mono opacity-70">{e.key}</dt>
              <dd className="min-w-0 break-words">{e.value}</dd>
            </div>
          ))}
        </dl>
      );
  }
}

/** Whether code blocks below get a Copy button. Off unless the caller asks, as most Markdown here is a file being read. */
const CopyCode = createContext(false);

function CodeBlock({ text, lang }: { text: string; lang: string }) {
  const copy = useContext(CopyCode);
  const pre = (
    <pre className="overflow-x-auto rounded-box bg-base-200 p-3 text-xs" data-lang={lang || undefined}>
      <code>{text}</code>
    </pre>
  );
  if (!copy) return pre;
  return (
    <div className="group relative">
      {pre}
      <CopyButton text={text} className="btn btn-xs absolute right-2 top-2 opacity-80 focus-visible:opacity-100 group-hover:opacity-100" />
    </div>
  );
}

/** A Markdown file, read. It is drawn from a tree of plain data, so nothing in the file can add markup or run anything. */
export function Markdown({ source, copyCode = false }: { source: string; copyCode?: boolean }) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  if (blocks.length === 0) return <p className="text-sm opacity-60">Nothing written yet.</p>;
  return (
    <CopyCode.Provider value={copyCode}>
      <div className="space-y-3 break-words text-sm leading-relaxed">{blocks.map(block)}</div>
    </CopyCode.Provider>
  );
}

interface EditorProps {
  value: string;
  /** Present when the text can be changed. Without it the text is only read. */
  onChange?(value: string): void;
  label: string;
  /** Start in the editor when there is something to write. */
  startEditing?: boolean;
}

/** A Markdown file that can be read as it will look, or opened as text. Only a file that can be changed has a text box. */
export function MarkdownEditor({ value, onChange, label, startEditing = false }: EditorProps) {
  const [mode, setMode] = useState<"read" | "text">(startEditing ? "text" : "read");
  return (
    <div className="space-y-2">
      <div role="group" aria-label={`How to show ${label}`} className="join">
        <button type="button" className={`btn btn-xs join-item ${mode === "read" ? "btn-active" : ""}`} aria-pressed={mode === "read"} onClick={() => setMode("read")}>
          Preview
        </button>
        <button type="button" className={`btn btn-xs join-item ${mode === "text" ? "btn-active" : ""}`} aria-pressed={mode === "text"} onClick={() => setMode("text")}>
          {onChange ? "Edit" : "Source"}
        </button>
      </div>
      {mode === "read" ? (
        <div className="max-h-[28rem] overflow-y-auto rounded-box border border-base-300 p-4">
          <Markdown source={value} />
        </div>
      ) : onChange ? (
        <textarea className="textarea textarea-bordered h-80 w-full font-mono text-xs leading-relaxed" spellCheck={false} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-xs">{value}</pre>
      )}
    </div>
  );
}
