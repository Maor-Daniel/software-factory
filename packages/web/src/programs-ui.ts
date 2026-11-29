import type { Chunk, ChunkStatus } from "@factory/core";
import { subscribe } from "./api";

export const CHUNK_STATUS: Record<ChunkStatus, { text: string; cls: string }> = {
  "not-ready": { text: "Waiting for dependencies", cls: "badge-ghost" },
  ready: { text: "Ready", cls: "badge-soft badge-info" },
  queued: { text: "Queued", cls: "badge-soft badge-accent" },
  running: { text: "Running", cls: "badge-soft badge-info" },
  "needs-you": { text: "Needs you", cls: "badge-soft badge-warning" },
  done: { text: "Merged", cls: "badge-soft badge-success" },
  detached: { text: "Item removed", cls: "badge-soft badge-error" },
};

/** What the launch button does for a chunk, or null when it cannot be launched now. */
export function launchAction(status: ChunkStatus): "launch" | "relaunch" | null {
  return status === "ready" || status === "queued" ? "launch" : status === "detached" ? "relaunch" : null;
}

/** A chunk that was launched keeps its title, spec and dependencies, and cannot be removed. */
export const isLaunched = (c: Pick<Chunk, "item">): boolean => c.item !== undefined;

const TAKEN = (chunks: Pick<Chunk, "id">[], id: string) => chunks.some((c) => c.id === id);

/** An id for a new chunk that no other chunk has. */
export function nextChunkId(chunks: Pick<Chunk, "id">[], base = "chunk"): string {
  if (!TAKEN(chunks, base)) return base;
  for (let n = 2; ; n++) if (!TAKEN(chunks, `${base}-${n}`)) return `${base}-${n}`;
}

export function newChunk(chunks: Chunk[]): Chunk {
  return { id: nextChunkId(chunks), title: "New chunk", spec: "Describe what to build.", acceptance: [], depends_on: [], queued: false };
}

/** Takes a chunk out, and out of every other chunk's dependencies. */
export function removeChunk(chunks: Chunk[], id: string): Chunk[] {
  return chunks.filter((c) => c.id !== id).map((c) => ({ ...c, depends_on: c.depends_on.filter((d) => d !== id) }));
}

/** Adds a second part after the chunk: it starts from a copy of the spec, and waits for the first part. Whatever waited for the first part now waits for the second. */
export function splitChunk(chunks: Chunk[], id: string): Chunk[] {
  const first = chunks.find((c) => c.id === id);
  if (!first) return chunks;
  const second: Chunk = { ...newChunk(chunks), id: nextChunkId(chunks, `${id}-part-2`), title: `${first.title} (part 2)`, spec: first.spec, acceptance: [], depends_on: [id] };
  return [...chunks.map((c) => (c.id !== id && c.depends_on.includes(id) && !isLaunched(c) ? { ...c, depends_on: c.depends_on.map((d) => (d === id ? second.id : d)) } : c)), second];
}

export const acceptanceToText = (a: string[]): string => a.join("\n");
export const textToAcceptance = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter((l) => l !== "");

/** Calls back when a program changes. The event carries only the program's id and project. */
export function onProgramEvents(onChange: (id: string) => void): () => void {
  const controller = new AbortController();
  subscribe(
    (m) => {
      if (m.event !== "program.updated" && m.event !== "program.created" && m.event !== "program.deleted" && m.event !== "item.updated") return;
      try {
        const data = JSON.parse(m.data) as { id?: unknown };
        onChange(typeof data.id === "string" ? data.id : "");
      } catch {
        // ignore a malformed event
      }
    },
    () => undefined,
    controller.signal,
  );
  return () => controller.abort();
}
