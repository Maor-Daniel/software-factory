import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";
import type { FactoryHome } from "../home";
import type { PipelineService } from "../pipeline";
import { type LavishOptions, openInLavish, parseBatchRows, pollPlanPage } from "../pipeline/planpage";
import { getLocalPaths, listProjects } from "../projects";
import { serial } from "../queue";
import { renderBoard } from "./board";
import { type ClaudeDeps } from "./claude-run";
import { critiqueFeature, readCriticizerText } from "./critique";
import { carrySelection, detectFeatures } from "./detect";
import { assertUnchanged, repoState } from "./git";
import { buildFixIdea, fixTitle } from "./idea";
import { type Detection, type Feature, type FeatureCritique, type CritiqueFinding, type FixPick, FixPickSchema, type CritiqueRun, CritiqueRunSchema, flattenFeatures } from "./schema";
import { boardFile, findRun, listRuns, readDetection, writeDetection, writeRun } from "./store";

export const DEFAULT_MAX_FEATURES_PER_RUN = 12;
/** How many features are reviewed at the same time. */
export const CRITIQUE_CONCURRENCY = 2;

export interface FeaturesEvent {
  type: "features.updated";
  data: { project: string; run?: string };
}

export interface FeaturesServiceDeps extends Omit<ClaudeDeps, "home"> {
  home: FactoryHome;
  /** Items are made through the pipeline, so a fix is an ordinary work item. `start` is called only when a pick asked for it. */
  pipeline: Pick<PipelineService, "create" | "start">;
  /** Where the person's own skills are, as a second place to find the criticizer skill. */
  globalSkillsDir: string;
  lavish?: LavishOptions;
  maxFeaturesPerRun?: number;
  /** Tests turn the board listener off, or give it a short wait. */
  listen?: boolean;
  publish?: (e: FeaturesEvent) => void;
}

export interface RunSummary {
  id: string;
  created_at: string;
  commit: string;
  features: number;
  counts: Record<FeatureCritique["status"], number>;
  findings: number;
  sent: number;
}

export interface FeaturesState {
  project: string;
  detection: Detection | null;
  detecting: boolean;
  detect_error: string | null;
  /** Why a run could not be opened, for example a checkout that is missing. */
  checkout: string | null;
  runs: RunSummary[];
  max_features_per_run: number;
}

const invalid = (m: string) => new FactoryError("features-invalid", m);
const now = () => new Date().toISOString();
const newRunId = () => `fx-${randomBytes(4).toString("hex")}`;

function summarize(r: CritiqueRun): RunSummary {
  const counts = { pending: 0, running: 0, done: 0, failed: 0 };
  for (const c of r.critiques) counts[c.status]++;
  return { id: r.id, created_at: r.created_at, commit: r.commit, features: r.critiques.length, counts, findings: r.critiques.reduce((n, c) => n + c.findings.length, 0), sent: Object.keys(r.sent).length };
}

export class FeaturesService {
  private readonly detecting = new Map<string, AbortController>();
  private readonly detectErrors = new Map<string, string>();
  private readonly running = new Map<string, AbortController>();
  private readonly listeners = new Map<string, { stopped: boolean }>();

  constructor(private readonly deps: FeaturesServiceDeps) {}

  private get home(): FactoryHome {
    return this.deps.home;
  }

  private get claude(): ClaudeDeps {
    return { home: this.home, bin: this.deps.bin, env: this.deps.env, exec: this.deps.exec, timeoutMs: this.deps.timeoutMs, model: this.deps.model };
  }

  private publish(project: string, run?: string): void {
    this.deps.publish?.({ type: "features.updated", data: { project, ...(run ? { run } : {}) } });
  }

  private async checkout(project: string): Promise<string> {
    if (!(await listProjects(this.home)).some((p) => p.name === project)) throw new FactoryError("project-invalid", `Unknown project: ${project}`);
    const dir = (await getLocalPaths(this.home))[project];
    if (!dir) throw invalid(`There is no checkout of ${project} on this machine. Set its path in Projects first`);
    return dir;
  }

