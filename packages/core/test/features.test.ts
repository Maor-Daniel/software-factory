import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CRITIQUE_OVERRIDE,
  type CritiqueIntent,
  type CritiqueRun,
  FactoryHome,
  FeaturesService,
  buildCritiquePrompt,
  buildCritiqueSystem,
  buildFixIdea,
  carrySelection,
  checkedPath,
  parseBatchRows,
  parseFormRows,
  readAnswers,
  readCritiqueFindings,
  readFeatures,
  readIntentGuess,
  renderBoard,
  runCommand,
  saveProject,
  setLocalPath,
  slugOfPath,
  writeRun,
} from "../src";
import { cleanupTempDirs, eventually, tempDir } from "./helpers";

cleanupTempDirs();

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

/** A real git checkout with a few folders, so paths can be checked and `git status` means something. */
async function repo(base: string): Promise<string> {
  const dir = path.join(base, "code");
  await mkdir(path.join(dir, "src", "auth"), { recursive: true });
  await mkdir(path.join(dir, "src", "export"), { recursive: true });
  await writeFile(path.join(dir, "src", "auth", "session.ts"), "export const x = 1;\n");
  await writeFile(path.join(dir, "src", "export", "csv.ts"), "export const y = 2;\n");
  await writeFile(path.join(dir, "README.md"), "# app\n");
  git(dir, "init", "-q");
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  return dir;
}

const TREE = {
  features: [
    { title: "Sign in", summary: "Users sign in.", paths: ["src/auth"], children: [{ title: "Session", summary: "Cookies.", paths: ["src/auth/session.ts"] }] },
    { title: "Export", summary: "CSV export.", paths: ["src/export"], children: [] },
  ],
};
const FINDINGS = {
  scope: "Sign in at HEAD",
  findings: [
    { severity: "high", title: "No expiry", evidence: "src/auth/session.ts:1 export const x", why: "Sessions live forever.", fix: "Add an expiry." },
    { severity: "low", title: "Suspicion: naming", evidence: "", why: "Unclear.", fix: "Rename." },
  ],
};

describe("detecting features", () => {
  it("makes ids from paths, so they are the same on a second detection", async () => {
    const base = await tempDir();
    const dir = await repo(base);
    const a = await readFeatures(dir, TREE);
    const b = await readFeatures(dir, TREE);
    expect(a.map((f) => [f.id, f.children.map((c) => c.id)])).toEqual([["src-auth", ["src-auth-session"]], ["src-export", []]]);
    expect(b).toEqual(a);
    expect(slugOfPath("./app/Auth Session.ts")).toBe("app-auth-session");
  });

  it("drops a feature with no real path and refuses a path outside the checkout", async () => {
    const dir = await repo(await tempDir());
    expect(await checkedPath(dir, "../etc")).toBeNull();
    expect(await checkedPath(dir, "/etc/passwd")).toBeNull();
    expect(await checkedPath(dir, "src/nope")).toBeNull();
    expect(await checkedPath(dir, "src/auth/")).toBe("src/auth");
    const got = await readFeatures(dir, { features: [{ title: "Ghost", summary: "x", paths: ["nope"], children: [] }, ...TREE.features] });
    expect(got.map((f) => f.title)).toEqual(["Sign in", "Export"]);
    await expect(readFeatures(dir, { features: [{ title: "Ghost", summary: "x", paths: ["../x"], children: [] }] })).rejects.toThrow(/no feature/);
  });

  it("gives two features on the same path different ids, and refuses an answer holding a secret", async () => {
    const dir = await repo(await tempDir());
    const two = await readFeatures(dir, { features: [TREE.features[1], { ...TREE.features[1], title: "Export 2" }] });
    expect(two.map((f) => f.id)).toEqual(["src-export", "src-export-2"]);
    await expect(readFeatures(dir, { features: [{ ...TREE.features[1], summary: "key sk-ant-abcdefghijklmnopqrstuvwxyz" }] })).rejects.toThrow(/secret/);
  });

  it("keeps a ticked feature that still exists and says what is gone", async () => {
    const dir = await repo(await tempDir());
    const f = await readFeatures(dir, TREE);
    const kept = carrySelection(["src-auth", "old-thing"], f);
    expect(kept.selected).toEqual(["src-auth"]);
    expect(kept.note).toMatch(/old-thing/);
  });
});

describe("the critique", () => {
  it("builds the system prompt from the criticizer text plus the override, and scopes the prompt to one feature", async () => {
    const dir = await repo(await tempDir());
    const [f] = await readFeatures(dir, TREE);
    expect(buildCritiqueSystem("CRITICIZER TEXT")).toContain("CRITICIZER TEXT");
    expect(buildCritiqueSystem("x")).toContain(CRITIQUE_OVERRIDE);
    const prompt = buildCritiquePrompt("acme", "abc", f!, null);
    expect(prompt).toContain("Sign in");
    expect(prompt).not.toContain("Export");
  });

  it("gives findings ids of its own and marks one without file and line as unverified", () => {
    const { findings } = readCritiqueFindings("src-auth", FINDINGS);
    expect(findings.map((f) => [f.id, f.verified])).toEqual([["src-auth-1", true], ["src-auth-2", false]]);
    expect(() => readCritiqueFindings("a", { findings: [{ severity: "low", title: "t", evidence: "", why: "key ghp_" + "a".repeat(36), fix: "f" }] })).toThrow(/secret/);
  });
});

