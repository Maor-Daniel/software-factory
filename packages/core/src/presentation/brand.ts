import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import { type Run, runCommand } from "../run-command";
import type { DeckMeta } from "./types";

/** The colour roles of `brand.json`. The deck is built from these and from nothing else. */
export const BRAND_ROLES = ["primary", "secondary", "accent", "ink", "paper", "muted"] as const;
export type BrandRole = (typeof BRAND_ROLES)[number];
export const FONT_SLOTS = ["heading", "body"] as const;
export type FontSlot = (typeof FONT_SLOTS)[number];

/** Below this the ink does not read well on the paper (WCAG AA for body text). It is a warning: the person decides. */
export const MIN_CONTRAST = 4.5;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const MAX_CANDIDATE_BYTES = 25 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const LIMITS = { colours: 24, logos: 40, heroes: 12, fonts: 24 } as const;

/** `#abc` and `#AABBCC` both become `#aabbcc`. Null for anything that is not a hex colour. */
export function normalizeHex(value: string): string | null {
  const v = value.trim();
  if (!HEX.test(v)) return null;
  const h = v.slice(1).toLowerCase();
  return `#${h.length === 3 ? [...h].map((c) => c + c).join("") : h}`;
}

function luminance(hex: string): number {
  const h = hex.slice(1);
  const lin = [0, 2, 4].map((i) => {
    const c = Number.parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (lin[0] as number) + 0.7152 * (lin[1] as number) + 0.0722 * (lin[2] as number);
}

/** The WCAG contrast ratio between two colours, 1 to 21. Null when either is not a hex colour. */
export function contrastRatio(a: string, b: string): number | null {
  const x = normalizeHex(a);
  const y = normalizeHex(b);
  if (x === null || y === null) return null;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

export type CandidateKind = "logo" | "hero" | "font";

export interface BrandCandidate {
  /** The file's path inside the deck's `.probe` folder. It is what a selection names, and the only way to reach one of these files. */
  id: string;
  kind: CandidateKind;
}
export interface FontCandidate extends BrandCandidate {
  kind: "font";
  family: string;
  weight: string;
}
export interface ColourCandidate {
  hex: string;
  neutral: boolean;
}

export interface BrandState {
  roles: Record<BrandRole, string | null>;
  fonts: Record<FontSlot, { family: string | null; hasFile: boolean }>;
  /** Paths inside the deck folder, or null where the brand has none. */
  logos: { client: string | null; client_on_dark: string | null; mantis: string | null };
  hero: string | null;
  tagline: string | null;
  /** Ink on paper, or null while one of them is missing. */
  contrast: number | null;
  /** What the worker measured on the client's site. Empty until it has probed the site. */
  candidates: { colours: ColourCandidate[]; logos: BrandCandidate[]; heroes: BrandCandidate[]; fonts: FontCandidate[] };
}

const BrandFileSchema = z
  .object({
    roles: z.record(z.string(), z.string().nullable()).default({}),
    fonts: z.record(z.string(), z.object({ family: z.string().nullable().optional(), files: z.array(z.unknown()).optional() }).passthrough()).default({}),
    logos: z.record(z.string(), z.string().nullable()).default({}),
    hero: z.string().nullable().default(null),
    tagline: z.string().nullable().default(null),
  })
  .passthrough();

const ProbeSchema = z
  .object({
    colours: z.array(z.object({ hex: z.string(), neutral: z.boolean().optional() }).passthrough()).default([]),
    fonts: z.object({ files: z.array(z.object({ family: z.string(), weight: z.union([z.string(), z.number()]).optional(), file: z.string() }).passthrough()).default([]) }).partial().default({}),
  })
  .passthrough();

const EXTENSIONS: Record<CandidateKind, string[]> = {
  logo: [".svg", ".png", ".jpg", ".jpeg", ".webp"],
  hero: [".png", ".jpg", ".jpeg", ".webp"],
  font: [".woff2", ".woff", ".ttf", ".otf"],
};
const ID_PATTERNS: Record<CandidateKind, RegExp> = {
  logo: /^logo-candidates\/[A-Za-z0-9._-]+$/,
  hero: /^hero-candidate-\d+\.[A-Za-z0-9]+$/,
  font: /^fonts\/[A-Za-z0-9._-]+$/,
};

/** The kind a candidate id belongs to, or null when it is not a path the probe writes. */
export function candidateKind(id: string): CandidateKind | null {
  for (const kind of ["logo", "hero", "font"] as const) {
    if (ID_PATTERNS[kind].test(id) && EXTENSIONS[kind].includes(path.extname(id).toLowerCase())) return kind;
  }
  return null;
}

const brandFile = (dir: string) => path.join(dir, "brand.json");
const bookFile = (dir: string) => path.join(dir, "brand-book.json");

async function readJson(file: string): Promise<unknown | null> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_JSON_BYTES) return null;
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The probe's folder, as a real path inside the deck, or null. The worker owns the deck folder, so a link that leads out of it is not followed:
 * nothing outside the deck is ever read because a candidate pointed there.
 */
async function probeRoot(dir: string): Promise<string | null> {
  const root = await realpath(dir).catch(() => null);
  const probe = root === null ? null : await realpath(path.join(root, ".probe")).catch(() => null);
  if (root === null || probe === null || !probe.startsWith(root + path.sep)) return null;
  return (await stat(probe).then((s) => s.isDirectory(), () => false)) ? probe : null;
}

/** A candidate file as a real path inside the probe folder, or null when it is not a plain file of an allowed kind and size. */
async function confinedCandidate(probe: string, id: string): Promise<string | null> {
  const kind = candidateKind(id);
  if (kind === null) return null;
  const abs = await realpath(path.join(probe, id)).catch(() => null);
  if (abs === null || !abs.startsWith(probe + path.sep)) return null;
  const info = await lstat(abs).catch(() => null);
  if (info === null || !info.isFile() || info.size > MAX_CANDIDATE_BYTES || info.size === 0) return null;
  return abs;
}

async function listFiles(probe: string, sub: string, kind: CandidateKind, filter: (name: string) => boolean = () => true): Promise<BrandCandidate[]> {
  const base = sub === "" ? probe : path.join(probe, sub);
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  const out: BrandCandidate[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))) {
    if (!e.isFile() || !filter(e.name)) continue;
    const id = sub === "" ? e.name : `${sub}/${e.name}`;
    if (candidateKind(id) !== kind) continue;
    if ((await confinedCandidate(probe, id)) !== null) out.push({ id, kind });
  }
  return out;
}