  // ---- reading ----------------------------------------------------------------------------------------------------

  async state(project: string): Promise<FeaturesState> {
    await listProjects(this.home).then((p) => {
      if (!p.some((x) => x.name === project)) throw new FactoryError("project-invalid", `Unknown project: ${project}`);
    });
    const has = Boolean((await getLocalPaths(this.home))[project]);
    return {
      project,
      detection: await readDetection(this.home, project),
      detecting: this.detecting.has(project),
      detect_error: this.detectErrors.get(project) ?? null,
      checkout: has ? null : `There is no checkout of ${project} on this machine`,
      runs: (await listRuns(this.home, project)).map((r) => summarize(this.settle(r))),
      max_features_per_run: this.deps.maxFeaturesPerRun ?? DEFAULT_MAX_FEATURES_PER_RUN,
    };
  }

  async getRun(project: string, id: string): Promise<CritiqueRun> {
    return this.settle(await findRun(this.home, project, id));
  }

  /** A review that is pending or running while no worker holds its run was cut off, for example by a restart. */
  private settle(r: CritiqueRun): CritiqueRun {
    if (this.running.has(r.id)) return r;
    return { ...r, critiques: r.critiques.map((c) => (c.status === "pending" || c.status === "running" ? { ...c, status: "failed" as const, findings: [], error: "The review was interrupted" } : c)) };
  }

  // ---- detecting --------------------------------------------------------------------------------------------------

  /** Starts mapping the app in the background and returns at once. It reads the code and changes none of it. */
  async detect(project: string): Promise<FeaturesState> {
    const checkout = await this.checkout(project);
    if (this.detecting.has(project)) throw new FactoryError("features-conflict", "The features are already being detected");
    const controller = new AbortController();
    this.detecting.set(project, controller);
    this.detectErrors.delete(project);
    void this.detectNow(project, checkout, controller.signal)
      .catch((err) => this.detectErrors.set(project, (err instanceof Error ? err.message : String(err)).slice(0, 600)))
      .finally(() => {
        this.detecting.delete(project);
        this.publish(project);
      });
    this.publish(project);
    return this.state(project);
  }

  private async detectNow(project: string, checkout: string, signal: AbortSignal): Promise<void> {
    const before = await repoState(checkout, this.deps.exec);
    const { features } = await detectFeatures(this.claude, project, checkout, signal);
    assertUnchanged(before, await repoState(checkout, this.deps.exec));
    await serial(this.key(project), async () => {
      const old = await readDetection(this.home, project);
      const carried = carrySelection(old?.selected ?? [], features);
      await writeDetection(this.home, { project, commit: before.commit, branch: before.branch, dirty: before.status.trim() !== "", detected_at: now(), features, ...carried });
    });
  }

  private key(project: string, extra = ""): string {
    return `${this.home.root}\0features\0${project}\0${extra}`;
  }

  /** Remember which features are ticked. Only features of the current detection can be. */
  async select(project: string, ids: string[]): Promise<FeaturesState> {
    await serial(this.key(project), async () => {
      const d = await readDetection(this.home, project);
      if (!d) throw invalid("Detect the features first");
      const known = new Set(flattenFeatures(d.features).map((f) => f.feature.id));
      const bad = ids.find((i) => !known.has(i));
      if (bad) throw invalid(`There is no feature ${bad}`);
      await writeDetection(this.home, { ...d, selected: [...new Set(ids)], note: "" });
    });
    this.publish(project);
    return this.state(project);
  }

