import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Real tool output captured in the M0 spike (see fixtures/README.md). */
export function fixturePath(name: string): string {
  return fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url));
}

export function readFixture(name: string): string {
  return readFileSync(fixturePath(name), "utf8");
}
