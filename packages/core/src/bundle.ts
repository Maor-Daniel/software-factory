import { readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { EXPORT_EXCLUDED_DIRS } from "./home";

export const BUNDLE_FORMAT = "software-factory-export";
export const BUNDLE_FORMAT_VERSION = 1;

export const BundleManifestSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  format_version: z.literal(BUNDLE_FORMAT_VERSION),
  /** FACTORY_HOME schema the bundle was written from. */
  schema_version: z.number().int().positive(),
  factory_id: z.string().min(1),
  created_at: z.string().min(1),
  tools: z.record(z.string(), z.string()).default({}),
  files: z.array(
    z.object({
      path: z.string().min(1),
      size: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
});
export type BundleManifest = z.infer<typeof BundleManifestSchema>;

export function isExcludedTopLevel(name: string): boolean {
  return (EXPORT_EXCLUDED_DIRS as readonly string[]).includes(name);
}

const ATOMIC_TMP = /\.\d+\.[0-9a-f]{8}\.tmp$/;

/**
 * Relative, forward-slash file paths under `root`, sorted. Symlinks and special files are skipped on
 * purpose: the walker never follows a link out of the tree it is exporting or verifying.
 */
export async function walkFiles(root: string, opts: { skipExcluded: boolean }, rel = ""): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries) {
    if (rel === "" && opts.skipExcluded && isExcludedTopLevel(entry.name)) continue;
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await walkFiles(root, opts, childRel)));
    else if (entry.isFile() && !(opts.skipExcluded && ATOMIC_TMP.test(entry.name))) out.push(childRel);
  }
  return out.sort();
}
