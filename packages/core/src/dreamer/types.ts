import { z } from "zod";
import type { ChatEvent } from "../chat/types";
import type { Ask } from "../presentation/types";

export const DREAMER_AGENT = "dreamer";

/** What the guided discovery covers, in the order it is usually asked. The order is a default: the worker may skip what is already clear. */
export const DREAM_TOPICS = ["problem", "users", "outcome", "data", "where", "scale", "constraints"] as const;
export type DreamTopic = (typeof DREAM_TOPICS)[number];
export const isDreamTopic = (v: string): v is DreamTopic => (DREAM_TOPICS as readonly string[]).includes(v);

/** `covered` is what the person said. `assumed` is a default the worker proposed because the person was not sure. */
export const COVERAGE_STATES = ["open", "covered", "assumed"] as const;
export type Coverage = (typeof COVERAGE_STATES)[number];
export type CoverageMap = Record<DreamTopic, Coverage>;

export const emptyCoverage = (): CoverageMap => ({ problem: "open", users: "open", outcome: "open", data: "open", where: "open", scale: "open", constraints: "open" });

/** The phrase the "Not sure, suggest something" button sends. The agent prompt knows it. */
export const NOT_SURE_PHRASE = "Not sure, suggest something.";

/** A text the model wrote, cut to length instead of refused: a long field should not throw the whole update away. */
const clip = (max: number) => z.string().transform((s) => s.trim().slice(0, max));
const list = (items: number, max: number) => z.array(clip(max)).transform((a) => a.filter((s) => s !== "").slice(0, items));

const BriefFields = {
  title: clip(120),
  /** What the system would be, in a few sentences. */
  summary: clip(1500),
  problem: clip(1000),
  users: clip(1000),
  outcome: clip(1000),
  data: clip(1000),
  where: clip(1000),
  scale: clip(1000),
  constraints: clip(1000),
  open_questions: list(8, 300),
};
export const DreamBriefSchema = z.object(BriefFields).strict();
export type DreamBrief = z.infer<typeof DreamBriefSchema>;
/** What the worker may change in one turn: only the fields it names. */
export const BriefPatchSchema = z.object(BriefFields).partial();

export const emptyBrief = (): DreamBrief => ({ title: "", summary: "", problem: "", users: "", outcome: "", data: "", where: "", scale: "", constraints: "", open_questions: [] });

export const FEASIBILITY_VERDICTS = ["feasible", "feasible-with-conditions", "unclear", "not-feasible"] as const;
export type FeasibilityVerdict = (typeof FEASIBILITY_VERDICTS)[number];

export const FeasibilitySchema = z.object({
  verdict: z.enum(FEASIBILITY_VERDICTS),
  reasons: list(8, 400),
  risks: list(8, 400),
  assumptions: list(8, 400),
  next_checks: list(8, 400),
});
export type Feasibility = z.infer<typeof FeasibilitySchema>;

/** What the worker puts in the fenced `dream` block at the end of a message. */
export const DreamUpdateSchema = z.object({
  /** The topic the question at the end of this message is about. */
  topic: z.string().optional(),
  coverage: z.record(z.string(), z.string()).optional(),
  brief: BriefPatchSchema.optional(),
  feasibility: FeasibilitySchema.nullable().optional(),
  ready: z.boolean().optional(),
});
export type DreamUpdate = z.infer<typeof DreamUpdateSchema>;

export const DREAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const DreamMetaSchema = z.object({
  id: z.string().regex(DREAM_ID),
  title: z.string(),
  /** The chat conversation behind this dream. It is made with the dream, because the opening is kept in it. */
  conversation: z.string(),
  coverage: z.record(z.enum(DREAM_TOPICS), z.enum(COVERAGE_STATES)).refine((c) => DREAM_TOPICS.every((t) => c[t] !== undefined), "every topic needs a state").transform((c) => c as CoverageMap),
  brief: DreamBriefSchema,
  feasibility: FeasibilitySchema.nullable(),
  ready: z.boolean(),
  /** The topics a question was asked about, in order, so a repeat can be told from a first question. */
  asked: z.array(z.enum(DREAM_TOPICS)),
  promoted: z.object({ item: z.string(), project: z.string(), at: z.string() }).nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type DreamMeta = z.infer<typeof DreamMetaSchema>;

/** What the person sees of a message: the worker's text without its fenced blocks. */
export interface DreamMessage {
  role: "user" | "assistant";
  text: string;
  at: string;
  /** The open question, only on the last message. */
  ask?: Ask | null;
}

export type DreamEvent = ChatEvent | { type: "ask"; ask: Ask } | { type: "dream"; dream: DreamMeta; problem: string | null };

export const PromoteSchema = z
  .object({
    project: z.string().trim().min(1).max(100),
    title: z.string().trim().min(1).max(200),
    idea: z.string().trim().min(1).max(20_000),
    /** Names of skills the worker should follow, as in a new item. */
    skills: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
    start: z.boolean().default(false),
  })
  .strict();
export type PromoteInput = z.input<typeof PromoteSchema>;