/** `Heebo-700.woff2` is the Heebo family at weight 700, when the probe did not say. */
function fontFromName(id: string): { family: string; weight: string } {
  const stem = path.basename(id, path.extname(id));
  const m = /^(.*?)[-_ ](\d{3})$/.exec(stem);
  return { family: (m?.[1] ?? stem).replace(/[-_]+/g, " ").trim() || stem, weight: m?.[2] ?? "400" };
}

async function discoverCandidates(dir: string): Promise<BrandState["candidates"]> {
  const empty = { colours: [], logos: [], heroes: [], fonts: [] };
  const probe = await probeRoot(dir);
  if (probe === null) return empty;
  const parsed = ProbeSchema.safeParse(await readJson(path.join(probe, "probe.json")));
  const report = parsed.success ? parsed.data : null;

  const colours: ColourCandidate[] = [];
  for (const c of report?.colours ?? []) {
    const hex = normalizeHex(c.hex);
    if (hex !== null && !colours.some((x) => x.hex === hex)) colours.push({ hex, neutral: c.neutral === true });
    if (colours.length >= LIMITS.colours) break;
  }

  const logos = (await listFiles(probe, "logo-candidates", "logo")).slice(0, LIMITS.logos);
  const heroes = (await listFiles(probe, "", "hero", (n) => /^hero-candidate-\d+\./.test(n))).slice(0, LIMITS.heroes);
  const files = await listFiles(probe, "fonts", "font");
  const known = new Map<string, { family: string; weight: string }>();
  for (const f of report?.fonts.files ?? []) known.set(f.file.split(path.sep).join("/"), { family: f.family.trim().slice(0, 80), weight: String(f.weight ?? "400").slice(0, 12) });
  const fonts: FontCandidate[] = files.slice(0, LIMITS.fonts).map((f) => {
    const meta = known.get(f.id) ?? fontFromName(f.id);
    return { id: f.id, kind: "font", family: meta.family === "" ? fontFromName(f.id).family : meta.family, weight: /^\d{3}$/.test(meta.weight) ? meta.weight : "400" };
  });
  return { colours, logos, heroes, fonts };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/** A path from `brand.json` that stays inside the deck folder, or null. A value the worker wrote is not trusted to be one. */
function insideDeck(rel: string | null): string | null {
  if (rel === null || rel.includes("\0") || path.isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]+/);
  return parts.some((p) => p === ".." || p === "") ? null : parts.join("/");
}

