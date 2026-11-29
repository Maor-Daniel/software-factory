import { FactoryError } from "../errors";
import { MAX_ITEM_IDEA_CHARS } from "../pipeline/types";
import type { Chunk, Program } from "./schema";

/**
 * The idea of the item a chunk launches: everything the worker has to go on, since it knows nothing of the other chunks.
 * It stays small by design (the spec, the acceptance checks, a line per merged dependency and the capped shared context).
 * Over the item's cap it fails with the numbers and never cuts anything. Headings are neutralised when the brief is built.
 */
export function buildChunkIdea(program: Pick<Program, "title" | "goal">, context: string, chunk: Chunk, done: Chunk[]): string {
  const parts = [`This is one chunk of a larger program: ${program.title}`, `The goal of the whole program:\n${program.goal}`, `Your chunk, ${chunk.id}: ${chunk.title}\n${chunk.spec}`];
  if (chunk.acceptance.length > 0) parts.push(`It is done when:\n${chunk.acceptance.map((a) => `- ${a}`).join("\n")}`);
  const deps = chunk.depends_on.map((d) => done.find((c) => c.id === d)).filter((c): c is Chunk => c !== undefined);
  if (deps.length > 0) parts.push(`Chunks this one builds on, already merged:\n${deps.map((c) => `- ${c.id}: ${c.title}${c.summary ? ` (${c.summary})` : ""}`).join("\n")}`);
  if (context.trim()) parts.push(`Shared context for the program:\n${context.trim()}`);
  const idea = parts.join("\n\n");
  if (idea.length > MAX_ITEM_IDEA_CHARS) {
    throw new FactoryError("program-invalid", `The brief for chunk ${chunk.id} is ${idea.length} characters, over the limit of ${MAX_ITEM_IDEA_CHARS}. Shorten its spec or the shared context`);
  }
  return idea;
}
