import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { claudeFirstRunDone } from "../claude/firstrun";
import { frontmatter } from "../claude/items";
import { ClaudeLoginReader, withoutApiEnv } from "../claude/login";
import { type AccountContext, parseItemId, storePathFor, targetPathFor } from "../claude/paths";
import { findOnPath } from "../doctor";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { recordEvent } from "../ledger";
import { serial } from "../queue";
import { listReferences, referenceFilePath } from "../references";
import { readSettings } from "../settings";
import { type SkillsContext, assertSkillName, readSkillMeta, storeDirFor } from "../skills";
import { getWorkspaceEntry } from "../workspace";
import { runClaude } from "./process";
import { buildWorkerPrompt } from "./prompt";
import { MAX_PROMPT_CHARS, PRESETS, WORKER_PRESETS, type Worker, type WorkerInput, WorkerSchema, type WorkerView } from "./schema";
import { findWorker, listAllWorkers, listEntryWorkers, localDir, newWorkerId, promoteFiles, promoteResult, readWorker, removeWorkerFiles, viewWorker, writeWorker } from "./store";

export interface WorkerPreflight {
  ready: boolean;
  checks: { id: string; ok: boolean; detail: string }[];
  max_concurrent: number;
  timeout_minutes: number;
}

export interface WorkerServiceDeps {
  home: FactoryHome;
  account: AccountContext;
  globalSkillsDir: string;
  /** The Claude Code program. Tests give a stand-in. */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  login?: ClaudeLoginReader;
  publish?: (e: { type: string; data?: unknown }) => void;
}

