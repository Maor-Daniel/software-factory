import type { ChangePull } from "@factory/core";
import { describe, expect, it } from "vitest";
import { INTENT_BADGE, MAX_PATCH_LINES, PULL_FILTERS, fileStatus, firstLine, groupPullsByDay, happenedAt, patchLines, plural } from "../src/changes-ui";

const NOW = Date.parse("2026-11-25T12:00:00");

const pull = (number: number, over: Partial<ChangePull> = {}): ChangePull => ({
  number,
  title: `PR ${number}`,
  body: "",
  state: "merged",
  draft: false,
  author: "a",
  branch: "b",
  base: "main",
  created_at: "2026-11-20T09:00:00",
  updated_at: "2026-11-20T09:00:00",
  merged_at: null,
  closed_at: null,
  additions: 1,
  deletions: 0,
  changed_files: 1,
  url: `https://github.com/acme/web/pull/${number}`,
  project: "acme-web",
  intent: { source: "none", title: null, text: null, item_id: null, plan_excerpt: null },
  ...over,
});

describe("changes helpers", () => {
  it("places a change when it was merged or closed, else when it was opened", () => {
    expect(happenedAt({ merged_at: "m", closed_at: "c", created_at: "o" })).toBe("m");
    expect(happenedAt({ merged_at: null, closed_at: "c", created_at: "o" })).toBe("c");
    expect(happenedAt({ merged_at: null, closed_at: null, created_at: "o" })).toBe("o");
  });

  it("groups by the local day a change happened", () => {
    const groups = groupPullsByDay(
      [pull(3, { merged_at: "2026-11-25T08:00:00" }), pull(2, { merged_at: "2026-11-24T20:00:00" }), pull(1, { merged_at: "2026-11-24T09:00:00" })],
      NOW,
    );
    expect(groups.map((g) => [g.day, g.pulls.map((p) => p.number)])).toEqual([
      ["Today", [3]],
      ["Yesterday", [2, 1]],
    ]);
  });

  it("colours the lines of a patch, and never reads one as markup", () => {
    const { lines, hidden } = patchLines("@@ -1,2 +1,2 @@\n context\n-old\n+<img src=x onerror=alert(1)>\n\\ No newline at end of file");
    expect(lines.map((l) => l.kind)).toEqual(["hunk", "ctx", "del", "add", "note"]);
    expect(lines[3]?.text).toBe("+<img src=x onerror=alert(1)>");
    expect(hidden).toBe(0);
  });

  it("cuts a patch that is too long for the screen and counts what is left out", () => {
    const patch = Array.from({ length: MAX_PATCH_LINES + 25 }, (_, i) => `+line ${i}`).join("\n");
    const out = patchLines(patch);
    expect(out.lines).toHaveLength(MAX_PATCH_LINES);
    expect(out.hidden).toBe(25);
  });

  it("names the source of an intent, and never calls a description the captain's", () => {
    expect(INTENT_BADGE["factory-item"].text).toBe("Factory item");
    expect(INTENT_BADGE.pr.text).toBe("PR description");
    expect(INTENT_BADGE.none.text).toBe("No stated intent");
    expect(INTENT_BADGE.pr.hint).toMatch(/did not check/);
  });

  it("offers merged and open first, and every state", () => {
    expect(PULL_FILTERS[0]).toEqual({ id: "active", label: "Merged + open" });
    expect(PULL_FILTERS.map((f) => f.id)).toEqual(["active", "merged", "open", "closed", "all"]);
  });

  it("words small things", () => {
    expect(fileStatus("renamed")).toBe("Renamed");
    expect(fileStatus("weird")).toBe("weird");
    expect(plural(1, "file")).toBe("1 file");
    expect(plural(3, "file")).toBe("3 files");
    expect(firstLine("\n\n  Why we do it  \nmore")).toBe("Why we do it");
    expect(firstLine(null)).toBe("");
    expect(firstLine("x".repeat(300), 10)).toBe("xxxxxxxxx…");
  });
});
