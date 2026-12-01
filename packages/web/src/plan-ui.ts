/**
 * A scout's plan, read for the person. The plan is Markdown written by a model, so nothing here can be relied on: a section that is not
 * recognised is kept as it was, a heading can be worded in many ways, and every piece of text is handed on as text, never as markup.
 */

export interface PlanItem {
  text: string;
  /** Lines that belong to the item: its sub-bullets and the sentences that follow it. */
  details: string[];
}

export type RiskLevel = "high" | "medium" | "low";

export interface PlanFile {
  /** "" when the item named no path. */
  path: string;
  note: string;
  /** What the file sits in, such as packages/web. */
  module: string;
}

export interface ParsedPlan {
  title: string | null;
  files: PlanFile[];
  /** The approach in order. A plan in parts has one group for each. */
  groups: { title: string; steps: PlanItem[] }[];
  risks: { text: string; details: string[]; level: RiskLevel | null }[];
  tests: PlanItem[];
  /** Sections that were not recognised, kept whole. */
  other: { heading: string; body: string }[];
}

type SectionKind = "files" | "approach" | "risks" | "tests" | "other";

// The order matters: a heading like "Risks and testing" is read as risks, and "Test plan" as tests before it is read as a plan.
const KINDS: [SectionKind, RegExp][] = [
  ["approach", /^\s*(?:part|phase|step|stage)\s+[a-z0-9]+\b/i],
  ["risks", /\b(risks?|open questions?|assumptions?|caveats?|concerns?|unknowns?)\b/i],
  ["tests", /\b(tests?|testing|verif\w*|validat\w*|e2e)\b/i],
  ["files", /\b(affected|files?|modules?|what exists|evidence|touched|areas?)\b/i],
  ["approach", /\b(approach|steps?|implementation|plan|part [a-z0-9]+|phase \d+|changes|design|what to build|deliver\w*)\b/i],
];

export function kindOfHeading(heading: string): SectionKind {
  for (const [kind, re] of KINDS) if (re.test(heading)) return kind;
  return "other";
}

interface Section {
  heading: string;
  level: number;
  body: string[];
}

function sections(md: string): { title: string | null; lead: string[]; sections: Section[] } {
  const out: Section[] = [];
  const lead: string[] = [];
  let title: string | null = null;
  let fence = false;
  let cur: Section | null = null;
  for (const line of md.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const level = (h[1] as string).length;
      const text = h[2] as string;
      // A top level heading before everything else is the plan's title and not a section.
      if (title === null && out.length === 0 && cur === null && level === 1) {
        title = text;
        continue;
      }
      cur = { heading: text, level, body: [] };
      out.push(cur);
      continue;
    }
    (cur ? cur.body : lead).push(line);
  }
  return { title, lead, sections: out };
}

const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;

