import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { FactoryError } from "./errors";
import { atomicWrite } from "./fsx";
import type { FactoryHome } from "./home";
import { PROJECT_NAME, type Project, ProjectSchema } from "./schemas";

export async function listProjects(home: FactoryHome): Promise<Project[]> {
  const entries = await readdir(home.resolve("projects"), { withFileTypes: true });
  const projects: Project[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const raw = await readFile(home.resolve("projects", entry.name, "project.yaml"), "utf8");
      projects.push(ProjectSchema.parse(parse(raw)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveProject(home: FactoryHome, input: unknown): Promise<Project> {
  const project = ProjectSchema.parse(input);
  await atomicWrite(home.resolve("projects", project.name, "project.yaml"), stringify(project));
  return project;
}

// ---- machine-local checkout paths (.local/paths.json, never exported) --------

const LOCAL_PATHS = ".local/paths.json";

export async function getLocalPaths(home: FactoryHome): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(home.resolve(LOCAL_PATHS), "utf8")) as Record<string, string>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

export async function setLocalPath(home: FactoryHome, name: string, checkout: string): Promise<void> {
  if (!PROJECT_NAME.test(name)) throw new FactoryError("invalid-name", `Invalid project name: ${name}`);
  if (!path.isAbsolute(checkout)) throw new FactoryError("path-escape", "Checkout path must be absolute");
  const paths = await getLocalPaths(home);
  paths[name] = checkout;
  await atomicWrite(home.resolve(LOCAL_PATHS), `${JSON.stringify(paths, null, 2)}\n`);
}

/** Projects whose repo has no known checkout on this machine, e.g. right after an import. */
export async function listUnmappedProjects(home: FactoryHome): Promise<string[]> {
  const [projects, paths] = await Promise.all([listProjects(home), getLocalPaths(home)]);
  return projects.filter((p) => !paths[p.name]).map((p) => p.name);
}