const invalid = (m: string) => new FactoryError("worker-invalid", m);
const clean1 = (s: unknown) => String(s ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
const live = (w: Worker) => w.status === "queued" || w.status === "running";

interface Active {
  cancel: () => void;
  done: Promise<void>;
  cancelled: boolean;
}

/** Runs workers: one action inside a workspace entry, done by Claude Code headless. Finished work is put in the entry; the raw run stays on this machine. */
export class WorkerService {
  private readonly active = new Map<string, Active>();
  private readonly waiting: Worker[] = [];
  private readonly activity = new Map<string, string>();

  constructor(private readonly deps: WorkerServiceDeps) {}

  get home(): FactoryHome {
    return this.deps.home;
  }

  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private emit(w: Worker): void {
    this.deps.publish?.({ type: "worker.updated", data: { id: w.id, entry: w.entry, status: w.status } });
  }

  private key(id: string) {
    return `${this.deps.home.root}\0worker\0${id}`;
  }

  async preflight(): Promise<WorkerPreflight> {
    const s = (await readSettings(this.deps.home)).workers;
    const bin = this.deps.bin ?? "claude";
    const found = bin.includes("/") ? bin : await findOnPath(bin, this.env.PATH ?? "");
    const checks = [{ id: "claude", ok: found !== null, detail: found ? "Claude Code is installed" : "Claude Code is not installed, or is not on the PATH of the factory server" }];
    if (found && !this.deps.bin) {
      const login = await (this.deps.login ?? new ClaudeLoginReader()).read();
      checks.push({ id: "claude-login", ok: login.logged_in, detail: login.logged_in ? "Claude Code is signed in" : (login.problem ?? "Claude Code is not signed in") });
      const first = await claudeFirstRunDone(this.env);
      checks.push({ id: "claude-first-run", ok: first, detail: first ? "Claude Code has finished its first-run setup" : "Run `claude` once in a terminal and answer its prompts, so a worker does not stop at its welcome screen" });
    }
    return { ready: checks.every((c) => c.ok), checks, max_concurrent: s.max_concurrent, timeout_minutes: s.timeout_minutes };
  }

  async list(entry: string): Promise<WorkerView[]> {
    return Promise.all((await listEntryWorkers(this.deps.home, entry)).map((w) => viewWorker(this.deps.home, w, this.activity.get(w.id) ?? null)));
  }

  async get(id: string): Promise<WorkerView> {
    return viewWorker(this.deps.home, await findWorker(this.deps.home, id), this.activity.get(id) ?? null);
  }

  find(id: string): Promise<Worker> {
    return findWorker(this.deps.home, id);
  }

  /** Make a worker and start it, or queue it behind the ones running. */
  async start(entryId: string, input: WorkerInput): Promise<WorkerView> {
    const { home } = this.deps;
    const entry = await getWorkspaceEntry(home, entryId);
    const asked = input.preset ?? "custom";
    if (!(WORKER_PRESETS as readonly string[]).includes(asked)) throw invalid(`Unknown preset: ${asked}`);
    const preset = asked as Worker["preset"];
    const prompt = String(input.prompt ?? "").replace(/\r\n?/g, "\n").trim();
    if (prompt === "") throw invalid("A worker needs a prompt");
    if (prompt.length > MAX_PROMPT_CHARS) throw invalid(`The prompt can be at most ${MAX_PROMPT_CHARS} characters`);
    const agent = input.agent ? await this.checkAgent(input.agent) : null;
    const skills = [...new Set(input.skills ?? [])];
    await this.resolveSkills(skills);
    const w = WorkerSchema.parse({
      id: newWorkerId(),
      entry: entry.id,
      title: clean1(input.title).slice(0, 200) || `${PRESETS[preset].label}: ${clean1(prompt).slice(0, 60)}`,
      preset,
      prompt,
      agent,
      skills,
      options: { notes: input.options?.notes ?? true, references: input.options?.references ?? true, web: input.options?.web ?? PRESETS[preset].web },
      status: "queued",
      created_at: new Date().toISOString(),
    });
    await serial(this.key(w.id), () => writeWorker(home, w));
    await recordEvent(home, { type: "worker.created", data: { id: w.id, entry: w.entry, status: w.status } });
    this.emit(w);
    this.waiting.push(w);
    void this.pump();
    return viewWorker(home, w);
  }

  private async checkAgent(id: string): Promise<string> {
    const ref = parseItemId(id);
    if (ref.kind !== "agent") throw invalid(`Not an agent: ${id}`);
    await this.agentBody(ref.id);
    return ref.id;
  }

  /** The agent's file: the factory's copy, else the account's own. */
  private async agentBody(id: string): Promise<{ name: string; text: string }> {
    const ref = parseItemId(id);
    for (const file of [storePathFor(this.deps.account, ref), targetPathFor(this.deps.account, ref)]) {
      try {
        return { name: ref.name, text: await readFile(file, "utf8") };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    throw invalid(`No agent ${ref.name} in the factory or the account`);
  }

  private async resolveSkills(names: string[]) {
    const ctx: SkillsContext = { home: this.deps.home, globalDir: this.deps.globalSkillsDir };
    const out: { name: string; description: string | null; path: string }[] = [];
    for (const name of names) {
      assertSkillName(name);
      const dir = path.join(storeDirFor(ctx, { kind: "global" }), name);
      const meta = await readSkillMeta(dir, name);
      if (!meta) throw invalid(`No skill ${name} in the factory`);
      out.push({ name, description: meta.description, path: path.join(dir, "SKILL.md") });
    }
    return out;
  }

  /** Starts as many queued workers as the cap allows. */
  private async pump(): Promise<void> {
    const cap = (await readSettings(this.deps.home)).workers.max_concurrent;
    while (this.active.size < cap && this.waiting.length > 0) {
      const w = this.waiting.shift() as Worker;
      const a: Active = { cancel: () => {}, done: Promise.resolve(), cancelled: false };
      this.active.set(w.id, a);
      a.done = this.run(w, a)
        .catch((err) => this.finish(w, "failed", { code: "internal", summary: (err as Error).message }))
        .finally(() => {
          this.active.delete(w.id);
          this.activity.delete(w.id);
          void this.pump();
        });
    }
  }

  private async finish(w: Worker, status: Worker["status"], error: Worker["error"], extra: Partial<Worker> = {}): Promise<void> {
    const next: Worker = { ...((await readWorker(this.deps.home, w.entry, w.id)) ?? w), ...extra, status, error, finished_at: new Date().toISOString() };
    await serial(this.key(w.id), () => writeWorker(this.deps.home, next));
    await recordEvent(this.deps.home, { type: "worker.finished", data: { id: w.id, entry: w.entry, status } });
    this.emit(next);
  }

  private async run(w: Worker, a: Active): Promise<void> {
    const { home } = this.deps;
    const settings = (await readSettings(home)).workers;
    const work = path.join(localDir(home, w.id), "work");
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    const sessionId = randomUUID();
    const running: Worker = { ...w, status: "running", started_at: new Date().toISOString(), session_id: sessionId };
    await serial(this.key(w.id), () => writeWorker(home, running));
    await recordEvent(home, { type: "worker.started", data: { id: w.id, entry: w.entry, status: "running" } });
    this.emit(running);

    const entry = await getWorkspaceEntry(home, w.entry);
    const refs = w.options.references ? (await listReferences(home)).filter((r) => entry.links.references.includes(r.id)) : [];
    const skills = await this.resolveSkills(w.skills);
    const task = buildWorkerPrompt({
      prompt: w.prompt,
      entry: { title: entry.title, tags: entry.tags, notes: entry.notes },
      includeNotes: w.options.notes,
      references: refs.map((r) => ({ title: r.title, url: r.url, note: r.note, file_path: r.file ? referenceFilePath(home, r.file) : null })),
      projects: entry.links.projects,
      skills,
    });

    const tools = ["Read", "Grep", "Glob", "Write", "Edit", ...(w.options.web ? ["WebSearch", "WebFetch"] : [])];
    // A rule path that starts with two slashes is absolute. A write anywhere else is denied, never asked about.
    const scope = (dir: string) => `/${dir}/**`;
    const readable = [work, home.resolve("skills"), home.resolve("references", "files")].map(scope);
    const allowed = tools
      .flatMap((t) => (t === "Write" || t === "Edit" ? [`${t}(${scope(work)})`] : ["Read", "Grep", "Glob"].includes(t) ? readable.map((r) => `${t}(${r})`) : [t]))
      .join(" ");
    const args = [
      "-p",
      task.startsWith("-") ? `Task: ${task}` : task,
      "--output-format",
      "stream-json",
      "--verbose",
      "--session-id",
      sessionId,
      "--permission-mode",
      "dontAsk",
      "--tools",
      tools.join(","),
      "--allowedTools",
      allowed,
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--add-dir",
      home.resolve("skills"),
      "--add-dir",
      home.resolve("references", "files"),
    ];
    if (w.agent) {
      const { name, text } = await this.agentBody(w.agent);
      const fm = frontmatter(text) ?? {};
      const body = text.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, "");
      const def: Record<string, unknown> = { description: typeof fm.description === "string" ? fm.description : name, prompt: body };
      if (typeof fm.model === "string") def.model = fm.model;
      args.push("--agents", JSON.stringify({ [name]: def }), "--agent", name);
    }

    const run = runClaude({
      bin: this.deps.bin ?? "claude",
      args,
      cwd: work,
      env: withoutApiEnv(this.env),
      timeoutMs: settings.timeout_minutes * 60_000,
      transcript: path.join(localDir(home, w.id), "transcript.jsonl"),
      onUpdate: (s) => {
        if (s.activity) this.activity.set(w.id, s.activity);
      },
    });
    a.cancel = run.cancel;
    if (a.cancelled) run.cancel();
    const out = await run.done;
    const turns = out.summary.turns;

    if (out.why === "cancelled") return this.finish(w, "cancelled", null, { turns });
    if (out.why === "timeout") return this.finish(w, "failed", { code: "timeout", summary: `Stopped after ${settings.timeout_minutes} minutes` }, { turns });
    const res = out.summary.result;
    if (!res) {
      const note = out.stderr.trim();
      return this.finish(w, "failed", { code: out.code === 127 ? "not-installed" : "no-result", summary: note !== "" ? `Claude Code ended without an answer: ${note.slice(-300)}` : "Claude Code ended without an answer" }, { turns });
    }
    if (res.is_error) return this.finish(w, "failed", { code: "claude-error", summary: `Claude Code reported an error (${res.subtype ?? "unknown"})` }, { turns });
    const saved = await promoteResult(home, running, res.text);
    if (!saved.ok) return this.finish(w, "failed", { code: "secret-in-result", summary: saved.summary }, { turns });
    const kept_private = await promoteFiles(home, running, work);
    await this.finish(w, "done", null, { turns, kept_private });
  }

  async cancel(id: string): Promise<WorkerView> {
    const w = await findWorker(this.deps.home, id);
    if (!live(w)) throw new FactoryError("worker-conflict", `Worker ${id} is not running`);
    const a = this.active.get(id);
    if (a) {
      a.cancelled = true;
      a.cancel();
      await a.done;
    } else {
      const at = this.waiting.findIndex((x) => x.id === id);
      if (at >= 0) this.waiting.splice(at, 1);
      await this.finish(w, "cancelled", null);
    }
    return this.get(id);
  }

  async rerun(id: string): Promise<WorkerView> {
    const w = await findWorker(this.deps.home, id);
    return this.start(w.entry, { title: w.title, preset: w.preset, prompt: w.prompt, agent: w.agent, skills: w.skills, options: w.options });
  }

  async remove(id: string): Promise<void> {
    const w = await findWorker(this.deps.home, id);
    if (live(w)) throw new FactoryError("worker-conflict", "Cancel the worker before deleting it");
    await removeWorkerFiles(this.deps.home, w);
    await recordEvent(this.deps.home, { type: "worker.deleted", data: { id, entry: w.entry } });
  }

  /** Stop an entry's workers and wait for them, so the entry's folder can be removed. */
  async stopEntry(entry: string): Promise<void> {
    for (const w of await listEntryWorkers(this.deps.home, entry)) if (live(w)) await this.cancel(w.id).catch(() => undefined);
  }

  /** At start-up: a worker recorded as live whose process is gone is marked interrupted. */
  async reconcile(): Promise<number> {
    let n = 0;
    for (const w of await listAllWorkers(this.deps.home)) {
      if (live(w) && !this.active.has(w.id) && !this.waiting.some((x) => x.id === w.id)) {
        await this.finish(w, "failed", { code: "interrupted", summary: "The factory stopped while this worker was running" });
        n++;
      }
    }
    return n;
  }

  /** At shutdown: end every run and its processes. */
  async shutdown(): Promise<void> {
    this.waiting.length = 0;
    for (const a of this.active.values()) {
      a.cancelled = true;
      a.cancel();
    }
    await Promise.all([...this.active.values()].map((a) => a.done));
  }
}
