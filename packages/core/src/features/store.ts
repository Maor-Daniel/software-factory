import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { PROJECT_NAME } from "../schemas";
import { scanText } from "../secrets";
import { type Detection, DetectionSchema, CRITIQUE_RUN_ID, type CritiqueRun, CritiqueRunSchema } from "./schema";

export const featuresDir = (home: FactoryHome, project: string): string => {
  if (!PROJECT_NAME.test(project)) throw new FactoryError("invalid-name", `Invalid project name: ${project}`);
  return home.resolve("projects", project, "features");
};

export const runDir = (home: FactoryHome, project: string, id: string): string => {
  if (!CRITIQUE_RUN_ID.test(id)) throw new FactoryError("features-not-found", `No critique run ${id}`);
  return path.join(featuresDir(home, project), "runs", id);
};

/** A secret is refused with the rule and line only, never the text. */
export function assertNoFeatureSecret(text: string, what: string): void {
  const found = scanText(text);
  if (found.length > 0) {
    throw new FactoryError("features-invalid", `${what} looks like it holds a secret (${found.map((f) => `${f.rule} on line ${f.line}`).join(", ")}), so it was not kept`);
  }
}

async function readYaml<T>(file: string, parseIt: (v: unknown) => T): Promise<T | null> {
  try {
    return parseIt(parse(await readFile(file, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function writeDetection(home: FactoryHome, d: Detection): Promise<void> {
  assertNoFeatureSecret(JSON.stringify(d.features), "The feature list");
  await atomicWrite(path.join(featuresDir(home, d.project), "detection.yaml"), stringify(d));
}

export const readDetection = (home: FactoryHome, project: string): Promise<Detection | null> =>
  readYaml(path.join(featuresDir(home, project), "detection.yaml"), (v) => DetectionSchema.parse(v));

export async function writeRun(home: FactoryHome, r: CritiqueRun): Promise<void> {
  assertNoFeatureSecret(JSON.stringify(r.critiques), "The critique");
  assertNoFeatureSecret(JSON.stringify(r.intent ?? null), "The intent");
  const dir = runDir(home, r.project, r.id);
  await mkdir(dir, { recursive: true });
  await atomicWrite(path.join(dir, "run.yaml"), stringify(r));
}

export const readRun = (home: FactoryHome, project: string, id: string): Promise<CritiqueRun | null> =>
  readYaml(path.join(runDir(home, project, id), "run.yaml"), (v) => CritiqueRunSchema.parse(v));

export async function listRuns(home: FactoryHome, project: string): Promise<CritiqueRun[]> {
  const ids = (await readdir(path.join(featuresDir(home, project), "runs")).catch(() => [] as string[])).filter((i) => CRITIQUE_RUN_ID.test(i));
  const runs: CritiqueRun[] = [];
  for (const id of ids) {
    const r = await readRun(home, project, id).catch(() => null);
    if (r) runs.push(r);
  }
  return runs.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function findRun(home: FactoryHome, project: string, id: string): Promise<CritiqueRun> {
  const r = await readRun(home, project, id);
  if (!r) throw new FactoryError("features-not-found", `No critique run ${id}`);
  return r;
}

export const boardFile = (home: FactoryHome, project: string, id: string): string => path.join(runDir(home, project, id), "board.html");
