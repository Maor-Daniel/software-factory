import { z } from "zod";
import { PROJECT_NAME } from "../schemas";

export const CRITIQUE_RUN_ID = /^fx-[0-9a-f]{8}$/;
export const FEATURE_ID = /^[a-z0-9][a-z0-9-]{0,60}$/;
export const CRITIQUE_FINDING_ID = /^[a-z0-9][a-z0-9-]{0,60}-[0-9]{1,3}$/;

export const MAX_TOP_FEATURES = 12;
export const MAX_CHILDREN = 8;
export const MAX_PATHS = 12;
export const MAX_CRITIQUE_FINDINGS = 15;
/** How many findings one pick may name. The board form sends their ids in one short prompt, so this keeps it well inside the prompt limit. */
export const MAX_PICKED = 40;
export const PICK_SCHEMA = "factory-feature-fixes.v1";

export const CRITIQUE_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type CritiqueSeverity = (typeof CRITIQUE_SEVERITIES)[number];

const text = (max: number) => z.string().trim().min(1).max(max);

/** A small feature nested in a big one. Features are two levels at most. */
export const ChildFeatureSchema = z.object({
  id: z.string().regex(FEATURE_ID),
  title: text(120),
  summary: text(400),
  paths: z.array(text(300)).min(1).max(MAX_PATHS),
});
export type ChildFeature = z.infer<typeof ChildFeatureSchema>;

export const FeatureSchema = ChildFeatureSchema.extend({ children: z.array(ChildFeatureSchema).max(MAX_CHILDREN).default([]) });
export type Feature = z.infer<typeof FeatureSchema>;

export const DetectionSchema = z.object({
  project: z.string().regex(PROJECT_NAME),
  /** The commit and branch the detection read, so a critique says what it reviewed. */
  commit: z.string().min(1).max(64),
  branch: z.string().max(200).default(""),
  dirty: z.boolean().default(false),
  detected_at: z.string().min(1),
  features: z.array(FeatureSchema).max(MAX_TOP_FEATURES),
  /** The features the person ticked. Nothing is reviewed until they press Run. */
  selected: z.array(z.string().regex(FEATURE_ID)).default([]),
  /** What the last detection changed in an earlier selection. */
  note: z.string().max(400).default(""),
});
export type Detection = z.infer<typeof DetectionSchema>;

export const CritiqueFindingSchema = z.object({
  id: z.string().regex(CRITIQUE_FINDING_ID),
  severity: z.enum(CRITIQUE_SEVERITIES),
  title: text(200),
  /** File and line, with a short quote. */
  evidence: z.string().trim().max(1500).default(""),
  /** False when the finding names no file and line: shown as an unverified suspicion. */
  verified: z.boolean(),
  why: text(1200),
  fix: text(1200),
});
export type CritiqueFinding = z.infer<typeof CritiqueFindingSchema>;

export const FEATURE_RUN_STATUSES = ["pending", "running", "done", "failed"] as const;
export type FeatureRunStatus = (typeof FEATURE_RUN_STATUSES)[number];

export const FeatureCritiqueSchema = z.object({
  feature: z.string().regex(FEATURE_ID),
  title: z.string().max(120),
  status: z.enum(FEATURE_RUN_STATUSES),
  scope: z.string().max(600).default(""),
  findings: z.array(CritiqueFindingSchema).max(MAX_CRITIQUE_FINDINGS).default([]),
  error: z.string().max(800).optional(),
  cost: z.number().min(0).default(0),
});
export type FeatureCritique = z.infer<typeof FeatureCritiqueSchema>;

export const INTENT_SCHEMA = "factory-feature-intent.v1";
export const MAX_INTENT_QUESTIONS = 5;
/** How many questions the person may ask in one send, and in all for one run. */
export const MAX_ASK_PER_SEND = 5;
export const MAX_ASKED = 20;
/** The critiquer's own questions are numbered by the code, and so are the person's. */
export const INTENT_QUESTION_ID = /^q-[1-5]$/;
export const ASKED_ID = /^a-[0-9]{1,2}$/;
/** What a field of the intent may hold. The popup's own fields stop at the same numbers, so an honest send is never refused. */
export const INTENT_LIMITS = { goal: 800, details: 1500, question: 300, guess: 300, answer: 500, asked: 300, reply: 3000 } as const;

/** Where the intent is: the critiquer is reading the code, it waits for the person, the person sent it, the person skipped it, or preparing it failed. */
export const INTENT_STATUSES = ["preparing", "awaiting", "confirmed", "skipped", "failed"] as const;
export type IntentStatus = (typeof INTENT_STATUSES)[number];

/** A question the critiquer cannot answer from the code, with what it would assume, and the person's answer once they send one. */
export const IntentQuestionSchema = z.object({
  id: z.string().regex(INTENT_QUESTION_ID),
  question: text(INTENT_LIMITS.question),
  guess: z.string().trim().max(INTENT_LIMITS.guess).default(""),
  answer: z.string().trim().max(INTENT_LIMITS.answer).default(""),
});
export type IntentQuestion = z.infer<typeof IntentQuestionSchema>;

