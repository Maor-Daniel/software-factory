import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FactoryError, FactoryHome, createItem, createUrlReference, saveProject } from "@factory/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src";

const HOST = "127.0.0.1:4400";
const TOKEN = "t".repeat(43);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
const PDF = Buffer.from("%PDF-1.7\nbody");
const SHOT = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("a screenshot")]);

let base: string;
let home: FactoryHome;
let app: ReturnType<typeof createApp>;
let captured: string[];
let captureResult: () => Promise<Buffer>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sf-refs-api-"));
  home = await FactoryHome.init(path.join(base, "home"));
  captured = [];
  captureResult = async () => SHOT;
  app = createApp({
    home,
    token: TOKEN,
    allowedHosts: [HOST],
    captureScreenshot: async (url) => {
      captured.push(url);
      return captureResult();
    },
    supervisorStatus: () => null,
  });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const headers = (extra: Record<string, string> = {}, authed = true) => ({ host: HOST, ...(authed ? { authorization: `Bearer ${TOKEN}` } : {}), ...extra });

async function call(method: string, url: string, json?: unknown, authed = true) {
  const res = await app.request(url, { method, headers: headers(json === undefined ? {} : { "content-type": "application/json" }, authed), body: json === undefined ? undefined : JSON.stringify(json) });
  return { status: res.status, json: (await res.json()) as any };
}

async function upload(name: string, data: Buffer, fields: Record<string, string> = {}, type = "application/octet-stream") {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(data)], name, { type }));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const res = await app.request("/api/references/upload", { method: "POST", headers: headers(), body: form });
  return { status: res.status, json: (await res.json()) as any };
}

