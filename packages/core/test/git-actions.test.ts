import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { GitActions, type Run, runCommand, validIdentity } from "../src";
import { type FakeGh, fakeGh } from "./fake-gh";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const sh = promisify(execFile);
const SYSTEM_PATH = "/usr/bin:/bin";

async function setup(opts: { identity?: boolean; gh?: boolean | "signed-out"; hooksFail?: boolean; maxFiles?: number; maxFileBytes?: number } = {}) {
  const base = await tempDir();
  const gh = await fakeGh(base);
  if (opts.gh === false) await gh.put("missing");
  else if (opts.gh !== "signed-out") await gh.put("login", "octocat\n");
  const gitconfig = path.join(base, "gitconfig");
  const hooks = path.join(base, "hooks");
  let text = opts.identity === false ? "" : "[user]\n\tname = Test Person\n\temail = test@example.invalid\n";
  if (opts.hooksFail) {
    await mkdir(hooks);
    await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\necho refused >&2\nexit 1\n");
    await chmod(path.join(hooks, "pre-commit"), 0o755);
    text += `[core]\n\thooksPath = ${hooks}\n`;
  }
  await writeFile(gitconfig, text);
  // The stand-in is always first, so what gh does never depends on whether the machine running the tests has one. A CI runner does.
  const env = { PATH: `${gh.bin}:${SYSTEM_PATH}`, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", GH_FAKE: gh.dir, HOME: base };
  const seen: { bin: string; args: string[] }[] = [];
  const run: Run = (bin, args, o) =>
    new Promise((resolve) => {
      seen.push({ bin, args });
      execFile(bin, args, { cwd: o.cwd, env: o.env, timeout: o.timeoutMs ?? 30_000, maxBuffer: o.maxBuffer ?? 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : (err as { code?: unknown }).code === "ENOENT" ? 127 : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err ? err.message : "") });
      });
    });
  const actions = new GitActions({ env, run, homeDir: path.join(base, "not-your-home"), maxFiles: opts.maxFiles, maxFileBytes: opts.maxFileBytes });
  const folder = path.join(base, "project");
  await mkdir(folder);
  return { base, gh, gitconfig, env, actions, folder, seen, run };
}