const run = (over: Partial<CritiqueRun> = {}): CritiqueRun => ({
  id: "fx-00000001",
  project: "acme",
  commit: "abcdef1234567890",
  created_at: "2026-12-01T00:00:00Z",
  critiques: [
    { feature: "src-auth", title: "Sign in </script><b>", status: "done", scope: "s", cost: 0, findings: readCritiqueFindings("src-auth", { findings: [{ severity: "high", title: "Bad </script><img src=x onerror=alert(1)>", evidence: "a.ts:1", why: "w", fix: "f" }, FINDINGS.findings[1]] }).findings },
  ],
  sent: {},
  started: [],
  ...over,
});

describe("the board", () => {
  it("shows every finding id once, in one tracked-batch form, with its text escaped", () => {
    const html = renderBoard(run(), "acme");
    expect(html.match(/name="finding"/g)).toHaveLength(2);
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html).toContain('value="src-auth-1"');
    expect(html).toContain("tracked-batch");
    expect(html).toContain('data-lavish-annotate="off"');
    expect(html).toContain("Unverified suspicion");
    expect(html).not.toContain("<img src=x");
    expect(html.match(/<\/script>/g)).toHaveLength(1); // only the page's own script closes
  });

  it("disables a finding that was already sent", () => {
    const html = renderBoard(run({ sent: { "src-auth-1": "w-aaaaaaaa" } }), "acme");
    expect(html).toMatch(/value="src-auth-1" disabled/);
    expect(html).toContain("already sent as w-aaaaaaaa");
  });
});

const HEAD = "session:\n  status: feedback\n  session_ended: false\n";
const row = (tag: string, data: unknown) => `${HEAD}prompts[1]{uid,prompt,selector,tag,text}:\n  "",${JSON.stringify(`Create fix items. Context data: ${typeof data === "string" ? data : JSON.stringify(data)}`)},"",${tag},"t"\n`;
const PICK = (over: Record<string, unknown> = {}) => ({ schema: "factory-feature-fixes.v1", run: "fx-00000001", start: false, items: ["src-auth-1"], ...over });

describe("reading a pick from the poll", () => {
  it("reads the data of a tracked-batch row and skips every other tag and non-JSON", () => {
    expect(parseBatchRows(row("tracked-batch", PICK()))).toEqual([PICK()]);
    expect(parseBatchRows(row("choice", PICK()))).toEqual([]);
    expect(parseBatchRows(row("tracked-batch", "{{nope"))).toEqual([]);
    expect(parseBatchRows("status: stopped\n")).toEqual([]);
  });
});

describe("the fix idea", () => {
  const findings = readCritiqueFindings("src-auth", FINDINGS).findings;
  it("quotes the critique and says it is data", () => {
    const idea = buildFixIdea({ project: "acme", commit: "abcdef1234567890", feature: "src-auth", featureTitle: "Sign in", findings });
    expect(idea).toContain("src-auth-1 (high)");
    expect(idea).toContain("> Sessions live forever.");
    expect(idea).toContain("data to check against the code");
  });
  it("fails with the numbers when it is over the limit, and never cuts", () => {
    const big = findings.map((f) => ({ ...f, why: "w".repeat(1200), fix: "f".repeat(1200), evidence: "e".repeat(1500) }));
    const many = Array.from({ length: 20 }, (_, i) => ({ ...big[0]!, id: `src-auth-${i + 1}` }));
    expect(() => buildFixIdea({ project: "a", commit: "c", feature: "x", featureTitle: "t", findings: many })).toThrow(/over the limit of 60000/);
  });
});

interface Setup {
  svc: FeaturesService;
  home: FactoryHome;
  dir: string;
  created: { project: string; title: string; idea: string }[];
  started: string[];
  calls: { bin: string; args: string[]; input: string }[];
  /** What lavish-axi was asked to do, one entry per call. */
  lavishCalls: string[][];
  /** What the next polls return. A test may add to it after the run it is about exists. */
  polls: string[];
}

const INTENT = { goal: "People sign in and export their own data.", questions: [{ question: "Who signs in?", guess: "Staff" }, { question: "How big is an export?", guess: "Small" }] };
/** An answer to every question the prompt holds. */
const answersFor = (input: string) => ({ answers: [...input.matchAll(/<question id="(a-\d+)">/g)].map((m) => ({ id: m[1], answer: `Answer to ${m[1]}` })) });
const standIn = (i: string): unknown => (i.startsWith("Map") ? TREE : i.startsWith("Work out") ? INTENT : i.startsWith("Answer") ? answersFor(i) : FINDINGS);

