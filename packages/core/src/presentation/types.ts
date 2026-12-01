import { z } from "zod";

/** The skill the worker follows. It is the user's own, installed in their global skill folder, and the factory never ships a copy. */
export const DECK_SKILL = "mantis-client-deck";
export const WORKER_AGENT = "presentation-worker";

export const DECK_LANGUAGES = ["he", "en"] as const;

/** One chosen document: an entry of the library, and the file in it when the entry is a folder. */
export const DocumentPickSchema = z.object({ ref: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/), path: z.string().min(1).max(600).optional() }).strict();
export type DocumentPick = z.infer<typeof DocumentPickSchema>;

export const DOCUMENT_LIMITS = { count: 40, fileBytes: 25 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 } as const;

export const DeckMetaSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  company: z.string().min(1).max(120),
  website: z.string().max(300),
  meeting: z.string().max(200),
  /** What the deck is about, in a few words: documents are ranked by it. Optional, so older decks load as they were. */
  topic: z.string().max(200).optional(),
  date: z.string().max(60),
  language: z.enum(DECK_LANGUAGES),
  /** The chat conversation behind this deck, once the first turn has started. */
  conversation: z.string().nullable(),
  brand_approved: z.boolean(),
  template_approved: z.boolean(),
  /** The slide plan was approved. Optional: a deck made before plans existed has none, and is never moved back a step by this. */
  plan_approved: z.boolean().optional(),
  /** The person changed the plan in the factory, and the worker has not been told yet. */
  plan_edited: z.boolean().optional(),
  /** The person changed the brand in the factory, and the worker has not been told yet. */
  brand_edited: z.boolean().optional(),
  /** The documents the person chose from the reference library. Optional, so a deck made before this existed loads as it was. */
  documents: z.array(DocumentPickSchema).max(200).optional(),
  /** The person chose or changed documents, and the worker has not been told yet. */
  documents_edited: z.boolean().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type DeckMeta = z.infer<typeof DeckMetaSchema>;

export const DECK_STAGES = ["company", "brand", "template", "plan", "content"] as const;
export type DeckStage = (typeof DECK_STAGES)[number];

/** What the person types into the new-deck form. The worker is told all of it in its first message, so it never has to ask again. */
export const NewDeckSchema = z
  .object({
    company: z.string().trim().min(1).max(120),
    website: z.string().trim().max(300).default(""),
    meeting: z.string().trim().max(200).default(""),
    topic: z.string().trim().max(200).default(""),
    date: z.string().trim().max(60).default(""),
    language: z.enum(DECK_LANGUAGES).default("he"),
  })
  .strict();
export type NewDeckInput = z.input<typeof NewDeckSchema>;

/** The gates in the skill that wait for a person. An `approve` question names the one it is for, and the answer is recorded against it. */
export const GATES = ["brand", "template", "plan"] as const;
export type Gate = (typeof GATES)[number];

const OptionSchema = z.union([z.string().min(1).max(200), z.object({ label: z.string().min(1).max(200), description: z.string().max(400).optional() })]);

/**
 * One question the worker puts to the person, in a fenced `ask` block at the end of its message.
 * `claude -p` cannot stop and wait for an answer, so a turn ends with the question and the next turn starts with the answer.
 */
export const AskSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("single"), question: z.string().min(1).max(600), options: z.array(OptionSchema).min(2).max(12), allowOther: z.boolean().optional() }),
  z.object({ type: z.literal("multi"), question: z.string().min(1).max(600), options: z.array(OptionSchema).min(2).max(12), allowOther: z.boolean().optional() }),
  z.object({ type: z.literal("text"), question: z.string().min(1).max(600), placeholder: z.string().max(200).optional() }),
  z.object({
    type: z.literal("approve"),
    question: z.string().min(1).max(600),
    gate: z.enum(GATES),
    /** A file in the deck folder to look at before answering, such as the brand book page or the contact sheet. */
    preview: z.string().max(300).optional(),
  }),
  /** The worker wants the person to choose the documents the deck draws on, from the reference library. `topic` seeds the search. */
  z.object({ type: z.literal("documents"), question: z.string().min(1).max(600), topic: z.string().max(200).optional() }),
]);
export type Ask = z.infer<typeof AskSchema>;
export type AskOption = { label: string; description?: string };

export type DeckFileKind = "deck" | "draft" | "brand-book" | "contact-sheet" | "image" | "page";
export interface DeckFile {
  /** Relative to the deck folder, with forward slashes. */
  path: string;
  kind: DeckFileKind;
  bytes: number;
  modified: string;
}

/** The worker is at it. Kept by the server, so it is true after a reload and for whoever else looks. */
export interface DeckWorking {
  /** When this turn started. */
  since: string;
  /** The tool in use right now, by its name, or null between tools. */
  activity: string | null;
}

export interface DeckState {
  stage: DeckStage;
  files: DeckFile[];
  /** The draft versions, oldest first, such as `drafts/deck-v2.0.html`. */
  versions: string[];
  /** Null when the worker is idle. */
  working: DeckWorking | null;
}

export interface DeckMessage {
  role: "user" | "assistant";
  /** What a person reads. For the worker this is its message without the `ask` block. */
  text: string;
  at: string;
  /** The open question, only on the last message and only while no answer has been given. */
  ask?: Ask | null;
}

export type PresentationEvent = import("../chat/types").ChatEvent | { type: "ask"; ask: Ask } | { type: "deck"; deck: DeckMeta; state: DeckState };