const git = (cwd: string, ...args: string[]) => sh("git", ["-C", cwd, ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
const put = async (root: string, rel: string, text = "x\n") => {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text);
};
const names = async (dir: string) => (await readdir(dir)).sort();

describe("previewInit", () => {
  it("lists the files a first commit would hold, leaving out what .gitignore leaves out", async () => {
    const { actions, folder } = await setup();
    await put(folder, "README.md");
    await put(folder, "src/index.ts");
    await put(folder, ".gitignore", "node_modules\n*.log\n");
    await put(folder, "node_modules/dep/index.js");
    await put(folder, "debug.log");
    const p = await actions.previewInit(folder);
    expect(p.blocked).toBeNull();
    expect(p.files).toBe(3);
    expect(p.sample.sort()).toEqual([".gitignore", "README.md", "src/index.ts"]);
    expect(p).toMatchObject({ identity: true, hasGitignore: true, tooMany: false, findings: [], big: [] });
  });

  it("does not touch the folder, not even to look at it", async () => {
    const { actions, folder } = await setup();
    await put(folder, "a.txt");
    await put(folder, "sub/b.txt");
    const before = [await names(folder), await names(path.join(folder, "sub"))];
    await actions.previewInit(folder);
    await actions.previewInit(folder);
    expect([await names(folder), await names(path.join(folder, "sub"))]).toEqual(before);
    await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
  });

  it("says git has no name and email to commit with", async () => {
    const { actions, folder } = await setup({ identity: false });
    await put(folder, "a.txt");
    expect((await actions.previewInit(folder)).identity).toBe(false);
  });

  it("is blocked for the home folder, a folder inside a checkout, a folder with nothing to commit, and says so", async () => {
    const { actions, folder, base, env } = await setup();
    const home = path.join(base, "not-your-home");
    await mkdir(home);
    await put(home, "a.txt");
    expect((await actions.previewInit(home)).blocked).toContain("your home folder");
    expect((await actions.previewInit("/")).blocked).toContain("your home folder");

    await put(folder, "a.txt");
    await sh("git", ["-C", folder, "init", "--quiet", "-b", "main"], { env: { ...process.env, ...env } });
    await mkdir(path.join(folder, "inner"));
    await put(folder, "inner/b.txt");
    const inside = await actions.previewInit(path.join(folder, "inner"));
    expect(inside.blocked).toContain("already inside the git checkout");
    expect(inside.blocked).toContain(folder);

    const empty = path.join(base, "empty");
    await mkdir(empty);
    expect((await actions.previewInit(empty)).blocked).toContain("no files to commit");
    await put(empty, ".gitignore", "*\n");
    expect((await actions.previewInit(empty)).blocked).toContain("no files to commit");
  });

  it("says a missing folder and a file are not folders", async () => {
    const { actions, folder } = await setup();
    await put(folder, "f.txt");
    await expect(actions.previewInit(path.join(folder, "nope"))).rejects.toMatchObject({ code: "folder-not-found" });
    await expect(actions.previewInit(path.join(folder, "f.txt"))).rejects.toMatchObject({ code: "folder-not-found" });
  });

  it("finds what looks like a secret and names the file, the line and the rule, never the text", async () => {
    const { actions, folder } = await setup();
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    await put(folder, "src/config.ts", `const a = 1;\nconst token = "${secret}";\n`);
    await put(folder, "ok.txt");
    const p = await actions.previewInit(folder);
    expect(p.findings).toEqual([{ path: "src/config.ts", rule: "github-token", line: 2 }]);
    expect(JSON.stringify(p)).not.toContain(secret);
  });

  it("does not look into a file that .gitignore leaves out, so a secret kept out stays out", async () => {
    const { actions, folder } = await setup();
    await put(folder, ".gitignore", ".env\n");
    await put(folder, ".env", `GITHUB_TOKEN=ghp_${"a1B2c3D4e5".repeat(4)}\n`);
    await put(folder, "a.txt");
    expect((await actions.previewInit(folder)).findings).toEqual([]);
  });

  it("reports files that are too big, and a folder with too many files without looking into any", async () => {
    const big = await setup({ maxFileBytes: 10 });
    await put(big.folder, "small.txt", "tiny");
    await put(big.folder, "huge.bin", "x".repeat(50));
    expect((await big.actions.previewInit(big.folder)).big).toEqual(["huge.bin"]);

    const many = await setup({ maxFiles: 2 });
    for (const n of ["a", "b", "c"]) await put(many.folder, `${n}.txt`, `ghp_${"a1B2c3D4e5".repeat(4)}`);
    const p = await many.actions.previewInit(many.folder);
    expect(p).toMatchObject({ tooMany: true, files: 3, findings: [] });
  });

  it("allows exactly as many files and as large a file as the limits say, and no more", async () => {
    const edge = await setup({ maxFiles: 2, maxFileBytes: 5 });
    await put(edge.folder, "a.txt", "12345");
    await put(edge.folder, "b.txt", "1");
    expect(await edge.actions.previewInit(edge.folder)).toMatchObject({ files: 2, tooMany: false, big: [] });
    await put(edge.folder, "c.txt", "1");
    expect((await edge.actions.previewInit(edge.folder)).tooMany).toBe(true);
    const over = await setup({ maxFileBytes: 5 });
    await put(over.folder, "a.txt", "123456");
    expect((await over.actions.previewInit(over.folder)).big).toEqual(["a.txt"]);
  });

  it("says git has no identity when it has only a name or only an email", async () => {
    for (const text of ["[user]\n\tname = Only Name\n", "[user]\n\temail = only@example.invalid\n"]) {
      const { actions, folder, gitconfig } = await setup();
      await writeFile(gitconfig, text);
      await put(folder, "a.txt");
      expect((await actions.previewInit(folder)).identity, text).toBe(false);
    }
  });

  it("says a folder whose file list does not even fit is too big, instead of failing", async () => {
    const { base, env, run } = await setup();
    const small = new GitActions({ env, run, homeDir: path.join(base, "not-your-home"), maxListBytes: 64 });
    const folder = path.join(base, "huge");
    await mkdir(folder);
    for (let i = 0; i < 30; i++) await put(folder, `file-number-${i}.txt`);
    const p = await small.previewInit(folder);
    expect(p).toMatchObject({ tooMany: true, blocked: null, findings: [], big: [], limit: 20000 });
    expect(p.files).toBeGreaterThan(20000);
    await expect(small.init(folder)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("more than 20000 files") });
    await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
  });

  it("says what the most files a first commit may hold is", async () => {
    const { actions, folder } = await setup({ maxFiles: 7 });
    await put(folder, "a.txt");
    expect((await actions.previewInit(folder)).limit).toBe(7);
  });

  it("works for a folder reached through a link, naming the real folder", async () => {
    const { actions, folder, base } = await setup();
    await put(folder, "a.txt");
    const link = path.join(base, "link");
    await symlink(folder, link);
    expect((await actions.previewInit(link)).folder).toBe(await realpath(folder));
  });
});

