import { z } from "zod";

/**
 * What `fm-inbox.sh ready` prints: whether a first mate is live and able to take a note.
 * The shape was captured from a real first mate (docs/adapter-contracts.md section 9). Unknown extra fields are ignored.
 */
const ReadySchema = z.object({
  schema: z.literal("fm-primary-ready.v1"),
  lock: z.object({ state: z.string(), pid: z.number().nullable().optional(), live_harness: z.boolean().optional() }),
  wake_consumer: z.object({ state: z.string(), reason: z.string().nullable().optional(), beacon_age_seconds: z.number().nullable().optional() }),
  posture: z.object({ state: z.string() }).optional(),
  can_receive: z.union([z.boolean(), z.literal("unknown")]),
});
export type PrimaryReady = z.infer<typeof ReadySchema>;

/** What `fm-inbox.sh note --json` prints. Exit 3 means saved but not announced, and the JSON is still printed. */
const NoteSchema = z.object({
  schema: z.literal("fm-inbox-note.v1"),
  outcome: z.string(),
  id: z.string().min(1),
  request_id: z.string().nullable().optional(),
  saved: z.boolean(),
  announced: z.boolean().optional(),
});
export type InboxNote = z.infer<typeof NoteSchema>;

/** What `fm-inbox.sh receipts` prints: notes still waiting, notes handled, and the replies the first mate wrote. */
const ReceiptsSchema = z.object({
  schema: z.literal("fm-inbox-receipts.v1"),
  pending: z.array(z.unknown()).default([]),
  handled: z.array(z.unknown()).default([]),
  replies: z
    .array(z.object({ id: z.string(), at: z.union([z.string(), z.number()]).nullable().optional(), body: z.string(), cursor: z.string().nullable().optional() }))
    .default([]),
  reply_cursor: z.string().nullable().optional(),
});
export type InboxReceipts = z.infer<typeof ReceiptsSchema>;

/** The first line of output that is JSON, since firstmate's scripts may print banners around it. */
function firstJson(text: string): unknown {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      // not this line
    }
  }
  return null;
}

export function parseReady(text: string): PrimaryReady | null {
  const parsed = ReadySchema.safeParse(firstJson(text));
  return parsed.success ? parsed.data : null;
}

export function parseNote(text: string): InboxNote | null {
  const parsed = NoteSchema.safeParse(firstJson(text));
  return parsed.success ? parsed.data : null;
}

export function parseReceipts(text: string): InboxReceipts | null {
  const parsed = ReceiptsSchema.safeParse(firstJson(text));
  return parsed.success ? parsed.data : null;
}

/** A request id firstmate accepts (letters, digits and . _ : -, at most 128 characters), and one that starts with a letter or digit, so it is never an option. */
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
