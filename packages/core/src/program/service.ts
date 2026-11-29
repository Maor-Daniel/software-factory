import { randomBytes } from "node:crypto";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { type ItemState, getItemState, listItems, type PipelineService, type WorkItem } from "../pipeline";
import { listProjects } from "../projects";
import { serial } from "../queue";
import type { Run } from "../run-command";
import { decompose } from "./decompose";
import { deriveChunkStatus, isActive } from "./derive";
import { buildChunkIdea } from "./idea";
import {
  type Chunk,
  type ChunkStatus,
  ChunkSchema,
  MAX_CHUNKS,
  MAX_CONTEXT_CHARS,
  MAX_SUMMARY_CHARS,
  type Program,
  ProgramSchema,
  chunkProblem,
} from "./schema";
import { type StoredProgram, appendHistory, deleteProgram, findProgram, listPrograms, readHistory, writeProgram } from "./store";

export interface ProgramEvent {
  type: "program.created" | "program.updated" | "program.deleted";
  data: { id: string; project: string };
}

export interface ProgramServiceDeps {
  home: FactoryHome;
  /** Items are made and started through the pipeline, so a chunk's work is an ordinary item. */
  pipeline: Pick<PipelineService, "create" | "start" | "remove">;
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Runs a command. Tests replace it so no test calls a model. */
  exec?: Run;
  timeoutMs?: number;
  publish?: (e: ProgramEvent) => void;
}

export interface ChunkView extends Chunk {
  status: ChunkStatus;
  /** Dependencies that are not merged yet. */
  blocked_by: string[];
  item_state: { current: ItemState["current"]; pr: string | null; stopped: boolean } | null;
}

export interface ProgramView {
  program: Program;
  context: string;
  chunks: ChunkView[];
  history: { ts: string; text: string }[];
  /** The reason a launch is waiting for a worktree, while one is. */
  pool: string | null;
}

export interface ProgramSummary {
  program: Program;
  counts: Record<ChunkStatus, number>;
}

const invalid = (m: string) => new FactoryError("program-invalid", m);
const now = () => new Date().toISOString();
const newProgramId = () => `pg-${randomBytes(4).toString("hex")}`;

export class ProgramService {
  constructor(private readonly deps: ProgramServiceDeps) {}

  private get home(): FactoryHome {
    return this.deps.home;
  }

  private key(id: string): string {
    return `${this.home.root}\0program\0${id}`;
  }

  private publish(p: Pick<Program, "id" | "project">, type: ProgramEvent["type"] = "program.updated"): void {
    this.deps.publish?.({ type, data: { id: p.id, project: p.project } });
  }

  /** Change a program under its queue. `expect` is the version the caller saw; a write from an older one is refused. Background writes pass `bump: false` so they never make an editor's save fail. */
  private async mutate(id: string, opts: { expect?: number; bump?: boolean }, change: (s: StoredProgram) => StoredProgram | Promise<StoredProgram>): Promise<StoredProgram> {
    const next = await serial(this.key(id), () => this.mutateLocked(id, opts, change));
    this.publish(next.program);
    return next;
  }

  private async mutateLocked(id: string, opts: { expect?: number; bump?: boolean }, change: (s: StoredProgram) => StoredProgram | Promise<StoredProgram>): Promise<StoredProgram> {
    const cur = await findProgram(this.home, id);
    if (opts.expect !== undefined && opts.expect !== cur.program.version) {
      throw new FactoryError("program-conflict", "The program changed since you opened it (in another tab, or because a chunk merged). Reload and try again");
    }
    const changed = await change(cur);
    const program = ProgramSchema.parse({ ...changed.program, version: cur.program.version + (opts.bump === false ? 0 : 1), updated_at: now() });
    const next = { ...changed, program };
    await writeProgram(this.home, next);
    return next;
  }

  // ---- reading ----------------------------------------------------------------------------------------------------

  /** Items the program launched, by chunk. An item that was made but never linked (a crash between the two) is found by its own program field. */
  private async itemsOf(program: Program): Promise<Map<string, { item: WorkItem; state: ItemState }>> {
    const out = new Map<string, { item: WorkItem; state: ItemState }>();
    for (const item of await listItems(this.home, program.project)) {
      if (item.program?.id !== program.id) continue;
      out.set(item.id, { item, state: await getItemState(this.home, item) });
    }
    return out;
  }