describe("init", () => {
  it("puts the folder under git on main with one commit holding the files .gitignore lets in", async () => {
    const { actions, folder } = await setup();
    await put(folder, "README.md");
    await put(folder, ".gitignore", "node_modules\n");
    await put(folder, "node_modules/x.js");
    const res = await actions.init(folder);
    expect(res).toMatchObject({ branch: "main", files: 2 });
    expect(res.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect((await git(folder, "branch", "--show-current")).stdout.trim()).toBe("main");
    expect((await git(folder, "log", "--format=%s")).stdout.trim()).toBe("First commit");
    expect((await git(folder, "ls-files")).stdout.split("\n").filter(Boolean).sort()).toEqual([".gitignore", "README.md"]);
    expect((await git(folder, "status", "--porcelain")).stdout).toBe("");
  });

  it("refuses each thing a rule says no to, and leaves no .git behind", async () => {
    const cases: [string, Parameters<typeof setup>[0], (f: string) => Promise<void>, RegExp][] = [
      ["a secret", {}, (f) => put(f, "k.txt", `AWS_SECRET_ACCESS_KEY=${"x".repeat(30)}\n`), /looks like a secret.*k\.txt on line 1 \(env-secret-assignment\)/],
      ["no identity", { identity: false }, (f) => put(f, "a.txt"), /no name and email/],
      ["too many files", { maxFiles: 1 }, async (f) => { await put(f, "a"); await put(f, "b"); }, /more than 1 files/],
      ["a huge file", { maxFileBytes: 5 }, (f) => put(f, "big.bin", "xxxxxxxxxx"), /over 0 MB.*big\.bin/],
      ["nothing to commit", {}, async () => undefined, /no files to commit/],
    ];
    for (const [label, opts, fill, message] of cases) {
      const { actions, folder } = await setup(opts);
      await fill(folder);
      await expect(actions.init(folder), label).rejects.toMatchObject({ code: "git-refused", message: expect.stringMatching(message) });
      await expect(stat(path.join(folder, ".git")), label).rejects.toBeDefined();
    }
  });

  it("refuses the home folder and a folder inside a checkout", async () => {
    const { actions, folder, base, env } = await setup();
    const home = path.join(base, "not-your-home");
    await mkdir(home);
    await put(home, "a.txt");
    await expect(actions.init(home)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("home folder") });
    await expect(stat(path.join(home, ".git"))).rejects.toBeDefined();

    await put(folder, "a.txt");
    await sh("git", ["-C", folder, "init", "--quiet", "-b", "main"], { env: { ...process.env, ...env } });
    await put(folder, "inner/b.txt");
    await expect(actions.init(path.join(folder, "inner"))).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("already inside") });
    await expect(stat(path.join(folder, "inner", ".git"))).rejects.toBeDefined();
  });

  it("removes the .git it made when the commit fails, so the folder is as it was", async () => {
    const { actions, folder } = await setup({ hooksFail: true });
    await put(folder, "a.txt");
    await expect(actions.init(folder)).rejects.toMatchObject({ code: "git-failed", message: expect.stringContaining("The first commit failed") });
    await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
    expect(await names(folder)).toEqual(["a.txt"]);
  });

  it("makes one repository for two clicks at once, and the second is told it is already one", async () => {
    const { actions, folder } = await setup();
    await put(folder, "a.txt");
    const results = await Promise.allSettled([actions.init(folder), actions.init(folder)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "git-refused", message: expect.stringContaining("already inside") });
    expect((await git(folder, "rev-list", "--count", "HEAD")).stdout.trim()).toBe("1");
  });

  it("never runs git outside the folder it was asked about, and never pushes", async () => {
    const { actions, folder, seen } = await setup();
    await put(folder, "a.txt");
    await actions.init(folder);
    expect(seen.some((s) => s.args.includes("push"))).toBe(false);
    expect(seen.filter((s) => s.bin === "gh")).toEqual([]);
  });
});

describe("what git and gh are told", () => {
  it("never lets them stop to ask a question, whatever the environment already said", async () => {
    const base = await tempDir();
    const bin = path.join(base, "bin");
    await mkdir(bin);
    const seen = path.join(base, "env.log");
    await writeFile(path.join(bin, "gh"), `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT|$GH_PROMPT_DISABLED|$GH_NO_UPDATE_NOTIFIER|$KEEP_ME" >> "${seen}"\nexit 1\n`);
    await chmod(path.join(bin, "gh"), 0o755);
    const actions = new GitActions({ env: { PATH: `${bin}:${SYSTEM_PATH}`, GIT_TERMINAL_PROMPT: "1", GH_PROMPT_DISABLED: "0", KEEP_ME: "kept" } });
    await actions.githubStatus();
    const first = (await readFile(seen, "utf8")).split("\n")[0];
    expect(first).toBe("0|1|1|kept");
  });
});

describe("githubStatus", () => {
  it("says the CLI is missing, with what to run", async () => {
    const { actions } = await setup({ gh: false });
    const s = await actions.githubStatus();
    expect(s).toMatchObject({ available: false, login: null, orgs: [] });
    expect(s.problem).toContain("`brew install gh`");
  });

  it("says the CLI is not signed in, with what to run", async () => {
    const { actions } = await setup({ gh: "signed-out" });
    const s = await actions.githubStatus();
    expect(s.available).toBe(false);
    expect(s.problem).toContain("`gh auth login`");
  });

  it("gives the account and its organisations, and drops anything that is not a name", async () => {
    const { actions, gh } = await setup();
    await gh.put("orgs", "MoveoTech\nacme-inc\n../evil\n\nhas space\n");
    expect(await actions.githubStatus()).toEqual({ available: true, login: "octocat", orgs: ["MoveoTech", "acme-inc"], problem: null });
  });
});

