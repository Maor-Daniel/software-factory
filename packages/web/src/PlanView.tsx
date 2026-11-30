import { useMemo, useState } from "react";
import { Markdown } from "./MarkdownView";
import { type ParsedPlan, type PlanItem, type RiskLevel, groupFiles, parsePlan } from "./plan-ui";

const RISK_BADGE: Record<RiskLevel | "note", { text: string; cls: string }> = {
  high: { text: "High", cls: "badge-soft badge-error" },
  medium: { text: "Medium", cls: "badge-soft badge-warning" },
  low: { text: "Low", cls: "badge-soft badge-info" },
  note: { text: "Note", cls: "badge-ghost" },
};

/** Text from the plan, shown as the Markdown it was written in. Nothing in it becomes HTML. */
function Inline({ text }: { text: string }) {
  return (
    <div className="min-w-0 space-y-1 break-words [&>p]:m-0">
      <Markdown source={text} />
    </div>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="space-y-2" aria-label={title}>
      <h3 className="flex items-baseline gap-2 text-sm font-semibold">
        {title}
        {count !== undefined ? <span className="text-xs font-normal opacity-60">{count}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function Steps({ steps }: { steps: PlanItem[] }) {
  return (
    <ol className="space-y-0">
      {steps.map((s, i) => (
        <li key={i} className="relative flex gap-3 pb-4 last:pb-0">
          {i < steps.length - 1 ? <span aria-hidden="true" className="absolute left-3 top-7 bottom-0 w-px bg-base-300" /> : null}
          <span aria-hidden="true" className="z-[1] flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-content">
            {i + 1}
          </span>
          <div className="min-w-0 flex-1 space-y-1 pt-0.5 text-sm">
            <Inline text={s.text} />
            {s.details.length > 0 ? (
              <ul className="space-y-0.5 text-xs opacity-75">
                {s.details.map((d, j) => (
                  <li key={j}>
                    <Inline text={d} />
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Checklist({ items }: { items: PlanItem[] }) {
  const [done, setDone] = useState<ReadonlySet<number>>(new Set());
  return (
    <ul className="space-y-1">
      {items.map((t, i) => (
        <li key={i}>
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="checkbox checkbox-xs mt-1"
              checked={done.has(i)}
              onChange={() =>
                setDone((prev) => {
                  const next = new Set(prev);
                  if (next.has(i)) next.delete(i);
                  else next.add(i);
                  return next;
                })
              }
            />
            <span className={`min-w-0 break-words ${done.has(i) ? "line-through opacity-60" : ""}`}>{t.text}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/** A plan as a picture: the order of the work, the files it touches by module, what could go wrong, and what to check. */
export function VisualPlan({ plan }: { plan: ParsedPlan }) {
  const files = useMemo(() => groupFiles(plan.files), [plan.files]);
  const steps = plan.groups.reduce((n, g) => n + g.steps.length, 0);
  const stats = [
    { n: plan.files.length, label: "files" },
    { n: steps, label: "steps" },
    { n: plan.risks.length, label: "risks" },
    { n: plan.tests.length, label: "checks" },
  ].filter((s) => s.n > 0);
  return (
    <div className="space-y-5">
      {plan.title ? <h2 className="break-words text-base font-semibold">{plan.title}</h2> : null}
      {stats.length > 0 ? (
        <div className="stats stats-vertical w-full border border-base-300 sm:stats-horizontal" aria-label="Plan at a glance">
          {stats.map((s) => (
            <div key={s.label} className="stat px-4 py-2">
              <div className="stat-value text-xl">{s.n}</div>
              <div className="stat-title text-xs">{s.label}</div>
            </div>
          ))}
        </div>
      ) : null}

      {plan.groups.map((g, i) => (
        <Section key={i} title={g.title} count={g.steps.length}>
          <Steps steps={g.steps} />
        </Section>
      ))}

      {files.length > 0 ? (
        <Section title="Files touched" count={plan.files.length}>
          <div className="space-y-3">
            {files.map((g) => (
              <div key={g.module} className="space-y-1">
                <div className="text-xs font-medium opacity-60">{g.module || "Top level"}</div>
                <ul className="grid gap-2 sm:grid-cols-2">
                  {g.files.map((f, i) => (
                    <li key={i} className="min-w-0 rounded-box border border-base-300 bg-base-200 px-3 py-2">
                      {f.path ? <code className="break-all font-mono text-xs">{g.module && f.path.startsWith(`${g.module}/`) ? f.path.slice(g.module.length + 1) : f.path}</code> : null}
                      {f.note ? <p className="break-words text-xs opacity-75">{f.note}</p> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {plan.risks.length > 0 ? (
        <Section title="Risks and open questions" count={plan.risks.length}>
          <ul className="space-y-2">
            {plan.risks.map((r, i) => {
              const b = RISK_BADGE[r.level ?? "note"];
              return (
                <li key={i} className="flex items-start gap-2 text-sm">
                  <span className={`badge badge-sm mt-0.5 shrink-0 ${b.cls}`}>{b.text}</span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <Inline text={r.text} />
                    {r.details.map((d, j) => (
                      <div key={j} className="text-xs opacity-75">
                        <Inline text={d} />
                      </div>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </Section>
      ) : null}

      {plan.tests.length > 0 ? (
        <Section title="How to check it" count={plan.tests.length}>
          <Checklist items={plan.tests} />
        </Section>
      ) : null}

      {plan.other.map((o, i) =>
        o.body ? (
          <Section key={i} title={o.heading || "Notes"}>
            <div className="space-y-2 text-sm">
              <Markdown source={o.body} />
            </div>
          </Section>
        ) : null,
      )}
    </div>
  );
}

/** The plan of an item, as a picture or as the Markdown it was written in. A plan that cannot be read into parts is only shown as Markdown. */
export function PlanView({ source }: { source: string }) {
  const plan = useMemo(() => parsePlan(source), [source]);
  const [mode, setMode] = useState<"visual" | "markdown">("visual");
  const visual = plan !== null && mode === "visual";
  return (
    <div className="space-y-3">
      {plan ? (
        <div role="tablist" className="tabs tabs-box tabs-sm w-fit" aria-label="Plan view">
          <button type="button" role="tab" aria-selected={mode === "visual"} className={`tab ${mode === "visual" ? "tab-active" : ""}`} onClick={() => setMode("visual")}>
            Visual
          </button>
          <button type="button" role="tab" aria-selected={mode === "markdown"} className={`tab ${mode === "markdown" ? "tab-active" : ""}`} onClick={() => setMode("markdown")}>
            Markdown
          </button>
        </div>
      ) : null}
      {visual && plan ? (
        <VisualPlan plan={plan} />
      ) : (
        <div className="space-y-2 rounded-box bg-base-200 p-3 text-sm">
          <Markdown source={source} />
        </div>
      )}
    </div>
  );
}