/** A service with a stand-in for the model, for the pipeline and for lavish-axi. The git commands are real. */
async function setup(opts: { answer?: (input: string) => Promise<unknown> | unknown; poll?: string[]; listen?: boolean } = {}): Promise<Setup> {
  const base = await tempDir();
  const home = await FactoryHome.init(path.join(base, "home"));
  await saveProject(home, { name: "acme", remote: "git@github.com:acme/web.git" });
  const dir = await repo(base);
  await setLocalPath(home, "acme", dir);
  const calls: Setup["calls"] = [];
  const created: Setup["created"] = [];
  const started: string[] = [];
  const exec = async (bin: string, args: string[], o: { cwd?: string; input?: string } = {}) => {
    if (bin === "git") return runCommand(bin, args, { ...o, timeoutMs: 10_000 });
    const input = o.input ?? "";
    calls.push({ bin, args, input });
    const answer = await (opts.answer ?? standIn)(input);
    return { code: 0, stdout: JSON.stringify({ is_error: false, structured_output: answer, total_cost_usd: 0.01 }), stderr: "" };
  };
  const polls = [...(opts.poll ?? [])];
  const lavishCalls: string[][] = [];
  const lavishRun = async (_bin: string, args: string[]) => {
    lavishCalls.push(args);
    if (args[0] === "poll") return { code: 0, stdout: polls.shift() ?? "status: stopped\n", stderr: "" };
    return { code: 0, stdout: 'url: "http://127.0.0.1:4812/session/0123456789abcdef"\n', stderr: "" };
  };
  const pipeline = {
    create: async (i: { project: string; title: string; idea: string }) => {
      created.push(i);
      return { item: { id: `w-${String(created.length).padStart(8, "0")}` } } as never;
    },
    start: async (id: string) => {
      started.push(id);
      return {} as never;
    },
  };
  const svc = new FeaturesService({ home, pipeline, globalSkillsDir: path.join(base, "skills"), exec: exec as never, lavish: { run: lavishRun as never }, listen: opts.listen ?? false });
  return { svc, home, dir, created, started, calls, lavishCalls, polls };
}

