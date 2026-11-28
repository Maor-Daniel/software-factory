import type { SkillScope } from "@factory/core";
import { useEffect, useRef, useState } from "react";
import { GenerateSkillPanel } from "./GenerateSkillPanel";
import { NewSkillForm } from "./NewSkillForm";
import type { Draft } from "./skills-generate-ui";
import { scopeLabel } from "./skills-ui";

interface Props {
  scope: SkillScope;
  onClose(): void;
  /** The skill was made in the factory. */
  onCreated(name: string): void;
}

/** Make a skill: by describing it to a chat that drafts it, or by writing it. It is made in the factory, and installing it is a separate step. */
export function NewSkillDialog({ scope, onClose, onCreated }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"describe" | "write">("describe");
  // The form is started again from a draft each time "Edit by hand" is used, and left alone otherwise.
  const [seed, setSeed] = useState<{ n: number; draft?: Draft }>({ n: 0 });

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);

  const done = () => ref.current?.close();

  return (
    <dialog ref={ref} className="modal" aria-labelledby="new-skill-title" onClose={onClose}>
      <div className="modal-box flex max-h-[92vh] w-11/12 max-w-5xl flex-col gap-3 overflow-hidden">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="new-skill-title" className="text-xl font-bold">
              New skill
            </h2>
            <p className="text-sm opacity-70">
              Made in the factory, for <b>{scopeLabel(scope)}</b>. It is not installed until you install it.
            </p>
          </div>
          <form method="dialog">
            <button type="submit" className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
              &#10005;
            </button>
          </form>
        </div>

        <div role="tablist" className="tabs tabs-border">
          <button type="button" role="tab" aria-selected={tab === "describe"} className={`tab px-2 sm:px-3 ${tab === "describe" ? "tab-active" : ""}`} onClick={() => setTab("describe")}>
            Describe it
          </button>
          <button type="button" role="tab" aria-selected={tab === "write"} className={`tab px-2 sm:px-3 ${tab === "write" ? "tab-active" : ""}`} onClick={() => setTab("write")}>
            Write it yourself
          </button>
        </div>

        {/* Both stay mounted, so a chat is not lost by looking at the form. */}
        <div className={`${tab === "describe" ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}>
          <GenerateSkillPanel
            scope={scope}
            onCreated={onCreated}
            onDone={done}
            onEditByHand={(draft) => {
              setSeed((s) => ({ n: s.n + 1, draft }));
              setTab("write");
            }}
          />
        </div>
        <div className={`${tab === "write" ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}>
          <NewSkillForm key={seed.n} scope={scope} initial={seed.draft} onCreated={onCreated} onDone={done} />
        </div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" aria-label="Close dialog">
          close
        </button>
      </form>
    </dialog>
  );
}
