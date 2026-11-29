import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BrandSelectionSchema, type Run, applyBrandSelection, candidateFile, candidateKind, contrastRatio, normalizeHex, readBrand } from "../src";

const BRAND = {
  client: "Acme",
  roles: { primary: "#0b6e99", secondary: "#f28c28", accent: null, ink: "#12303f", paper: "#ffffff", muted: "#5d7280" },
  fonts: { heading: { family: "Heebo", files: [{ file: "assets/fonts/Heebo-700.woff2", weight: "700" }] }, body: { family: "Arial", files: [] } },
  logos: { client: "assets/client-logo.svg", client_on_dark: null, mantis: "assets/mantis-logo.png" },
  hero: null,
  tagline: null,
};

async function project(extra: (dir: string) => Promise<void> = async () => undefined) {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-brand-"));
  await writeFile(path.join(dir, "brand.json"), JSON.stringify(BRAND));
  const probe = path.join(dir, ".probe");
  await mkdir(path.join(probe, "logo-candidates"), { recursive: true });
  await mkdir(path.join(probe, "fonts"), { recursive: true });
  await writeFile(path.join(probe, "logo-candidates", "01-header.svg"), "<svg/>");
  await writeFile(path.join(probe, "logo-candidates", "02-img.png"), "png");
  await writeFile(path.join(probe, "hero-candidate-1.jpg"), "jpg");
  await writeFile(path.join(probe, "fonts", "Rubik-700.woff2"), "font");
  await writeFile(
    path.join(probe, "probe.json"),
    JSON.stringify({ colours: [{ hex: "#0B6E99", neutral: false }, { hex: "#ffffff", neutral: true }, { hex: "nonsense" }, { hex: "#0b6e99" }], fonts: { files: [{ family: "Rubik", weight: "700", file: "fonts/Rubik-700.woff2" }] } }),
  );
  await extra(dir);
  return dir;
}

type Call = { bin: string; args: string[] };
/** A stand-in for python3 that does what the skill's two scripts do to the files, and says what it was asked. */
function fakeRun(opts: { bookCode?: number; placeCode?: number } = {}) {
  const calls: Call[] = [];
  const run: Run = async (bin, args) => {
    calls.push({ bin, args });
    const [, script, project, kind, file] = args as string[] as [string, string, string, string, string];
    if (script.endsWith("place_asset.py")) {
      if (opts.placeCode) return { code: opts.placeCode, stdout: "", stderr: "error: cannot place" };
      const brand = JSON.parse(await readFile(path.join(project, "brand.json"), "utf8"));
      const slot = args[args.indexOf("--slot") + 1];
      if (kind === "client-logo") brand.logos.client = `assets/client-logo${path.extname(file)}`;
      if (kind === "client-logo-dark") brand.logos.client_on_dark = `assets/client-logo-dark${path.extname(file)}`;
      if (kind === "hero") brand.hero = `assets/hero${path.extname(file)}`;
      if (kind === "font") brand.fonts[slot as string] = { family: args[args.indexOf("--family") + 1], files: [{ file: "assets/fonts/x.woff2", weight: args[args.indexOf("--weight") + 1] }] };
      await writeFile(path.join(project, "brand.json"), JSON.stringify(brand));
      return { code: 0, stdout: "placed", stderr: "" };
    }
    const page = args[2] as string;
    await mkdir(path.join(page, "brand"), { recursive: true });
    await writeFile(path.join(page, "brand", "brand-book.html"), "<html/>");
    return { code: opts.bookCode ?? 0, stdout: "", stderr: opts.bookCode ? "gap: client_logo has no source" : "" };
  };
  return { run, calls };
}

const ctx = (dir: string, run: Run) => ({ dir, skillDir: "/skill", language: "en" as const, run });