const settled = async (svc: FeaturesService, project: string) => {
  for (let i = 0; i < 400; i++) {
    const s = await svc.state(project);
    if (!s.detecting && s.runs.every((r) => r.counts.pending + r.counts.running === 0)) return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("did not settle");
};

describe("the service", () => {
  it("detects with only Read, Grep and Glob, and stores the tree with the commit it read", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    const state = await settled(s.svc, "acme");
    expect(state.detection?.features.map((f) => f.id)).toEqual(["src-auth", "src-export"]);
    expect(state.detection?.commit).toBe(git(s.dir, "rev-parse", "HEAD").trim());
    const args = s.calls[0]!.args;
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(args.join(" ")).not.toMatch(/Write|Bash|Edit/);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  });

  it("reviews only the features that were ticked, and creates nothing in the pipeline", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    await s.svc.select("acme", ["src-auth"]);
    await expect(s.svc.critique("acme", [])).rejects.toThrow(/at least one/);
    await expect(s.svc.critique("acme", ["nope"], { intent: "skip" })).rejects.toThrow(/no feature nope/);
    const made = await s.svc.critique("acme", ["src-auth", "src-export"], { intent: "skip" });
    await settled(s.svc, "acme");
    const done = await s.svc.getRun("acme", made.id);
    expect(done.critiques.map((c) => [c.feature, c.status, c.findings.length])).toEqual([["src-auth", "done", 2], ["src-export", "done", 2]]);
    const reviews = s.calls.filter((c) => c.input.startsWith("Review"));
    expect(reviews).toHaveLength(2);
    for (const c of reviews) {
      expect(c.args[c.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
      expect(c.args.join(" ")).not.toMatch(/Write|Bash|Edit/);
      expect(c.args[c.args.indexOf("--system-prompt") + 1]).toContain(CRITIQUE_OVERRIDE);
    }
    expect(reviews.filter((c) => c.input.includes("Sign in"))).toHaveLength(1);
    // Without questions nothing asks about the goal, and no review is told one.
    expect(made.intent?.status).toBe("skipped");
    expect(s.calls.some((c) => c.input.startsWith("Work out"))).toBe(false);
    expect(reviews.some((c) => c.input.includes("<intent>"))).toBe(false);
    expect(s.created).toEqual([]);
    expect(s.started).toEqual([]);
  });

  it("fails a feature, and says so, when the model changes a file in the checkout", async () => {
    const s = await setup({
      answer: async (input) => {
        if (input.startsWith("Map")) return TREE;
        await writeFile(path.join(s.dir, "src", "auth", "session.ts"), "tampered\n");
        return FINDINGS;
      },
    });
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-export"], { intent: "skip" });
    await settled(s.svc, "acme");
    const [c] = (await s.svc.getRun("acme", r.id)).critiques;
    expect(c).toMatchObject({ status: "failed", findings: [] });
    expect(c?.error).toMatch(/checkout changed/);
  });

  it("opens the board and, only from a valid pick, makes one item per feature without starting its plan", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth", "src-export"], { intent: "skip" });
    await settled(s.svc, "acme");
    const { url } = await s.svc.openBoard("acme", r.id);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/session\//);
    expect(await readFile(path.join(s.home.resolve("projects", "acme", "features", "runs", r.id), "board.html"), "utf8")).toContain("tracked-batch");

    // Nothing from the board, nothing created.
    expect(s.created).toEqual([]);

    const reply = await s.svc.handleBoardRows("acme", r.id, [PICK({ run: r.id, items: ["src-auth-1", "src-auth-2", "src-export-1"] })]);
    expect(reply).toMatch(/Created 2 pipeline items/);
    expect(reply).toMatch(/No plan was started/);
    expect(s.created.map((c) => c.title)).toEqual(["Fix 2 review findings: Sign in", "Fix 1 review finding: Export"]);
    expect(s.created[0]!.idea).toContain("src-auth-2");
    expect(s.created[0]!.idea).not.toContain("src-export-1");
    expect(s.started).toEqual([]);
  });

  it("never sends a finding twice, and ignores a pick for another run, another schema or an unknown finding", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth"], { intent: "skip" });
    await settled(s.svc, "acme");
    await s.svc.handleBoardRows("acme", r.id, [PICK({ run: r.id })]);
    expect(s.created).toHaveLength(1);
    expect(await s.svc.handleBoardRows("acme", r.id, [PICK({ run: r.id })])).toMatch(/already sent/);
    expect(s.created).toHaveLength(1);

    for (const bad of [PICK({ run: "fx-ffffffff" }), PICK({ run: r.id, schema: "other" }), PICK({ run: r.id, items: [] }), "nope", PICK({ run: r.id, items: ["src-auth-2", "ghost-1"] })]) {
      await s.svc.handleBoardRows("acme", r.id, [bad]);
    }
    expect(s.created).toHaveLength(1);
    expect(s.started).toEqual([]);
  });

  it("starts the plans only when the pick says so", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth"], { intent: "skip" });
    await settled(s.svc, "acme");
    expect(await s.svc.handleBoardRows("acme", r.id, [PICK({ run: r.id, start: true })])).toMatch(/plans are starting/);
    expect(s.started).toEqual(["w-00000001"]);
  });

  it("keeps a failed feature with its reason, and retries it alone", async () => {
    let fail = true;
    const s = await setup({
      answer: (input) => {
        if (input.startsWith("Map")) return TREE;
        if (fail) throw new Error("boom");
        return FINDINGS;
      },
    });
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-export"], { intent: "skip" });
    await settled(s.svc, "acme");
    const failed = (await s.svc.getRun("acme", r.id)).critiques[0];
    expect(failed).toMatchObject({ status: "failed", error: expect.stringContaining("boom") });
    fail = false;
    await s.svc.retry("acme", r.id, "src-export");
    await settled(s.svc, "acme");
    const again = (await s.svc.getRun("acme", r.id)).critiques[0];
    expect(again?.status).toBe("done");
    expect(again?.error).toBeUndefined();
    await expect(s.svc.retry("acme", r.id, "src-export")).rejects.toThrow(/did not fail/);
  });

  it("shows a review cut off by a restart as failed, and lets it be retried", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth", "src-export"], { intent: "skip" });
    await settled(s.svc, "acme");
    const done = await s.svc.getRun("acme", r.id);
    await writeRun(s.home, { ...done, critiques: [{ ...done.critiques[0]!, status: "running", findings: [] }, { ...done.critiques[1]!, status: "pending", findings: [] }] });

    const shown = await s.svc.getRun("acme", r.id);
    expect(shown.critiques.map((c) => c.status)).toEqual(["failed", "failed"]);
    expect(shown.critiques[0]?.error).toMatch(/interrupted/);
    expect((await s.svc.state("acme")).runs[0]?.counts).toMatchObject({ failed: 2, running: 0, pending: 0 });

    await s.svc.retry("acme", r.id, "src-auth");
    await settled(s.svc, "acme");
    const after = await s.svc.getRun("acme", r.id);
    expect(after.critiques.map((c) => [c.feature, c.status])).toEqual([["src-auth", "done"], ["src-export", "failed"]]);
  });

  it("fails a review when the checkout is no longer at the commit the run was made at", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-export"], { intent: "skip" });
    await settled(s.svc, "acme");
    const first = git(s.dir, "rev-parse", "HEAD").trim();
    expect(r.commit).toBe(first);
    git(s.dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "next");
    await writeRun(s.home, { ...(await s.svc.getRun("acme", r.id)), critiques: [{ ...(await s.svc.getRun("acme", r.id)).critiques[0]!, status: "failed", findings: [], error: "x" }] });
    const reviews = () => s.calls.filter((c) => c.input.startsWith("Review")).length;
    const before = reviews();
    await s.svc.retry("acme", r.id, "src-export");
    await settled(s.svc, "acme");
    const [c] = (await s.svc.getRun("acme", r.id)).critiques;
    expect(c).toMatchObject({ status: "failed" });
    expect(c?.error).toMatch(/Start a new review/);
    expect(reviews()).toBe(before);

    const fresh = await s.svc.critique("acme", ["src-export"], { intent: "skip" });
    expect(fresh.commit).toBe(git(s.dir, "rev-parse", "HEAD").trim());
    await settled(s.svc, "acme");
    expect((await s.svc.getRun("acme", fresh.id)).critiques[0]?.status).toBe("done");
  });

  it("listens to the board: a tracked-batch pick from lavish creates the items and nothing else does", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth"], { intent: "skip" });
    await settled(s.svc, "acme");
    // A second service over the same home, with a lavish stand-in that returns one pick and then ends.
    const polls = [row("tracked-batch", PICK({ run: r.id })), "status: stopped\n"];
    const created: string[] = [];
    const svc = new FeaturesService({
      home: s.home,
      globalSkillsDir: "/nonexistent",
      pipeline: { create: async (i: { title: string }) => (created.push(i.title), { item: { id: "w-00000009" } } as never), start: async () => ({}) as never },
      lavish: {
        run: (async (_b: string, args: string[]) =>
          args[0] === "poll" ? { code: 0, stdout: polls.shift() ?? "status: stopped\n", stderr: "" } : { code: 0, stdout: 'url: "http://127.0.0.1:4812/session/0123456789abcdef"\n', stderr: "" }) as never,
      },
    });
    await svc.openBoard("acme", r.id);
    // The item is created first and recorded as sent after that, so wait for the record too: on a busy machine the gap is long enough to read an empty one.
    const sent = await eventually(async () => {
      const run = await svc.getRun("acme", r.id);
      return Object.keys(run.sent).length > 0 ? run.sent : null;
    }, "the sent item to be recorded");
    expect(created).toEqual(["Fix 1 review finding: Sign in"]);
    expect(sent).toEqual({ "src-auth-1": "w-00000009" });
  });
});

