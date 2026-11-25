import type { ActivityEvent } from "@factory/core";
import { describe, expect, it } from "vitest";
import { CI_STATE, filterEvents, groupByDay, repoUrl, safeGithubUrl, timeAgo } from "../src/activity-ui";

const NOW = Date.parse("2026-11-25T12:00:00");

const ev = (id: string, ts: string, source: "ci" | "factory" = "ci"): ActivityEvent => ({
  id,
  ts,
  source,
  project: "acme-web",
  kind: "x",
  title: id,
  detail: null,
  tone: "neutral",
  url: null,
  item: null,
  item_title: null,
});

describe("activity helpers", () => {
  it("only links a run or a pull request on github.com", () => {
    expect(safeGithubUrl("https://github.com/acme/web/actions/runs/45595345184")).toBe("https://github.com/acme/web/actions/runs/45595345184");
    expect(safeGithubUrl("https://github.com/acme/web/pull/7")).toBe("https://github.com/acme/web/pull/7");
    for (const bad of [null, undefined, "", "javascript:alert(1)", "http://github.com/acme/web/pull/7", "https://github.com.evil.example/acme/web/pull/7", "https://evil.example/https://github.com/acme/web/pull/7", "https://github.com/acme/web", "https://github.com/acme/web/pull/7?x=1", "https://github.com/acme/web/pull/abc", "//github.com/acme/web/pull/7"]) {
      expect(safeGithubUrl(bad), String(bad)).toBeNull();
    }
    expect(repoUrl("acme/web")).toBe("https://github.com/acme/web");
    expect(repoUrl("acme/web/../x")).toBeNull();
    expect(repoUrl(null)).toBeNull();
  });

  it("says how long ago, in the unit that fits", () => {
    const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();
    expect(timeAgo(null, NOW)).toBeNull();
    expect(timeAgo("soon", NOW)).toBeNull();
    expect(timeAgo(at(3), NOW)).toBe("just now");
    expect(timeAgo(at(40), NOW)).toBe("40s ago");
    expect(timeAgo(at(300), NOW)).toBe("5 min ago");
    expect(timeAgo(at(7200), NOW)).toBe("2 h ago");
    expect(timeAgo(at(3 * 86400), NOW)).toBe("3 d ago");
    expect(timeAgo(at(-500), NOW)).toBe("just now"); // a clock a little ahead is not the future
  });

  it("groups events by local day, newest first, with plain names for today and yesterday", () => {
    const groups = groupByDay([ev("a", "2026-11-25T11:00:00"), ev("b", "2026-11-25T09:00:00"), ev("c", "2026-11-24T23:30:00"), ev("d", "2026-11-20T10:00:00")], NOW);
    expect(groups.map((g) => [g.day === "Today" || g.day === "Yesterday" ? g.day : "date", g.events.map((e) => e.id)])).toEqual([
      ["Today", ["a", "b"]],
      ["Yesterday", ["c"]],
      ["date", ["d"]],
    ]);
  });

  it("filters by source", () => {
    const list = [ev("a", "2026-11-25T11:00:00", "ci"), ev("b", "2026-11-25T10:00:00", "factory")];
    expect(filterEvents(list, "all")).toHaveLength(2);
    expect(filterEvents(list, "ci").map((e) => e.id)).toEqual(["a"]);
    expect(filterEvents(list, "factory").map((e) => e.id)).toEqual(["b"]);
  });

  it("has wording and a way forward for every state the server can report", () => {
    for (const name of ["ok", "stale", "never", "rate-limited", "signed-out", "gh-missing", "not-found", "error", "no-github"] as const) {
      expect(CI_STATE[name].text, name).not.toBe("");
    }
    expect(CI_STATE["signed-out"].hint).toContain("gh auth login");
    expect(CI_STATE.ok.hint).toBeNull();
  });
});
