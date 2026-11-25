import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CloneFn, FactoryError, FactoryHome, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const md = (name: string, description = "Does a thing") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;

let base: string;
let home: FactoryHome;
let globalDir: string;
let cloned: { owner: string; repo: string; ref: string | null }[];
let cloneFails: boolean;
let app: ReturnType<typeof createApp>;

const REPO: Record<string, string> = {
  "skills/pdf/SKILL.md": md("pdf", "Work with PDFs"),
  "skills/pdf/references/forms.md": "# forms\n",
  "skills/docx/SKILL.md": md("docx", "Work with Word files"),
};

const cloneSkills: CloneFn = async (source, dest) => {
  cloned.push({ owner: source.owner, repo: source.repo, ref: source.ref });
  if (cloneFails) throw new FactoryError("skill-unavailable", "Could not get acme/skills from GitHub: not found");
  for (const [rel, text] of Object.entries(REPO)) {
    await mkdir(path.dirname(path.join(dest, rel)), { recursive: true });
    await writeFile(path.join(dest, rel), text);
  }
};

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-skills-author-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  cloned = [];
  cloneFails = false;
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], globalSkillsDir: globalDir, supervisorStatus: () => null, cloneSkills });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const GLOBAL = { kind: "global" };
const storePath = (name: string, ...rest: string[]) => path.join(home.root, "skills", "global", name, ...rest);

describe("POST /api/skills", () => {
  it("makes a skill in the factory and answers 201, and it shows in the list, not installed", async () => {
    const res = await call("POST", "/api/skills", { scope: GLOBAL, name: "write-tests", description: "Use when asked to add tests", body: "# Write tests\n" });
    expect(res).toMatchObject({ status: 201, json: { name: "write-tests" } });
    expect(await readFile(storePath("write-tests", "SKILL.md"), "utf8")).toContain("description: Use when asked to add tests");
    const row = (await call("GET", "/api/skills")).json.rows.find((r: any) => r.name === "write-tests");
    expect(row).toMatchObject({ inStore: true, state: "missing" });
    expect(await readdir(globalDir)).toEqual([]);
  });

  it("says what is wrong in words, and the code that goes with it", async () => {
    await call("POST", "/api/skills", { scope: GLOBAL, name: "dup", description: "d", body: "b" });
    const cases: [object, number, string][] = [
      [{ scope: GLOBAL, name: "bad name", description: "d", body: "b" }, 400, "Invalid skill name"],
      [{ scope: GLOBAL, name: "no-mistakes", description: "d", body: "b" }, 400, "another tool manages"],
      [{ scope: GLOBAL, name: "dup", description: "d", body: "b" }, 409, "already has a skill"],
      [{ scope: GLOBAL, name: "x", description: "", body: "b" }, 400, "description"],
      [{ scope: GLOBAL, name: "x", description: "d", body: " " }, 400, "instructions"],
      [{ scope: { kind: "project", project: "nope" }, name: "x", description: "d", body: "b" }, 400, "Unknown project"],
      [{ scope: GLOBAL, name: "leaky", description: "d", body: `use ${secret}` }, 400, "secret"],
    ];
    for (const [body, status, message] of cases) {
      const res = await call("POST", "/api/skills", body);
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(res.json.error, JSON.stringify(body)).toContain(message);
      expect(JSON.stringify(res.json)).not.toContain(secret);
    }
    expect(await readdir(path.join(home.root, "skills", "global"))).toEqual(["dup"]);
  });

  it("refuses a body it does not know, a scope it does not know and a body that is far too long", async () => {
    for (const body of [{}, { scope: GLOBAL, name: "x", description: "d" }, { scope: GLOBAL, name: "x", description: "d", body: "b", extra: 1 }, { scope: { kind: "other" }, name: "x", description: "d", body: "b" }, { scope: GLOBAL, name: "x".repeat(101), description: "d", body: "b" }, { scope: GLOBAL, name: "x", description: "d".repeat(2001), body: "b" }, { scope: GLOBAL, name: "x", description: "d", body: "b".repeat(300_001) }, "not json"]) {
      const res = await call("POST", "/api/skills", body);
      expect(res.status, JSON.stringify(body).slice(0, 50)).toBe(400);
      expect(res.json.error).toBe("invalid request body");
    }
  });

  it("can make a skill for a project", async () => {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    const res = await call("POST", "/api/skills", { scope: { kind: "project", project: "acme-web" }, name: "lint-first", description: "d", body: "b" });
    expect(res.status).toBe(201);
    expect((await stat(path.join(home.root, "skills", "projects", "acme-web", "lint-first", "SKILL.md"))).isFile()).toBe(true);
  });
});