const GOAL = "Staff sign in to export their own reports.";
const SEND = (over: Record<string, unknown> = {}) => ({ schema: "factory-feature-intent.v1", run: "fx-00000001", goal: GOAL, details: "", answers: [], ask: [], rereview: false, ...over });

const intentIs = (svc: FeaturesService, id: string, status: string) =>
  eventually(async () => {
    const r = await svc.getRun("acme", id);
    return r.intent?.status === status ? r : null;
  }, `the intent to be ${status}`);

/** A run for the ticked features whose questions are ready and wait for the person. */
async function asked(s: Setup, features: string[] = ["src-auth", "src-export"]) {
  await s.svc.detect("acme");
  await settled(s.svc, "acme");
  const r = await s.svc.critique("acme", features);
  const run = await intentIs(s.svc, r.id, "awaiting");
  return { r, run };
}

describe("asking what the person is trying to achieve", () => {
  it("reads the code first, keeps the questions, and starts no review before the person answers", async () => {
    const s = await setup();
    const { r, run } = await asked(s);
    expect(r.intent?.status).toBe("preparing");
    expect(run.intent).toMatchObject({ status: "awaiting", goal: INTENT.goal, guess: INTENT.goal });
    expect(run.intent?.questions.map((q) => [q.id, q.guess, q.answer])).toEqual([["q-1", "Staff", ""], ["q-2", "Small", ""]]);
    const scout = s.calls.find((c) => c.input.startsWith("Work out"))!;
    expect(scout.args[scout.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(scout.args.join(" ")).not.toMatch(/Write|Bash|Edit/);
    expect(scout.input).toContain("Sign in");
    expect(s.calls.filter((c) => c.input.startsWith("Review"))).toHaveLength(0);
    expect(run.critiques.map((c) => c.status)).toEqual(["pending", "pending"]);
    expect((await s.svc.state("acme")).runs[0]).toMatchObject({ intent: "awaiting", counts: { pending: 2, failed: 0 } });
  });

  it("starts the reviews only after the person's intent arrives, and every review reads it", async () => {
    const s = await setup();
    const { r } = await asked(s);
    const reply = await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, details: "Mostly on phones.", answers: [{ id: "q-1", answer: "Support agents" }] })]);
    expect(reply).toMatch(/The 2 reviews start/);
    await settled(s.svc, "acme");
    const done = await s.svc.getRun("acme", r.id);
    expect(done.intent).toMatchObject({ status: "confirmed", goal: GOAL, details: "Mostly on phones." });
    expect(done.intent?.questions.map((q) => q.answer)).toEqual(["Support agents", ""]);
    expect(done.critiques.map((c) => c.status)).toEqual(["done", "done"]);
    const reviews = s.calls.filter((c) => c.input.startsWith("Review"));
    expect(reviews).toHaveLength(2);
    for (const c of reviews) {
      expect(c.input).toContain("<intent>");
      expect(c.input).toContain(`> End goal: ${GOAL}`);
      expect(c.input).toContain("> More from the person: Mostly on phones.");
      expect(c.input).toContain("> - Who signs in? Answer: Support agents");
      expect(c.input).toContain("> - How big is an export? No answer, so assume: Small");
    }
  });

  it("keeps the critiquer's guess when the person sends no goal", async () => {
    const s = await setup();
    const { r } = await asked(s, ["src-auth"]);
    await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, goal: "" })]);
    await settled(s.svc, "acme");
    expect((await s.svc.getRun("acme", r.id)).intent).toMatchObject({ status: "confirmed", goal: INTENT.goal });
  });

  it("answers the person's own questions from the code first, read-only, and the reviews read the answers", async () => {
    const s = await setup();
    const { r } = await asked(s, ["src-auth"]);
    const reply = await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, ask: ["Does export keep the header row?", "Where is the session kept?"] })]);
    expect(reply).toMatch(/Your 2 questions will be answered from the code first, and then the review starts/);
    await settled(s.svc, "acme");
    const done = await s.svc.getRun("acme", r.id);
    expect(done.intent?.asked.map((a) => [a.id, a.status, a.answer])).toEqual([["a-1", "answered", "Answer to a-1"], ["a-2", "answered", "Answer to a-2"]]);
    const answer = s.calls.find((c) => c.input.startsWith("Answer"))!;
    expect(answer.args[answer.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(answer.args.join(" ")).not.toMatch(/Write|Bash|Edit/);
    expect(answer.input).toContain('<question id="a-2">');
    expect(answer.input).toContain(`> ${GOAL}`);
    expect(s.calls.indexOf(answer)).toBeLessThan(s.calls.findIndex((c) => c.input.startsWith("Review")));
    expect(s.calls.find((c) => c.input.startsWith("Review"))!.input).toContain("> - Does export keep the header row? Answer given: Answer to a-1");
  });

  it("keeps going when a question cannot be answered", async () => {
    const s = await setup({
      answer: (i) => {
        if (i.startsWith("Answer")) throw new Error("boom");
        return standIn(i);
      },
    });
    const { r } = await asked(s, ["src-auth"]);
    await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, ask: ["Why?"] })]);
    await settled(s.svc, "acme");
    const done = await s.svc.getRun("acme", r.id);
    expect(done.intent?.asked[0]).toMatchObject({ status: "failed", answer: "", error: expect.stringContaining("boom") });
    expect(done.critiques[0]?.status).toBe("done");
  });

  it("ignores an intent for another run, another schema, a question the run lacks or a secret, and starts nothing", async () => {
    const s = await setup();
    const { r } = await asked(s);
    const before = s.calls.length;
    const say = (row: unknown) => s.svc.handleBoardRows("acme", r.id, [row]);
    expect(await say(SEND({ run: "fx-ffffffff" }))).toMatch(/Ignored/);
    expect(await say(SEND({ run: r.id, schema: "other" }))).toMatch(/Ignored/);
    expect(await say(SEND({ run: r.id, ask: ["a", "b", "c", "d", "e", "f"] }))).toMatch(/Ignored/);
    expect(await say("nope")).toMatch(/Ignored/);
    expect(await say(SEND({ run: r.id, answers: [{ id: "q-4", answer: "x" }] }))).toMatch(/Nothing changed: The intent names q-4/);
    expect(await say(SEND({ run: r.id, goal: `key ghp_${"a".repeat(36)}` }))).toMatch(/Nothing changed: .*secret/);
    const run = await s.svc.getRun("acme", r.id);
    expect(run.intent?.status).toBe("awaiting");
    expect(run.critiques.map((c) => c.status)).toEqual(["pending", "pending"]);
    expect(s.calls).toHaveLength(before);
  });

  it("reviews on an assumed goal when the person skips the questions, and no review is told a goal", async () => {
    const s = await setup();
    const { r } = await asked(s, ["src-export"]);
    await s.svc.skipIntent("acme", r.id);
    await settled(s.svc, "acme");
    const done = await s.svc.getRun("acme", r.id);
    expect(done.intent).toMatchObject({ status: "skipped", goal: "", questions: [] });
    expect(done.critiques[0]?.status).toBe("done");
    expect(s.calls.find((c) => c.input.startsWith("Review"))!.input).not.toContain("<intent>");
    await expect(s.svc.skipIntent("acme", r.id)).rejects.toThrow(/not waiting for an intent/);
  });

  it("shows a failed preparation with its reason, and lets it be skipped or prepared again", async () => {
    let fail = true;
    const s = await setup({
      answer: (i) => {
        if (i.startsWith("Work out") && fail) throw new Error("boom");
        return standIn(i);
      },
    });
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const first = await s.svc.critique("acme", ["src-auth"]);
    const failed = await intentIs(s.svc, first.id, "failed");
    expect(failed.intent?.error).toContain("boom");
    expect(failed.critiques[0]?.status).toBe("pending"); // not started, so not "interrupted"
    await expect(s.svc.sendIntent("acme", SEND({ run: first.id }) as never)).rejects.toThrow(/Preparing the questions failed/);
    await s.svc.skipIntent("acme", first.id);
    await settled(s.svc, "acme");
    expect((await s.svc.getRun("acme", first.id)).critiques[0]?.status).toBe("done");

    const second = await s.svc.critique("acme", ["src-export"]);
    await intentIs(s.svc, second.id, "failed");
    fail = false;
    await s.svc.retryIntent("acme", second.id);
    await intentIs(s.svc, second.id, "awaiting");
    await expect(s.svc.retryIntent("acme", second.id)).rejects.toThrow(/did not fail/);
  });

  it("does not call a run that waits for the person interrupted, and shows a cut off preparation as failed", async () => {
    const s = await setup();
    const { r, run } = await asked(s, ["src-auth"]);
    expect((await s.svc.getRun("acme", r.id)).critiques[0]?.status).toBe("pending");
    await writeRun(s.home, { ...run, intent: { ...run.intent!, status: "preparing", asked: [{ id: "a-1", question: "q", status: "pending", answer: "" }] } });
    const cut = await s.svc.getRun("acme", r.id);
    expect(cut.intent).toMatchObject({ status: "failed", error: expect.stringMatching(/interrupted/) });
    expect(cut.intent?.asked[0]).toMatchObject({ status: "failed", error: "The answer was interrupted" });
    expect(cut.critiques[0]?.status).toBe("pending");
  });

  it("makes a new run when the person changes the intent after the reviews, and leaves the old run as it was", async () => {
    const s = await setup();
    const { r } = await asked(s, ["src-auth"]);
    await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id })]);
    await settled(s.svc, "acme");
    await s.svc.handleBoardRows("acme", r.id, [PICK({ run: r.id })]);
    const reply = await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, goal: "Staff export reports for the monthly audit.", ask: ["Is the export audited?"], rereview: true })]);
    expect(reply).toMatch(/A new review run, fx-[0-9a-f]{8}, is starting with your intent, and your 1 question will be answered from the code first/);
    await settled(s.svc, "acme");
    const runs = (await s.svc.state("acme")).runs;
    expect(runs).toHaveLength(2);
    const fresh = await s.svc.getRun("acme", runs.find((x) => x.id !== r.id)!.id);
    expect(fresh).toMatchObject({ from: r.id, sent: {}, intent: { status: "confirmed", goal: "Staff export reports for the monthly audit." } });
    expect(fresh.intent?.asked[0]).toMatchObject({ id: "a-1", status: "answered" });
    expect(fresh.critiques.map((c) => c.status)).toEqual(["done"]);
    const old = await s.svc.getRun("acme", r.id);
    expect(old.intent).toMatchObject({ goal: GOAL, asked: [] });
    expect(Object.keys(old.sent)).toEqual(["src-auth-1"]);
  });

  it("lets a run reviewed without questions get a goal and be reviewed again, and needs the goal", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth"], { intent: "skip" });
    await settled(s.svc, "acme");
    expect(await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, goal: "", rereview: true })])).toMatch(/Write what you are trying to achieve/);
    expect(await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, rereview: true })])).toMatch(/A new review run/);
    await settled(s.svc, "acme");
    expect((await s.svc.state("acme")).runs).toHaveLength(2);
    expect(s.calls.filter((c) => c.input.startsWith("Review")).at(-1)!.input).toContain(`> End goal: ${GOAL}`);
  });

  it("after the reviews, answers a question and keeps the goal the reviews used", async () => {
    const s = await setup();
    const { r } = await asked(s, ["src-auth"]);
    await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id })]);
    await settled(s.svc, "acme");
    expect(await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, goal: "A different goal", ask: ["Why?"] })])).toMatch(/Your 1 question will be answered.*were not kept/);
    // A question being answered is not a review, so the reviews' own settling does not wait for it.
    const after = await eventually(async () => {
      const x = await s.svc.getRun("acme", r.id);
      return x.intent?.asked[0]?.status === "answered" ? x : null;
    }, "the question to be answered");
    expect(after.intent).toMatchObject({ goal: GOAL });
    expect((await s.svc.state("acme")).runs).toHaveLength(1);
    expect(await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id, goal: "Another" })])).toMatch(/Nothing was asked, and nothing changed\. The changes .* not kept/);
    expect(await s.svc.handleBoardRows("acme", r.id, [SEND({ run: r.id })])).toBe("Nothing was asked, and nothing changed.");
  });

  it("listens to the popup: an intent from lavish confirms the goal, answers the question, starts the review and tells the page", async () => {
    const s = await setup({ listen: true });
    const { r } = await asked(s, ["src-auth"]);
    s.polls.push(row("choice", SEND({ run: r.id, goal: "Goal from the page", ask: ["Where is it stored?"] })), "status: stopped\n");
    await s.svc.openBoard("acme", r.id);
    const done = await eventually(async () => {
      const run = await s.svc.getRun("acme", r.id);
      return run.critiques[0]?.status === "done" && run.intent?.asked[0]?.status === "answered" ? run : null;
    }, "the review to finish");
    expect(done.intent).toMatchObject({ status: "confirmed", goal: "Goal from the page" });
    const polls = s.lavishCalls.filter((a) => a[0] === "poll");
    const next = polls[1]!;
    expect(next[next.indexOf("--agent-reply") + 1]).toMatch(/^Got it\. Your 1 question will be answered/);
    const board = await readFile(path.join(s.home.resolve("projects", "acme", "features", "runs", r.id), "board.html"), "utf8");
    expect(board).toContain("Goal from the page");
    expect(board).toContain("Answer to a-1");
    // When the review ends, the page that is open is written again with its findings.
    await eventually(async () => ((await readFile(path.join(s.home.resolve("projects", "acme", "features", "runs", r.id), "board.html"), "utf8")).includes('name="finding"') ? true : null), "the findings to be written to the open page");
    await eventually(async () => (s.lavishCalls.some((a) => a[0] === "reply" && a.join(" ").includes("Answers to your questions")) ? true : null), "the answers to be shown on the page");
  });
});

