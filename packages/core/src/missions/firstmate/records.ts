import { z } from "zod";

/**
 * Records in firstmate's fleet ledger (state/fleet-ledger.jsonl), as observed in the M0 spike (docs/adapter-contracts.md 4.6).
 * Every record has v, ts (Unix seconds), event and task. Unknown members and unknown events are ignored.
 * Status text is verbatim worker output: it is read here but must never be stored by the factory.
 */
const base = { v: z.number().optional(), ts: z.number(), task: z.string().min(1) };

const Dispatched = z
  .object({
    ...base,
    event: z.literal("task.dispatched"),
    kind: z.string(),
    project: z.string(),
    harness: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
  })
  .passthrough();

const Status = z
  .object({
    ...base,
    event: z.literal("task.status"),
    state: z.string(),
    key: z.string().nullable().optional(),
    text: z.string().optional(),
  })
  .passthrough();

const PrReady = z.object({ ...base, event: z.literal("task.pr_ready"), pr: z.string() }).passthrough();
const Merged = z
  .object({ ...base, event: z.literal("task.merged"), via: z.string().optional(), pr: z.string().nullable().optional() })
  .passthrough();
const CleanedUp = z.object({ ...base, event: z.literal("task.cleaned_up") }).passthrough();

const RecordSchema = z.discriminatedUnion("event", [Dispatched, Status, PrReady, Merged, CleanedUp]);

export type LedgerRecord = z.infer<typeof RecordSchema>;
export type StatusRecord = Extract<LedgerRecord, { event: "task.status" }>;

/** Parse one ledger line. Anything that is not a known, well-formed record is dropped, never thrown on. */
export function parseLedgerRecord(raw: unknown): LedgerRecord | null {
  const parsed = RecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/;

/** The first GitHub PR URL in a worker's status text. Only the URL is kept; the text itself never is. */
export function extractPrUrl(text: string | undefined): string | null {
  return text ? (PR_URL.exec(text)?.[0] ?? null) : null;
}