describe("POST /api/skills/import-folder", () => {
  it("copies a skill folder in, with a path that starts with ~ working too", async () => {
    const before = process.env.HOME;
    process.env.HOME = base;
    try {
      const src = path.join(base, "elsewhere", "pdf-tools");
      await mkdir(path.join(src, "references"), { recursive: true });
      await writeFile(path.join(src, "SKILL.md"), md("pdf-tools"));
      await writeFile(path.join(src, "references", "a.md"), "# a\n");
      for (const given of [src, "~/elsewhere/pdf-tools"]) {
        await rm(storePath("pdf-tools"), { recursive: true, force: true });
        const res = await call("POST", "/api/skills/import-folder", { scope: GLOBAL, path: given });
        expect(res, given).toMatchObject({ status: 201, json: { name: "pdf-tools", files: 2 } });
        expect(await readFile(storePath("pdf-tools", "references", "a.md"), "utf8")).toBe("# a\n");
      }
    } finally {
      process.env.HOME = before;
    }
  });

  it("says what is wrong with a path, and imports nothing", async () => {
    const empty = path.join(base, "empty");
    await mkdir(empty);
    for (const [given, status, message] of [["relative/path", 400, "full path"], [empty, 400, "no SKILL.md"], [path.join(base, "nope"), 404, "Not a folder"]] as const) {
      const res = await call("POST", "/api/skills/import-folder", { scope: GLOBAL, path: given });
      expect(res.status, given).toBe(status);
      expect(res.json.error, given).toContain(message);
    }
    expect(await readdir(path.join(home.root, "skills", "global")).catch(() => [])).toEqual([]);
  });
});

describe("skills on GitHub", () => {
  it("looks in a repository, says what is there and what the source was read as, and keeps nothing", async () => {
    const res = await call("POST", "/api/skills/github/discover", { scope: GLOBAL, source: "https://github.com/acme/skills/tree/v2" });
    expect(res.status).toBe(200);
    expect(res.json.source).toEqual({ owner: "acme", repo: "skills", ref: "v2", path: null });
    expect(res.json.found.map((f: any) => [f.name, f.description, f.exists, f.files])).toEqual([["docx", "Work with Word files", false, 1], ["pdf", "Work with PDFs", false, 2]]);
    expect(cloned).toEqual([{ owner: "acme", repo: "skills", ref: "v2" }]);
    expect(await readdir(path.join(home.root, "skills", "global")).catch(() => [])).toEqual([]);
  });

  it("imports the skills that were chosen and says which were skipped", async () => {
    await call("POST", "/api/skills", { scope: GLOBAL, name: "docx", description: "mine", body: "mine" });
    const res = await call("POST", "/api/skills/github/import", { scope: GLOBAL, source: "acme/skills", names: ["pdf", "docx", "ghost"] });
    expect(res.status).toBe(200);
    expect(res.json.imported).toEqual(["pdf"]);
    expect(Object.fromEntries(res.json.skipped.map((s: any) => [s.name, s.reason]))).toMatchObject({ docx: expect.stringContaining("already has a skill"), ghost: "it is not in that repository" });
    expect(await readFile(storePath("pdf", "references", "forms.md"), "utf8")).toBe("# forms\n");
    expect(await readFile(storePath("docx", "SKILL.md"), "utf8")).toContain("description: mine");
    expect(await readdir(globalDir)).toEqual([]);
  });

  it("refuses a source that is not a GitHub repository before anything is fetched", async () => {
    for (const source of ["", "git@github.com:acme/skills.git", "https://gitlab.com/acme/skills", "file:///etc", "--upload-pack=x", "acme/skills --depth=1", "http://evil.example/x"]) {
      for (const route of ["discover", "import"]) {
        const res = await call("POST", `/api/skills/github/${route}`, { scope: GLOBAL, source, ...(route === "import" ? { names: ["pdf"] } : {}) });
        expect(res.status, `${route} ${source}`).toBe(400);
      }
    }
    expect(cloned).toEqual([]);
  });

  it("answers bad gateway when GitHub cannot be reached, with the reason", async () => {
    cloneFails = true;
    const res = await call("POST", "/api/skills/github/discover", { scope: GLOBAL, source: "acme/skills" });
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ code: "skill-unavailable", error: expect.stringContaining("not found") });
  });

  it("needs a name to import, not too many, and a body it knows", async () => {
    for (const body of [{ scope: GLOBAL, source: "acme/skills" }, { scope: GLOBAL, source: "acme/skills", names: [] }, { scope: GLOBAL, source: "acme/skills", names: Array.from({ length: 101 }, (_, i) => `s${i}`) }, { scope: GLOBAL, source: "acme/skills", names: ["a"], extra: true }, { scope: GLOBAL, source: "a".repeat(301), names: ["a"] }]) {
      const res = await call("POST", "/api/skills/github/import", body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      // Turned away for what it is, before the address was looked at or anything was fetched.
      expect(res.json.error, JSON.stringify(body).slice(0, 60)).toBe("invalid request body");
    }
    expect(cloned).toEqual([]);
  });
});