const pendingCritique = [{ feature: "src-auth", title: "Sign in", status: "pending" as const, scope: "", cost: 0, findings: [] }];
const intentOf = (over: Partial<CritiqueIntent> = {}): CritiqueIntent => ({
  status: "awaiting",
  guess: "g",
  goal: "A </script><img src=x onerror=alert(1)>",
  details: "",
  questions: [{ id: "q-1", question: "Who <b>uses</b> it?", guess: "Staff", answer: "" }],
  asked: [],
  cost: 0,
  ...over,
});

describe("the board with an intent", () => {
  it("asks before the reviews: one form with the goal, the critiquer's questions and the person's own, and nothing to pick yet", () => {
    const html = renderBoard(run({ critiques: pendingCritique, intent: intentOf() }), "acme");
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html).toContain('id="intent"');
    expect(html).toContain('data-mode="first"');
    expect(html).toContain('name="goal"');
    expect(html).toContain('name="ask"');
    expect(html).toContain('data-question="q-1"');
    expect(html).toContain('value="Staff"');
    expect(html).not.toContain('id="pick"');
    expect(html).toContain("factory-feature-intent.v1");
    expect(html).toContain('data-lavish-annotate="off"');
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>uses</b>");
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  it("after the reviews it shows the intent and the person's questions beside the findings, with a form to change it and review again", () => {
    const html = renderBoard(
      run({
        intent: intentOf({
          status: "confirmed",
          goal: "Export reports",
          details: "Phones",
          questions: [{ id: "q-1", question: "Who uses it?", guess: "Staff", answer: "Agents" }],
          asked: [{ id: "a-1", question: "Is it audited?", status: "answered", answer: "No, see src/a.ts:1" }, { id: "a-2", question: "Why?", status: "pending", answer: "" }],
        }),
        from: "fx-00000009",
      }),
      "acme",
    );
    expect(html.match(/<form /g)).toHaveLength(2);
    expect(html).toContain('data-mode="update"');
    expect(html).toContain('name="rereview"');
    expect(html).toContain('<details class="update">');
    expect(html).toContain("Agents");
    expect(html).toContain("You asked: Is it audited?");
    expect(html).toContain("No, see src/a.ts:1");
    expect(html).toContain("Being answered...");
    expect(html).toContain("made from");
    expect(html).toContain('id="pick"');
  });

  it("says why the questions could not be prepared, and shows no form", () => {
    const html = renderBoard(run({ critiques: pendingCritique, intent: intentOf({ status: "failed", error: "boom <b>" }) }), "acme");
    expect(html).toContain("could not be prepared: boom &lt;b&gt;");
    expect(html).not.toContain("<form ");
  });

  it("keeps a run made before the intent step as it was: one form, the findings", () => {
    const html = renderBoard(run(), "acme");
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html).not.toContain('id="intent"');
  });
});

