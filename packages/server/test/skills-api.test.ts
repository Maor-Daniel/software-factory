import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryHome, saveProject, setLocalPath } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);

let base: string;
let home: FactoryHome;
let globalDir: string;
let app: ReturnType<typeof createApp>;

const md = (name: string, description = "Does a thing") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-skills-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  globalDir = path.join(base, "claude", "skills");
  await mkdir(globalDir, { recursive: true });
  app = createApp({ home, token: TOKEN, allowedHosts: [HOST], globalSkillsDir: globalDir });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function call(method: string, url: string, json?: unknown, authed = true) {
  const res = await app.request(url, {
    method,
    headers: {
      host: HOST,
      ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}),
      ...(json === undefined ? {} : { "content-type": "application/json" }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function putSkill(dir: string, name: string, files: Record<string, string> = {}) {
  await mkdir(path.join(dir, name), { recursive: true });
  for (const [rel, text] of Object.entries({ "SKILL.md": md(name), ...files })) {
    await writeFile(path.join(dir, name, rel), text);
  }
}

describe("skills API", () => {
  it("requires the token for every skills route", async () => {
    for (const [method, url] of [
      ["GET", "/api/skills"],
      ["GET", "/api/skills/global/x"],
      ["PUT", "/api/skills/global/x"],
      ["DELETE", "/api/skills/global/x"],
      ["POST", "/api/skills/global/x/adopt"],
      ["POST", "/api/skills/global/x/install"],
      ["POST", "/api/projects/p/skills/x/uninstall"],
    ] as const) {
      expect((await call(method, url, undefined, false)).status, `${method} ${url}`).toBe(401);
    }
  });

  it("walks a skill through adopt, edit, outdated, install, drift and overwrite", async () => {
    await putSkill(globalDir, "lavish", { "a.md": "one" });

    const list = await call("GET", "/api/skills");
    expect(list.status).toBe(200);
    expect(list.json.rows).toMatchObject([{ name: "lavish", source: "unmanaged", actions: ["adopt"] }]);
    expect(list.json.scopes).toMatchObject([{ scope: { kind: "global" }, targetDir: globalDir }]);

    expect((await call("POST", "/api/skills/global/lavish/adopt")).status).toBe(200);
    const detail = await call("GET", "/api/skills/global/lavish");
    expect(detail.json).toMatchObject({
      row: { source: "factory", state: "in-sync", actions: ["edit", "uninstall"] },
      plan: { action: "noop" },
    });
    expect(detail.json.skillMd).toBe(md("lavish"));

    const saved = await call("PUT", "/api/skills/global/lavish", { content: md("lavish", "Sharper description") });
    expect(saved.status).toBe(200);
    expect(saved.json.row).toMatchObject({ state: "outdated", description: "Sharper description" });

    const plan = await call("POST", "/api/skills/global/lavish/plan");
    expect(plan.json).toMatchObject({ action: "update", changes: [{ path: "SKILL.md", change: "change" }] });
    expect(await readFile(path.join(globalDir, "lavish", "SKILL.md"), "utf8")).toBe(md("lavish"));

    expect((await call("POST", "/api/skills/global/lavish/install", {})).json).toMatchObject({ written: true });
    expect(await readFile(path.join(globalDir, "lavish", "SKILL.md"), "utf8")).toBe(md("lavish", "Sharper description"));

    await writeFile(path.join(globalDir, "lavish", "a.md"), "edited outside");
    const conflict = await call("POST", "/api/skills/global/lavish/install", {});
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe("skill-conflict");
    expect(await readFile(path.join(globalDir, "lavish", "a.md"), "utf8")).toBe("edited outside");

    const diff = await call("GET", "/api/skills/global/lavish");
    expect(diff.json.diffs[0].patch).toContain("-edited outside");

    expect((await call("POST", "/api/skills/global/lavish/install", { overwrite: true })).status).toBe(200);
    expect(await readFile(path.join(globalDir, "lavish", "a.md"), "utf8")).toBe("one");
  });

  it("maps failures to useful status codes without echoing internals", async () => {
    await putSkill(globalDir, "ok");
    await mkdir(path.join(base, "agents"), { recursive: true });
    await putSkill(path.join(base, "agents"), "linked");
    await symlink(path.join(base, "agents", "linked"), path.join(globalDir, "linked"));

    expect((await call("GET", "/api/skills/global/absent")).status).toBe(404);
    expect((await call("POST", "/api/skills/global/linked/adopt")).json).toMatchObject({ code: "skill-blocked" });
    expect((await call("POST", "/api/skills/global/..%2Fetc/adopt")).json).toMatchObject({ code: "invalid-name" });

    await call("POST", "/api/skills/global/ok/adopt");
    expect((await call("POST", "/api/skills/global/ok/adopt")).status).toBe(409);
    expect((await call("DELETE", "/api/skills/global/ok")).status).toBe(409);

    const invalid = await call("PUT", "/api/skills/global/ok", { content: "# no frontmatter" });
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe("skill-invalid");

    for (const bad of [{ content: 5 }, { content: "x", extra: true }, {}]) {
      const r = await call("PUT", "/api/skills/global/ok", bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.json).toEqual({ error: "invalid request body" });
    }
    const notJson = await app.request("/api/skills/global/ok/install", {
      method: "POST",
      headers: { host: HOST, authorization: `Bearer ${TOKEN}` },
      body: "{nope",
    });
    expect(notJson.status).toBe(400);

    expect((await call("POST", "/api/skills/global/ok/uninstall", {})).json).toEqual({ removed: true });
    expect((await call("DELETE", "/api/skills/global/ok")).json).toEqual({ ok: true });
  });

  it("serves the detail of a stray file in the skills folder instead of a 500", async () => {
    await writeFile(path.join(globalDir, "README.md"), "just a note, not a skill\n");

    const res = await call("GET", "/api/skills/global/README.md");
    expect(res.status).toBe(200);
    expect(res.json.row.name).toBe("README.md");
    expect(res.json.files).toEqual([]);
    expect(res.json.skillMd).toBeNull();
  });

  it("serves project skills under /api/projects/:project/skills", async () => {
    const checkout = path.join(base, "code", "acme-web");
    await mkdir(checkout, { recursive: true });
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    await setLocalPath(home, "acme-web", checkout);
    await putSkill(path.join(checkout, ".claude", "skills"), "release-notes");

    const list = await call("GET", "/api/skills");
    expect(list.json.scopes.map((s: any) => s.scope)).toEqual([{ kind: "global" }, { kind: "project", project: "acme-web" }]);
    expect(list.json.rows).toMatchObject([{ name: "release-notes", scope: { kind: "project", project: "acme-web" }, source: "unmanaged" }]);

    expect((await call("POST", "/api/projects/acme-web/skills/release-notes/adopt")).status).toBe(200);
    await rm(path.join(checkout, ".claude", "skills", "release-notes"), { recursive: true });
    expect((await call("GET", "/api/projects/acme-web/skills/release-notes")).json.row.state).toBe("missing");
    expect((await call("POST", "/api/projects/acme-web/skills/release-notes/install", {})).status).toBe(200);
    expect(await readFile(path.join(checkout, ".claude", "skills", "release-notes", "SKILL.md"), "utf8")).toBe(md("release-notes"));

    expect((await call("GET", "/api/projects/unknown/skills/x")).json).toMatchObject({ code: "project-invalid" });
  });
});
