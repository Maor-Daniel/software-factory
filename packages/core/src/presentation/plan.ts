import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";

/** Where the worker writes its slide plan, inside the deck folder, before it writes any content. */
export const PLAN_FILE = "sources/plan.json";
const MAX_PLAN_BYTES = 400_000;

/** The six stations of the journey map the skill draws between chapters. The plan names a slide's chapter freely: this is only the usual set. */
export const USUAL_CHAPTERS = ["Opening", "Where we are", "What we heard", "The plan", "How we work", "Next steps"] as const;

export const PlanSlideSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/),
  type: z.string().max(40).default("content"),
  title: z.string().min(1).max(160),
  chapter: z.string().max(60).default(""),
  /** Where the slide's facts come from: a file in `sources/documents`, or a few words such as "the person". A slide with none is shown as unsourced. */
  sources: z.array(z.string().min(1).max(300)).max(20).default([]),
  /** The person can leave a slide out. The worker is told, and builds the deck without it. */
  included: z.boolean().default(true),
});
export type PlanSlide = z.infer<typeof PlanSlideSchema>;

export const PlanSchema = z
  .object({ slides: z.array(PlanSlideSchema).min(1).max(200) })
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    plan.slides.forEach((s, i) => {
      if (seen.has(s.id)) ctx.addIssue({ code: "custom", path: ["slides", i, "id"], message: `Two slides have the id ${s.id}` });
      seen.add(s.id);
    });
  });
export type Plan = z.infer<typeof PlanSchema>;

export interface PlanState {
  plan: Plan | null;
  /** Set when the file is there and cannot be used. The page then says so and the person asks the worker to write it again. */
  problem: string | null;
}

/** The plan in a deck folder. The worker wrote it, so it is read like any input: bounded, parsed, validated, and never trusted. */
export async function readPlan(dir: string): Promise<PlanState> {
  const file = path.join(dir, PLAN_FILE);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch {
    return { plan: null, problem: null };
  }
  if (!info.isFile()) return { plan: null, problem: "The plan is not a file" };
  if (info.size > MAX_PLAN_BYTES) return { plan: null, problem: "The plan is too large to show" };
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return { plan: null, problem: "The plan is not valid JSON" };
  }
  const parsed = PlanSchema.safeParse(json);
  if (!parsed.success) return { plan: null, problem: `The plan does not have the expected shape: ${parsed.error.issues[0]?.message ?? "invalid"}` };
  return { plan: parsed.data, problem: null };
}

/** What the person may change in a plan: the order of the slides and which are in. Nothing else, so the page cannot write a slide of its own. */
export const PlanEditsSchema = z.object({ order: z.array(z.string()).min(1).max(200), excluded: z.array(z.string()).max(200).default([]) }).strict();
export type PlanEdits = z.infer<typeof PlanEditsSchema>;

export function applyPlanEdits(plan: Plan, edits: PlanEdits): Plan {
  const byId = new Map(plan.slides.map((s) => [s.id, s]));
  const same = edits.order.length === plan.slides.length && new Set(edits.order).size === edits.order.length && edits.order.every((id) => byId.has(id));
  if (!same) throw new FactoryError("presentation-invalid", "The order must name every slide of the plan once. Reload the plan and try again");
  const out = new Set(edits.excluded);
  for (const id of out) if (!byId.has(id)) throw new FactoryError("presentation-invalid", `There is no slide ${id.slice(0, 60)} in the plan`);
  const slides = edits.order.map((id) => ({ ...(byId.get(id) as PlanSlide), included: !out.has(id) }));
  if (slides.every((s) => !s.included)) throw new FactoryError("presentation-invalid", "Keep at least one slide in the plan");
  return { slides };
}

/** Writes the person's edits into the plan file. Returns the new plan. */
export async function savePlanEdits(dir: string, rawEdits: unknown): Promise<Plan> {
  const edits = PlanEditsSchema.safeParse(rawEdits);
  if (!edits.success) throw new FactoryError("presentation-invalid", "The plan edits are not valid");
  const { plan, problem } = await readPlan(dir);
  if (plan === null) throw new FactoryError("presentation-invalid", problem ?? "There is no plan to change yet");
  const next = applyPlanEdits(plan, edits.data);
  await atomicWrite(path.join(dir, PLAN_FILE), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** The sentence the worker is told once after the person changed the plan, so it builds what they approved. */
export const PLAN_EDITED_NOTE = `Note: the person changed the slide plan in the factory since your last message (${PLAN_FILE}: the order of the slides, and slides they left out have "included": false). Read it again, build the deck in that order, and leave out the slides that are not included.`;