/** The items of a list, with what hangs off each. Without a list, each paragraph is an item. */
export function planItems(lines: string[]): PlanItem[] {
  const items: PlanItem[] = [];
  let base: number | null = null;
  let fence = false;
  let cur: PlanItem | null = null;
  const paragraphs: string[] = [];
  let gap = false;
  for (const raw of lines) {
    const line = raw.replace(/\t/g, "    ");
    if (/^\s{0,}(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const m = ITEM.exec(line);
    if (m) {
      const indent = (m[1] as string).length;
      if (base === null) base = indent;
      if (indent <= base + 1) {
        cur = { text: (m[2] as string).trim(), details: [] };
        items.push(cur);
      } else cur?.details.push((m[2] as string).trim());
      continue;
    }
    const t = line.trim();
    if (t === "") {
      gap = paragraphs.length > 0;
      continue;
    }
    if (cur) cur.details.push(t);
    else {
      if (gap) paragraphs.push("");
      gap = false;
      paragraphs.push(t);
    }
  }
  if (items.length > 0) return items.filter((i) => i.text !== "");
  return paragraphs.length === 0 ? [] : paragraphs.join("\n").split(/\n\n/).map((p) => ({ text: p, details: [] }));
}

/** The module a path sits in: packages/web for packages/web/src/x.ts, the first folder for others, and "" for a file at the top. */
export function moduleOf(path: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return "";
  return parts[0] === "packages" && parts.length > 2 ? `packages/${parts[1]}` : (parts[0] as string);
}

const PATHISH = /^[\w@.-]+(?:\/[\w@.+-]+)+(?:\.[A-Za-z0-9]+)?(?::\d+(?:-\d+)?)?$|^[\w@-][\w@.-]*\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?$/;

/** A path named in an item, between backticks or at its start, and what the item says about it. */
export function fileOf(item: PlanItem): PlanFile {
  const tick = /`([^`\n]+)`/.exec(item.text);
  const lead = /^([^\s`]+)/.exec(item.text);
  const token = tick && PATHISH.test((tick[1] as string).trim()) ? (tick[1] as string).trim() : lead && PATHISH.test(lead[1] as string) ? (lead[1] as string) : "";
  const note = (token ? item.text.replace(tick && tick[1] === token ? tick[0] : token, "") : item.text).replace(/^[\s:,\-–—]+/, "").replace(/[\s]+/g, " ").trim();
  const path = token.replace(/:\d+(?:-\d+)?$/, "");
  const detail = item.details[0] && note === "" ? item.details[0] : "";
  return { path, note: note || detail, module: moduleOf(path) };
}

export function riskLevel(text: string): RiskLevel | null {
  const m = /^\W{0,3}(?:\*\*)?\W{0,3}\b(high|medium|med|low)\b|\b(high|medium|low)\b[- ](?:risk|severity|impact)|\b(?:risk|severity|impact)\b\W{0,3}\b(high|medium|low)\b/i.exec(text.slice(0, 80));
  const word = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").toLowerCase();
  return word === "high" ? "high" : word === "low" ? "low" : word === "" ? null : "medium";
}

/** A risk that opens with its level ("High: ...") is shown with a badge, so the word is not said twice. */
export function withoutLevel(text: string): string {
  const rest = text.replace(/^\W{0,3}(?:high|medium|med|low)\b\W{0,3}\s*[:\-\u2013\u2014]\s*/i, "").replace(/^\*\*/, "");
  return rest === "" ? text : rest;
}

/** The plan read into the parts a person looks for. It is null when no part could be told apart, so the plan is shown as it was written. */
export function parsePlan(md: string): ParsedPlan | null {
  if (md.trim() === "") return null;
  const parsed = sections(md);
  const plan: ParsedPlan = { title: parsed.title, files: [], groups: [], risks: [], tests: [], other: [] };
  const leadText = parsed.lead.join("\n").trim();
  if (leadText !== "") plan.other.push({ heading: "", body: leadText });
  let recognised = 0;
  for (const s of parsed.sections) {
    const kind = kindOfHeading(s.heading);
    const items = planItems(s.body);
    if (kind === "other" || items.length === 0) {
      const body = s.body.join("\n").trim();
      if (body !== "" || kind === "other") plan.other.push({ heading: s.heading, body });
      continue;
    }
    recognised++;
    if (kind === "files") plan.files.push(...items.map(fileOf));
    else if (kind === "approach") plan.groups.push({ title: s.heading, steps: items });
    else if (kind === "risks") plan.risks.push(...items.map((i) => ({ text: withoutLevel(i.text), details: i.details, level: riskLevel(i.text) })));
    else plan.tests.push(...items);
  }
  return recognised === 0 ? null : plan;
}

/** Files grouped by module, in the order the modules first appear. */
export function groupFiles(files: PlanFile[]): { module: string; files: PlanFile[] }[] {
  const groups = new Map<string, PlanFile[]>();
  for (const f of files) groups.set(f.module, [...(groups.get(f.module) ?? []), f]);
  return [...groups.entries()].map(([module, list]) => ({ module, files: list }));
}
