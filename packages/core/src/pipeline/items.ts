import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { FactoryError } from "../errors";
import { appendJsonl, atomicWrite, readJsonl } from "../fsx";
import type { FactoryHome } from "../home";
import { listProjects } from "../projects";
import { serial } from "../queue";
import { listReferences } from "../references";
import { DEFAULT_STAGES, PROJECT_NAME, STAGE_IDS, type StagesConfig, StagesConfigSchema } from "../schemas";
import { applyEvent, checkEvent, foldEvents, isNoop } from "./engine";
import {
  ITEM_ID,
  type ItemState,
  type StageEvent,
  StageEventSchema,
  type StageEventInput,
  type WorkItem,
  WorkItemSchema,
} from "./types";

// ---- per-item serialisation ---------------------------------------------------------------------------------------

export { serial };

export const itemQueueKey = (home: FactoryHome, itemId: string): string => `${home.root}\0item\0${itemId}`;

// ---- config -------------------------------------------------------------------------------------------------------

/** config/stages.yaml. The pipeline logic relies on all six stages in order, so anything else is refused. */
export async function readStagesConfig(home: FactoryHome): Promise<StagesConfig> {
  let config: StagesConfig;
  try {
    config = StagesConfigSchema.parse(parse(await readFile(home.resolve("config", "stages.yaml"), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_STAGES;
    throw err;
  }
  const ids = config.stages.map((s) => s.id).join(",");
  if (ids !== STAGE_IDS.join(",")) {
    throw new FactoryError("pipeline-invalid", `config/stages.yaml must list the stages ${STAGE_IDS.join(", ")} in that order`);
  }
  return config;
}

// ---- items --------------------------------------------------------------------------------------------------------

function itemsRoot(home: FactoryHome, project: string): string {
  if (!PROJECT_NAME.test(project)) throw new FactoryError("invalid-name", `Invalid project name: ${project}`);
  return home.resolve("projects", project, "items");
}

export function itemDir(home: FactoryHome, item: Pick<WorkItem, "project" | "id">): string {
  if (!ITEM_ID.test(item.id)) throw new FactoryError("invalid-name", `Invalid item id: ${item.id}`);
  return path.join(itemsRoot(home, item.project), item.id);
}

export interface NewItem {
  project: string;
  title: string;
  idea: string;
  references?: string[];
  skills?: string[];
  program?: WorkItem["program"];
}

/** Create a work item. The Brief stage is the user writing the item, so it is done from the start. */
export async function createItem(home: FactoryHome, input: NewItem): Promise<WorkItem> {
  const projects = await listProjects(home);
  if (!projects.some((p) => p.name === input.project)) {
    throw new FactoryError("project-invalid", `Unknown project: ${input.project}`);
  }

  const refs = input.references ?? [];
  if (refs.length > 0) {
    const known = new Set((await listReferences(home)).map((r) => r.id));
    const missing = refs.filter((r) => !known.has(r));
    if (missing.length > 0) throw new FactoryError("pipeline-invalid", `Unknown reference: ${missing.join(", ")}`);
  }

  const item = WorkItemSchema.parse({
    id: `w-${randomBytes(4).toString("hex")}`,
    project: input.project,
    title: input.title,
    idea: input.idea,
    references: refs,
    skills: input.skills ?? [],
    ...(input.program ? { program: input.program } : {}),
    created_at: new Date().toISOString(),
  });
  await atomicWrite(path.join(itemDir(home, item), "item.yaml"), stringify(item));
  const ts = new Date().toISOString();
  await appendJsonl(path.join(itemDir(home, item), "stages.jsonl"), {
    ts,
    type: "stage.status",
    stage: "brief",
    status: "done",
    detail: "Item created",
  });
  return item;
}

export async function listItems(home: FactoryHome, project?: string): Promise<WorkItem[]> {
  const names = project ? [project] : (await listProjects(home)).map((p) => p.name);
  const items: WorkItem[] = [];
  for (const name of names) {
    let ids: string[];
    try {
      ids = await readdir(itemsRoot(home, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const id of ids.filter((i) => ITEM_ID.test(i))) {
      try {
        items.push(WorkItemSchema.parse(parse(await readFile(path.join(itemsRoot(home, name), id, "item.yaml"), "utf8"))));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  }
  return items.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function findItem(home: FactoryHome, id: string): Promise<WorkItem> {
  if (!ITEM_ID.test(id)) throw new FactoryError("item-not-found", `No item ${id}`);
  const found = (await listItems(home)).find((i) => i.id === id);
  if (!found) throw new FactoryError("item-not-found", `No item ${id}`);
  return found;
}

export async function readStageEvents(home: FactoryHome, item: WorkItem): Promise<StageEvent[]> {
  return (await readJsonl(path.join(itemDir(home, item), "stages.jsonl"), StageEventSchema)).items;
}

export async function getItemState(home: FactoryHome, item: WorkItem): Promise<ItemState> {
  return foldEvents(await readStagesConfig(home), await readStageEvents(home, item));
}

export interface AppendResult {
  state: ItemState;
  /** The events that were actually written. Repeated events are skipped. */
  written: StageEvent[];
}

/** A deleted item can still be in a service's cache. Refuse it, so a late command or event does not act on, or bring back, its folder. */
export async function assertItemExists(home: FactoryHome, item: WorkItem): Promise<void> {
  try {
    await stat(path.join(itemDir(home, item), "item.yaml"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FactoryError("item-not-found", `No item ${item.id}`);
    throw err;
  }
}

/**
 * Append events to an item's stage log, checking each against the stage rules first.
 * With `strict`, an event the rules refuse throws and nothing after it is written. Without it, refused events are skipped,
 * which is what derived events want: a record that no longer applies is not an error.
 * Callers that read the state first and then append should wrap the whole thing in `serial(itemQueueKey(...))`.
 */
export async function appendStageEvents(
  home: FactoryHome,
  item: WorkItem,
  inputs: StageEventInput[],
  opts: { strict?: boolean } = {},
): Promise<AppendResult> {
  await assertItemExists(home, item);
  const config = await readStagesConfig(home);
  let state = foldEvents(config, await readStageEvents(home, item));
  const written: StageEvent[] = [];
  const file = path.join(itemDir(home, item), "stages.jsonl");

  for (const input of inputs) {
    if (isNoop(state, input)) continue;
    const problem = checkEvent(config, state, input);
    if (problem) {
      if (opts.strict) throw new FactoryError("pipeline-invalid", problem);
      continue;
    }
    const event = StageEventSchema.parse({ ts: new Date().toISOString(), ...input });
    await appendJsonl(file, event);
    state = applyEvent(config, state, event);
    written.push(event);
  }
  return { state, written };
}

export function appendStageEventsSerial(home: FactoryHome, item: WorkItem, inputs: StageEventInput[], opts?: { strict?: boolean }) {
  return serial(itemQueueKey(home, item.id), () => appendStageEvents(home, item, inputs, opts));
}

// ---- files kept next to the item ----------------------------------------------------------------------------------

export type ItemFile = "brief.md" | "plan.md" | "gate.json" | `requests/${number}.md`;

export async function writeItemFile(home: FactoryHome, item: WorkItem, name: ItemFile, text: string): Promise<void> {
  await atomicWrite(path.join(itemDir(home, item), name), text);
}

export async function readItemFile(home: FactoryHome, item: WorkItem, name: ItemFile): Promise<string | null> {
  try {
    return await readFile(path.join(itemDir(home, item), name), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Delete an item by moving its folder to `.local/deleted-items/<id>-<stamp>`, so a plan that took a scout a long time to write
 * can be fetched back by hand. Nothing in the factory reads that folder. Returns where it went.
 */
export async function deleteItem(home: FactoryHome, item: WorkItem): Promise<string> {
  const dir = itemDir(home, item);
  const target = home.resolve(".local", "deleted-items", `${item.id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await rename(dir, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FactoryError("item-not-found", `No item ${item.id}`);
    throw err;
  }
  return target;
}