  /** The person's edit of a feature's title, or removal of it, so a bad split can be fixed by hand. */
  async edit(project: string, id: string, change: { title?: string; remove?: boolean }): Promise<FeaturesState> {
    await serial(this.key(project), async () => {
      const d = await readDetection(this.home, project);
      if (!d) throw invalid("Detect the features first");
      if (!flattenFeatures(d.features).some((f) => f.feature.id === id)) throw invalid(`There is no feature ${id}`);
      const rename = (f: { id: string; title: string }) => (f.id === id && change.title !== undefined ? { ...f, title: change.title.trim().slice(0, 120) || f.title } : f);
      const features: Feature[] = d.features
        .filter((f) => !(change.remove && f.id === id))
        .map((f) => ({ ...(rename(f) as Feature), children: f.children.filter((c) => !(change.remove && c.id === id)).map((c) => rename(c) as Feature["children"][number]) }));
      const left = new Set(flattenFeatures(features).map((f) => f.feature.id));
      await writeDetection(this.home, { ...d, features, selected: d.selected.filter((s) => left.has(s)) });
    });
    this.publish(project);
    return this.state(project);
  }

  // ---- critiquing -------------------------------------------------------------------------------------------------

  /** Reviews the ticked features, two at a time, in the background. Nothing runs for a feature that is not in `ids`. */
  async critique(project: string, ids: string[]): Promise<CritiqueRun> {
    const checkout = await this.checkout(project);
    const d = await readDetection(this.home, project);
    if (!d) throw invalid("Detect the features first");
    const unique = [...new Set(ids)];
    if (unique.length === 0) throw invalid("Tick at least one feature to review");
    const max = this.deps.maxFeaturesPerRun ?? DEFAULT_MAX_FEATURES_PER_RUN;
    if (unique.length > max) throw invalid(`A run reviews at most ${max} features, and ${unique.length} are ticked`);
    const flat = new Map(flattenFeatures(d.features).map((f) => [f.feature.id, f.feature] as const));
    const bad = unique.find((i) => !flat.has(i));
    if (bad) throw invalid(`There is no feature ${bad}`);
    const live = await repoState(checkout, this.deps.exec);
    const run = CritiqueRunSchema.parse({
      id: newRunId(),
      project,
      commit: live.commit,
      created_at: now(),
      critiques: unique.map((id) => ({ feature: id, title: (flat.get(id) as { title: string }).title, status: "pending" })),
    });
    await writeRun(this.home, run);
    this.start(run, d, checkout, unique);
    this.publish(project, run.id);
    return run;
  }

  /** Reviews one feature of a run again, for one that failed. */
  async retry(project: string, runId: string, feature: string): Promise<CritiqueRun> {
    const checkout = await this.checkout(project);
    const d = await readDetection(this.home, project);
    if (!d) throw invalid("Detect the features first");
    if (this.running.has(runId)) throw new FactoryError("features-conflict", "This run is still working");
    const run = await this.updateRun(project, runId, (r) => {
      const c = r.critiques.find((x) => x.feature === feature);
      if (!c) throw new FactoryError("features-not-found", `No feature ${feature} in ${runId}`);
      if (c.status !== "failed") throw invalid(`The review of ${feature} did not fail`);
      return { ...r, critiques: r.critiques.map((x) => (x.feature === feature ? { ...x, status: "pending" as const, error: undefined } : x)) };
    });
    this.start(run, d, checkout, [feature]);
    return run;
  }