describe("createRepo", () => {
  async function repoFolder(opts: Parameters<typeof setup>[0] = {}) {
    const s = await setup(opts);
    await put(s.folder, "a.txt");
    await sh("git", ["-C", s.folder, "init", "--quiet", "-b", "main"], { env: { ...process.env, ...s.env } });
    return s;
  }

  it("creates a private repository under the account and adds it as origin, and pushes nothing", async () => {
    const { actions, folder, gh } = await repoFolder();
    const res = await actions.createRepo(folder, { owner: "octocat", name: "my-tool" });
    expect(res).toEqual({ owner: "octocat", name: "my-tool", url: "https://github.com/octocat/my-tool.git" });
    expect((await git(folder, "remote", "get-url", "origin")).stdout.trim()).toBe("https://github.com/octocat/my-tool.git");
    const create = (await gh.calls()).find((c) => c[0] === "repo");
    expect(create?.slice(0, 3)).toEqual(["repo", "create", "octocat/my-tool"]);
    expect(create).toContain("--private");
    expect(create).not.toContain("--public");
    expect(create).not.toContain("--push");
    expect(create?.[create.indexOf("--source") + 1]).toBe(await realpath(folder));
  });

  it("creates it under an organisation the account belongs to, and refuses any other owner", async () => {
    const { actions, folder, gh } = await repoFolder();
    await gh.put("orgs", "MoveoTech\n");
    await expect(actions.createRepo(folder, { owner: "stranger", name: "x" })).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("octocat, MoveoTech") });
    expect((await gh.calls()).some((c) => c[0] === "repo")).toBe(false);
    expect((await actions.createRepo(folder, { owner: "MoveoTech", name: "x" })).owner).toBe("MoveoTech");
  });

  it("refuses names and owners that are not names, before asking GitHub anything", async () => {
    const { actions, folder, gh } = await repoFolder();
    for (const bad of [{ owner: "octocat", name: "" }, { owner: "octocat", name: "a b" }, { owner: "octocat", name: ".." }, { owner: "octocat", name: "x".repeat(101) }, { owner: "oct/cat", name: "x" }, { owner: "-octocat", name: "x" }, { owner: "", name: "x" }, { owner: "octocat", name: "a;b" }]) {
      await expect(actions.createRepo(folder, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "git-refused" });
    }
    expect(await gh.calls()).toEqual([]);
  });

  it("says a folder that is not a repository needs to become one first", async () => {
    const { actions, folder } = await setup();
    await put(folder, "a.txt");
    await expect(actions.createRepo(folder, { owner: "octocat", name: "x" })).rejects.toMatchObject({ code: "project-not-git" });
  });

  it("refuses when there is already an origin, and does not show a password in its address", async () => {
    const { actions, folder, gh } = await repoFolder();
    await git(folder, "remote", "add", "origin", "https://someone:ghp_secretsecretsecret@github.com/acme/web.git");
    const err = await actions.createRepo(folder, { owner: "octocat", name: "x" }).catch((e) => e);
    expect(err).toMatchObject({ code: "git-refused", message: expect.stringContaining("already has an origin: https://github.com/acme/web.git") });
    expect(err.message).not.toContain("secretsecret");
    expect((await gh.calls()).some((c) => c[0] === "repo")).toBe(false);
  });

  it("says when the GitHub CLI is missing or signed out, and creates nothing", async () => {
    const missing = await repoFolder({ gh: false });
    await expect(missing.actions.createRepo(missing.folder, { owner: "octocat", name: "x" })).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("`brew install gh`") });
    const out = await repoFolder({ gh: "signed-out" });
    await expect(out.actions.createRepo(out.folder, { owner: "octocat", name: "x" })).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("`gh auth login`") });
    await expect(git(out.folder, "remote", "get-url", "origin")).rejects.toBeDefined();
  });

  it("says so when GitHub created the repository but it was not added as origin", async () => {
    const { actions, folder, gh } = await repoFolder();
    await gh.put("repo-no-origin");
    await expect(actions.createRepo(folder, { owner: "octocat", name: "x" })).rejects.toMatchObject({ code: "git-failed", message: expect.stringContaining("was not added as origin") });
  });

  it("says a name that is taken is taken, and reports any other failure of GitHub", async () => {
    const { actions, folder, gh } = await repoFolder();
    await gh.put("repo-exists");
    await expect(actions.createRepo(folder, { owner: "octocat", name: "taken" })).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("octocat/taken already exists") });
    await rm(path.join(gh.dir, "repo-exists"), { force: true });
    await gh.put("repo-fails");
    await expect(actions.createRepo(folder, { owner: "octocat", name: "x" })).rejects.toMatchObject({ code: "git-failed", message: expect.stringContaining("HTTP 500") });
    await expect(git(folder, "remote", "get-url", "origin")).rejects.toBeDefined();
  });
});

