import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CRITIQUE_OVERRIDE,
  type CritiqueRun,
  FactoryHome,
  FeaturesService,
  buildCritiquePrompt,
  buildCritiqueSystem,
  buildFixIdea,
  carrySelection,
  checkedPath,
  parseBatchRows,
  readCritiqueFindings,
  readFeatures,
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
}

/** A service with a stand-in for the model, for the pipeline and for lavish-axi. The git commands are real. */
async function setup(opts: { answer?: (input: string) => Promise<unknown> | unknown; poll?: string[] } = {}): Promise<Setup> {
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
    const answer = await (opts.answer ?? ((i: string) => (i.startsWith("Map") ? TREE : FINDINGS)))(input);
    return { code: 0, stdout: JSON.stringify({ is_error: false, structured_output: answer, total_cost_usd: 0.01 }), stderr: "" };
  };
  const polls = [...(opts.poll ?? [])];
  const lavishRun = async (_bin: string, args: string[]) => {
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
  const svc = new FeaturesService({ home, pipeline, globalSkillsDir: path.join(base, "skills"), exec: exec as never, lavish: { run: lavishRun as never }, listen: false });
  return { svc, home, dir, created, started, calls };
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
    await expect(s.svc.critique("acme", ["nope"])).rejects.toThrow(/no feature nope/);
    const made = await s.svc.critique("acme", ["src-auth", "src-export"]);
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
    const r = await s.svc.critique("acme", ["src-export"]);
    await settled(s.svc, "acme");
    const [c] = (await s.svc.getRun("acme", r.id)).critiques;
    expect(c).toMatchObject({ status: "failed", findings: [] });
    expect(c?.error).toMatch(/checkout changed/);
  });

  it("opens the board and, only from a valid pick, makes one item per feature without starting its plan", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth", "src-export"]);
    await settled(s.svc, "acme");
    const { url } = await s.svc.openBoard("acme", r.id);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/session\//);
    expect(await readFile(path.join(s.home.resolve("projects", "acme", "features", "runs", r.id), "board.html"), "utf8")).toContain("tracked-batch");

    // Nothing from the board, nothing created.
    expect(s.created).toEqual([]);

    const reply = await s.svc.handlePicks("acme", r.id, [PICK({ run: r.id, items: ["src-auth-1", "src-auth-2", "src-export-1"] })]);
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
    const r = await s.svc.critique("acme", ["src-auth"]);
    await settled(s.svc, "acme");
    await s.svc.handlePicks("acme", r.id, [PICK({ run: r.id })]);
    expect(s.created).toHaveLength(1);
    expect(await s.svc.handlePicks("acme", r.id, [PICK({ run: r.id })])).toMatch(/already sent/);
    expect(s.created).toHaveLength(1);

    for (const bad of [PICK({ run: "fx-ffffffff" }), PICK({ run: r.id, schema: "other" }), PICK({ run: r.id, items: [] }), "nope", PICK({ run: r.id, items: ["src-auth-2", "ghost-1"] })]) {
      await s.svc.handlePicks("acme", r.id, [bad]);
    }
    expect(s.created).toHaveLength(1);
    expect(s.started).toEqual([]);
  });

  it("starts the plans only when the pick says so", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth"]);
    await settled(s.svc, "acme");
    expect(await s.svc.handlePicks("acme", r.id, [PICK({ run: r.id, start: true })])).toMatch(/plans are starting/);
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
    const r = await s.svc.critique("acme", ["src-export"]);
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
    const r = await s.svc.critique("acme", ["src-auth", "src-export"]);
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
    const r = await s.svc.critique("acme", ["src-export"]);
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

    const fresh = await s.svc.critique("acme", ["src-export"]);
    expect(fresh.commit).toBe(git(s.dir, "rev-parse", "HEAD").trim());
    await settled(s.svc, "acme");
    expect((await s.svc.getRun("acme", fresh.id)).critiques[0]?.status).toBe("done");
  });

  it("listens to the board: a tracked-batch pick from lavish creates the items and nothing else does", async () => {
    const s = await setup();
    await s.svc.detect("acme");
    await settled(s.svc, "acme");
    const r = await s.svc.critique("acme", ["src-auth"]);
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