describe("references API", () => {
  it("needs the token on every route", async () => {
    for (const [method, url] of [
      ["GET", "/api/references"],
      ["POST", "/api/references"],
      ["POST", "/api/references/upload"],
      ["PUT", "/api/references/r-00000000"],
      ["DELETE", "/api/references/r-00000000"],
      ["POST", "/api/references/r-00000000/thumbnail"],
      ["GET", "/api/references/r-00000000/file"],
      ["GET", "/api/references/r-00000000/thumb"],
    ] as const) {
      const res = await app.request(url, { method, headers: headers({}, false) });
      expect(res.status, `${method} ${url}`).toBe(401);
    }
  });

  it("keeps a web address and takes a screenshot of it, and says when it could not", async () => {
    const res = await call("POST", "/api/references", { url: "https://Stripe.com/pricing", tags: "Pricing, landing", note: "Clear tiers" });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ thumb_error: null, reference: { kind: "site", title: "stripe.com", url: "https://stripe.com/pricing", tags: ["pricing", "landing"] } });
    expect(captured).toEqual(["https://stripe.com/pricing"]);
    const id = res.json.reference.id;
    expect(res.json.reference.thumb).toBe(`${id}/thumb.png`);

    captureResult = async () => {
      throw new FactoryError("reference-unavailable", "No Chrome, Chromium or Edge was found");
    };
    const second = await call("POST", "/api/references", { url: "https://example.com/" });
    expect(second.status).toBe(201); // the reference is kept anyway
    expect(second.json).toMatchObject({ thumb_error: "No Chrome, Chromium or Edge was found", reference: { title: "example.com" } });
    expect(second.json.reference.thumb).toBeUndefined();

    captured.length = 0;
    const third = await call("POST", "/api/references", { url: "https://example.org/", capture: false });
    expect(third.json.thumb_error).toBeNull();
    expect(captured).toEqual([]);
  });

  it("refuses a bad address or body, and does not keep a reference it refused", async () => {
    for (const body of [{ url: "javascript:alert(1)" }, { url: "file:///etc/passwd" }, { url: "https://u:p@example.com/" }, { url: "https://example.com/", kind: "weird" }, { url: "https://example.com/", extra: 1 }, {}, { url: "https://example.com/", tags: 5 }]) {
      expect((await call("POST", "/api/references", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("GET", "/api/references")).json.references).toEqual([]);
  });

  it("accepts an upload, finds out what it is from its content, and lists it", async () => {
    const res = await upload("Hero Mockup.PNG", PNG, { title: "Hero", tags: "design, hero", note: "Use this layout", kind: "image" }, "text/html"); // the type the browser sent is not believed
    expect(res.status).toBe(201);
    expect(res.json.reference).toMatchObject({ kind: "image", title: "Hero", mime: "image/png", bytes: PNG.length, tags: ["design", "hero"], note: "Use this layout", original_name: "Hero Mockup.PNG" });
    expect(res.json.reference.file).toBe(`${res.json.reference.id}/Hero-Mockup.png`);
    expect((await readFile(path.join(home.root, "references", "files", res.json.reference.file))).equals(PNG)).toBe(true);
    expect((await call("GET", "/api/references")).json.references).toHaveLength(1);
  });

  it("refuses an upload that is not a kept type, or is too large, or is not a file at all", async () => {
    expect((await upload("logo.svg", Buffer.from('<svg onload="alert(1)"/>'), {}, "image/svg+xml")).status).toBe(400);
    expect((await upload("page.html", Buffer.from("<script>alert(1)</script>"), {}, "image/png")).status).toBe(400);
    expect((await upload("empty.png", Buffer.alloc(0))).status).toBe(400);
    expect((await upload("a.png", PNG, { kind: "pdf" })).status).toBe(400);
    expect((await upload("a.png", Buffer.concat([PNG, Buffer.alloc(26 * 1024 * 1024)]))).status).toBe(400);
    const form = new FormData();
    form.set("note", "no file here");
    const res = await app.request("/api/references/upload", { method: "POST", headers: headers(), body: form });
    expect(res.status).toBe(400);
    expect((await call("GET", "/api/references")).json.references).toEqual([]);
  });

  it("refuses a request that is far larger than anything it keeps, before reading it", async () => {
    const huge = Buffer.concat([PNG, Buffer.alloc(53 * 1024 * 1024)]);
    const res = await upload("huge.png", huge);
    expect(res.status).toBe(413);
    expect(res.json.code).toBe("reference-invalid");
  });

  it("serves a file with headers that stop it from ever running, typed by what it is", async () => {
    const up = await upload("x.png", PNG, {}, "text/html");
    const res = await app.request(`/api/references/${up.json.reference.id}/file`, { headers: headers() });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("content-disposition")).toBe('inline; filename="x.png"');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);

    const pdf = await upload("talk.pdf", PDF);
    const pdfRes = await app.request(`/api/references/${pdf.json.reference.id}/file`, { headers: headers() });
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
  });

  it("serves what a file is now, not what it was when it was stored, so a swapped file cannot run", async () => {
    const up = await upload("x.png", PNG);
    const file = path.join(home.root, "references", "files", up.json.reference.file);
    await writeFile(file, "<html><script>alert(1)</script></html>");
    const res = await app.request(`/api/references/${up.json.reference.id}/file`, { headers: headers() });
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves a screenshot, and says there is none when there is none, and never serves something that is not a picture", async () => {
    const made = await call("POST", "/api/references", { url: "https://example.com/" });
    const id = made.json.reference.id;
    const res = await app.request(`/api/references/${id}/thumb`, { headers: headers() });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

    const bare = await call("POST", "/api/references", { url: "https://example.org/", capture: false });
    expect((await app.request(`/api/references/${bare.json.reference.id}/thumb`, { headers: headers() })).status).toBe(404);
    expect((await app.request(`/api/references/${bare.json.reference.id}/file`, { headers: headers() })).status).toBe(404);

    await writeFile(path.join(home.root, "references", "files", id, "thumb.png"), "<script>alert(1)</script>");
    expect((await app.request(`/api/references/${id}/thumb`, { headers: headers() })).status).toBe(404);
  });

  it("will not follow a path out of the library, however a record names its file", async () => {
    await writeFile(path.join(base, "secret.txt"), "top secret");
    await mkdir(path.join(home.root, "references", "files", "r-link"), { recursive: true });
    await symlink(path.join(base, "secret.txt"), path.join(home.root, "references", "files", "r-link", "x.png"));
    const { addReference } = await import("@factory/core");
    await addReference(home, { id: "r-link", kind: "image", title: "Linked", file: "r-link/x.png", tags: [], note: "", captured_at: "2026-11-25T10:00:00.000Z" });
    // The library keeps plain files, so a link is not followed, and nothing outside the library can be read through it.
    const res = await app.request("/api/references/r-link/file", { headers: headers() });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("top secret");
    for (const id of ["..%2F..%2Fetc%2Fpasswd", "a%2Fb", "x"]) {
      const bad = await app.request(`/api/references/${id}/file`, { headers: headers() });
      expect(bad.status, id).toBeGreaterThanOrEqual(400);
      expect(bad.status, id).toBeLessThan(500);
    }
  });

  it("changes a reference, and checks the change", async () => {
    const made = await call("POST", "/api/references", { url: "https://example.com/", capture: false });
    const id = made.json.reference.id;
    const next = await call("PUT", `/api/references/${id}`, { title: "Pricing\npage", tags: "A, b", note: "n", kind: "deck" });
    expect(next.json.reference).toMatchObject({ title: "Pricing page", tags: ["a", "b"], note: "n", kind: "deck" });
    expect((await call("PUT", `/api/references/${id}`, { title: " " })).status).toBe(400);
    expect((await call("PUT", `/api/references/${id}`, { nope: 1 })).status).toBe(400);
    expect((await call("PUT", "/api/references/r-00000000", { title: "x" })).status).toBe(404);
  });

  it("takes a screenshot again on request, only for a web address", async () => {
    const made = await call("POST", "/api/references", { url: "https://example.com/", capture: false });
    const res = await call("POST", `/api/references/${made.json.reference.id}/thumbnail`);
    expect(res.status).toBe(200);
    expect(res.json.reference.thumb).toBe(`${made.json.reference.id}/thumb.png`);

    captureResult = async () => {
      throw new FactoryError("reference-unavailable", "No browser");
    };
    expect((await call("POST", `/api/references/${made.json.reference.id}/thumbnail`)).status).toBe(503);
    const file = await upload("a.png", PNG);
    expect((await call("POST", `/api/references/${file.json.reference.id}/thumbnail`)).status).toBe(400);
  });

  it("deletes a reference, but asks first when an item uses it, and then takes it out of the item's briefs", async () => {
    await saveProject(home, { name: "acme-web", remote: "git@github.com:acme/web.git" });
    const ref = await createUrlReference(home, { url: "https://example.com/" });
    const item = await createItem(home, { project: "acme-web", title: "Add login", idea: "Sign in.", references: [ref.id] });

    const listed = await call("GET", "/api/references");
    expect(listed.json.usage[ref.id]).toEqual([{ item: item.id, project: "acme-web", title: "Add login" }]);

    const refused = await call("DELETE", `/api/references/${ref.id}`);
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: "reference-conflict", error: expect.stringContaining("One item uses this reference: Add login") });
    expect((await call("GET", "/api/references")).json.references).toHaveLength(1);
    // Only an explicit force=1 goes ahead. Anything else that merely looks like a yes does not.
    for (const q of ["force=0", "force=true", "force=", "force"]) expect((await call("DELETE", `/api/references/${ref.id}?${q}`)).status, q).toBe(409);

    expect((await call("DELETE", `/api/references/${ref.id}?force=1`)).json).toEqual({ ok: true });
    expect((await call("GET", "/api/references")).json.references).toEqual([]);
    expect((await call("DELETE", `/api/references/${ref.id}`)).status).toBe(404);
  });

  it("removes an uploaded file's folder when its reference is deleted, and nothing else", async () => {
    const up = await upload("x.png", PNG);
    await writeFile(path.join(home.root, "references", "files", "stray.txt"), "keep");
    expect((await call("DELETE", `/api/references/${up.json.reference.id}`)).status).toBe(200);
    await expect(stat(path.join(home.root, "references", "files", up.json.reference.id))).rejects.toThrow();
    expect(await readFile(path.join(home.root, "references", "files", "stray.txt"), "utf8")).toBe("keep");
  });

  describe("folder entries", () => {
    async function folder() {
      const res = await call("POST", "/api/references/folder", { title: "Docs" });
      expect(res.status).toBe(201);
      return res.json.reference.id as string;
    }
    async function put(id: string, rel: string, data: Buffer, name = "x.md") {
      const form = new FormData();
      form.set("file", new File([new Uint8Array(data)], name));
      form.set("path", rel);
      const res = await app.request(`/api/references/${id}/files`, { method: "POST", headers: headers(), body: form });
      return { status: res.status, json: (await res.json()) as any };
    }

    it("needs the token", async () => {
      for (const [method, url] of [["POST", "/api/references/folder"], ["POST", "/api/references/r-00000000/files"], ["DELETE", "/api/references/r-00000000/files?path=a.md"], ["GET", "/api/references/r-00000000/files?path=a.md"], ["GET", "/api/references/r-00000000/tree"]] as const) {
        expect((await app.request(url, { method, headers: headers({}, false) })).status, `${method} ${url}`).toBe(401);
      }
    });

    it("uploads into a nested path, shows it in the tree and the index, serves it, and removes it", async () => {
      const id = await folder();
      const up = await put(id, "a/b/spec.md", Buffer.from("# The spec\nbody"));
      expect(up.status).toBe(201);
      expect(up.json.file).toMatchObject({ path: "a/b/spec.md", kind: "text" });
      const tree = await call("GET", `/api/references/${id}/tree`);
      expect(tree.json.tree.count).toBe(1);
      expect(tree.json.index).toContain("a/b/spec.md | text |");
      expect(tree.json.index).toContain("The spec");
      expect(tree.json.catalog.files).toEqual([expect.objectContaining({ path: "a/b/spec.md", kind: "text", description: "The spec" })]);
      expect(tree.json.catalog.folders.map((f: { path: string }) => f.path)).toEqual(["a", "a/b"]);
      expect(tree.json.catalog.truncated).toBe(false);
      const got = await app.request(`/api/references/${id}/files?path=a/b/spec.md`, { headers: headers() });
      expect(got.status).toBe(200);
      expect(got.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await got.text()).toContain("The spec");
      expect((await call("DELETE", `/api/references/${id}/files?path=a/b/spec.md`)).status).toBe(200);
      expect((await call("GET", `/api/references/${id}/tree`)).json.tree.count).toBe(0);
      expect((await call("DELETE", `/api/references/${id}/files?path=a/b/spec.md`)).status).toBe(404);
    });

    it("refuses unsafe paths, links, secrets and oversized files with a message", async () => {
      const id = await folder();
      for (const bad of ["../x.md", "/etc/x.md", "a\\x.md", ".hidden.md"]) {
        const r = await put(id, bad, Buffer.from("x"));
        expect(r.status, bad).toBe(400);
        expect(r.json.code).toBe("reference-invalid");
      }
      const secret = await put(id, "s.md", Buffer.from("API_KEY=abcdefghijklmnop"));
      expect(secret.status).toBe(400);
      expect(secret.json.error).toMatch(/secret/);
      await symlink(base, path.join(home.root, "references", "files", id, "out"));
      expect((await put(id, "out/x.md", Buffer.from("x"))).status).toBe(400);
      expect((await app.request(`/api/references/${id}/files?path=out/x.md`, { headers: headers() })).status).toBe(400);
    });

    it("leaves flat uploads and flat entries as they were", async () => {
      const up = await upload("mock.png", PNG);
      expect(up.status).toBe(201);
      expect(up.json.reference.tree).toBeUndefined();
      expect((await app.request(`/api/references/${up.json.reference.id}/tree`, { headers: headers() })).status).toBe(400);
      expect((await app.request(`/api/references/${up.json.reference.id}/files`, { method: "POST", headers: headers(), body: new FormData() })).status).toBe(400);
    });
  });
});
