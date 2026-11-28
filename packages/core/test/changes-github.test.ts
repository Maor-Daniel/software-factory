import { describe, expect, it } from "vitest";
import { type ExecFn, GithubClient, GithubError, MAX_PATCH, MAX_PATCH_TOTAL, getPullFiles, listPulls } from "../src";
import { readFixture } from "./fixtures";

const REPO = { owner: "acme", name: "web" };

function gh(handler: (args: string[]) => { code?: number; stdout?: string; stderr?: string }) {
  const calls: string[][] = [];
  const exec: ExecFn = async (_file, args) => {
    calls.push(args);
    const r = handler(args);
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { client: new GithubClient({ exec }), calls };
}

const file = (name: string, patch: string | null = "@@ -1 +1 @@\n-a\n+b") => ({ filename: name, status: "modified", additions: 1, deletions: 1, patch });

describe("listPulls", () => {
  it("reads every state from the recorded gh output, and builds the addresses itself", async () => {
    const { client, calls } = gh(() => ({ stdout: readFixture("gh-pr-list.json") }));
    const pulls = await listPulls(client, REPO);
    expect(calls[0]).toEqual(expect.arrayContaining(["pr", "list", "--repo", "acme/web", "--state", "all"]));
    expect(pulls.map((p) => [p.number, p.state])).toEqual([
      [11799, "open"],
      [6, "merged"],
      [11808, "closed"],
    ]);
    const merged = pulls[1];
    expect(merged).toMatchObject({ title: "New line at end of file.", author: "<GH_USER>", branch: "patch-1", base: "master", additions: 1, deletions: 1, changed_files: 1, url: "https://github.com/acme/web/pull/6" });
    expect(merged?.merged_at).toBe("2012-03-06T23:06:50Z");
  });

  it("skips a row it cannot read and keeps the others", async () => {
    const rows = JSON.parse(readFixture("gh-pr-list.json")) as object[];
    const { client } = gh(() => ({ stdout: JSON.stringify([{ number: "x" }, null, ...rows]) }));
    expect(await listPulls(client, REPO)).toHaveLength(3);
  });

  it("cuts a very long description", async () => {
    const { client } = gh(() => ({ stdout: JSON.stringify([{ number: 1, title: "t", body: "x".repeat(50_000), createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]) }));
    expect((await listPulls(client, REPO))[0]?.body.length).toBeLessThanOrEqual(8_000);
  });

  it("says why GitHub could not be read", async () => {
    const cases: [{ code: number; stderr: string }, string][] = [
      [{ code: 4, stderr: "To get started with GitHub CLI, please run: gh auth login" }, "signed-out"],
      [{ code: 1, stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/web'." }, "not-found"],
      [{ code: 127, stderr: "" }, "gh-missing"],
      [{ code: 1, stderr: "boom" }, "error"],
    ];
    for (const [reply, reason] of cases) {
      const { client } = gh(() => reply);
      expect(await listPulls(client, REPO).catch((e) => e), reason).toMatchObject({ reason });
    }
    const limited = gh((args) => (args[0] === "api" ? { stdout: "1795886348\n" } : { code: 1, stderr: "API rate limit exceeded" }));
    const err = await listPulls(limited.client, REPO).catch((e) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect(err).toMatchObject({ reason: "rate-limited" });
    expect(err.until).toEqual(new Date(1795886348 * 1000));
  });

  it("refuses output that is not a list", async () => {
    for (const stdout of ["not json", "{}"]) expect(await listPulls(gh(() => ({ stdout })).client, REPO).catch((e) => e)).toMatchObject({ reason: "error" });
  });
});

describe("getPullFiles", () => {
  it("reads the files and patches of the recorded pull request", async () => {
    const { client, calls } = gh(() => ({ stdout: readFixture("gh-pr-files.json") }));
    const out = await getPullFiles(client, REPO, 6);
    expect(calls).toEqual([["api", "repos/acme/web/pulls/6/files?per_page=100&page=1"]]);
    expect(out.truncated).toBe(false);
    expect(out.files).toEqual([{ filename: "README", previous_filename: null, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-Hello World!\n\\ No newline at end of file\n+Hello World!", patch_cut: false }]);
  });

  it("keeps a file that has no patch, and a rename", async () => {
    const { client } = gh(() => ({ stdout: JSON.stringify([{ ...file("b.png", null), status: "added" }, { ...file("new.ts"), status: "renamed", previous_filename: "old.ts" }]) }));
    const out = await getPullFiles(client, REPO, 1);
    expect(out.files.map((f) => [f.filename, f.patch === null, f.previous_filename])).toEqual([
      ["b.png", true, null],
      ["new.ts", false, "old.ts"],
    ]);
  });

  it("cuts a long patch and says so", async () => {
    const { client } = gh(() => ({ stdout: JSON.stringify([file("big.txt", "+".repeat(MAX_PATCH + 5))]) }));
    const f = (await getPullFiles(client, REPO, 1)).files[0];
    expect(f?.patch?.length).toBe(MAX_PATCH);
    expect(f?.patch_cut).toBe(true);
  });

  it("stops holding patches when the pull request as a whole is too big", async () => {
    const big = "+".repeat(MAX_PATCH);
    const count = Math.ceil(MAX_PATCH_TOTAL / MAX_PATCH) + 2;
    const { client } = gh(() => ({ stdout: JSON.stringify(Array.from({ length: count }, (_, i) => file(`f${i}`, big))) }));
    const out = await getPullFiles(client, REPO, 1);
    expect(out.files).toHaveLength(count);
    expect(out.files.at(-1)?.patch).toBeNull();
    expect(out.truncated).toBe(true);
  });

  it("reads at most three pages of a hundred files", async () => {
    const { client, calls } = gh(() => ({ stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => file(`f${i}`, null))) }));
    const out = await getPullFiles(client, REPO, 1);
    expect(calls).toHaveLength(3);
    expect(out.files).toHaveLength(300);
    expect(out.truncated).toBe(true);
  });

  it("raises what GitHub said", async () => {
    const { client } = gh(() => ({ code: 1, stderr: "HTTP 404: Not Found" }));
    expect(await getPullFiles(client, REPO, 1).catch((e) => e)).toMatchObject({ reason: "not-found" });
  });
});
