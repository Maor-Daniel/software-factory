import type { ItemState } from "../pipeline/types";
import type { Chunk, ChunkStatus } from "./schema";

/**
 * The status of a chunk, worked out from facts and never stored: the item's own events say how far it got.
 * `item` is null when the chunk has no item yet, and "missing" when it has one that cannot be found any more.
 */
export function deriveChunkStatus(chunk: Pick<Chunk, "queued">, item: ItemState | null | "missing", dependenciesDone: boolean): ChunkStatus {
  if (item === "missing") return "detached";
  if (item === null) return !dependenciesDone ? "not-ready" : chunk.queued ? "queued" : "ready";
  if (item.stages.merge.status === "done") return "done";
  const waiting = Object.values(item.stages).some((s) => s.status === "needs-human" || s.status === "awaiting-approval" || s.status === "failed");
  return item.stopped || waiting ? "needs-you" : "running";
}

/** Does a chunk hold one of the program's worker slots? */
export const isActive = (s: ChunkStatus): boolean => s === "running" || s === "needs-you";