describe("colour helpers", () => {
  it("normalizes hex colours and rejects the rest", () => {
    expect(normalizeHex(" #ABC ")).toBe("#aabbcc");
    expect(normalizeHex("#0B6E99")).toBe("#0b6e99");
    expect(normalizeHex("0b6e99")).toBeNull();
    expect(normalizeHex("#12345")).toBeNull();
    expect(normalizeHex("red")).toBeNull();
  });
  it("measures contrast like WCAG", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBe(21);
    expect(contrastRatio("#fff", "#fff")).toBe(1);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
    expect(contrastRatio("#12303f", "nope")).toBeNull();
  });
});

describe("candidateKind", () => {
  it("only knows the paths the probe writes", () => {
    expect(candidateKind("logo-candidates/01-a.svg")).toBe("logo");
    expect(candidateKind("hero-candidate-2.webp")).toBe("hero");
    expect(candidateKind("fonts/Heebo-700.woff2")).toBe("font");
    for (const bad of ["../brand.json", "logo-candidates/../x.svg", "logo-candidates/a/b.svg", "logo-candidates/x.html", "fonts/x.svg", "home.png", "/etc/passwd", "hero-candidate-x.png", ""]) expect(candidateKind(bad)).toBeNull();
  });
});

describe("readBrand", () => {
  it("reads the brand and what the worker found on the site", async () => {
    const brand = await readBrand(await project());
    expect(brand?.roles).toEqual({ primary: "#0b6e99", secondary: "#f28c28", accent: null, ink: "#12303f", paper: "#ffffff", muted: "#5d7280" });
    expect(brand?.fonts).toEqual({ heading: { family: "Heebo", hasFile: true }, body: { family: "Arial", hasFile: false } });
    expect(brand?.logos.client).toBe("assets/client-logo.svg");
    expect(brand?.contrast).toBeGreaterThan(10);
    expect(brand?.candidates.colours).toEqual([{ hex: "#0b6e99", neutral: false }, { hex: "#ffffff", neutral: true }]);
    expect(brand?.candidates.logos.map((c) => c.id)).toEqual(["logo-candidates/01-header.svg", "logo-candidates/02-img.png"]);
    expect(brand?.candidates.heroes.map((c) => c.id)).toEqual(["hero-candidate-1.jpg"]);
    expect(brand?.candidates.fonts).toEqual([{ id: "fonts/Rubik-700.woff2", kind: "font", family: "Rubik", weight: "700" }]);
  });
  it("is null until there is a brand file, and has no candidates before the probe", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "sf-brand-"));
    expect(await readBrand(empty)).toBeNull();
    await writeFile(path.join(empty, "brand.json"), "{not json");
    expect(await readBrand(empty)).toBeNull();
    await writeFile(path.join(empty, "brand.json"), JSON.stringify({ roles: { primary: "#112233" } }));
    expect((await readBrand(empty))?.candidates).toEqual({ colours: [], logos: [], heroes: [], fonts: [] });
  });
  it("does not trust a path in brand.json that leaves the deck", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "brand.json"), JSON.stringify({ ...BRAND, logos: { client: "../../etc/passwd", client_on_dark: "/etc/passwd", mantis: "assets/mantis-logo.png" }, hero: "assets/../../x.png" }));
    const brand = await readBrand(dir);
    expect(brand?.logos).toEqual({ client: null, client_on_dark: null, mantis: "assets/mantis-logo.png" });
    expect(brand?.hero).toBeNull();
  });
  it("skips a candidate that is a link out of the probe folder", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "sf-outside-"));
    await writeFile(path.join(outside, "secret.png"), "secret");
    const dir = await project(async (d) => {
      await symlink(path.join(outside, "secret.png"), path.join(d, ".probe", "logo-candidates", "03-link.png"));
    });
    expect((await readBrand(dir))?.candidates.logos.map((c) => c.id)).not.toContain("logo-candidates/03-link.png");
    await expect(candidateFile(dir, "logo-candidates/03-link.png")).rejects.toMatchObject({ code: "presentation-not-found" });
  });
  it("ignores a probe folder that is a link out of the deck", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "sf-outside-"));
    await mkdir(path.join(outside, "logo-candidates"), { recursive: true });
    await writeFile(path.join(outside, "logo-candidates", "a.png"), "x");
    const dir = await mkdtemp(path.join(tmpdir(), "sf-brand-"));
    await writeFile(path.join(dir, "brand.json"), JSON.stringify(BRAND));
    await symlink(outside, path.join(dir, ".probe"));
    expect((await readBrand(dir))?.candidates.logos).toEqual([]);
    await expect(candidateFile(dir, "logo-candidates/a.png")).rejects.toMatchObject({ code: "presentation-not-found" });
  });
});

