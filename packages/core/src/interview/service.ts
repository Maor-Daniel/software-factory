import { randomBytes } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AccountContext } from "../claude/paths";
import { withoutApiEnv } from "../claude/login";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import { recordEvent } from "../ledger";
import { serial } from "../queue";
import { listReferences, referenceFilePath } from "../references";
import { type Run, runCommand } from "../run-command";
import { agentArgs, checkAgent, resolveSkills } from "../workers/agents";
import { MAX_PROMPT_CHARS } from "../workers/schema";
import type { WorkerService } from "../workers/service";
import type { WorkerView } from "../workers/schema";
import { getWorkspaceEntry, listMaterial, materialDir } from "../workspace";
import { INTERVIEW_SYSTEM_PROMPT, briefToWorkerPrompt, buildTurnPrompt, readinessOf } from "./prompt";
import {
  ANSWER_JSON_SCHEMA,
  type Answer,
  AnswerSchema,
  type Brief,
  BriefSchema,
  type Finding,
  type Interview,
  type InterviewInput,
  InterviewSchema,
  type InterviewView,
  MAX_ANSWER_CHARS,
  MAX_FINDINGS,
  MAX_INTERVIEW_MESSAGES,
  MAX_QUESTIONS,
  type Message,
} from "./schema";
import { assertNoSecret, findInterview, listAllInterviews, listEntryInterviews, newInterviewId, readFindings, readInterview, removeInterviewFiles, writeFindings, writeInterview } from "./store";

export const TURN_TIMEOUT_MS = 5 * 60_000;
export const INTERVIEW_MODEL = "sonnet";

export interface InterviewServiceDeps {
  home: FactoryHome;
  account: AccountContext;
  globalSkillsDir: string;
  workers: WorkerService;
  /** The Claude Code program. Tests give a stand-in. */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Runs a command. Tests replace it so no test calls a model. */
  exec?: Run;
  timeoutMs?: number;
  publish?: (e: { type: string; data?: unknown }) => void;
}

const invalid = (m: string) => new FactoryError("interview-invalid", m);
const now = () => new Date().toISOString();
const msgId = () => `m-${randomBytes(4).toString("hex")}`;

/** The model's answer out of `claude -p --output-format json`: an object in `structured_output`, or JSON text (maybe fenced) in `result`. */
export function readTurn(stdout: string): { answer: Answer; cost: number } | { failure: string } | { cli: string } {
  let env: Record<string, unknown>;
  try {
    env = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { failure: "the output was not JSON" };
  }
  if (env === null || typeof env !== "object") return { failure: "the output was not an object" };
  if (env.is_error === true) return { cli: typeof env.result === "string" ? env.result : "Claude Code reported an error" };
  let candidate: unknown = env.structured_output;
  if (candidate === undefined || candidate === null) {
    const text = typeof env.result === "string" ? env.result.trim() : "";
    const unfenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text)?.[1] ?? text;
    try {
      candidate = JSON.parse(unfenced);
    } catch {
      return { failure: "the answer was not JSON" };
    }
  }
  const parsed = AnswerSchema.safeParse(candidate);
  if (!parsed.success) return { failure: `the answer did not match the schema (${parsed.error.issues[0]?.path.join(".") || "root"})` };
  return { answer: parsed.data, cost: typeof env.total_cost_usd === "number" && env.total_cost_usd >= 0 ? env.total_cost_usd : 0 };
}

function cliProblem(text: string): string {
  if (/not logged in|\/login|auth login|unauthori[sz]ed|invalid api key|authentication/i.test(text)) return "Claude Code is not signed in. Run `claude auth login`, then retry";
  const line = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return `Claude Code could not take the turn${line ? `: ${line.slice(0, 300)}` : ""}`;
}

/** An interview with a workspace entry: the questions, the brief, and the handoff to a presentation worker. A turn is one read-only Claude Code run. */
export class InterviewService {
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(private readonly deps: InterviewServiceDeps) {}

  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private emit(iv: Interview): void {
    this.deps.publish?.({ type: "interview.updated", data: { id: iv.id, entry: iv.entry, status: iv.status } });
  }

  private key(id: string) {
    return `${this.deps.home.root}\0interview\0${id}`;
  }

  /** Change an interview under its queue, and say so. */
  private async update(id: string, change: (iv: Interview) => Interview | Promise<Interview>): Promise<Interview> {
    const next = await serial(this.key(id), async () => {
      const iv = await findInterview(this.deps.home, id);
      const changed = InterviewSchema.parse({ ...(await change(iv)), updated_at: now() });
      await writeInterview(this.deps.home, changed);
      return changed;
    });
    this.emit(next);
    return next;
  }