describe("push", () => {
  async function withOrigin(opts: { pushed?: boolean } = {}) {
    const s = await setup();
    // Reading a bare repository directly is refused on a machine whose git settings say safe.bareRepository=explicit, so the reads below say it is fine.
    const origin = path.join(s.base, "origin.git");
    await sh("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    await put(s.folder, "a.txt");
    const env = { ...process.env, ...s.env };
    await sh("git", ["-C", s.folder, "init", "--quiet", "-b", "main"], { env });
    await sh("git", ["-C", s.folder, "add", "."], { env });
    await sh("git", ["-C", s.folder, "commit", "--quiet", "-m", "one"], { env });
    await put(s.folder, "b.txt");
    await sh("git", ["-C", s.folder, "add", "."], { env });
    await sh("git", ["-C", s.folder, "commit", "--quiet", "-m", "two"], { env });
    await sh("git", ["-C", s.folder, "remote", "add", "origin", origin], { env });
    if (opts.pushed) await sh("git", ["-C", s.folder, "push", "--quiet", "origin", "main"], { env });
    return { ...s, origin, env };
  }

  it("pushes the branch to origin, sets it as the upstream, and says where it went and how many commits", async () => {
    const { actions, folder, origin, env } = await withOrigin();
    const res = await actions.push(folder, "main");
    expect(res).toEqual({ remote: origin, branch: "main", commits: 2 });
    expect((await sh("git", ["--git-dir", origin, "rev-list", "--count", "main"], { env })).stdout.trim()).toBe("2");
    expect((await git(folder, "config", "branch.main.remote")).stdout.trim()).toBe("origin");
  });

  it("pushes the branch it was asked for even when another one is checked out", async () => {
    const { actions, folder, origin, env } = await withOrigin();
    await sh("git", ["-C", folder, "checkout", "--quiet", "-b", "feature"], { env });
    await put(folder, "c.txt");
    await sh("git", ["-C", folder, "add", "."], { env });
    await sh("git", ["-C", folder, "commit", "--quiet", "-m", "three, on the other branch"], { env });
    // The commits are counted on the branch that was pushed, not on the one that is checked out.
    expect((await actions.push(folder, "main")).commits).toBe(2);
    expect((await sh("git", ["--git-dir", origin, "branch", "--format=%(refname:short)"], { env })).stdout.trim()).toBe("main");
    expect((await git(folder, "branch", "--show-current")).stdout.trim()).toBe("feature");
  });

  it("refuses when origin already has the branch, and sends nothing", async () => {
    const { actions, folder } = await withOrigin({ pushed: true });
    await expect(actions.push(folder, "main")).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("origin already has main") });
  });

  it("refuses when there is no origin, no such local branch or no repository", async () => {
    const { actions, folder, base, env } = await withOrigin();
    await expect(actions.push(folder, "develop")).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("no local branch develop") });
    await sh("git", ["-C", folder, "remote", "remove", "origin"], { env });
    await expect(actions.push(folder, "main")).rejects.toMatchObject({ code: "project-no-origin" });
    const plain = path.join(base, "plain");
    await mkdir(plain);
    await expect(actions.push(plain, "main")).rejects.toMatchObject({ code: "project-not-git" });
  });

  it("refuses a branch name that is not a plain branch name, so nothing odd reaches git", async () => {
    const { actions, folder, seen } = await withOrigin();
    for (const bad of ["", "-f", "--force", "a..b", "../x", "x.lock", "a b", "main:other", "+main", "a;b", "x/", ".hidden"]) {
      // Refused for being a name that is not plain, and not for anything git would say about it afterwards.
      await expect(actions.push(folder, bad), bad).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("not a branch name this can push") });
    }
    expect(seen.some((s) => s.args.includes("push"))).toBe(false);
  });

  it("says origin could not be reached, and pushes nothing", async () => {
    const { actions, folder, base, env, seen } = await withOrigin();
    await sh("git", ["-C", folder, "remote", "set-url", "origin", path.join(base, "gone.git")], { env });
    await expect(actions.push(folder, "main")).rejects.toMatchObject({ code: "git-failed", message: expect.stringContaining("Could not reach origin") });
    expect(seen.some((s) => s.args.includes("push"))).toBe(false);
  });

  it("never forces, never deletes and never pushes anything but the one branch to origin", async () => {
    const { actions, folder, seen } = await withOrigin();
    await actions.push(folder, "main");
    const push = seen.find((s) => s.args.includes("push"));
    expect(push?.args.slice(push.args.indexOf("push"))).toEqual(["push", "--set-upstream", "origin", "refs/heads/main:refs/heads/main"]);
    for (const s of seen) for (const a of s.args) expect(["--force", "-f", "--force-with-lease", "--delete", "--mirror", "--all", "--tags"]).not.toContain(a);
  });
});

describe("identity", () => {
  it("reads the global name and email, and nothing when there are none", async () => {
    expect(await (await setup()).actions.identity()).toEqual({ name: "Test Person", email: "test@example.invalid" });
    expect(await (await setup({ identity: false })).actions.identity()).toEqual({ name: "", email: "" });
  });

  it("sets the global name and email, trimmed, in git's global settings and nowhere else", async () => {
    const { actions, gitconfig, folder, env } = await setup({ identity: false });
    await put(folder, "a.txt");
    await sh("git", ["-C", folder, "init", "--quiet", "-b", "main"], { env: { ...process.env, ...env } });
    const res = await actions.setIdentity({ name: "  Ada Lovelace ", email: " ada@example.com " });
    expect(res).toEqual({ name: "Ada Lovelace", email: "ada@example.com" });
    const text = await readFile(gitconfig, "utf8");
    expect(text).toContain("name = Ada Lovelace");
    expect(text).toContain("email = ada@example.com");
    // Nothing was written into the repository's own settings.
    expect(await readFile(path.join(folder, ".git", "config"), "utf8")).not.toContain("Ada");
  });

  it("refuses a name or email that is not one, and leaves the settings as they were", async () => {
    const { actions, gitconfig } = await setup();
    const before = await readFile(gitconfig, "utf8");
    for (const bad of [{ name: "", email: "a@b.co" }, { name: "   ", email: "a@b.co" }, { name: "Line\nBreak", email: "a@b.co" }, { name: "x".repeat(101), email: "a@b.co" }, { name: "Ada", email: "" }, { name: "Ada", email: "not-an-email" }, { name: "Ada", email: "a b@c.de" }, { name: "Ada", email: "<a@b.co>" }, { name: "Ada", email: `${"x".repeat(250)}@b.co` }]) {
      await expect(actions.setIdentity(bad), JSON.stringify(bad).slice(0, 50)).rejects.toMatchObject({ code: "git-refused" });
    }
    expect(await readFile(gitconfig, "utf8")).toBe(before);
  });
});

describe("validIdentity", () => {
  it("accepts an ordinary name and email, and says what is wrong otherwise", () => {
    expect(validIdentity("Ada Lovelace", "ada@example.com")).toBeNull();
    expect(validIdentity("A", "a@b.co")).toBeNull();
    expect(validIdentity("", "a@b.co")).toContain("name");
    expect(validIdentity("Ada", "nope")).toContain("email");
  });
});

