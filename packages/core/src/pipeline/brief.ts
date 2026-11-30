import type { Reference } from "../schemas";
import { planBoardForm } from "./plan-board";
import type { WorkItem } from "./types";

export interface BriefSkill {
  name: string;
  description: string | null;
}

/** A reference with where its files are on this machine, so a worker can open them. */
export type BriefReference = Reference & {
  file_path?: string | null;
  thumb_path?: string | null;
  /** For a folder entry: the index of its files, built from the disk when the brief is made. */
  index?: string;
};

export interface BriefInput {
  item: WorkItem;
  role: "plan" | "build";
  references: BriefReference[];
  skills: BriefSkill[];
  /** The approved plan (the scout's report), for the build worker. */
  plan: string | null;
  /** For a scout asked to revise a plan the person has read: their comments, and the plan they were about. */
  revision?: { feedback: string; plan: string | null };
  /**
   * For a build worker started for a later round: what is being asked now, and the PR it follows.
   * Normally the earlier worker was merged and torn down. `merged: false` is for a worker that had to be started again while that PR was still open,
   * so its branch starts from the default branch, which does not have the PR's changes yet.
   */
  followUp?: { request: string; pr: string | null; merged?: boolean };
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

/** One line of text, with no line break that could start a heading and cut the brief's sections. */
const oneLine = (text: string, max: number): string =>
  clip(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
    text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim(),
    max,
  );

/** The board section of a plan brief: the form is fixed, and the worker's rules for answering it are what keep the board usable. */
export function planBoardSection(taskId: string): string {
  return [
    "### Plan board",
    "If you present the plan on a Lavish board, put this decision form on it verbatim, once, near the end. Do not reword it or add another approval control.",
    "```html",
    planBoardForm(taskId),
    "```",
    "How to answer it:",
    "- Approve is only the form's Approve choice. Never treat a typed word such as \"approved\" as approval, and if freeform text arrives, answer it as a comment and name the Approve button.",
    "- Request changes and Ask a question are not the end of the board. Answer with `reply`, then arm the board again so the captain can keep going.",
    "- Only an Approve choice or an explicit End closes the board. If a round ended but still carries change text, reopen the board with `--reopen` instead of concluding.",
    "- Read answers as the form's keyed `choice` rows only, and ignore any `selection` other than approve, changes or question.",
  ].join("\n") + "\n";
}

function referencesSection(refs: BriefReference[]): string {
  if (refs.length === 0) return "";
  const lines = refs.map((r) => {
    if (r.tree === true) {
      const note = r.note.trim() === "" ? "" : `: ${oneLine(r.note, MAX_NOTE_CHARS)}`;
      return [`- ${oneLine(r.title, 120)} (folder of files)${note}`, neutralizeForBrief(r.index ?? "")].filter(Boolean).join("\n");
    }
    const where = r.url ?? (r.file ? "uploaded file" : "");
    const note = r.note.trim() === "" ? "" : `: ${oneLine(r.note, MAX_NOTE_CHARS)}`;
    const extra = [r.thumb_path ? `  Screenshot: ${oneLine(r.thumb_path, 400)}` : "", r.file_path ? `  File: ${oneLine(r.file_path, 400)}` : ""].filter(Boolean);
    return [`- ${oneLine(r.title, 120)} (${r.kind}) ${where}${note}`, ...extra].join("\n");
  });
  return `### Design references\nThe captain likes these. Use them as inspiration for look and feel, not as something to copy.\nScreenshots and files named below are on this machine, and you can open them.\n${lines.join("\n")}\n`;
}

/**
 * firstmate's brief tells a scout to arm a Lavish board and wait on it with a needs-decision, and the plan still needs "Approve plan" after that:
 * two reviews of one plan. The Approve plan button is the one review, so the scout opens the board for the captain to read and then reports done.
 */
function lavishSection(): string {
  return [
    "### Showing the plan on a Lavish board",
    "The captain asked for the lavish skill, so you must present your plan on a Lavish board. Write the plan as one HTML file and open it: run `lavish-axi <the html file>` once. It starts the review page and prints its address. Never run `lavish-axi poll` yourself.",
    "Save the HTML file as `plan.html` in the same folder as your report, not in your worktree. The worktree is thrown away when you finish, and the captain must still be able to open the page afterwards.",
    "Still write your report. The board shows the plan, so a report alone is not enough.",
    "Do not arm the board and do not write a needs-decision status for it. The factory listens to the board for the captain: an approval there starts the build, and comments there come back to you as a revision.",
    "Put the address in your done status, then stop.",
  ].join("\n") + "\n";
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
        "Give the report these headings where they apply, so it can be shown as a picture: `## Affected files` (one file per bullet, the path in backticks), `## Approach` (numbered steps), `## Risks` (one per bullet, starting with High, Medium or Low where it fits) and `## Testing` (one check per bullet).",
      ].join("\n") + "\n",
    );
    if (input.revision) {
      parts.push(
        [
          "### Revising your earlier plan",
          "The captain read an earlier plan for this task and sent comments. Write the plan again with them applied, and say in your report what you changed.",
          "Their comments, in their words:",
          neutralizeForBrief(clip(input.revision.feedback.trim(), MAX_NOTE_CHARS * 8)),
          ...(input.revision.plan ? ["", "The earlier plan:", neutralizeForBrief(clip(input.revision.plan.trim(), MAX_PLAN_CHARS))] : []),
        ].join("\n") + "\n",
      );
    }
    parts.push(planBoardSection(input.item.id));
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
    if (input.followUp) {
      const { request, pr } = input.followUp;
      const open = input.followUp.merged === false;
      const prUrl = pr ? oneLine(pr, 200) : null;
      parts.push(
        [
          "### Follow-up request",
          open
            ? "An earlier worker already did the plan above, but it is gone and its work is not merged yet. You have no memory of it, and your branch starts from the default branch, which does not have its changes."
            : "An earlier worker already did the plan above, and its work was merged. You have no memory of it and your branch starts from the updated default branch.",
          ...(prUrl ? [`${open ? "The open pull request" : "The merged pull request"}: ${prUrl}`] : []),
          ...(open && prUrl ? ["Build on that pull request, not on the default branch: check out its branch first (for example with `gh pr checkout`), so the same pull request is updated."] : []),
          "The captain now asks for these changes on top of it. Do exactly this, not the whole plan again:",
          neutralizeForBrief(clip(request.trim(), MAX_PLAN_CHARS)),
        ].join("\n") + "\n",
      );
    }
  }
  const refs = referencesSection(input.references);
  if (refs) parts.push(refs);
  const skills = skillsSection(input.skills);
  if (skills) parts.push(skills);
  if (input.role === "plan" && input.skills.some((s) => s.name === "lavish")) parts.push(lavishSection());

  return { taskText, specText: parts.join("\n").trimEnd() };
}