/** The brand as it is now, with what the worker measured on the site. Null until there is a `brand.json` to edit. */
export async function readBrand(dir: string): Promise<BrandState | null> {
  const parsed = BrandFileSchema.safeParse(await readJson(brandFile(dir)));
  if (!parsed.success) return null;
  const b = parsed.data;
  const roles = Object.fromEntries(BRAND_ROLES.map((r) => [r, normalizeHex(b.roles[r] ?? "") ])) as Record<BrandRole, string | null>;
  const font = (slot: FontSlot) => {
    const f = b.fonts[slot];
    return { family: str(f?.family), hasFile: Array.isArray(f?.files) && f.files.length > 0 };
  };
  return {
    roles,
    fonts: { heading: font("heading"), body: font("body") },
    logos: { client: insideDeck(str(b.logos.client)), client_on_dark: insideDeck(str(b.logos.client_on_dark)), mantis: insideDeck(str(b.logos.mantis)) },
    hero: insideDeck(str(b.hero)),
    tagline: str(b.tagline),
    contrast: roles.ink !== null && roles.paper !== null ? contrastRatio(roles.ink, roles.paper) : null,
    candidates: await discoverCandidates(dir),
  };
}

/** The real path of a candidate for serving, or a not-found error. Nothing but the probe's own files can be reached through it. */
export async function candidateFile(dir: string, id: string): Promise<string> {
  const probe = await probeRoot(dir);
  const abs = probe === null ? null : await confinedCandidate(probe, id);
  if (abs === null) throw new FactoryError("presentation-not-found", "There is no such candidate in this presentation");
  return abs;
}

const RoleValue = z.string().trim().max(20);
/** What the person chose. Only what changed is sent: anything left out stays as it is. Assets are named by candidate id, never by path. */
export const BrandSelectionSchema = z
  .object({
    roles: z.partialRecord(z.enum(BRAND_ROLES), RoleValue.nullable()).optional(),
    logoClient: z.string().max(200).optional(),
    logoClientOnDark: z.string().max(200).optional(),
    hero: z.string().max(200).optional(),
    fontHeading: z.string().max(200).optional(),
    fontBody: z.string().max(200).optional(),
    tagline: z.string().max(200).nullable().optional(),
    /** The person confirmed that a template that was approved is built again after this change. */
    resetTemplate: z.boolean().optional(),
  })
  .strict();
export type BrandSelection = z.infer<typeof BrandSelectionSchema>;

export interface BrandContext {
  /** The deck's project folder. */
  dir: string;
  skillDir: string;
  language: DeckMeta["language"];
  run?: Run;
}

export interface BrandResult {
  brand: BrandState;
  /** The brand book page was written, with things worth a look. These are warnings, not failures. */
  warnings: string[];
}

const invalid = (message: string) => new FactoryError("presentation-invalid", message);
const SOURCE = { he: "נבחר על ידי המשתמש בממשק המפעל", en: "chosen by the person in the factory" } as const;

/** Whether a selection changes anything at all. The page uses the same idea to keep Apply off. */
export function selectionIsEmpty(s: BrandSelection): boolean {
  return Object.keys(s.roles ?? {}).length === 0 && s.logoClient === undefined && s.logoClientOnDark === undefined && s.hero === undefined && s.fontHeading === undefined && s.fontBody === undefined && s.tagline === undefined;
}

async function runPython(run: Run, script: string, args: string[], cwd: string, timeoutMs: number) {
  return run("python3", ["-I", script, ...args], { cwd, timeoutMs });
}

const firstLine = (text: string) => text.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";

/**
 * Applies what the person chose, in the same way the worker would: files go in with the skill's `place_asset.py`, colours and the tagline
 * by an atomic edit of `brand.json`, and the brand book page is made again. Everything is checked before the first file changes.
 */