/** A question the person asked about the app, and the read-only answer it got. */
export const AskedQuestionSchema = z.object({
  id: z.string().regex(ASKED_ID),
  question: text(INTENT_LIMITS.asked),
  status: z.enum(["pending", "answered", "failed"]),
  answer: z.string().trim().max(INTENT_LIMITS.reply).default(""),
  error: z.string().max(400).optional(),
});
export type AskedQuestion = z.infer<typeof AskedQuestionSchema>;

/** What the person is trying to achieve, which every review of the run is measured against. */
export const IntentSchema = z.object({
  status: z.enum(INTENT_STATUSES),
  /** What the critiquer guessed the end goal is. Kept, so the page can show what the person changed. */
  guess: z.string().trim().max(INTENT_LIMITS.goal).default(""),
  /** The end goal the reviews use: the guess until the person sends their own. */
  goal: z.string().trim().max(INTENT_LIMITS.goal).default(""),
  details: z.string().trim().max(INTENT_LIMITS.details).default(""),
  questions: z.array(IntentQuestionSchema).max(MAX_INTENT_QUESTIONS).default([]),
  asked: z.array(AskedQuestionSchema).max(MAX_ASKED).default([]),
  cost: z.number().min(0).default(0),
  confirmed_at: z.string().optional(),
  error: z.string().max(800).optional(),
});
export type CritiqueIntent = z.infer<typeof IntentSchema>;

export const CritiqueRunSchema = z.object({
  id: z.string().regex(CRITIQUE_RUN_ID),
  project: z.string().regex(PROJECT_NAME),
  commit: z.string().min(1).max(64),
  created_at: z.string().min(1),
  critiques: z.array(FeatureCritiqueSchema).min(1).max(MAX_TOP_FEATURES * (MAX_CHILDREN + 1)),
  /** CritiqueFinding id to the item made from it. A finding in here is never sent twice. */
  sent: z.record(z.string(), z.string()).default({}),
  /** Set when a pick said to start the plan of the new items too. */
  started: z.array(z.string()).default([]),
  board: z.string().max(40).optional(),
  /** Absent on a run made before the intent step existed, which was reviewed on an assumed goal. */
  intent: IntentSchema.optional(),
  /** The run this one was made from, when the person asked to review again with a changed intent. */
  from: z.string().regex(CRITIQUE_RUN_ID).optional(),
});
export type CritiqueRun = z.infer<typeof CritiqueRunSchema>;

/** The answer of a pick, read from the board: the run it was made for, the finding ids, and whether to start the plans. */
export const FixPickSchema = z.object({
  schema: z.literal(PICK_SCHEMA),
  run: z.string().regex(CRITIQUE_RUN_ID),
  start: z.boolean().default(false),
  items: z.array(z.string().regex(CRITIQUE_FINDING_ID)).min(1).max(MAX_PICKED),
});
export type FixPick = z.infer<typeof FixPickSchema>;

/**
 * What the intent form of the popup sends: the run it was made for, the goal and details as the person left them, an answer for each of the critiquer's questions,
 * the questions the person asks, and whether to review the features again. Everything in it is the person's own words, and the factory checks it against the stored run.
 */
export const IntentSubmitSchema = z.object({
  schema: z.literal(INTENT_SCHEMA),
  run: z.string().regex(CRITIQUE_RUN_ID),
  goal: z.string().trim().max(INTENT_LIMITS.goal).default(""),
  details: z.string().trim().max(INTENT_LIMITS.details).default(""),
  answers: z.array(z.object({ id: z.string().regex(INTENT_QUESTION_ID), answer: z.string().trim().max(INTENT_LIMITS.answer) })).max(MAX_INTENT_QUESTIONS).default([]),
  ask: z.array(z.string().trim().min(1).max(INTENT_LIMITS.asked)).max(MAX_ASK_PER_SEND).default([]),
  /** Review the run's features again with this intent, as a new run. It means something only for a run whose reviews were already made. */
  rereview: z.boolean().default(false),
});
export type IntentSubmit = z.infer<typeof IntentSubmitSchema>;

const SLUG_LIMIT = 40;
/** A feature id from the path it lives in: `app/auth/session.ts` becomes `app-auth-session`. Not invented by the model, so a second detection keeps it. */
export function slugOfPath(p: string): string {
  const base = p.replace(/\\/g, "/").replace(/\.[A-Za-z0-9]+$/, "").replace(/^\.\//, "");
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SLUG_LIMIT).replace(/-+$/g, "");
  return slug === "" ? "root" : slug;
}

/** Every feature, big and nested, flat, with the big one a nested feature belongs to. */
export function flattenFeatures(features: Feature[]): { feature: ChildFeature; parent: string | null }[] {
  return features.flatMap((f) => [{ feature: f, parent: null }, ...f.children.map((c) => ({ feature: c, parent: f.id }))]);
}