  private async views(s: StoredProgram): Promise<{ chunks: ChunkView[]; chunkList: Chunk[] }> {
    const items = await this.itemsOf(s.program);
    const byChunk = new Map([...items.values()].map((x) => [x.item.program?.chunk, x] as const));
    // The chunks that are merged, so a dependent can start.
    const itemOf = (c: Chunk) => (c.item ? items.get(c.item) : undefined) ?? (!c.item ? byChunk.get(c.id) : undefined);
    const merged = new Set(s.chunks.filter((c) => itemOf(c)?.state.stages.merge.status === "done").map((c) => c.id));
    const chunks = s.chunks.map((c): ChunkView => {
      const found = itemOf(c);
      const blocked_by = c.depends_on.filter((d) => !merged.has(d));
      const status = deriveChunkStatus(c, c.item && !found ? "missing" : (found?.state ?? null), blocked_by.length === 0);
      const linked = found ? { ...c, item: found.item.id } : c;
      return { ...linked, status, blocked_by, item_state: found ? { current: found.state.current, pr: found.state.pr, stopped: found.state.stopped } : null };
    });
    return { chunks, chunkList: chunks };
  }

  /** Stores the one-line summary of a chunk that has merged, and adopts an item that was made but not linked. Nothing a person edits changes, so the version stays. */
  private async settle(s: StoredProgram, views: ChunkView[]): Promise<void> {
    const changes = views.filter((v) => (v.status === "done" && !v.summary) || (v.item && v.item !== s.chunks.find((c) => c.id === v.id)?.item));
    if (changes.length === 0) return;
    await this.mutate(s.program.id, { bump: false }, (cur) => ({
      ...cur,
      chunks: cur.chunks.map((c) => {
        const v = changes.find((x) => x.id === c.id);
        if (!v) return c;
        const summary = c.summary ?? (v.status === "done" ? `${v.title}${v.item_state?.pr ? `, merged as ${v.item_state.pr}` : ", merged"}`.slice(0, MAX_SUMMARY_CHARS) : undefined);
        return { ...c, item: v.item ?? c.item, ...(summary ? { summary } : {}) };
      }),
    }));
  }

  private async toView(s: StoredProgram): Promise<ProgramView> {
    const { chunks } = await this.views(s);
    await this.settle(s, chunks).catch(() => undefined);
    const fresh = chunks.map((c) => (c.status === "done" && !c.summary ? { ...c, summary: `${c.title}${c.item_state?.pr ? `, merged as ${c.item_state.pr}` : ", merged"}`.slice(0, MAX_SUMMARY_CHARS) } : c));
    return {
      program: s.program,
      context: s.context,
      chunks: fresh,
      history: (await readHistory(this.home, s.program)).slice(-30),
      pool: fresh.find((c) => c.waiting && (c.status === "ready" || c.status === "queued"))?.waiting ?? null,
    };
  }

  async list(project?: string): Promise<ProgramSummary[]> {
    const out: ProgramSummary[] = [];
    for (const s of await listPrograms(this.home, project)) {
      const counts = Object.fromEntries(["not-ready", "ready", "queued", "running", "needs-you", "done", "detached"].map((k) => [k, 0])) as Record<ChunkStatus, number>;
      for (const c of (await this.views(s)).chunks) counts[c.status]++;
      out.push({ program: s.program, counts });
    }
    return out;
  }

  async get(id: string): Promise<ProgramView> {
    return this.toView(await findProgram(this.home, id));
  }

  // ---- editing ----------------------------------------------------------------------------------------------------

  async create(input: { project: string; title: string; goal: string; context?: string }): Promise<ProgramView> {
    if (!(await listProjects(this.home)).some((p) => p.name === input.project)) throw new FactoryError("project-invalid", `Unknown project: ${input.project}`);
    const at = now();
    const program = ProgramSchema.parse({ id: newProgramId(), project: input.project, title: input.title, goal: input.goal, created_at: at, updated_at: at });
    const stored: StoredProgram = { program, context: input.context?.trim() ?? "", chunks: [] };
    await writeProgram(this.home, stored);
    await appendHistory(this.home, program, "Program created");
    this.publish(program, "program.created");
    return this.toView(stored);
  }