export async function applyBrandSelection(ctx: BrandContext, input: BrandSelection): Promise<BrandResult> {
  const run = ctx.run ?? runCommand;
  const selection = BrandSelectionSchema.safeParse(input);
  if (!selection.success) throw invalid(selection.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "));
  const s = selection.data;
  if (selectionIsEmpty(s)) throw invalid("Nothing was changed");

  const current = BrandFileSchema.safeParse(await readJson(brandFile(ctx.dir)));
  if (!current.success) throw invalid("The brand file is not there yet: the worker makes it first");

  const roles: Partial<Record<BrandRole, string | null>> = {};
  for (const [role, value] of Object.entries(s.roles ?? {}) as [BrandRole, string | null][]) {
    if (value === null || value === "") {
      if (role !== "accent") throw invalid(`The ${role} colour cannot be empty`);
      roles[role] = null;
      continue;
    }
    const hex = normalizeHex(value);
    if (hex === null) throw invalid(`The ${role} colour is not a colour like #1a2b3c`);
    roles[role] = hex;
  }

  let tagline: string | null | undefined;
  if (s.tagline !== undefined) {
    tagline = s.tagline === null || s.tagline.trim() === "" ? null : s.tagline.trim();
    if (tagline !== null && /[–—]/.test(tagline)) throw invalid("The tagline cannot have a long dash in it: the deck does not use them. Use a plain dash");
  }

  const probe = await probeRoot(ctx.dir);
  const want: { kind: "client-logo" | "client-logo-dark" | "hero" | "font"; id: string; slot?: FontSlot }[] = [];
  const add = (kind: (typeof want)[number]["kind"], expected: CandidateKind, id: string | undefined, slot?: FontSlot) => {
    if (id === undefined) return;
    if (candidateKind(id) !== expected) throw invalid(`"${id}" is not a ${expected} the worker found`);
    want.push({ kind, id, ...(slot ? { slot } : {}) });
  };
  add("client-logo", "logo", s.logoClient);
  add("client-logo-dark", "logo", s.logoClientOnDark);
  add("hero", "hero", s.hero);
  add("font", "font", s.fontHeading, "heading");
  add("font", "font", s.fontBody, "body");
  const files = new Map<string, string>();
  for (const w of want) {
    const abs = probe === null ? null : await confinedCandidate(probe, w.id);
    if (abs === null) throw invalid(`"${w.id}" is not there any more: ask the worker to look at the site again`);
    files.set(w.id, abs);
  }
  const fonts = probe === null ? [] : (await discoverCandidates(ctx.dir)).fonts;

  const script = (name: string) => path.join(ctx.skillDir, "scripts", name);
  for (const w of want) {
    const args = [ctx.dir, w.kind, files.get(w.id) as string];
    if (w.kind === "font") {
      const meta = fonts.find((f) => f.id === w.id);
      args.push("--slot", w.slot as FontSlot, "--family", meta?.family ?? fontFromName(w.id).family, "--weight", meta?.weight ?? "400");
    } else if ((w.kind === "client-logo" || w.kind === "client-logo-dark") && path.extname(w.id).toLowerCase() !== ".svg") {
      args.push("--trim");
    }
    const res = await runPython(run, script("place_asset.py"), args, ctx.dir, 60_000);
    if (res.code !== 0) {
      const why = res.code === 127 ? "Python 3 is needed to place a file and is not on this machine" : firstLine(res.stderr || res.stdout) || "the skill could not place the file";
      throw new FactoryError("presentation-failed", `Could not use ${w.id}: ${why}`);
    }
  }

  // The asset script wrote its own changes to `brand.json`, so the edit starts from what it left.
  const written = (await readJson(brandFile(ctx.dir))) as Record<string, unknown> | null;
  if (written === null || typeof written !== "object") throw new FactoryError("presentation-failed", "The brand file could not be read after the change");
  if (Object.keys(roles).length > 0) written.roles = { ...(typeof written.roles === "object" && written.roles !== null ? written.roles : {}), ...roles };
  if (tagline !== undefined) written.tagline = tagline;
  await atomicWrite(brandFile(ctx.dir), `${JSON.stringify(written, null, 2)}\n`);

  // Every value the person chose says where it came from, so the brand book page does not mark a gap.
  const keys = [
    ...Object.keys(roles),
    ...(s.fontHeading !== undefined ? ["heading_font"] : []),
    ...(s.fontBody !== undefined ? ["body_font"] : []),
    ...(s.logoClient !== undefined ? ["client_logo"] : []),
    ...(s.logoClientOnDark !== undefined ? ["client_logo_dark"] : []),
    ...(s.hero !== undefined ? ["hero"] : []),
    ...(tagline !== undefined ? ["tagline"] : []),
  ];
  if (keys.length > 0) {
    const raw = await readJson(bookFile(ctx.dir));
    const book: Record<string, unknown> = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const values = typeof book.values === "object" && book.values !== null ? { ...(book.values as Record<string, unknown>) } : {};
    for (const k of keys) values[k] = { source: SOURCE[ctx.language], note: "" };
    await atomicWrite(bookFile(ctx.dir), `${JSON.stringify({ ...book, values }, null, 2)}\n`);
  }

  const warnings: string[] = [];
  const page = await runPython(run, script("brandbook.py"), [ctx.dir], ctx.dir, 120_000);
  if (page.code === 1) warnings.push(firstLine(page.stderr || page.stdout) || "The brand book page was made, but a value has no source written down");
  else if (page.code !== 0) {
    const why = page.code === 127 ? "Python 3 is needed to make the page and is not on this machine" : firstLine(page.stderr || page.stdout) || "the skill could not make the page";
    throw new FactoryError("presentation-failed", `Your choices are saved, but the brand book page was not made again: ${why}`);
  }
  const brand = await readBrand(ctx.dir);
  if (brand === null) throw new FactoryError("presentation-failed", "The brand file could not be read after the change");
  if (brand.contrast !== null && brand.contrast < MIN_CONTRAST) warnings.push(`The text colour on the page background has a contrast of ${brand.contrast}:1, under ${MIN_CONTRAST}:1`);
  return { brand, warnings };
}
