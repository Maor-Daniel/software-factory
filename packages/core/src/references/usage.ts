import type { FactoryHome } from "../home";
import { listItems } from "../pipeline/items";

export interface ReferenceUse {
  item: string;
  project: string;
  title: string;
}

/** Which work items name each reference, so deleting one can say what it would leave behind. */
export async function referenceUsage(home: FactoryHome): Promise<Record<string, ReferenceUse[]>> {
  const usage: Record<string, ReferenceUse[]> = {};
  for (const item of await listItems(home)) {
    for (const id of item.references) (usage[id] ??= []).push({ item: item.id, project: item.project, title: item.title });
  }
  return usage;
}
