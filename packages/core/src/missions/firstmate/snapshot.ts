import { z } from "zod";
import { FactoryError } from "../../errors";
import type { LedgerRecord } from "./records";

/**
 * `fm-fleet-snapshot.sh --json`, schema fm-fleet-snapshot.v1 (docs/adapter-contracts.md 4.5).
 * Rows grow fields over time, so everything is `.passthrough()` and only what the factory reads is required.
 */
const LastEvent = z
  .object({
    state: z.string(),
    note: z.string().nullable().optional(),
    age_seconds: z.number().nullable().optional(),
  })
  .passthrough();

export const SnapshotTaskSchema = z
  .object({
    id: z.string(),
    kind: z.string(),
    harness: z.string().nullable().optional(),
    mode: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
    paths: z
      .object({
        status_log: z.object({ last_event: LastEvent.nullable().optional() }).passthrough().nullable().optional(),
        report: z.object({ path: z.string().nullable().optional(), present: z.boolean().optional() }).passthrough().nullable().optional(),
        /** The worker's checkout. The newest no-mistakes run of its branch can be found by asking from inside it. */
        worktree: z.object({ path: z.string().nullable().optional(), present: z.boolean().optional() }).passthrough().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    /**
     * What the task is waiting on, as firstmate reads its status log. The summaries are the worker's own words, so they are shown as text
     * when someone looks and are never kept.
     */
    hints: z
      .object({
        pending_decision: z.boolean().optional(),
        blocked_event: z.boolean().optional(),
        open_decisions: z.array(z.object({ key: z.string(), verb: z.string(), summary: z.string().nullable().optional() }).passthrough()).optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    /** Liveness hint only. For a raw-command worker it stays "unknown" even when the task is done. */
    current_state: z.object({ state: z.string() }).passthrough().nullable().optional(),
    /** Where the worker runs. `exists` is firstmate's cheap read of whether that terminal is still there: false after a reboot wiped it, null when it could not tell. */
    endpoint: z.object({ target: z.string().nullable().optional(), exists: z.boolean().nullable().optional() }).passthrough().nullable().optional(),
    pr: z.object({ url: z.string().nullable().optional() }).passthrough().nullable().optional(),
  })
  .passthrough();
export type SnapshotTask = z.infer<typeof SnapshotTaskSchema>;

export const SnapshotSchema = z
  .object({
    schema: z.literal("fm-fleet-snapshot.v1"),
    generated: z.string(),
    tasks: z.array(SnapshotTaskSchema),
  })
  .passthrough();
export type FleetSnapshot = z.infer<typeof SnapshotSchema>;

/** Does firstmate say the task's terminal is gone? Only a plain `false` counts: a terminal it could not look at is not known to be gone. */
export function endpointGone(row: SnapshotTask): boolean {
  return row.endpoint?.exists === false;
}

export function parseSnapshot(text: string): FleetSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new FactoryError("mission-failed", "The firstmate snapshot is not valid JSON");
  }
  const parsed = SnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    const schema = (raw as { schema?: unknown } | null)?.schema;
    throw new FactoryError(
      "mission-failed",
      schema === "fm-fleet-snapshot.v1"
        ? "The firstmate snapshot has an unexpected shape"
        : `The firstmate snapshot uses an unsupported schema: ${String(schema)}`,
    );
  }
  return parsed.data;
}

/**
 * What a snapshot row says, as ledger records, so a dropped ledger line is healed by replaying them through the same logic.
 * The folding is idempotent, so records the ledger already delivered change nothing.
 */
export function recordsFromSnapshotRow(row: SnapshotTask, now = Math.floor(Date.now() / 1000)): LedgerRecord[] {
  // `replay` marks records that are the snapshot's reading of the present, not something that just happened. They are stamped `now`, so their time says nothing about when the worker wrote them.
  const out: LedgerRecord[] = [
    { v: 1, ts: now, replay: true, event: "task.dispatched", task: row.id, kind: row.kind, project: "", harness: row.harness ?? null },
  ];
  const last = row.paths?.status_log?.last_event;
  if (last) out.push({ v: 1, ts: now, replay: true, event: "task.status", task: row.id, state: last.state, key: null, text: last.note ?? "" });
  if (row.pr?.url) out.push({ v: 1, ts: now, replay: true, event: "task.pr_ready", task: row.id, pr: row.pr.url });
  return out;
}
