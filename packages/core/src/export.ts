import { copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import {
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  type BundleManifest,
  walkFiles,
} from "./bundle";
import { FactoryError } from "./errors";
import { sha256File } from "./fsx";
import { EXPORT_EXCLUDED_DIRS, type FactoryHome } from "./home";
import { type SecretFinding, scanFile } from "./secrets";

export interface ExportOptions {
  /** Where to write the .tar.gz. Must be outside the home. */
  out: string;
  /** Export even when the secret scan finds something. Off unless the user explicitly asks. */
  allowSecrets?: boolean;
}

export interface ExportResult {
  out: string;
  files: number;
  bytes: number;
  manifest: BundleManifest;
}

export interface PathFinding extends SecretFinding {
  path: string;
}

export class ExportBlockedError extends FactoryError {
  constructor(readonly findings: PathFinding[]) {
    const where = findings.map((f) => `${f.path}:${f.line} (${f.rule})`).join(", ");
    super("export-blocked", `Export blocked: possible secrets found in ${where}. Nothing was written.`);
    this.name = "ExportBlockedError";
  }
}

async function scanAll(home: FactoryHome, rels: string[]): Promise<PathFinding[]> {
  const findings: PathFinding[] = [];
  for (const rel of rels) {
    for (const f of await scanFile(home.resolve(rel))) findings.push({ path: rel, ...f });
  }
  return findings;
}

export interface ExportPreview {
  /** What would be in the bundle, grouped by the top-level folder (or file) each part sits in. */
  parts: { name: string; files: number; bytes: number }[];
  files: number;
  bytes: number;
  /** Top-level folders that exist here and are never exported. */
  left_out: string[];
  /** What the secret scan would stop the export for. Rule and line only, never the text. */
  findings: PathFinding[];
  tools: Record<string, string>;
}

/** What an export would contain and whether the secret scan would let it through, without writing anything. */
export async function previewExport(home: FactoryHome): Promise<ExportPreview> {
  const rels = await walkFiles(home.root, { skipExcluded: true });
  const parts = new Map<string, { files: number; bytes: number }>();
  let bytes = 0;
  for (const rel of rels) {
    const size = (await stat(home.resolve(rel))).size;
    bytes += size;
    const top = rel.split("/")[0] as string;
    const part = parts.get(top) ?? { files: 0, bytes: 0 };
    part.files += 1;
    part.bytes += size;
    parts.set(top, part);
  }
  const left_out: string[] = [];
  for (const name of EXPORT_EXCLUDED_DIRS) if (await stat(home.resolve(name)).then((s) => s.isDirectory(), () => false)) left_out.push(name);
  return {
    parts: [...parts].map(([name, p]) => ({ name, ...p })).sort((a, b) => a.name.localeCompare(b.name)),
    files: rels.length,
    bytes,
    left_out,
    findings: await scanAll(home, rels),
    tools: home.manifest.tools,
  };
}

/** Write a portable bundle: `manifest.json` (with per-file sha256) plus the home's files under `home/`. */
export async function exportHome(home: FactoryHome, opts: ExportOptions): Promise<ExportResult> {
  const out = path.resolve(opts.out);
  if (!path.relative(home.root, out).startsWith("..")) {
    throw new FactoryError("path-escape", "The export bundle must be written outside FACTORY_HOME");
  }

  const rels = await walkFiles(home.root, { skipExcluded: true });

  // Scan before writing anything, so a blocked export leaves no partial bundle behind.
  if (!opts.allowSecrets) {
    const findings = await scanAll(home, rels);
    if (findings.length > 0) throw new ExportBlockedError(findings);
  }

  const staging = await mkdtemp(path.join(tmpdir(), "sf-export-"));
  try {
    const files: BundleManifest["files"] = [];
    let bytes = 0;
    for (const rel of rels) {
      const dest = path.join(staging, "home", ...rel.split("/"));
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(home.resolve(rel), dest);
      const size = (await stat(dest)).size;
      bytes += size;
      files.push({ path: rel, size, sha256: await sha256File(dest) });
    }

    const manifest: BundleManifest = {
      format: BUNDLE_FORMAT,
      format_version: BUNDLE_FORMAT_VERSION,
      schema_version: home.manifest.schema_version,
      factory_id: home.manifest.id,
      created_at: new Date().toISOString(),
      tools: home.manifest.tools,
      files,
    };
    await writeFile(path.join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    await mkdir(path.dirname(out), { recursive: true });
    const tmpOut = `${out}.${process.pid}.tmp`;
    await tar.c({ gzip: true, file: tmpOut, cwd: staging, portable: true }, ["manifest.json", "home"]);
    await rename(tmpOut, out);
    return { out, files: files.length, bytes, manifest };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
