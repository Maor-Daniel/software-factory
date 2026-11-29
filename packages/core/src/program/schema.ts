import { z } from "zod";
import { ITEM_ID, PROGRAM_ID } from "../pipeline/types";
import { PROJECT_NAME } from "../schemas";

export { PROGRAM_ID };

export const MAX_CHUNKS = 12;
export const MAX_CONTEXT_CHARS = 20_000;
export const MAX_GOAL_CHARS = 20_000;
export const MAX_SPEC_CHARS = 8_000;
export const MAX_SUMMARY_CHARS = 500;
/** How many chunks of one program may be at work at once, unless the program says otherwise. */
export const DEFAULT_MAX_RUNNING = 3;
export const CHUNK_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;

export const ChunkSchema = z.object({
  id: z.string().regex(CHUNK_ID),
  title: z.string().trim().min(1).max(200),
  spec: z.string().trim().min(1).max(MAX_SPEC_CHARS),
  acceptance: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  depends_on: z.array(z.string().regex(CHUNK_ID)).max(MAX_CHUNKS).default([]),
  /** The work item launched for this chunk. Everything else about its progress is read from that item. */
  item: z.string().regex(ITEM_ID).optional(),
  /** One line about what merged, kept for the chunks that depend on it. */
  summary: z.string().max(MAX_SUMMARY_CHARS).optional(),
  /** The person asked for "Launch all ready": the chunk starts by itself once a worker slot and a worktree are free. */
  queued: z.boolean().default(false),
  /** Why a launch was held back (for example a full worktree pool). Cleared when the chunk launches. */
  waiting: z.string().max(800).optional(),
  /** Why the last automatic launch failed for any other reason, such as a brief over the limit. Cleared when the chunk launches or is edited. */
  launch_error: z.string().max(800).optional(),
});
export type Chunk = z.infer<typeof ChunkSchema>;

export const PROGRAM_STATUSES = ["draft", "approved"] as const;

export const ProgramSchema = z.object({
  id: z.string().regex(PROGRAM_ID),
  project: z.string().regex(PROJECT_NAME),
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(MAX_GOAL_CHARS),
  status: z.enum(PROGRAM_STATUSES).default("draft"),
  max_running: z.number().int().min(1).max(10).default(DEFAULT_MAX_RUNNING),
  /** Goes up by one on every write. A save that was made from an older version is refused, so two tabs never overwrite each other. */
  version: z.number().int().min(0).default(0),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
export type Program = z.infer<typeof ProgramSchema>;

export const ChunksFileSchema = z.object({ chunks: z.array(ChunkSchema).max(MAX_CHUNKS) });

export const HistoryEventSchema = z.object({ ts: z.string(), text: z.string().max(600) });

export const CHUNK_STATUSES = ["not-ready", "ready", "queued", "running", "needs-you", "done", "detached"] as const;
export type ChunkStatus = (typeof CHUNK_STATUSES)[number];

/** What is wrong with a list of chunks, or null. Unique ids, known dependencies, no cycles, at most MAX_CHUNKS. */
export function chunkProblem(chunks: Pick<Chunk, "id" | "depends_on">[]): string | null {
  if (chunks.length > MAX_CHUNKS) return `A program can have at most ${MAX_CHUNKS} chunks`;
  const ids = new Set<string>();
  for (const c of chunks) {
    if (ids.has(c.id)) return `Two chunks are called ${c.id}`;
    ids.add(c.id);
  }
  for (const c of chunks) {
    for (const d of c.depends_on) {
      if (d === c.id) return `Chunk ${c.id} depends on itself`;
      if (!ids.has(d)) return `Chunk ${c.id} depends on ${d}, which is not in the program`;
    }
    if (new Set(c.depends_on).size !== c.depends_on.length) return `Chunk ${c.id} lists a dependency twice`;
  }
  // Kahn's algorithm: whatever cannot be taken off is in, or behind, a cycle.
  const left = new Map(chunks.map((c) => [c.id, new Set(c.depends_on)]));
  for (let moved = true; moved && left.size > 0; ) {
    moved = false;
    for (const [id, deps] of left) {
      if (deps.size === 0) {
        left.delete(id);
        for (const d of left.values()) d.delete(id);
        moved = true;
      }
    }
  }
  return left.size > 0 ? `The chunks ${[...left.keys()].join(", ")} wait on each other in a circle` : null;
}
