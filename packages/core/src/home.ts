import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { stringify } from "yaml";
import { FactoryError } from "./errors";
import { atomicWrite } from "./fsx";
import {
  DEFAULT_STAGES,
  type FactoryManifest,
  FactoryManifestSchema,
  SCHEMA_VERSION,
  SettingsSchema,
} from "./schemas";

/**
 * Top-level directories that are machine-local or secret and therefore never exported:
 *  - .cache   rebuildable (SQLite index, GitHub cache)
 *  - .secret  the local API token
 *  - .tools   cloned third-party tools (re-created by `doctor` on a new machine)
 *  - .local   machine-specific facts such as where each repo is checked out
 */
export const EXPORT_EXCLUDED_DIRS = [".cache", ".secret", ".tools", ".local"] as const;

const LAYOUT_DIRS = [
  "config",
  "skills/global",
  "skills/projects",
  "projects",
  "references/files",
  "workspace",
  "chat",
  "ledger",
  ".cache",
  ".local",
];

export class FactoryHome {
  private constructor(
    readonly root: string,
    readonly manifest: FactoryManifest,
  ) {}

  /** Create a new home. Refuses to touch a folder that already holds a factory. */
  static async init(root: string, opts: { tools?: Record<string, string> } = {}): Promise<FactoryHome> {
    const abs = path.resolve(root);
    if (await fileExists(path.join(abs, "factory.json"))) {
      throw new FactoryError("home-exists", `A factory already exists at ${abs}`);
    }
    const manifest: FactoryManifest = {
      id: randomUUID(),
      schema_version: SCHEMA_VERSION,
      created_at: new Date().toISOString(),
      tools: opts.tools ?? {},
    };
    const home = new FactoryHome(abs, manifest);
    await home.ensureLayout();
    await atomicWrite(home.resolve("factory.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    await atomicWrite(home.resolve("config", "settings.yaml"), stringify(SettingsSchema.parse({})));
    await atomicWrite(home.resolve("config", "stages.yaml"), stringify(DEFAULT_STAGES));
    return home;
  }

  /** Open an existing home. A home written by a newer factory is refused rather than half-read. */
  static async open(root: string): Promise<FactoryHome> {
    const abs = path.resolve(root);
    let raw: string;
    try {
      raw = await readFile(path.join(abs, "factory.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new FactoryError("home-missing", `No factory at ${abs} (run \`factory init\`)`);
      }
      throw err;
    }
    const manifest = FactoryManifestSchema.parse(JSON.parse(raw));
    if (manifest.schema_version > SCHEMA_VERSION) {
      throw new FactoryError(
        "schema-too-new",
        `Home uses schema ${manifest.schema_version}; this factory understands up to ${SCHEMA_VERSION}. Upgrade the factory.`,
      );
    }
    // Migrations for older schema versions will be added here when SCHEMA_VERSION first changes.
    const home = new FactoryHome(abs, manifest);
    await home.ensureLayout();
    return home;
  }

  /** Record which versions of the outside tools this home was last used with. They travel with an export. */
  async setTools(tools: Record<string, string>): Promise<void> {
    await atomicWrite(this.resolve("factory.json"), `${JSON.stringify({ ...this.manifest, tools }, null, 2)}\n`);
    this.manifest.tools = tools;
  }

  /** Resolve a path inside the home. Anything that would escape it is an error. */
  resolve(...segments: string[]): string {
    const full = path.resolve(this.root, ...segments);
    const rel = path.relative(this.root, full);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new FactoryError("path-escape", `Path escapes the factory home: ${segments.join("/")}`);
    }
    return full;
  }

  /** Create any missing directories, including the machine-local ones that a bundle never carries. */
  async ensureLayout(): Promise<void> {
    for (const dir of LAYOUT_DIRS) await mkdir(this.resolve(dir), { recursive: true });
    await mkdir(this.resolve(".secret"), { recursive: true, mode: 0o700 });
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
