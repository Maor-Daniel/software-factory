import { z } from "zod";

export const INTERVIEW_ID = /^iv-[0-9a-f]{8}$/;
export const STAGES = ["frame", "discover", "shape", "draft"] as const;
export type Stage = (typeof STAGES)[number];
export const INTERVIEW_STATUSES = ["idle", "thinking", "failed"] as const;

/** What the person and the model may fill, and what is kept. The prompt asks for the same limits, and the code enforces them. */
export const MAX_QUESTIONS = 3;
export const MAX_TURNS_PER_STAGE = 12;
export const MAX_INTERVIEW_MESSAGES = 200;
export const WINDOW_MESSAGES = 12;
export const MAX_ANSWER_CHARS = 4000;
export const MAX_FINDINGS = 40;

const line = (n: number) => z.string().max(n);
const list = (n = 12, len = 300) => z.array(line(len)).max(n).default([]);

export const BriefSchema = z.object({
  purpose: line(600).default(""),
  audience: line(600).default(""),
  key_message: line(600).default(""),
  /** What the audience should do or decide afterwards. */
  action: line(400).default(""),
  /** Time slot and format. */
  format: line(300).default(""),
  tone: line(200).default(""),
  must_include: list(),
  must_avoid: list(),
  /** What may not be shown, such as customer names or internal scores. The worker must obey it. */
  do_not_show: list(),
  outline: z
    .array(z.object({ title: line(200), points: list(8, 300), sources: list(6, 200) }))
    .max(30)
    .default([]),
  /** A number or claim, and the file (with page or line) it came from. */
  facts: z.array(z.object({ text: line(400), source: line(300).default("") })).max(40).default([]),
  assumptions: list(),
  open_items: list(),
  /** What the audience is likely to ask. */
  hard_questions: list(8, 300),
});
export type Brief = z.infer<typeof BriefSchema>;
export const EMPTY_BRIEF: Brief = BriefSchema.parse({});

export const QuestionSchema = z.object({
  id: line(40),
  text: line(500),
  /** Why it is asked, in a few words. */
  why: line(300).default(""),
  options: z.array(line(200)).max(6).default([]),
});
export type Question = z.infer<typeof QuestionSchema>;

export const InterviewFindingSchema = z.object({ path: line(500), summary: line(600) });

/** What the model answers with, each turn. The brief is the whole brief, not a change to it. */
export const AnswerSchema = z.object({
  reply: line(4000),
  questions: z.array(QuestionSchema).default([]),
  findings: z.array(InterviewFindingSchema).default([]),
  brief: BriefSchema,
  stage: z.enum(STAGES),
});
export type Answer = z.infer<typeof AnswerSchema>;

export const MessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  text: line(MAX_ANSWER_CHARS + 200),
  /** Only on an assistant message: what it asked. */
  questions: z.array(QuestionSchema).default([]),
  at: z.string(),
});
export type Message = z.infer<typeof MessageSchema>;

export const InterviewSchema = z.object({
  id: z.string().regex(INTERVIEW_ID),
  entry: z.string().regex(/^n-[0-9a-f]{8}$/),
  agent: z.string().nullable().default(null),
  skills: z.array(z.string()).default([]),
  stage: z.enum(STAGES).default("frame"),
  turns_in_stage: z.number().int().nonnegative().default(0),
  brief: BriefSchema.default(EMPTY_BRIEF),
  messages: z.array(MessageSchema).default([]),
  status: z.enum(INTERVIEW_STATUSES).default("idle"),
  error: z.string().nullable().default(null),
  /** The worker made from this interview, when there is one. */
  worker: z.string().nullable().default(null),
  cost_usd: z.number().nonnegative().default(0),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Interview = z.infer<typeof InterviewSchema>;

/** A file the model read, with what it found. The fingerprint is the service's own, so a changed file is read again. */
export interface Finding {
  path: string;
  summary: string;
  fingerprint: string;
}

export interface Readiness {
  purpose: boolean;
  audience: boolean;
  message: boolean;
  outline: boolean;
  sources: boolean;
  /** The first four are filled. Sources do not hold it back. */
  ready: boolean;
}

export interface InterviewView extends Interview {
  readiness: Readiness;
  /** The files the interview can read, and whether the model has read each. */
  material: { name: string; bytes: number; read: boolean; summary: string | null; source: "entry" | "reference" }[];
}

export interface InterviewInput {
  agent?: string | null;
  skills?: string[];
  /** What the person already knows they want to show. */
  goal?: string;
}

/** The JSON schema `claude --json-schema` is given. Kept by hand, small, and checked by the zod schema on the way back. */
export const ANSWER_JSON_SCHEMA = {
  type: "object",
  required: ["reply", "questions", "findings", "brief", "stage"],
  properties: {
    reply: { type: "string" },
    stage: { type: "string", enum: [...STAGES] },
    questions: {
      type: "array",
      maxItems: MAX_QUESTIONS,
      items: { type: "object", required: ["id", "text"], properties: { id: { type: "string" }, text: { type: "string" }, why: { type: "string" }, options: { type: "array", items: { type: "string" }, maxItems: 6 } } },
    },
    findings: { type: "array", items: { type: "object", required: ["path", "summary"], properties: { path: { type: "string" }, summary: { type: "string" } } } },
    brief: {
      type: "object",
      properties: {
        purpose: { type: "string" },
        audience: { type: "string" },
        key_message: { type: "string" },
        action: { type: "string" },
        format: { type: "string" },
        tone: { type: "string" },
        must_include: { type: "array", items: { type: "string" } },
        must_avoid: { type: "array", items: { type: "string" } },
        do_not_show: { type: "array", items: { type: "string" } },
        outline: { type: "array", items: { type: "object", required: ["title"], properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" } }, sources: { type: "array", items: { type: "string" } } } } },
        facts: { type: "array", items: { type: "object", required: ["text"], properties: { text: { type: "string" }, source: { type: "string" } } } },
        assumptions: { type: "array", items: { type: "string" } },
        open_items: { type: "array", items: { type: "string" } },
        hard_questions: { type: "array", items: { type: "string" } },
      },
    },
  },
} as const;