  /** The files an interview can read, each with the finding the model already has when the file has not changed. */
  private async material(entry: string, findings: Finding[]) {
    const { home } = this.deps;
    const refs = await listReferences(home);
    const entryView = await getWorkspaceEntry(home, entry);
    const out: { path: string; label: string; bytes: number; source: "entry" | "reference"; finding: Finding | null }[] = [];
    const add = async (file: string, label: string, source: "entry" | "reference") => {
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) return;
      const finding = findings.find((f) => f.path === file && f.fingerprint === `${info.size}:${Math.floor(info.mtimeMs)}`) ?? null;
      out.push({ path: file, label, bytes: info.size, source, finding });
    };
    for (const f of await listMaterial(home, entry)) await add(path.join(materialDir(home, entry), f.name), f.name, "entry");
    for (const r of refs.filter((x) => entryView.links.references.includes(x.id))) if (r.file) await add(referenceFilePath(home, r.file), r.title, "reference");
    return { out, entryView, refs: refs.filter((r) => entryView.links.references.includes(r.id)) };
  }

  private async view(iv: Interview): Promise<InterviewView> {
    const { out } = await this.material(iv.entry, await readFindings(this.deps.home, iv.id));
    return {
      ...iv,
      readiness: readinessOf(iv.brief),
      material: out.map((m) => ({ name: m.label, bytes: m.bytes, read: m.finding !== null, summary: m.finding?.summary ?? null, source: m.source })),
    };
  }

  async list(entry: string): Promise<InterviewView[]> {
    return Promise.all((await listEntryInterviews(this.deps.home, entry)).map((iv) => this.view(iv)));
  }

  async get(id: string): Promise<InterviewView> {
    return this.view(await findInterview(this.deps.home, id));
  }

  /** Make an interview and take its first turn: the model looks at the notes and the material and asks the first questions. */
  async start(entryId: string, input: InterviewInput = {}): Promise<InterviewView> {
    const { home } = this.deps;
    const entry = await getWorkspaceEntry(home, entryId);
    const agent = input.agent ? await checkAgent(this.deps.account, input.agent) : null;
    const skills = [...new Set(input.skills ?? [])];
    await resolveSkills(home, this.deps.globalSkillsDir, skills);
    const goal = String(input.goal ?? "").trim();
    if (goal.length > MAX_ANSWER_CHARS) throw invalid(`Say it in at most ${MAX_ANSWER_CHARS} characters`);
    assertNoSecret(goal, "What you wrote");
    const at = now();
    const messages: Message[] = goal ? [{ id: msgId(), role: "user", text: goal, questions: [], at }] : [];
    const iv = InterviewSchema.parse({ id: newInterviewId(), entry: entry.id, agent, skills, messages, status: "thinking", created_at: at, updated_at: at });
    // One plan per entry: a second start (a double click, a second tab) gets the plan that is already there.
    const existing = await serial(`${this.deps.home.root}\0interview-start\0${entry.id}`, async () => {
      const [newest] = await listEntryInterviews(home, entry.id);
      if (newest) return newest;
      await serial(this.key(iv.id), () => writeInterview(home, iv));
      return null;
    });
    if (existing) return this.view(existing);
    await recordEvent(home, { type: "interview.created", data: { id: iv.id, entry: iv.entry } });
    this.emit(iv);
    this.begin(iv.id);
    return this.view(iv);
  }

  /** Takes the next turn in the background. The page follows `interview.updated`. */
  private begin(id: string): void {
    const abort = new AbortController();
    const entry: { abort: AbortController; done: Promise<void> } = { abort, done: Promise.resolve() };
    this.active.set(id, entry);
    entry.done = this.turn(id, abort.signal)
      .catch(async (err) => {
        const text = abort.signal.aborted ? "Stopped. Your answer is kept, and you can retry" : err instanceof Error ? err.message : String(err);
        await this.update(id, (iv) => ({ ...iv, status: "failed", error: text.slice(0, 600) })).catch(() => undefined);
      })
      .finally(() => {
        if (this.active.get(id) === entry) this.active.delete(id);
      });
  }

  private async turn(id: string, signal: AbortSignal): Promise<void> {
    const { home } = this.deps;
    const iv = await findInterview(home, id);
    const findings = await readFindings(home, id);
    const { out: material, entryView, refs } = await this.material(iv.entry, findings);
    await mkdir(materialDir(home, iv.entry), { recursive: true });
    const prompt = buildTurnPrompt({
      interview: iv,
      entry: { title: entryView.title, tags: entryView.tags, notes: entryView.notes },
      references: refs.map((r) => ({ title: r.title, url: r.url, note: r.note, file: r.file ? referenceFilePath(home, r.file) : null })),
      material: material.map((m) => ({ path: m.path, label: m.label, bytes: m.bytes, finding: m.finding })),
    });

    // Reads only: the entry's material and the references' files. A rule path with two slashes is absolute, and anything else is denied, never asked about.
    const dirs = [materialDir(home, iv.entry), home.resolve("references", "files")];
    const allowed = ["Read", "Grep", "Glob"].flatMap((t) => dirs.map((d) => `${t}(/${d}/**)`)).join(" ");
    const args = [
      "-p",
      "--output-format", "json",
      "--json-schema", JSON.stringify(ANSWER_JSON_SCHEMA),
      "--permission-mode", "dontAsk",
      "--tools", "Read,Grep,Glob",
      "--allowedTools", allowed,
      "--setting-sources", "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--max-turns", "8",
      "--model", INTERVIEW_MODEL,
      ...dirs.flatMap((d) => ["--add-dir", d]),
    ];
    if (iv.agent) args.push(...(await agentArgs(this.deps.account, iv.agent)), "--append-system-prompt", INTERVIEW_SYSTEM_PROMPT);
    else args.push("--system-prompt", INTERVIEW_SYSTEM_PROMPT);

    const scratch = path.join(home.resolve(".local", "interviews", id), "run");
    await mkdir(scratch, { recursive: true });
    const exec = this.deps.exec ?? runCommand;
    let answer: Answer | null = null;
    let cost = 0;
    let why = "";
    for (let attempt = 0; attempt < 2 && answer === null; attempt++) {
      const res = await exec(this.deps.bin ?? "claude", args, {
        cwd: scratch,
        env: withoutApiEnv(this.env),
        timeoutMs: this.deps.timeoutMs ?? TURN_TIMEOUT_MS,
        input: attempt === 0 ? prompt : `${prompt}\n\nYour last answer could not be used (${why}). Answer again with only the JSON object.`,
        signal,
      });
      if (res.code === 127) throw new FactoryError("interview-unavailable", "Claude Code is not installed, or is not on the PATH of the factory server");
      if (res.code === 124) throw new FactoryError("interview-unavailable", "Claude Code took too long. Retry, or answer with less to read");
      if (res.code === 130 || signal.aborted) throw new FactoryError("interview-unavailable", "Stopped");
      const read = readTurn(res.stdout);
      if ("cli" in read) throw new FactoryError("interview-unavailable", cliProblem(read.cli));
      if ("answer" in read) {
        answer = read.answer;
        cost = read.cost;
      } else if (res.code !== 0) throw new FactoryError("interview-unavailable", cliProblem(res.stderr.trim() || res.stdout));
      else why = read.failure;
    }
    if (answer === null) throw new FactoryError("interview-unavailable", `Claude Code answered in a form the factory could not read (${why}). Retry`);
    // Nothing the model wrote is kept if it holds a secret: the entry is exported.
    assertNoSecret(JSON.stringify(answer), "The model's answer");

    // A finding counts only for a file the model was allowed to read, and carries the file's fingerprint as it is now.
    const known = new Map(material.map((m) => [m.path, m]));
    const merged = new Map(findings.map((f) => [f.path, f]));
    for (const f of answer.findings) {
      const m = known.get(f.path);
      const info = m ? await stat(f.path).catch(() => null) : null;
      if (m && info) merged.set(f.path, { path: f.path, summary: f.summary, fingerprint: `${info.size}:${Math.floor(info.mtimeMs)}` });
    }
    await writeFindings(home, id, [...merged.values()].slice(-MAX_FINDINGS));

    const questions = answer.questions.slice(0, MAX_QUESTIONS);
    const reply = answer.reply.trim() || "Tell me a little more about the presentation.";
    await this.update(id, (cur) => ({
      ...cur,
      brief: answer.brief,
      stage: answer.stage,
      turns_in_stage: answer.stage === cur.stage ? cur.turns_in_stage + 1 : 0,
      messages: [...cur.messages, { id: msgId(), role: "assistant" as const, text: reply, questions, at: now() }].slice(-MAX_INTERVIEW_MESSAGES),
      status: "idle",
      error: null,
      cost_usd: Math.round((cur.cost_usd + cost) * 1e6) / 1e6,
    }));
  }

  private async guard(id: string): Promise<Interview> {
    let iv = await findInterview(this.deps.home, id);
    // A turn writes its result before it leaves `active`, so an interview that is no longer thinking can still be finishing for a moment. Wait for that, instead of refusing a caller who saw it settle.
    const finishing = iv.status === "thinking" ? undefined : this.active.get(id);
    if (finishing) {
      await finishing.done;
      iv = await findInterview(this.deps.home, id);
    }
    if (iv.status === "thinking" || this.active.has(id)) throw new FactoryError("interview-conflict", "The coach is still working on the last answer");
    return iv;
  }

  /** The person's answer: chips they picked and what they typed. It is stored before the turn runs, so a failed turn never loses it. */
  async answer(id: string, input: { text?: string; picks?: string[] }): Promise<InterviewView> {
    const iv = await this.guard(id);
    const text = [...(input.picks ?? []), input.text ?? ""].map((s) => s.trim()).filter((s) => s !== "").join("\n");
    if (text === "") throw invalid("Answer, pick a suggestion, or say \"You decide\"");
    if (text.length > MAX_ANSWER_CHARS) throw invalid(`An answer can be at most ${MAX_ANSWER_CHARS} characters`);
    assertNoSecret(text, "Your answer");
    const next = await this.update(id, (cur) => ({ ...cur, status: "thinking", error: null, messages: [...cur.messages, { id: msgId(), role: "user" as const, text, questions: [], at: now() }].slice(-MAX_INTERVIEW_MESSAGES) }));
    this.begin(next.id);
    return this.view(next);
  }

  /** Takes the last turn again, after it failed or was stopped. */
  async retry(id: string): Promise<InterviewView> {
    const iv = await this.guard(id);
    if (iv.status !== "failed") throw new FactoryError("interview-conflict", "Nothing failed, so there is nothing to retry");
    const next = await this.update(id, (cur) => ({ ...cur, status: "thinking", error: null }));
    this.begin(next.id);
    return this.view(next);
  }

  /** The person's own changes to the brief. The next turn builds on them. */
  async editBrief(id: string, patch: Partial<Brief>): Promise<InterviewView> {
    await this.guard(id);
    const next = await this.update(id, (cur) => ({ ...cur, brief: BriefSchema.parse({ ...cur.brief, ...patch }) }));
    return this.view(next);
  }

  async cancel(id: string): Promise<InterviewView> {
    const a = this.active.get(id);
    if (a) {
      a.abort.abort();
      await a.done;
    }
    return this.get(id);
  }

  /** Hand the brief to a presentation worker. The person may do this before the brief is complete. */
  async finish(id: string): Promise<{ interview: InterviewView; worker: WorkerView }> {
    const iv = await this.guard(id);
    const { home } = this.deps;
    const material = (await listMaterial(home, iv.entry)).map((f) => path.join(materialDir(home, iv.entry), f.name));
    const prompt = briefToWorkerPrompt(iv.brief, material);
    if (prompt.length > MAX_PROMPT_CHARS) throw invalid("The brief is too long to hand over. Cut the outline or the facts, then try again");
    const title = `Slides: ${(iv.brief.purpose || iv.brief.key_message || "presentation").replace(/\s+/g, " ").slice(0, 60)}`;
    const worker = await this.deps.workers.start(iv.entry, { title, preset: "presentation", prompt, agent: iv.agent, skills: iv.skills, interview: iv.id, options: { notes: true, references: true, web: false } });
    const next = await this.update(id, (cur) => ({ ...cur, worker: worker.id }));
    return { interview: await this.view(next), worker };
  }

  async remove(id: string): Promise<void> {
    await this.cancel(id);
    const iv = await findInterview(this.deps.home, id);
    await removeInterviewFiles(this.deps.home, iv);
    await recordEvent(this.deps.home, { type: "interview.deleted", data: { id, entry: iv.entry } });
  }

  /** Stop an entry's interviews, so the entry's folder can be removed. */
  async stopEntry(entry: string): Promise<void> {
    for (const iv of await listEntryInterviews(this.deps.home, entry)) await this.cancel(iv.id).catch(() => undefined);
  }

  /** At start-up: a turn recorded as running whose process is gone becomes failed, and the person can retry it. */
  async reconcile(): Promise<number> {
    let n = 0;
    for (const iv of await listAllInterviews(this.deps.home)) {
      if (iv.status === "thinking" && !this.active.has(iv.id)) {
        await this.update(iv.id, (cur) => ({ ...cur, status: "failed", error: "The factory stopped during this turn. Retry it" }));
        n++;
      }
    }
    return n;
  }

  async shutdown(): Promise<void> {
    for (const a of this.active.values()) a.abort.abort();
    await Promise.all([...this.active.values()].map((a) => a.done));
  }
}

/** A body that changes the brief: any of its fields, and nothing else. */
export const PatchBriefSchema = BriefSchema.partial().strict();
