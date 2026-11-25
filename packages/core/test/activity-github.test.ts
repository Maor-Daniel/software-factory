import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { type ExecFn, GithubClient, GithubError, parseGithubRepo, runUrl } from "../src";
import { readFixture } from "./fixtures";

const REPO = { owner: "acme", name: "web" };
const FIELDS = "databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,updatedAt";

function gh(handler: (args: string[]) => { code?: number; stdout?: string; stderr?: string }) {
  const calls: { args: string[]; cwd?: string; env: NodeJS.ProcessEnv }[] = [];
  const exec: ExecFn = async (_file, args, opts) => {
    calls.push({ args, cwd: opts.cwd, env: opts.env });
    const r = handler(args);
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { exec, calls };
}

describe("parseGithubRepo", () => {
  it("reads the forms a GitHub remote takes", () => {
    for (const remote of [
      "git@github.com:acme/web.git",
      "git@github.com:acme/web",
      "https://github.com/acme/web.git",
      "https://github.com/acme/web",
      "https://github.com/acme/web/",
      "https://user@github.com/acme/web.git",
      "ssh://git@github.com/acme/web.git",
      "  https://github.com/acme/web.git  ",
      "https://GitHub.com/acme/web.git",
    ]) {
      expect(parseGithubRepo(remote), remote).toEqual(REPO);
    }
    expect(parseGithubRepo("git@github.com:my-org/my.repo_1.git")).toEqual({ owner: "my-org", name: "my.repo_1" });
  });

  it("returns null for another host, a path, or anything that is not a repository name", () => {
    for (const remote of [
      "",
      "/Users/someone/code/web",
      "../origin.git",
      "git@gitlab.com:acme/web.git",
      "https://github.example.com/acme/web.git",
      "https://notgithub.com/acme/web",
      "https://github.com/acme",
      "https://github.com/acme/web/extra/path",
      "git@github.com:acme/..",
      "git@github.com:-bad/web.git",
      "https://github.com/acme/web.git?x=1",
      "https://evil.com/github.com/acme/web",
    ]) {
      expect(parseGithubRepo(remote), remote).toBeNull();
    }
  });

  it("builds a run address from the id alone", () => {
    expect(runUrl(REPO, 45595345184)).toBe("https://github.com/acme/web/actions/runs/45595345184");
  });
});

describe("GithubClient.listRuns", () => {
  it("asks for exactly the verified fields, about the named repository, from a neutral folder", async () => {
    const { exec, calls } = gh(() => ({ stdout: readFixture("gh-run-list.with-titles.json") }));
    await new GithubClient({ exec, env: { PATH: "/bin", KEEP: "1" } }).listRuns(REPO, 30);
    expect(calls[0]?.args).toEqual(["run", "list", "--repo", "acme/web", "--limit", "30", "--json", FIELDS]);
    expect(calls[0]?.cwd).toBe(tmpdir());
    expect(await realpath(calls[0]?.cwd ?? "")).toBe(await realpath(tmpdir()));
    expect(calls[0]?.env.KEEP).toBe("1");
  });

  it("reads the real output, and builds every address itself", async () => {
    const real = JSON.parse(readFixture("gh-run-list.with-titles.json")) as { databaseId: number; displayTitle: string }[];
    // Even if the output carried an address, it is not used.
    const withEvilUrl = real.map((r) => ({ ...r, url: "https://evil.example/phish" }));
    const { exec } = gh(() => ({ stdout: JSON.stringify(withEvilUrl) }));
    const runs = await new GithubClient({ exec }).listRuns(REPO);
    expect(runs).toHaveLength(real.length);
    expect(runs[0]).toMatchObject({ id: real[0]?.databaseId, workflow: "CI", title: real[0]?.displayTitle, status: "completed", conclusion: "success" });
    for (const r of runs) expect(r.url).toBe(`https://github.com/acme/web/actions/runs/${r.id}`);
  });

  it("clips long text, treats an empty conclusion as none, and skips a row it cannot read", async () => {
    const { exec } = gh(() => ({
      stdout: JSON.stringify([
        { databaseId: 1, workflowName: "W".repeat(500), displayTitle: "T".repeat(900), status: "in_progress", conclusion: "", headBranch: "b".repeat(900), event: "push", createdAt: "2026-11-25T10:00:00Z", updatedAt: "2026-11-25T10:00:00Z" },
        { databaseId: "not-a-number", status: "x" },
        { workflowName: "no id", createdAt: "a", updatedAt: "b" },
        { databaseId: 3, workflowName: "CI", status: "completed", conclusion: "failure", headBranch: null, event: "push", createdAt: "2026-11-25T11:00:00Z", updatedAt: "2026-11-25T11:05:00Z" },
      ]),
    }));
    const runs = await new GithubClient({ exec }).listRuns(REPO);
    expect(runs.map((r) => r.id)).toEqual([1, 3]);
    expect(runs[0]?.workflow.length).toBe(120);
    expect(runs[0]?.title?.length).toBe(200);
    expect(runs[0]?.branch?.length).toBe(200);
    expect(runs[0]?.conclusion).toBeNull();
    expect(runs[1]).toMatchObject({ conclusion: "failure", branch: null, title: null });
  });

  it("keeps the limit between 1 and 200", async () => {
    const { exec, calls } = gh(() => ({ stdout: "[]" }));
    const client = new GithubClient({ exec });
    await client.listRuns(REPO, 0);
    await client.listRuns(REPO, 9999);
    expect(calls.map((c) => c.args[5])).toEqual(["1", "200"]);
  });

  it("refuses output that is not a list of runs", async () => {
    await expect(new GithubClient({ exec: gh(() => ({ stdout: "not json" })).exec }).listRuns(REPO)).rejects.toMatchObject({ code: "github-failed", reason: "error" });
    await expect(new GithubClient({ exec: gh(() => ({ stdout: '{"runs":[]}' })).exec }).listRuns(REPO)).rejects.toMatchObject({ code: "github-failed" });
  });
});

describe("GithubClient failures", () => {
  const fail = (code: number, stderr: string) => new GithubClient({ exec: gh(() => ({ code, stderr })).exec, now: () => Date.parse("2026-11-25T12:00:00Z") }).listRuns(REPO);

  it("says gh is missing, and that it is signed out, in words that say what to do", async () => {
    await expect(fail(127, "")).rejects.toMatchObject({ code: "github-unavailable", reason: "gh-missing", message: expect.stringContaining("not installed") });
    for (const text of ["To get started with GitHub CLI, please run:  gh auth login", "HTTP 401: Bad credentials", "You are not logged in to any GitHub hosts"]) {
      await expect(fail(1, text), text).rejects.toMatchObject({ code: "github-unavailable", reason: "signed-out", message: expect.stringContaining("gh auth login") });
    }
  });

  it("says a repository was not found, or could not be read, without repeating gh's own text", async () => {
    await expect(fail(1, "HTTP 404: Not Found (https://api.github.com/repos/acme/web/actions/runs)")).rejects.toMatchObject({ code: "github-failed", reason: "not-found" });
    const err = await fail(1, "something about token ghp_secret and an account name").catch((e: Error) => e);
    expect(err).toMatchObject({ code: "github-failed", reason: "error", message: "gh could not list the workflow runs (exit 1)" });
    expect((err as Error).message).not.toContain("ghp_");
  });

  it("learns when a rate limit ends from GitHub, and falls back to five minutes when it cannot", async () => {
    const resets = gh((args) => (args[0] === "api" ? { stdout: "1795618949\n" } : { code: 1, stderr: "HTTP 403: API rate limit exceeded for user ID 1." }));
    const err = await new GithubClient({ exec: resets.exec }).listRuns(REPO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect(err).toMatchObject({ code: "github-rate-limited", reason: "rate-limited" });
    expect((err as GithubError).until?.getTime()).toBe(1795618949 * 1000);
    expect(resets.calls[1]?.args).toEqual(["api", "rate_limit", "--jq", ".resources.core.reset"]);

    const blind = gh((args) => (args[0] === "api" ? { code: 1 } : { code: 1, stderr: "API rate limit exceeded" }));
    const e2 = await new GithubClient({ exec: blind.exec, now: () => Date.parse("2026-11-25T12:00:00Z") }).listRuns(REPO).catch((e: unknown) => e);
    expect((e2 as GithubError).until?.toISOString()).toBe("2026-11-25T12:05:00.000Z");
  });
});

describe("GithubClient.available", () => {
  it("reports gh as missing, signed out or ready, from exit codes alone", async () => {
    expect(await new GithubClient({ exec: gh(() => ({ code: 127 })).exec }).available()).toEqual({ installed: false, signed_in: false });
    expect(await new GithubClient({ exec: gh((a) => (a[0] === "auth" ? { code: 1, stderr: "You are not logged in as someone" } : {})).exec }).available()).toEqual({ installed: true, signed_in: false });
    expect(await new GithubClient({ exec: gh(() => ({ stdout: "gh version 2", stderr: "Logged in as someone" })).exec }).available()).toEqual({ installed: true, signed_in: true });
  });
});
