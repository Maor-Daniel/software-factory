import type { Reference } from "../schemas";
import type { WorkItem } from "./types";

export interface BriefSkill {
  name: string;
  description: string | null;
}

export interface BriefInput {
  item: WorkItem;
  role: "plan" | "build";
  references: Reference[];
  skills: BriefSkill[];
  /** The approved plan (the scout's report), for the build worker. */
  plan: string | null;
}

/**
 * firstmate reads a brief's sections itself: a section runs until the next heading of the same or a higher level that is not inside a
 * fenced code block, and the captain's intent and the spec are both level-2 sections. So any `#` or `##` heading inside text we insert would
 * cut the section short (spawn then refuses the "empty" spec), and an unclosed fence would swallow the template's own sections after it.
 * Headings of level 1 and 2 are therefore pushed down to levels 3 and 4, and an open fence is closed.
 */
export function neutralizeForBrief(text: string): string {
  let fence: { marker: string; len: number } | null = null;
  const out: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const run = fenceMatch[1] as string;
      if (!fence) fence = { marker: run[0] as string, len: run.length };
      else if (run[0] === fence.marker && run.length >= fence.len && line.slice(fenceMatch[0].length).trim() === "") fence = null;
      out.push(line);
      continue;
    }
    if (!fence) {
      const heading = /^( {0,3})(#{1,2})(?=\s|$)/.exec(line);
      if (heading) {
        out.push(`${heading[1]}##${line.slice((heading[1] as string).length)}`);
        continue;
      }
    }
    out.push(line);
  }
  if (fence) out.push(fence.marker.repeat(fence.len));
  return out.join("\n");
}

const MAX_PLAN_CHARS = 20_000;
const MAX_NOTE_CHARS = 300;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}...` : text);

function referencesSection(refs: Reference[]): string {
  if (refs.length === 0) return "";
  const lines = refs.map((r) => {
    const where = r.url ?? (r.file ? `uploaded file ${r.file}` : "");
    const note = r.note.trim() === "" ? "" : `: ${clip(r.note.replace(/\s+/g, " ").trim(), MAX_NOTE_CHARS)}`;
    return `- ${r.title} (${r.kind}) ${where}${note}`;
  });
  return `### Design references\nThe captain likes these. Use them as inspiration for look and feel, not as something to copy.\n${lines.join("\n")}\n`;
}

function skillsSection(skills: BriefSkill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => `- ${s.name}${s.description ? `: ${clip(s.description.replace(/\s+/g, " "), MAX_NOTE_CHARS)}` : ""}`);
  return `### Skills to follow\nRead each skill's SKILL.md before you use it and follow it where it applies.\n${lines.join("\n")}\n`;
}

/**
 * The two texts firstmate's brief template needs.
 * `taskText` is the captain's own ask, with no speaker labels (fm-spawn refuses a brief whose intent opens with one).
 * `specText` is build instructions, which are never the captain's intent.
 */
export function buildBrief(input: BriefInput): { taskText: string; specText: string } {
  const title = input.item.title.replace(/\s+/g, " ").trim();
  const taskText = neutralizeForBrief(`${title}\n\n${input.item.idea}`);

  const parts: string[] = [];
  if (input.role === "plan") {
    parts.push(
      [
        "### What to deliver",
        "Investigate the codebase and write an implementation plan as your report. Do not change any code.",
        "Cover: which files and modules are affected, the approach in order, risks and open questions, and how to test it.",
      ].join("\n") + "\n",
    );
  } else {
    parts.push(
      [
        "### What to deliver",
        "Implement the approved plan below on your branch. Follow the project's existing conventions and run its tests before you finish.",
        "If something in the plan turns out to be wrong, say so with a needs-decision status instead of working around it.",
      ].join("\n") + "\n",
    );
    if (input.plan) {
      parts.push(`### Approved plan\n${neutralizeForBrief(clip(input.plan.trim(), MAX_PLAN_CHARS))}\n`);
    }
  }
  const refs = referencesSection(input.references);
  if (refs) parts.push(refs);
  const skills = skillsSection(input.skills);
  if (skills) parts.push(skills);

  return { taskText, specText: parts.join("\n").trimEnd() };
}