  /** Title, goal, how many chunks may work at once. */
  async update(id: string, expect: number, patch: { title?: string; goal?: string; max_running?: number; context?: string }): Promise<ProgramView> {
    if (patch.context !== undefined && patch.context.length > MAX_CONTEXT_CHARS) throw invalid(`The shared context can be at most ${MAX_CONTEXT_CHARS} characters`);
    const next = await this.mutate(id, { expect }, (s) => ({
      ...s,
      context: patch.context?.trim() ?? s.context,
      program: ProgramSchema.parse({ ...s.program, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.goal !== undefined ? { goal: patch.goal } : {}), ...(patch.max_running !== undefined ? { max_running: patch.max_running } : {}) }),
    }));
    return this.toView(next);
  }

  /**
   * Replace the chunk list: edit, add, split and remove are all this. A launched chunk keeps its item, summary and spec, and cannot be removed,
   * because the work it started is real. Editing sets the program back to draft, so the person looks at the new plan before more is launched.
   */
  async saveChunks(id: string, expect: number, incoming: unknown): Promise<ProgramView> {
    const parsed = ChunkSchema.array().max(MAX_CHUNKS).safeParse(incoming);
    if (!parsed.success) throw invalid(`A chunk is not valid (${parsed.error.issues[0]?.path.join(".") || "chunks"}: ${parsed.error.issues[0]?.message ?? ""})`);
    const next = await this.mutate(id, { expect }, async (s) => {
      const have = new Map(s.chunks.map((c) => [c.id, c]));
      const sent = new Set(parsed.data.map((c) => c.id));
      for (const c of s.chunks) if (c.item && !sent.has(c.id)) throw invalid(`Chunk ${c.id} was launched, so it cannot be removed. Remove its item from the pipeline first`);
      const chunks = parsed.data.map((c): Chunk => {
        const old = have.get(c.id);
        if (old?.item) {
          if (old.title !== c.title || old.spec !== c.spec || old.depends_on.join() !== c.depends_on.join()) throw invalid(`Chunk ${c.id} was launched, so its title, spec and dependencies cannot change`);
          return { ...old, acceptance: c.acceptance };
        }
        return { ...c, item: undefined, summary: undefined, queued: old?.queued ?? false, waiting: old?.waiting };
      });
      const problem = chunkProblem(chunks);
      if (problem) throw invalid(problem);
      return { ...s, chunks, program: { ...s.program, status: "draft" } };
    });
    await appendHistory(this.home, next.program, "Chunks edited");
    return this.toView(next);
  }

  async approve(id: string, expect: number): Promise<ProgramView> {
    const next = await this.mutate(id, { expect }, (s) => {
      if (s.chunks.length === 0) throw invalid("Add or generate chunks before approving the program");
      const problem = chunkProblem(s.chunks);
      if (problem) throw invalid(problem);
      return { ...s, program: { ...s.program, status: "approved" } };
    });
    await appendHistory(this.home, next.program, "Plan approved");
    return this.toView(next);
  }

  // ---- decomposing ------------------------------------------------------------------------------------------------

  /** Break the goal into chunks. Only before anything was launched: after that, use `replan`. */
  async decompose(id: string): Promise<ProgramView> {
    const s = await findProgram(this.home, id);
    if (s.chunks.some((c) => c.item)) throw invalid("Chunks were already launched. Use Replan remaining to change only the rest");
    return this.replace(s, [], "Chunks written by the planner");
  }

  /** Plan the remaining work again. Launched chunks are never touched, and the program goes back to draft. */
  async replan(id: string): Promise<ProgramView> {
    const s = await findProgram(this.home, id);
    return this.replace(s, s.chunks.filter((c) => c.item), "Remaining chunks planned again");
  }

  private async replace(s: StoredProgram, kept: Chunk[], why: string): Promise<ProgramView> {
    const fresh = await decompose(this.deps, s.program, s.context, kept);
    const next = await this.mutate(s.program.id, { expect: s.program.version }, (cur) => {
      const chunks = [...cur.chunks.filter((c) => c.item), ...fresh];
      const problem = chunkProblem(chunks);
      if (problem) throw invalid(`The program changed while it was being planned, so plan it again (${problem})`);
      return { ...cur, chunks, program: { ...cur.program, status: "draft" } };
    });
    await appendHistory(this.home, next.program, `${why}: ${fresh.length} new chunk${fresh.length === 1 ? "" : "s"}`);
    return this.toView(next);
  }

  // ---- launching --------------------------------------------------------------------------------------------------

  /** Launch one chunk. Held back, never failed, when there is no free worktree: the chunk stays ready and says why. */
  async launch(id: string, chunkId: string): Promise<{ launched: boolean; view: ProgramView }> {
    const launched = await serial(this.key(id), () => this.launchLocked(id, chunkId));
    return { launched, view: await this.get(id) };
  }

  private async launchLocked(id: string, chunkId: string): Promise<boolean> {
    const s = await findProgram(this.home, id);
    if (s.program.status !== "approved") throw invalid("Approve the program before launching a chunk");
    const { chunks } = await this.views(s);
    const view = chunks.find((c) => c.id === chunkId);
    if (!view) throw new FactoryError("program-not-found", `No chunk ${chunkId} in ${id}`);
    if (view.status === "not-ready") throw invalid(`Chunk ${chunkId} waits for ${view.blocked_by.join(", ")} to merge`);
    if (view.status !== "ready" && view.status !== "queued" && view.status !== "detached") throw invalid(`Chunk ${chunkId} is already ${view.status}`);
    const active = chunks.filter((c) => isActive(c.status)).length;
    if (active >= s.program.max_running) throw invalid(`This program already has ${active} chunks at work, its limit. Wait for one to merge, or raise the limit`);

    const idea = buildChunkIdea(s.program, s.context, s.chunks.find((c) => c.id === chunkId) as Chunk, s.chunks.filter((c) => chunks.find((v) => v.id === c.id)?.status === "done"));
    const item = await this.deps.pipeline.create({ project: s.program.project, title: view.title, idea, program: { id, chunk: chunkId } });
    const itemId = item.item.id;
    const link = (patch: Partial<Chunk>) =>
      this.mutateLocked(id, { bump: false }, (cur) => ({ ...cur, chunks: cur.chunks.map((c) => (c.id === chunkId ? { ...c, ...patch } : c)) })).then((n) => this.publish(n.program));
    await link({ item: itemId, queued: false, waiting: undefined, launch_error: undefined });
    try {
      await this.deps.pipeline.start(itemId);
    } catch (err) {
      // The item goes away again, so a retry starts clean.
      await this.deps.pipeline.remove(itemId).catch(() => undefined);
      const full = err instanceof FactoryError && err.code === "missions-unavailable";
      await link({ item: undefined, queued: view.status === "queued", waiting: full ? err.message.slice(0, 800) : undefined });
      if (!full) throw err;
      await appendHistory(this.home, s.program, `Chunk ${chunkId} is waiting for a free worktree`);
      return false;
    }
    await appendHistory(this.home, s.program, `Launched chunk ${chunkId} as ${itemId}`);
    return true;
  }

  /** Mark every ready chunk queued. They start by themselves, in order, while the program is under its limit. */
  async launchAllReady(id: string): Promise<ProgramView> {
    await serial(this.key(id), async () => {
      const s = await findProgram(this.home, id);
      if (s.program.status !== "approved") throw invalid("Approve the program before launching chunks");
      const { chunks } = await this.views(s);
      const ready = new Set(chunks.filter((c) => c.status === "ready").map((c) => c.id));
      if (ready.size === 0) throw invalid("No chunk is ready to launch");
      await this.mutateLocked(id, { bump: false }, (cur) => ({ ...cur, chunks: cur.chunks.map((c) => (ready.has(c.id) ? { ...c, queued: true } : c)) }));
      await this.drainLocked(id);
    });
    const view = await this.get(id);
    this.publish(view.program);
    return view;
  }

  private async drainLocked(id: string): Promise<void> {
    for (;;) {
      const s = await findProgram(this.home, id);
      if (s.program.status !== "approved") return;
      const { chunks } = await this.views(s);
      if (chunks.filter((c) => isActive(c.status)).length >= s.program.max_running) return;
      const next = chunks.find((c) => c.status === "queued");
      if (!next) return;
      try {
        if (!(await this.launchLocked(id, next.id))) return;
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 800);
        await this.mutateLocked(id, { bump: false }, (cur) => ({ ...cur, chunks: cur.chunks.map((c) => (c.id === next.id ? { ...c, launch_error: message } : c)) })).then((n) => this.publish(n.program));
        throw err;
      }
    }
  }

  /** Called when any item changes: starts the next queued chunk of every program that has a free slot. */
  async tick(): Promise<void> {
    for (const s of await listPrograms(this.home)) {
      if (s.program.status !== "approved" || !s.chunks.some((c) => c.queued)) continue;
      await serial(this.key(s.program.id), () => this.drainLocked(s.program.id)).catch(() => undefined);
    }
  }

  /** Forget the item of a chunk, so it can launch again. For a chunk whose item was removed from the pipeline. */
  async relaunch(id: string, chunkId: string): Promise<{ launched: boolean; view: ProgramView }> {
    await this.mutate(id, { bump: false }, (cur) => {
      const c = cur.chunks.find((x) => x.id === chunkId);
      if (!c) throw new FactoryError("program-not-found", `No chunk ${chunkId} in ${id}`);
      return { ...cur, chunks: cur.chunks.map((x) => (x.id === chunkId ? { ...x, item: undefined } : x)) };
    });
    return this.launch(id, chunkId);
  }

  async remove(id: string): Promise<void> {
    const s = await findProgram(this.home, id);
    await serial(this.key(id), () => deleteProgram(this.home, s.program));
    this.publish(s.program, "program.deleted");
  }
}