describe("candidateFile", () => {
  it("gives a real path for a candidate and refuses everything else", async () => {
    const dir = await project();
    expect((await candidateFile(dir, "hero-candidate-1.jpg")).endsWith(path.join(".probe", "hero-candidate-1.jpg"))).toBe(true);
    for (const id of ["../brand.json", "brand.json", "logo-candidates/missing.png", "probe.json", "hero-candidate-9.jpg"]) await expect(candidateFile(dir, id)).rejects.toMatchObject({ code: "presentation-not-found" });
  });
});

describe("applyBrandSelection", () => {
  it("changes colours and the tagline, notes where they came from, and makes the page again", async () => {
    const dir = await project();
    const { run, calls } = fakeRun();
    const result = await applyBrandSelection(ctx(dir, run), { roles: { primary: "#ABCDEF", accent: "#123" }, tagline: "  Build it right  " });
    expect(result.brand.roles.primary).toBe("#abcdef");
    expect(result.brand.roles.accent).toBe("#112233");
    expect(result.brand.tagline).toBe("Build it right");
    expect(result.warnings).toEqual([]);
    const saved = JSON.parse(await readFile(path.join(dir, "brand.json"), "utf8"));
    expect(saved.roles.secondary).toBe("#f28c28");
    expect(saved.client).toBe("Acme");
    const book = JSON.parse(await readFile(path.join(dir, "brand-book.json"), "utf8"));
    expect(Object.keys(book.values).sort()).toEqual(["accent", "primary", "tagline"]);
    expect(book.values.primary.source).toBe("chosen by the person in the factory");
    expect(calls.map((c) => [c.bin, ...c.args.slice(0, 2)])).toEqual([["python3", "-I", "/skill/scripts/brandbook.py"]]);
  });
  it("puts assets in with the skill's own script, by candidate id", async () => {
    const dir = await project();
    const { run, calls } = fakeRun();
    const result = await applyBrandSelection(ctx(dir, run), {
      logoClient: "logo-candidates/02-img.png",
      logoClientOnDark: "logo-candidates/01-header.svg",
      hero: "hero-candidate-1.jpg",
      fontHeading: "fonts/Rubik-700.woff2",
    });
    const placed = calls.filter((c) => c.args[1]?.endsWith("place_asset.py"));
    expect(placed).toHaveLength(4);
    const real = await import("node:fs/promises").then((m) => m.realpath(dir));
    expect(placed[0]?.args).toEqual(["-I", "/skill/scripts/place_asset.py", dir, "client-logo", path.join(real, ".probe", "logo-candidates", "02-img.png"), "--trim"]);
    expect(placed[1]?.args).not.toContain("--trim");
    expect(placed[3]?.args.slice(3)).toEqual(["font", path.join(real, ".probe", "fonts", "Rubik-700.woff2"), "--slot", "heading", "--family", "Rubik", "--weight", "700"]);
    expect(result.brand.logos.client).toBe("assets/client-logo.png");
    expect(result.brand.logos.client_on_dark).toBe("assets/client-logo-dark.svg");
    expect(result.brand.hero).toBe("assets/hero.jpg");
    expect(result.brand.fonts.heading.family).toBe("Rubik");
    const book = JSON.parse(await readFile(path.join(dir, "brand-book.json"), "utf8"));
    expect(Object.keys(book.values).sort()).toEqual(["client_logo", "client_logo_dark", "heading_font", "hero"]);
  });
  it("keeps what is already in brand-book.json and writes the source in the deck's language", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "brand-book.json"), JSON.stringify({ site: "https://acme.example", rules: ["r"], values: { muted: { source: "derived", note: "n" } } }));
    await applyBrandSelection({ ...ctx(dir, fakeRun().run), language: "he" }, { roles: { ink: "#000000" } });
    const book = JSON.parse(await readFile(path.join(dir, "brand-book.json"), "utf8"));
    expect(book.site).toBe("https://acme.example");
    expect(book.values.muted).toEqual({ source: "derived", note: "n" });
    expect(book.values.ink.source).toMatch(/[֐-׿]/);
  });
  it("refuses a bad colour, an empty required role, a candidate of the wrong kind and a long dash, before it changes anything", async () => {
    const dir = await project();
    const { run, calls } = fakeRun();
    const before = await readFile(path.join(dir, "brand.json"), "utf8");
    const bad = [
      { roles: { primary: "blue" } },
      { roles: { ink: null } },
      { roles: { paper: "" } },
      { logoClient: "hero-candidate-1.jpg" },
      { hero: "../../etc/passwd" },
      { fontBody: "logo-candidates/01-header.svg" },
      { tagline: "Fast — and safe" },
      { tagline: "Fast – and safe" },
      { logoClient: "logo-candidates/gone.png" },
      { roles: { primary: "#112233" }, hero: "hero-candidate-7.jpg" },
      {},
    ];
    for (const input of bad) await expect(applyBrandSelection(ctx(dir, run), input as never)).rejects.toMatchObject({ code: "presentation-invalid" });
    expect(calls).toEqual([]);
    expect(await readFile(path.join(dir, "brand.json"), "utf8")).toBe(before);
  });
  it("refuses until the worker has made the brand file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-brand-"));
    await expect(applyBrandSelection(ctx(dir, fakeRun().run), { tagline: "x" })).rejects.toMatchObject({ code: "presentation-invalid" });
  });
  it("warns, but does not fail, when the page says a source is missing or the text is hard to read", async () => {
    const dir = await project();
    const result = await applyBrandSelection(ctx(dir, fakeRun({ bookCode: 1 }).run), { roles: { ink: "#999999" } });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/no source/);
    expect(result.warnings[1]).toMatch(/contrast/);
  });
  it("says so when the skill's script fails or Python is missing", async () => {
    const dir = await project();
    await expect(applyBrandSelection(ctx(dir, fakeRun({ placeCode: 2 }).run), { hero: "hero-candidate-1.jpg" })).rejects.toMatchObject({ code: "presentation-failed", message: expect.stringContaining("cannot place") });
    await expect(applyBrandSelection(ctx(dir, fakeRun({ placeCode: 127 }).run), { hero: "hero-candidate-1.jpg" })).rejects.toMatchObject({ message: expect.stringContaining("Python 3") });
    await expect(applyBrandSelection(ctx(dir, fakeRun({ bookCode: 2 }).run), { tagline: "ok" })).rejects.toMatchObject({ code: "presentation-failed", message: expect.stringContaining("saved") });
  });
  it("can clear the accent, which falls back to the secondary colour", async () => {
    const dir = await project();
    await applyBrandSelection(ctx(dir, fakeRun().run), { roles: { accent: "#112233" } });
    expect((await applyBrandSelection(ctx(dir, fakeRun().run), { roles: { accent: null } })).brand.roles.accent).toBeNull();
  });
});

describe("BrandSelectionSchema", () => {
  it("takes nothing it does not know", () => {
    expect(BrandSelectionSchema.safeParse({ roles: { primary: "#fff" }, extra: 1 }).success).toBe(false);
    expect(BrandSelectionSchema.safeParse({ roles: { purple: "#fff" } }).success).toBe(false);
    expect(BrandSelectionSchema.safeParse({ roles: { primary: "#fff" }, tagline: null, resetTemplate: true }).success).toBe(true);
  });
});
