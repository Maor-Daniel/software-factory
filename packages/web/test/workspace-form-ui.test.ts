import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Regression: chats lived inside the entry form, so every chat Send also submitted (saved) the entry.
// ponytail: source-level check, no jsdom in this repo; swap for a component test if jsdom is ever added.
describe("Workspace entry page", () => {
  it("keeps chats, folder and interview outside the entry form", () => {
    const src = readFileSync(new URL("../src/Workspace.tsx", import.meta.url), "utf8");
    const start = src.indexOf('<form id="entry-form"');
    const end = src.indexOf("</form>", start);
    expect(start).toBeGreaterThan(-1);
    const form = src.slice(start, end);
    for (const tag of ["<Chats", "<WorkingFolder", "<Interview", "<Workers"]) expect(form).not.toContain(tag);
    expect(src.match(/<form\b/g)).toHaveLength(1);
  });
});
