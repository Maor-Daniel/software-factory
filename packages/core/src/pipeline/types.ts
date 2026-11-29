import { z } from "zod";
import { PROJECT_NAME, STAGE_IDS } from "../schemas";

export type StageId = (typeof STAGE_IDS)[number];

export const ITEM_ID = /^w-[0-9a-f]{8}$/;
export const PROGRAM_ID = /^pg-[0-9a-f]{8}$/;

/** The most characters an item's idea can hold. Nothing technical forces it: the brief goes to firstmate as a file. A named constant so it can be raised again. */
export const MAX_ITEM_IDEA_CHARS = 60_000;

/** A unit of work that moves through the pipeline stages. */
export const WorkItemSchema = z.object({
  id: z.string().regex(ITEM_ID),
  project: z.string().regex(PROJECT_NAME),
  title: z.string().trim().min(1).max(200),
  /** The user's own ask, passed to the worker as the captain's intent. */
  idea: z.string().trim().min(1).max(MAX_ITEM_IDEA_CHARS),
  /** Reference ids from the references library. */
  references: z.array(z.string()).default([]),
  /** Names of skills the worker should follow. */
  skills: z.array(z.string()).default([]),
  /** Set when a chunk of a program launched this item. */
  program: z.object({ id: z.string().regex(PROGRAM_ID), chunk: z.string().min(1).max(40) }).optional(),
  created_at: z.string().min(1),
});
export type WorkItem = z.infer<typeof WorkItemSchema>;

export const STAGE_STATUSES = ["pending", "awaiting-approval", "running", "needs-human", "done", "failed"] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];

/**
 * Events are facts about the pipeline, written by the factory.
 * They never carry a worker's verbatim status text: `detail` is always text the factory wrote itself.
 */
export const StageEventSchema = z.discriminatedUnion("type", [
  z.object({
    ts: z.string(),
    type: z.literal("stage.status"),
    stage: z.enum(STAGE_IDS),
    status: z.enum(STAGE_STATUSES),
    detail: z.string().max(300).optional(),
    /** The firstmate task doing the work. */
    task: z.string().optional(),
    /** Gate decision key (nm-<run>-<step>) while a no-mistakes gate waits for a human. */
    gate_key: z.string().optional(),
    pr: z.string().optional(),
    /** The change happened outside the factory (for example someone merged the PR on GitHub). */
    external: z.boolean().optional(),
  }),
  z.object({
    ts: z.string(),
    type: z.literal("approval"),
    stage: z.enum(STAGE_IDS),
    decision: z.enum(["approved", "rejected", "reopened"]),
    reason: z.string().max(500).optional(),
  }),
  z.object({ ts: z.string(), type: z.literal("note"), text: z.string().max(500) }),
  /** The person asked for more changes after CI/CD. Build, Gate, PR & CI and Merge run again as this round. The request text is kept in requests/<round>.md. */
  z.object({ ts: z.string(), type: z.literal("round.started"), round: z.number().int().min(2), task: z.string() }),
]);
export type StageEvent = z.infer<typeof StageEventSchema>;

/** A stage event before it gets a timestamp. */
export type StageEventInput =
  | Omit<Extract<StageEvent, { type: "stage.status" }>, "ts">
  | Omit<Extract<StageEvent, { type: "approval" }>, "ts">
  | Omit<Extract<StageEvent, { type: "note" }>, "ts">
  | Omit<Extract<StageEvent, { type: "round.started" }>, "ts">;

export interface StageState {
  status: StageStatus;
  detail: string | null;
  task: string | null;
  gate_key: string | null;
  /** A human approved entering this stage. */
  approved: boolean;
  since: string | null;
}

export interface ItemState {
  /** Round 1 is the first pass. Each request for changes after CI/CD starts the next round. */
  round: number;
  stages: Record<StageId, StageState>;
  /** The first stage that is not done, or null when the whole pipeline is done. */
  current: StageId | null;
  pr: string | null;
  /** A human rejected a stage; nothing moves until it is reopened. */
  stopped: boolean;
  /** The stage that was rejected, while the item is stopped. Only that stage can be reopened. */
  rejected: StageId | null;
}

/** Task ids used for firstmate: the plan scout, and the build worker of a round. Round 1 keeps the plain `-build` id, later rounds that start a new worker get `-build-N`. */
export function taskIdFor(itemId: string, role: "plan" | "build", round = 1): string {
  return role === "build" && round > 1 ? `${itemId}-build-${round}` : `${itemId}-${role}`;
}

const TASK_ID = /^(w-[0-9a-f]{8})-(plan|build(?:-([2-9]|[1-9]\d+))?)$/;

export function parseTaskId(task: string): { itemId: string; role: "plan" | "build"; round: number } | null {
  const m = TASK_ID.exec(task);
  return m ? { itemId: m[1] as string, role: m[2]?.startsWith("plan") ? "plan" : "build", round: m[3] ? Number(m[3]) : 1 } : null;
}
