import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import { BundleManifestSchema, isExcludedTopLevel, walkFiles } from "./bundle";
import { FactoryError } from "./errors";
import { sha256File } from "./fsx";
import { FactoryHome } from "./home";
import { listUnmappedProjects } from "./projects";
import { FactoryManifestSchema, SCHEMA_VERSION, isSafeRelativePath } from "./schemas";

export interface ImportResult {
  home: FactoryHome;
  files: number;
  /** Projects that still need a local checkout path on this machine. */
  unmapped: string[];
}

/**
 * Verify a bundle completely, then lay it down in `target`. The target must be missing or empty; an
 * import never merges into or overwrites an existing home. Nothing is written to `target` unless the
 * whole bundle verified.
 */
export async function importBundle(bundle: string, opts: { target: string }): Promise<ImportResult> {
  const target = path.resolve(opts.target);
  await assertEmptyTarget(target);

  const staging = await mkdtemp(path.join(tmpdir(), "sf-import-"));
  try {
    let rejected: string | undefined;
    try {
      await tar.x({
        file: path.resolve(bundle),
        cwd: staging,
        strict: true,
        // Only plain files and directories: links and devices in a bundle are never legitimate.
        filter: (entryPath, entry) => {
          const type = "type" in entry ? entry.type : entry.isDirectory() ? "Directory" : "File";
          if (type === "File" || type === "Directory") return true;
          rejected ??= entryPath;
          return false;
        },
      });
    } catch (err) {
      throw new FactoryError("bad-bundle", `Could not read bundle: ${(err as Error).message}`);
    }
    if (rejected) throw new FactoryError("bad-bundle", `Bundle contains a non-file entry: ${rejected}`);

    let manifestRaw: string;
    try {
      manifestRaw = await readFile(path.join(staging, "manifest.json"), "utf8");
    } catch {
      throw new FactoryError("bad-bundle", "Bundle has no manifest.json");
    }
    const parsed = BundleManifestSchema.safeParse(safeJson(manifestRaw));
    if (!parsed.success) throw new FactoryError("bad-bundle", "Bundle manifest is not a valid export manifest");
    const manifest = parsed.data;

    if (manifest.schema_version > SCHEMA_VERSION) {
      throw new FactoryError(
        "schema-too-new",
        `Bundle uses schema ${manifest.schema_version}; this factory understands up to ${SCHEMA_VERSION}. Upgrade the factory.`,
      );
    }

    const payload = path.join(staging, "home");
    const listed = new Set<string>();
    for (const file of manifest.files) {
      const first = file.path.split("/")[0] as string;
      if (!isSafeRelativePath(file.path) || isExcludedTopLevel(first)) {
        throw new FactoryError("bad-bundle", `Manifest lists a path that is not allowed: ${file.path}`);
      }
      listed.add(file.path);
      const abs = path.join(payload, ...file.path.split("/"));
      let size: number;
      try {
        size = (await stat(abs)).size;
      } catch {
        throw new FactoryError("checksum-mismatch", `Missing from bundle: ${file.path}`);
      }
      if (size !== file.size || (await sha256File(abs)) !== file.sha256) {
        throw new FactoryError("checksum-mismatch", `Checksum mismatch: ${file.path}`);
      }
    }
    for (const rel of await walkFiles(payload, { skipExcluded: false })) {
      if (!listed.has(rel)) throw new FactoryError("unexpected-file", `File not listed in manifest: ${rel}`);
    }

    let homeManifestRaw: string;
    try {
      homeManifestRaw = await readFile(path.join(payload, "factory.json"), "utf8");
    } catch {
      throw new FactoryError("bad-bundle", "Bundle has no factory.json");
    }
    const homeManifest = FactoryManifestSchema.safeParse(safeJson(homeManifestRaw));
    if (!homeManifest.success) throw new FactoryError("bad-bundle", "Bundle factory.json is not valid");
    if (homeManifest.data.schema_version > SCHEMA_VERSION) {
      throw new FactoryError(
        "schema-too-new",
        `Bundle home uses schema ${homeManifest.data.schema_version}; this factory understands up to ${SCHEMA_VERSION}. Upgrade the factory.`,
      );
    }

    await mkdir(target, { recursive: true });
    await cp(payload, target, { recursive: true });
    const home = await FactoryHome.open(target);
    return { home, files: manifest.files.length, unmapped: await listUnmappedProjects(home) };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function assertEmptyTarget(target: string): Promise<void> {
  try {
    const entries = await readdir(target);
    if (entries.length > 0) {
      throw new FactoryError("target-exists", `Import target is not empty: ${target}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