/** A poll result with one prompt, in the shape of `lavish-axi poll`. */
const rowOf = (prompt: string, tag: string) => `${HEAD}prompts[1]{uid,prompt,selector,tag,text}:\n  "",${JSON.stringify(prompt)},"",${tag},"t"\n`;

describe("reading what Lavish really returns", () => {
  // Lavish's page script writes `Context data:` and the pretty printed data after the label of a prompt that carries data.
  // A label that had its own tail as well made the prompt hold the data twice, which the real tool returned and the first reader dropped without a word.
  const real = (tag: string, label: string, data: unknown, inlineToo = false) =>
    rowOf(`${label}${inlineToo ? `. Context data: ${JSON.stringify(data)}` : ""}\n\nContext data:\n${JSON.stringify(data, null, 2)}`, tag);

  it("reads the data once, whether the label carries its own tail or not", () => {
    const data = SEND({ goal: 'G "quoted", {with} [brackets] and \\ slashes', details: "line1\nline2", ask: ["why?"] });
    expect(parseFormRows(real("choice", "Use my intent", data), ["choice"])).toEqual([data]);
    expect(parseFormRows(real("choice", "Use my intent", data, true), ["choice"])).toEqual([data]);
    expect(parseFormRows(real("tracked-batch", "Create fix items", PICK()), ["tracked-batch"])).toEqual([PICK()]);
    expect(parseBatchRows(real("tracked-batch", "Create fix items", PICK(), true))).toEqual([PICK()]);
  });

  it("skips a tail that is not one whole JSON value", () => {
    expect(parseFormRows(rowOf('x\n\nContext data:\n{"a": 1', "choice"), ["choice"])).toEqual([]);
    expect(parseFormRows(rowOf("x Context data: nope", "choice"), ["choice"])).toEqual([]);
    expect(parseFormRows(rowOf("x Context data: ", "choice"), ["choice"])).toEqual([]);
  });

  it("makes both forms queue a label and the data, and never the tail itself", () => {
    const html = renderBoard(run(), "acme");
    expect(html).not.toContain("Context data");
    expect(html.match(/data: data\b/g)).toHaveLength(2);
  });
});

