import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { trustClaudeFolders } from "../src/claude/trust";
import { tempDir } from "./helpers";

async function setup(content: string | null) {
  const base = await tempDir();
  const state = path.join(base, "fm", "state");
  const data = path.join(base, "fm", "data");
  await mkdir(state, { recursive: true });
  await mkdir(data, { recursive: true });
  const file = path.join(base, ".claude.json");
  if (content !== null) await writeFile(file, content, { mode: 0o600 });
  return { env: { HOME: base }, file, state, data };
}

describe("trusting the folders a worker is given", () => {
  it("trusts them, keeps everything else in the file, and leaves the file private", async () => {
    const t = await setup(JSON.stringify({ hasCompletedOnboarding: true, projects: { "/other": { hasTrustDialogAccepted: true, allowedTools: ["x"] } } }));
    const added = await trustClaudeFolders([t.state, t.data], t.env);
    expect(added).toHaveLength(2);
    const out = JSON.parse(await readFile(t.file, "utf8"));
    expect(out.hasCompletedOnboarding).toBe(true);
    expect(out.projects["/other"]).toEqual({ hasTrustDialogAccepted: true, allowedTools: ["x"] });
    for (const dir of added) expect(out.projects[dir]).toEqual({ hasTrustDialogAccepted: true });
    expect((await stat(t.file)).mode & 0o777).toBe(0o600);
  });

  it("changes nothing the second time", async () => {
    const t = await setup(JSON.stringify({ projects: {} }));
    expect(await trustClaudeFolders([t.state], t.env)).toHaveLength(1);
    expect(await trustClaudeFolders([t.state], t.env)).toEqual([]);
  });

  it("keeps the other fields of a folder it already knows", async () => {
    const t = await setup(null);
    const real = await realpath(t.state);
    await writeFile(t.file, JSON.stringify({ projects: { [real]: { hasTrustDialogAccepted: false, history: [1] } } }));
    await trustClaudeFolders([t.state], t.env);
    expect(JSON.parse(await readFile(t.file, "utf8")).projects[real]).toEqual({ hasTrustDialogAccepted: true, history: [1] });
  });

  it("leaves a missing file and a file that is not JSON alone", async () => {
    const none = await setup(null);
    expect(await trustClaudeFolders([none.state], none.env)).toEqual([]);
    await expect(stat(none.file)).rejects.toThrow();

    const bad = await setup("{ not json");
    expect(await trustClaudeFolders([bad.state], bad.env)).toEqual([]);
    expect(await readFile(bad.file, "utf8")).toBe("{ not json");
  });
});
