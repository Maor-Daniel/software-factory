import { appendJsonl, readJsonl } from "./fsx";
import type { FactoryHome } from "./home";
import { type Reference, ReferenceSchema } from "./schemas";

const INDEX = "references/index.jsonl";

export async function listReferences(home: FactoryHome): Promise<Reference[]> {
  return (await readJsonl(home.resolve(INDEX), ReferenceSchema)).items;
}

export async function addReference(home: FactoryHome, input: unknown): Promise<Reference> {
  const ref = ReferenceSchema.parse(input);
  await appendJsonl(home.resolve(INDEX), ref);
  return ref;
}