describe("setupCredentials", () => {
  it("runs gh auth setup-git and says what it printed", async () => {
    const { actions, gh, gitconfig } = await setup();
    const res = await actions.setupCredentials();
    expect(res.output).toContain("Configured git credential helper");
    expect((await gh.calls()).filter((c) => c[0] === "auth")).toEqual([["auth", "setup-git"]]);
    expect(await readFile(gitconfig, "utf8")).toContain("credential");
  });

  it("does not run when the GitHub CLI is missing or signed out, and says what to do", async () => {
    const missing = await setup({ gh: false });
    await expect(missing.actions.setupCredentials()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("`brew install gh`") });
    const out = await setup({ gh: "signed-out" });
    await expect(out.actions.setupCredentials()).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("`gh auth login`") });
    expect((await out.gh.calls()).some((c) => c[0] === "auth")).toBe(false);
  });

  it("reports a failure of the CLI", async () => {
    const { actions, gh } = await setup();
    await gh.put("setup-fails");
    await expect(actions.setupCredentials()).rejects.toMatchObject({ code: "git-failed", message: expect.stringContaining("no credentials to set up") });
  });
});

describe("runCommand", () => {
  const sh1 = (script: string, opts: { timeoutMs?: number; maxBuffer?: number } = {}) => runCommand("sh", ["-c", script], { env: { PATH: SYSTEM_PATH }, ...opts });

  it("gives the output, the error output and the exit code, whatever the command ended with", async () => {
    expect(await sh1("echo out; echo err >&2")).toEqual({ code: 0, stdout: "out\n", stderr: "err\n" });
    expect(await sh1("echo some; exit 3")).toMatchObject({ code: 3, stdout: "some\n" });
  });

  it("says a command that is not there ended with 127, in words", async () => {
    const res = await runCommand("no-such-tool-here", [], { env: { PATH: SYSTEM_PATH } });
    expect(res.code).toBe(127);
    expect(res.stderr).toContain("ENOENT");
  });

  it("runs in the folder it is given, and with the environment it is given and nothing else", async () => {
    const { base } = await setup();
    const res = await runCommand("sh", ["-c", "pwd; echo \"$ONLY_THIS|$HOME\""], { cwd: base, env: { PATH: SYSTEM_PATH, ONLY_THIS: "yes" } });
    expect(res.stdout.split("\n")[0]).toBe(await realpath(base));
    expect(res.stdout.split("\n")[1]).toBe("yes|");
  });

  it("gives the command no input, so one that waits for it gets the end at once", async () => {
    const started = Date.now();
    const res = await sh1("cat; echo finished");
    expect(res).toMatchObject({ code: 0, stdout: "finished\n" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("runs the command in a group of its own with no controlling terminal, so it cannot ask a question anywhere", async () => {
    const res = await sh1("ps -o pid=,pgid=,tty= -p $$");
    const [pid, pgid, tty] = res.stdout.trim().split(/\s+/);
    expect(pgid).toBe(pid);
    expect(tty).toMatch(/^\?+$/);
  });

  it("ends a command that runs too long, with everything it started, and says it timed out", async () => {
    const { base } = await setup();
    const marker = path.join(base, "grandchild.pid");
    // The time limit starts when the command is spawned, so on a busy machine it can pass before the shell has started the grandchild, and then there is nothing to check.
    // Run it again with more time until the grandchild has written its pid down. A machine that is not busy is done after the first run.
    let pid = 0;
    for (const timeoutMs of [400, 1_500, 5_000, 15_000]) {
      await rm(marker, { force: true });
      const started = Date.now();
      const res = await sh1(`sh -c 'echo $$ > "${marker}"; sleep 30' & sleep 30`, { timeoutMs });
      expect(res).toMatchObject({ code: 124, stderr: "timed out" });
      expect(Date.now() - started).toBeLessThan(timeoutMs + 5_000);
      pid = Number((await readFile(marker, "utf8").catch(() => "")).trim());
      if (pid > 0) break;
    }
    expect(pid, "the grandchild never got as far as writing its pid").toBeGreaterThan(0);
    // The grandchild is gone too: signalling it finds no such process. It is gone once init has reaped it, which can take a moment on a busy machine.
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
      }
    }
    expect(alive, "the grandchild is still running").toBe(false);
  });

  it("ends a command whose output is over the limit, and says so, rather than keeping all of it", async () => {
    const res = await sh1("yes aaaaaaaaaaaaaaaa | head -c 5000000", { maxBuffer: 1000 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("maxBuffer");
    expect(res.stdout.length).toBeLessThanOrEqual(1000);
  });

  it("keeps a character whole when its two halves arrive apart", async () => {
    const script = "process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 150);";
    const res = await runCommand(process.execPath, ["-e", script], { env: { PATH: SYSTEM_PATH } });
    expect(res).toMatchObject({ code: 0, stdout: "\u00e9" });
  });

  it("keeps characters whole when they arrive in pieces, and keeps NUL separators", async () => {
    const res = await sh1("i=0; while [ $i -lt 3000 ]; do printf '\\303\\251\\000'; i=$((i+1)); done");
    expect(res.stdout).toBe("\u00e9\u0000".repeat(3000));
  });
});

describe("what the review found", () => {
  const env2 = (e: Record<string, string | undefined>) => ({ ...process.env, ...e }) as NodeJS.ProcessEnv;

  describe("a bare repository", () => {
    async function bareRepo() {
      const s = await setup();
      const bare = path.join(s.base, "remote.git");
      await sh("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
      const work = path.join(s.base, "seed");
      await mkdir(work);
      await put(work, "real.txt", "the real history\n");
      const e = env2(s.env);
      await sh("git", ["-C", work, "init", "--quiet", "-b", "main"], { env: e });
      await sh("git", ["-C", work, "add", "."], { env: e });
      await sh("git", ["-C", work, "commit", "--quiet", "-m", "real commit"], { env: e });
      await sh("git", ["-C", work, "push", "--quiet", bare, "main"], { env: e });
      return { ...s, bare, e };
    }

    it("is not put under git, nor is a folder inside it, and the message says what to do", async () => {
      const { actions, bare } = await bareRepo();
      for (const folder of [bare, path.join(bare, "objects"), path.join(bare, "hooks")]) {
        const p = await actions.previewInit(folder);
        expect(p.blocked, folder).toContain("bare git repository");
        expect(p.blocked, folder).toContain("`git clone`");
      }
    });

    it("keeps its history, because nothing is made inside it", async () => {
      const { actions, bare, base, e } = await bareRepo();
      await expect(actions.init(bare)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("bare git repository") });
      await expect(stat(path.join(bare, ".git"))).rejects.toBeDefined();
      const clone = path.join(base, "clone");
      await sh("git", ["clone", "--quiet", bare, clone], { env: e });
      expect((await sh("git", ["-C", clone, "log", "--format=%s"], { env: e })).stdout.trim()).toBe("real commit");
    });
  });

  describe("the secret scan", () => {
    const secret = `AWS_SECRET_ACCESS_KEY=${"x".repeat(30)}\n`;

    it("looks into a text file over 5 MB, up to the size limit", async () => {
      const { actions, folder } = await setup();
      await put(folder, "dump.sql", `${"INSERT INTO t VALUES (1, 'row');\n".repeat(200_000)}${secret}`);
      expect((await actions.previewInit(folder)).findings).toEqual([{ path: "dump.sql", rule: "env-secret-assignment", line: 200_001 }]);
    });

    it("reads text saved as UTF-16 with a byte order mark, either way round, and without one", async () => {
      const { actions, folder } = await setup();
      const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("API_KEY=abcdefghijklmnop\n", "utf16le")]);
      const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("API_KEY=abcdefghijklmnop\n", "utf16le").swap16()]);
      const bare = Buffer.from("SECRET_TOKEN=abcdefghijklmnop\n", "utf16le");
      await writeFile(path.join(folder, "le.env"), le);
      await writeFile(path.join(folder, "be.env"), be);
      await writeFile(path.join(folder, "nobom.env"), bare);
      await put(folder, "ok.txt");
      const p = await actions.previewInit(folder);
      expect(p.findings.map((f) => f.path).sort()).toEqual(["be.env", "le.env", "nobom.env"]);
      expect(p.unscanned).toBe(0);
    });

    it("says how many files were binary and not looked into, and finds nothing in them", async () => {
      const { actions, folder } = await setup();
      await writeFile(path.join(folder, "image.bin"), Buffer.concat([Buffer.from([0, 1, 2, 0, 3]), Buffer.from("API_KEY=abcdefghijklmnop")]));
      await writeFile(path.join(folder, "other.dat"), Buffer.from([0, 0, 0, 7, 0, 0]));
      await put(folder, "ok.txt");
      const p = await actions.previewInit(folder);
      expect(p).toMatchObject({ findings: [], unscanned: 2, files: 3 });
    });

    it("still refuses to commit a file it found a secret in, whatever its size or encoding", async () => {
      const { actions, folder } = await setup();
      await writeFile(path.join(folder, "wide.env"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("API_KEY=abcdefghijklmnop\n", "utf16le")]));
      await expect(actions.init(folder)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("wide.env") });
      await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
    });
  });

  describe("a git repository inside the folder", () => {
    it("is named, not counted as a file, and stops the first commit, because git would keep only an empty link to it", async () => {
      const { actions, folder, env } = await setup();
      await put(folder, "top.txt");
      await put(folder, "sub/inner.txt");
      await sh("git", ["-C", path.join(folder, "sub"), "init", "--quiet", "-b", "main"], { env: env2(env) });
      const p = await actions.previewInit(folder);
      expect(p).toMatchObject({ nested: ["sub"], files: 1, blocked: null });
      await expect(actions.init(folder)).rejects.toMatchObject({ code: "git-refused", message: expect.stringMatching(/repository of its own.*sub/) });
      await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
    });

    it("is not a reason for a folder with only that in it to be called empty", async () => {
      const { actions, folder, env } = await setup();
      await put(folder, "sub/inner.txt");
      await sh("git", ["-C", path.join(folder, "sub"), "init", "--quiet", "-b", "main"], { env: env2(env) });
      const p = await actions.previewInit(folder);
      expect(p.nested).toEqual(["sub"]);
      expect(p.blocked).toBeNull();
    });
  });

  describe("the git name and email", () => {
    it("is not demanded when a rule in git's settings adds one inside a repository, as one for a work folder does", async () => {
      const { actions, folder, base, gitconfig } = await setup({ identity: false });
      const work = path.join(await realpath(base), "work");
      const proj = path.join(work, "proj");
      await mkdir(proj, { recursive: true });
      await put(proj, "a.txt");
      const included = path.join(base, "work.gitconfig");
      await writeFile(included, "[user]\n\tname = Work Me\n\temail = work@example.invalid\n");
      await writeFile(gitconfig, `[includeIf "gitdir:${work}/"]\n\tpath = ${included}\n`);
      const p = await actions.previewInit(proj);
      expect(p).toMatchObject({ identity: false, identityMaybe: true, blocked: null });
      const res = await actions.init(proj);
      expect(res.files).toBe(1);
      expect((await git(proj, "log", "--format=%an <%ae>")).stdout.trim()).toBe("Work Me <work@example.invalid>");
      void folder;
    });

    it("is still demanded when nothing could add one, and then the folder is not even touched", async () => {
      const { actions, folder, seen } = await setup({ identity: false });
      await put(folder, "a.txt");
      const p = await actions.previewInit(folder);
      expect(p).toMatchObject({ identity: false, identityMaybe: false });
      await expect(actions.init(folder)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("no name and email") });
      await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
      // Not made and then removed: never made. The only `git init` is the throwaway one used to list the files.
      expect(seen.filter((s) => s.args.includes("init") && !s.args.includes("--bare"))).toEqual([]);
    });

    it("is not called a maybe when there already is one, whatever rules git's settings hold", async () => {
      const { actions, folder, gitconfig } = await setup();
      await put(folder, "a.txt");
      await writeFile(gitconfig, `[user]\n\tname = Test Person\n\temail = test@example.invalid\n[includeIf "gitdir:/somewhere/else/"]\n\tpath = /nonexistent\n`);
      expect(await actions.previewInit(folder)).toMatchObject({ identity: true, identityMaybe: false });
    });

    it("is refused, and the repository removed, when the rule gives only a name and no email", async () => {
      const { actions, base, gitconfig } = await setup({ identity: false });
      const work = path.join(await realpath(base), "work");
      const proj = path.join(work, "proj");
      await mkdir(proj, { recursive: true });
      await put(proj, "a.txt");
      const included = path.join(base, "half.gitconfig");
      await writeFile(included, "[user]\n\tname = Only A Name\n");
      await writeFile(gitconfig, `[includeIf "gitdir:${work}/"]\n\tpath = ${included}\n`);
      expect(await actions.previewInit(proj)).toMatchObject({ identity: false, identityMaybe: true });
      await expect(actions.init(proj)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("no name and email") });
      await expect(stat(path.join(proj, ".git"))).rejects.toBeDefined();
    });

    it("is refused after the repository exists, and the repository is removed, when the rule did not apply after all", async () => {
      const { actions, folder, base, gitconfig } = await setup({ identity: false });
      await put(folder, "a.txt");
      const included = path.join(base, "elsewhere.gitconfig");
      await writeFile(included, "[user]\n\tname = Nobody\n\temail = nobody@example.invalid\n");
      // A rule for another folder: it makes the answer "maybe", and it does not apply here.
      await writeFile(gitconfig, `[includeIf "gitdir:/somewhere/else/"]\n\tpath = ${included}\n`);
      expect((await actions.previewInit(folder)).identityMaybe).toBe(true);
      await expect(actions.init(folder)).rejects.toMatchObject({ code: "git-refused", message: expect.stringContaining("no name and email") });
      await expect(stat(path.join(folder, ".git"))).rejects.toBeDefined();
    });
  });

  describe("a GitHub account whose name has an underscore", () => {
    it("can own the new repository, as an enterprise managed account can", async () => {
      const { actions, gh, base, env } = await setup();
      await gh.put("login", "octo_corp\n");
      await gh.put("orgs", "acme_emu\n");
      const folder = path.join(base, "emu");
      await mkdir(folder);
      await put(folder, "a.txt");
      await sh("git", ["-C", folder, "init", "--quiet", "-b", "main"], { env: env2(env) });
      expect((await actions.githubStatus()).orgs).toEqual(["acme_emu"]);
      expect((await actions.createRepo(folder, { owner: "octo_corp", name: "x" })).owner).toBe("octo_corp");
    });
  });

  describe("the address a push goes to", () => {
    async function withOrigin2() {
      const s = await setup();
      const origin = path.join(s.base, "origin.git");
      await sh("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
      await put(s.folder, "a.txt");
      const e = env2(s.env);
      await sh("git", ["-C", s.folder, "init", "--quiet", "-b", "main"], { env: e });
      await sh("git", ["-C", s.folder, "add", "."], { env: e });
      await sh("git", ["-C", s.folder, "commit", "--quiet", "-m", "one"], { env: e });
      await sh("git", ["-C", s.folder, "remote", "add", "origin", origin], { env: e });
      return { ...s, origin, e };
    }

    it("is checked against the address the project was added with, and a changed origin stops the push", async () => {
      const { actions, folder, origin, e, base } = await withOrigin2();
      const other = path.join(base, "other.git");
      await sh("git", ["init", "--quiet", "--bare", "-b", "main", other]);
      await sh("git", ["-C", folder, "remote", "set-url", "origin", other], { env: e });
      await expect(actions.push(folder, "main", origin)).rejects.toMatchObject({
        code: "git-refused",
        message: expect.stringMatching(new RegExp(`origin of this checkout is ${other.replace(/[.*+?^${"$"}{}()|[\]\\]/g, "\\$&")}.*added with ${origin.replace(/[.*+?^${"$"}{}()|[\]\\]/g, "\\$&")}`)),
      });
      expect((await sh("git", ["--git-dir", other, "branch", "--format=%(refname:short)"], { env: e })).stdout.trim()).toBe("");
    });

    it("goes ahead when origin is still that address", async () => {
      const { actions, folder, origin } = await withOrigin2();
      expect((await actions.push(folder, "main", origin)).remote).toBe(origin);
    });

    it("is not checked when no address is given", async () => {
      const { actions, folder, origin } = await withOrigin2();
      expect((await actions.push(folder, "main")).remote).toBe(origin);
    });
  });
});
