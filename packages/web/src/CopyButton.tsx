import { useEffect, useRef, useState } from "react";

/** Puts text on the clipboard and says so for a moment. When the browser refuses, it says that instead of looking like it worked. */
export function CopyButton({ text, label = "Copy", className = "btn btn-xs btn-ghost" }: { text: string; label?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1800);
  }

  return (
    <button type="button" className={className} onClick={() => void copy()}>
      {state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : label}
      <span className="sr-only" role="status">
        {state === "copied" ? "Copied to the clipboard" : ""}
      </span>
    </button>
  );
}