describe("a skill's files", () => {
  async function skill() {
    await call("POST", "/api/skills", { scope: GLOBAL, name: "my-skill", description: "d", body: "b" });
    await writeFile(storePath("my-skill", "notes.md"), "# notes\n");
  }

  it("shows a file, changes it, adds one and deletes one", async () => {
    await skill();
    expect((await call("GET", "/api/skills/global/my-skill/file?path=notes.md")).json).toMatchObject({ text: "# notes\n", editable: true, binary: false });
    expect((await call("PUT", "/api/skills/global/my-skill/file", { path: "notes.md", content: "# changed\n" })).json).toEqual({ created: false });
    expect((await call("PUT", "/api/skills/global/my-skill/file", { path: "references/new.md", content: "# new\n" })).json).toEqual({ created: true });
    expect(await readFile(storePath("my-skill", "references", "new.md"), "utf8")).toBe("# new\n");
    expect((await call("DELETE", "/api/skills/global/my-skill/file?path=references/new.md")).json).toEqual({ ok: true });
    await expect(stat(storePath("my-skill", "references"))).rejects.toThrow();
    expect((await call("GET", "/api/skills/global/my-skill")).json.row.state).toBe("missing");
  });

  it("works for a project's skills at the project's address too", async () => {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    await call("POST", "/api/skills", { scope: { kind: "project", project: "acme-web" }, name: "lint-first", description: "d", body: "b" });
    const put = await call("PUT", "/api/projects/acme-web/skills/lint-first/file", { path: "notes.md", content: "# n\n" });
    expect(put.json).toEqual({ created: true });
    expect((await call("GET", "/api/projects/acme-web/skills/lint-first/file?path=notes.md")).json.text).toBe("# n\n");
    expect((await call("DELETE", "/api/projects/acme-web/skills/lint-first/file?path=notes.md")).status).toBe(200);
  });

  it("answers for what went wrong, and never reaches outside the skill", async () => {
    await skill();
    await writeFile(path.join(base, "outside.txt"), "outside");
    for (const rel of ["../../../outside.txt", "/etc/hosts", "nope.md", ""]) {
      expect((await call("GET", `/api/skills/global/my-skill/file?path=${encodeURIComponent(rel)}`)).status, rel).toBe(404);
    }
    for (const rel of ["../escape.md", ".hidden", "a b.md", "x/../../y.md"]) {
      const res = await call("PUT", "/api/skills/global/my-skill/file", { path: rel, content: "x" });
      expect(res.status, rel).toBe(400);
    }
    expect(await readFile(path.join(base, "outside.txt"), "utf8")).toBe("outside");
    expect((await call("DELETE", "/api/skills/global/my-skill/file?path=SKILL.md")).status).toBe(400);
    expect((await call("PUT", "/api/skills/global/my-skill/file", { path: "SKILL.md", content: "no frontmatter" })).status).toBe(400);
    expect((await call("PUT", "/api/skills/global/my-skill/file", { path: "n.md", content: `TOKEN=${secret}` })).json.error).not.toContain(secret);
  });

  it("will not change a skill that only sits in the skill folder, until it is adopted", async () => {
    await mkdir(path.join(globalDir, "outside-skill"), { recursive: true });
    await writeFile(path.join(globalDir, "outside-skill", "SKILL.md"), md("outside-skill"));
    await writeFile(path.join(globalDir, "outside-skill", "notes.md"), "# notes\n");
    expect((await call("GET", "/api/skills/global/outside-skill/file?path=notes.md")).json).toMatchObject({ editable: false, text: "# notes\n" });
    const put = await call("PUT", "/api/skills/global/outside-skill/file", { path: "notes.md", content: "changed" });
    expect(put.status).toBe(400);
    expect(put.json.error).toContain("Adopt it first");
    expect(await readFile(path.join(globalDir, "outside-skill", "notes.md"), "utf8")).toBe("# notes\n");
    await call("POST", "/api/skills/global/outside-skill/adopt");
    expect((await call("PUT", "/api/skills/global/outside-skill/file", { path: "notes.md", content: "changed" })).status).toBe(200);
  });

  it("refuses a body it does not know", async () => {
    await skill();
    for (const body of [{}, { path: "a.md" }, { content: "x" }, { path: "a.md", content: "x", extra: 1 }, { path: "", content: "x" }, { path: "a".repeat(301), content: "x" }, { path: "a.md", content: 5 }]) {
      expect((await call("PUT", "/api/skills/global/my-skill/file", body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});