  private start(run: CritiqueRun, d: Detection, checkout: string, ids: string[]): void {
    const controller = new AbortController();
    this.running.set(run.id, controller);
    void this.work(run, d, checkout, ids, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        this.running.delete(run.id);
        this.publish(run.project, run.id);
      });
  }

  /** Stops a run that is working. What was finished is kept, and the rest is marked failed so it can be retried. */
  stop(runId: string): boolean {
    const c = this.running.get(runId);
    c?.abort();
    return c !== undefined;
  }

  private async updateRun(project: string, id: string, change: (r: CritiqueRun) => CritiqueRun): Promise<CritiqueRun> {
    const next = await serial(this.key(project, id), async () => {
      const cur = this.settle(await findRun(this.home, project, id));
      const changed = CritiqueRunSchema.parse(change(cur));
      await writeRun(this.home, changed);
      return changed;
    });
    this.publish(project, id);
    return next;
  }

  private async setCritique(project: string, id: string, feature: string, patch: Partial<FeatureCritique>): Promise<void> {
    await this.updateRun(project, id, (r) => ({ ...r, critiques: r.critiques.map((c) => (c.feature === feature ? { ...c, ...patch } : c)) }));
  }

  private async work(run: CritiqueRun, d: Detection, checkout: string, ids: string[], signal: AbortSignal): Promise<void> {
    const criticizer = await readCriticizerText(this.home, this.deps.globalSkillsDir);
    const flat = new Map(flattenFeatures(d.features).map((f) => [f.feature.id, f] as const));
    const parentOf = (id: string) => {
      const p = flat.get(id)?.parent;
      return p ? (flat.get(p)?.feature ?? null) : null;
    };
    const queue = [...ids];
    const one = async (id: string) => {
      const entry = flat.get(id);
      if (signal.aborted || !entry) {
        await this.setCritique(run.project, run.id, id, { status: "failed", error: signal.aborted ? "Stopped" : "This feature is no longer in the detection" });
        return;
      }
      await this.setCritique(run.project, run.id, id, { status: "running", error: undefined });
      try {
        const before = await repoState(checkout, this.deps.exec);
        if (before.commit !== run.commit) throw invalid(`The checkout is at ${before.commit.slice(0, 7)} and this run was made at ${run.commit.slice(0, 7)}. Start a new review`);
        const res = await critiqueFeature(this.claude, { project: run.project, commit: run.commit, checkout, feature: entry.feature, parent: parentOf(id), criticizer, signal });
        assertUnchanged(before, await repoState(checkout, this.deps.exec));
        await this.setCritique(run.project, run.id, id, { status: "done", scope: res.scope, findings: res.findings, cost: res.cost, error: undefined });
      } catch (err) {
        await this.setCritique(run.project, run.id, id, { status: "failed", findings: [], error: (err instanceof Error ? err.message : String(err)).slice(0, 800) });
      }
    };
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
    };
    await Promise.all(Array.from({ length: Math.min(CRITIQUE_CONCURRENCY, queue.length) }, worker));
  }

  // ---- the board and the picks ------------------------------------------------------------------------------------

  /** Writes the critique as a Lavish page, opens it and starts listening for the person's picks. */
  async openBoard(project: string, runId: string): Promise<{ url: string }> {
    const run = await findRun(this.home, project, runId);
    if (!run.critiques.some((c) => c.status === "done")) throw invalid("No review has finished yet, so there is nothing to show");
    const file = boardFile(this.home, project, runId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, renderBoard(run, project));
    const url = await openInLavish(file, this.deps.lavish);
    if (this.deps.listen !== false) this.listen(run, file);
    return { url };
  }

  private listen(run: CritiqueRun, file: string): void {
    if (this.listeners.has(run.id)) return;
    const listener = { stopped: false };
    this.listeners.set(run.id, listener);
    void this.poll(run, file, listener).finally(() => {
      if (this.listeners.get(run.id) === listener) this.listeners.delete(run.id);
    });
  }

  private async poll(run: CritiqueRun, file: string, listener: { stopped: boolean }): Promise<void> {
    let reply: string | undefined;
    let failures = 0;
    while (!listener.stopped) {
      const res = await pollPlanPage(file, this.deps.lavish, reply);
      reply = undefined;
      if (listener.stopped) return;
      const ended = /^\s*session_ended:\s*true\s*$/m.test(res.stdout);
      const rows = parseBatchRows(res.stdout);
      if (!/^\s*status:\s*feedback\s*$/m.test(res.stdout)) {
        if (res.code === 124) continue;
        if (res.code === 0 || ++failures >= 3) return;
        await new Promise<void>((r) => setTimeout(r, 5_000));
        continue;
      }
      failures = 0;
      if (rows.length > 0) reply = await this.handlePicks(run.project, run.id, rows);
      else reply = "Nothing was sent to the pipeline: that was not a pick. Tick findings and use Queue my picks.";
      if (ended) return;
    }
  }

  /** What the board sent, as a reply for the board. Only a pick made for this run, naming findings this run has, can create anything. */
  async handlePicks(project: string, runId: string, rows: unknown[]): Promise<string> {
    const replies: string[] = [];
    for (const row of rows) {
      const parsed = FixPickSchema.safeParse(row);
      if (!parsed.success || parsed.data.run !== runId) {
        replies.push("Ignored a message that was not a pick for this critique run. Nothing was sent.");
        continue;
      }
      try {
        replies.push(await this.sendPick(project, parsed.data));
      } catch (err) {
        replies.push(`Nothing was sent: ${err instanceof Error ? err.message : "an unexpected error"}`.slice(0, 400));
      }
    }
    return replies.join(" ");
  }

  /**
   * Makes one pipeline item per feature from the findings the person picked. The text of an item comes from the stored critique, never from the pick.
   * A finding already sent is not sent again. Plans are started only when the pick said so.
   */
  async sendPick(project: string, pick: FixPick): Promise<string> {
    return serial(this.key(project, `send-${pick.run}`), async () => {
      const run = await findRun(this.home, project, pick.run);
      const byId = new Map(run.critiques.flatMap((c) => c.findings.map((f) => [f.id, { f, c }] as const)));
      const wanted = [...new Set(pick.items)];
      const unknown = wanted.find((id) => !byId.has(id));
      if (unknown) throw invalid(`The pick names ${unknown}, which this run does not have`);
      const fresh = wanted.filter((id) => !run.sent[id]);
      if (fresh.length === 0) return `Those findings were already sent (${[...new Set(wanted.map((id) => run.sent[id]))].join(", ")}).`;
      const groups = new Map<string, CritiqueFinding[]>();
      for (const id of fresh) {
        const { f, c } = byId.get(id) as { f: CritiqueFinding; c: FeatureCritique };
        groups.set(c.feature, [...(groups.get(c.feature) ?? []), f]);
      }
      // Everything is checked before the first item is made, so a brief over its limit never leaves half a pick behind.
      const ideas = [...groups].map(([feature, findings]) => {
        const c = run.critiques.find((x) => x.feature === feature) as FeatureCritique;
        return { feature, findings, title: fixTitle(c.title, findings.length), idea: buildFixIdea({ project, commit: run.commit, feature, featureTitle: c.title, findings }) };
      });
      const made: string[] = [];
      const notStarted: string[] = [];
      for (const { findings, title, idea } of ideas) {
        const item = await this.deps.pipeline.create({ project, title, idea });
        made.push(item.item.id);
        await this.updateRun(project, run.id, (r) => ({ ...r, sent: { ...r.sent, ...Object.fromEntries(findings.map((f) => [f.id, item.item.id])) } }));
        if (pick.start) {
          try {
            await this.deps.pipeline.start(item.item.id);
            await this.updateRun(project, run.id, (r) => ({ ...r, started: [...r.started, item.item.id] }));
          } catch {
            notStarted.push(item.item.id);
          }
        }
      }
      const base = `Created ${made.length} pipeline item${made.length === 1 ? "" : "s"} (${made.join(", ")}) from ${fresh.length} finding${fresh.length === 1 ? "" : "s"}.`;
      const plan = pick.start ? (notStarted.length > 0 ? ` The plan of ${notStarted.join(", ")} could not start: start it from the Pipeline page.` : " Their plans are starting.") : " No plan was started: start each from the Pipeline page.";
      return base + plan;
    });
  }
}