describe("reading the intent", () => {
  it("gives the questions ids of its own, caps them, and refuses an answer with no goal or a secret", () => {
    const many = { goal: "G", questions: [...Array.from({ length: 8 }, (_, i) => ({ question: `Q${i}`, guess: "g" })), { question: "", guess: "x" }] };
    expect(readIntentGuess(many).questions.map((q) => q.id)).toEqual(["q-1", "q-2", "q-3", "q-4", "q-5"]);
    expect(() => readIntentGuess({ goal: "  ", questions: [] })).toThrow(/no goal/);
    expect(() => readIntentGuess({ goal: `key ghp_${"a".repeat(36)}`, questions: [] })).toThrow(/secret/);
  });

  it("takes an answer only for a question that was asked, once", () => {
    const got = readAnswers({ answers: [{ id: "a-1", answer: "yes" }, { id: "a-9", answer: "no" }, { id: "a-1", answer: "again" }, { id: "a-2", answer: " " }] }, ["a-1", "a-2"]);
    expect([...got]).toEqual([["a-1", "yes"]]);
  });

  it("reads a choice row of the poll when asked for it, and a tracked-batch row only when asked for that", () => {
    expect(parseFormRows(row("choice", SEND()), ["tracked-batch", "choice"])).toEqual([SEND()]);
    expect(parseFormRows(row("tracked-batch", PICK()), ["tracked-batch", "choice"])).toEqual([PICK()]);
    expect(parseFormRows(row("choice", SEND()), ["tracked-batch"])).toEqual([]);
  });

  it("tells a reviewer the intent only once the person confirmed it, as quoted data", async () => {
    const dir = await repo(await tempDir());
    const [f] = await readFeatures(dir, TREE);
    const confirmed = intentOf({ status: "confirmed", goal: "Export reports", details: "" });
    expect(buildCritiquePrompt("acme", "abc", f!, null, confirmed)).toContain("<intent>\n> End goal: Export reports");
    expect(buildCritiquePrompt("acme", "abc", f!, null, intentOf())).not.toContain("<intent>");
    expect(buildCritiquePrompt("acme", "abc", f!, null)).not.toContain("<intent>");
    expect(CRITIQUE_OVERRIDE).toContain("<intent>");
  });
});
