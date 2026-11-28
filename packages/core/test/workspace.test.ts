import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify } from "yaml";
import { describe, expect, it } from "vitest";
import {
  FactoryHome,
  changeWorkspaceLinks,
  createItem,
  createUrlReference,
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  exportHome,
  getWorkspaceEntry,
  listWorkspace,
  readEvents,
  saveProject,
  updateWorkspaceEntry,
} from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const newHome = async () => FactoryHome.init(path.join(await tempDir(), "home"));

describe("workspace entries", () => {
  it("creates, reads, updates, lists and deletes", async () => {
    const home = await newHome();
    const e = await createWorkspaceEntry(home, { title: "  Vector DBs ", kind: "research", tags: "Databases, AI", notes: "# Notes\nHNSW" });
    expect(e).toMatchObject({ title: "Vector DBs", kind: "research", status: "open", tags: ["databases", "ai"], notes: "# Notes\nHNSW" });
    const changed = await updateWorkspaceEntry(home, e.id, { status: "done", notes: "more" });
    expect(await getWorkspaceEntry(home, e.id)).toMatchObject({ status: "done", notes: "more", title: "Vector DBs" });
    expect(changed.updated_at >= e.updated_at).toBe(true);
    expect((await listWorkspace(home)).map((x) => x.id)).toEqual([e.id]);
    await deleteWorkspaceEntry(home, e.id);
    expect(await listWorkspace(home)).toEqual([]);
    await expect(getWorkspaceEntry(home, e.id)).rejects.toMatchObject({ code: "workspace-not-found" });
  });

  it("does not ask for a kind: an entry made without one has none, and updating it does not give it one", async () => {
    const home = await newHome();
    const plain = await createWorkspaceEntry(home, { title: "No kind" });
    expect(plain.kind).toBeUndefined();
    expect((await updateWorkspaceEntry(home, plain.id, { status: "done" })).kind).toBeUndefined();
    expect((await getWorkspaceEntry(home, plain.id)).kind).toBeUndefined();
  });

  it("refuses bad input: ids, kinds, empty titles, a secret in the notes, oversized notes", async () => {
    const home = await newHome();
    await expect(getWorkspaceEntry(home, "../x")).rejects.toMatchObject({ code: "workspace-invalid" });
    await expect(createWorkspaceEntry(home, { title: "a", kind: "bogus" })).rejects.toMatchObject({ code: "workspace-invalid" });
    await expect(createWorkspaceEntry(home, { title: " " })).rejects.toThrow();
    const err = await createWorkspaceEntry(home, { title: "a", notes: `key ghp_${"a".repeat(40)}` }).catch((x) => x as Error);
    expect(err).toMatchObject({ code: "workspace-invalid" });
    expect((err as Error).message).not.toContain("ghp_");
    await expect(createWorkspaceEntry(home, { title: "a", notes: "x".repeat(256 * 1024 + 1) })).rejects.toMatchObject({ code: "workspace-invalid" });
    expect(await listWorkspace(home)).toEqual([]);
  });

  it("refuses a save over a newer one", async () => {
    const home = await newHome();
    const e = await createWorkspaceEntry(home, { title: "a" });
    await updateWorkspaceEntry(home, e.id, { notes: "first" });
    await expect(updateWorkspaceEntry(home, e.id, { notes: "second", expected_updated_at: e.updated_at })).rejects.toMatchObject({ code: "workspace-conflict" });
  });

  it("links references and items, refuses unknown ones, and lets a gone one be unlinked", async () => {
    const home = await newHome();
    await saveProject(home, { name: "app", remote: "git@x:app.git" });
    const ref = await createUrlReference(home, { url: "https://example.com/" });
    const item = await createItem(home, { project: "app", title: "t", idea: "i" });
    const e = await createWorkspaceEntry(home, { title: "a" });
    const linked = await changeWorkspaceLinks(home, e.id, "link", { references: [ref.id], items: [item.id] });
    expect(linked.links).toEqual({ references: [ref.id], items: [item.id], projects: [] });
    await expect(changeWorkspaceLinks(home, e.id, "link", { references: ["r-nope"] })).rejects.toMatchObject({ code: "workspace-invalid" });
    await expect(changeWorkspaceLinks(home, e.id, "link", { items: ["w-nope"] })).rejects.toMatchObject({ code: "workspace-invalid" });
    expect((await changeWorkspaceLinks(home, e.id, "unlink", { references: [ref.id, "r-gone"] })).links.references).toEqual([]);
  });

  it("links projects, refuses an unknown one, lets a gone one be unlinked, and reads an entry written before projects existed", async () => {
    const home = await newHome();
    await saveProject(home, { name: "app", remote: "git@x:app.git" });
    const e = await createWorkspaceEntry(home, { title: "a" });
    expect((await changeWorkspaceLinks(home, e.id, "link", { projects: ["app", "app"] })).links.projects).toEqual(["app"]);
    await expect(changeWorkspaceLinks(home, e.id, "link", { projects: ["nope"] })).rejects.toMatchObject({ code: "workspace-invalid" });
    expect((await changeWorkspaceLinks(home, e.id, "unlink", { projects: ["app", "gone"] })).links.projects).toEqual([]);
    await writeFile(home.resolve("workspace", e.id, "entry.yaml"), stringify({ ...e, notes: undefined, links: { references: [], items: [] } }));
    expect((await getWorkspaceEntry(home, e.id)).links.projects).toEqual([]);
  });

  it("records events without any text, and travels in an export", async () => {
    const home = await newHome();
    const e = await createWorkspaceEntry(home, { title: "Secret-ish title", notes: "body text" });
    const events = (await readEvents(home)).filter((x) => x.type.startsWith("workspace."));
    expect(events.map((x) => x.type)).toEqual(["workspace.created"]);
    expect(JSON.stringify(events)).not.toContain("body text");
    expect(JSON.stringify(events)).not.toContain("Secret-ish");
    const out = path.join(await tempDir(), "b.tar.gz");
    const exported = await exportHome(home, { out });
    expect(exported.manifest.files.map((f) => f.path)).toEqual(expect.arrayContaining([`workspace/${e.id}/entry.yaml`, `workspace/${e.id}/notes.md`]));
    expect(await readFile(out)).toBeTruthy();
  });
});
