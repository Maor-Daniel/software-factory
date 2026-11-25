import type { Reference } from "@factory/core";
import { describe, expect, it } from "vitest";
import { allTags, filterRefs, hostOf, newestFirst, parseTags, pictureOf, safeHttpUrl } from "../src/references-ui";

const ref = (over: Partial<Reference>): Reference => ({ id: "r-00000001", kind: "site", title: "Pricing", url: "https://www.stripe.com/pricing", tags: ["landing"], note: "", captured_at: "2026-11-25T10:00:00Z", ...over }) as Reference;

describe("reference helpers", () => {
  it("reads tags the way the server will, and drops empty and repeated ones", () => {
    expect(parseTags("Landing Page, pricing, , PRICING,  dark mode ")).toEqual(["landing-page", "pricing", "dark-mode"]);
    expect(parseTags("")).toEqual([]);
  });

  it("counts tags, most used first", () => {
    const refs = [ref({ tags: ["a", "b"] }), ref({ id: "r-00000002", tags: ["b", "c"] }), ref({ id: "r-00000003", tags: ["b"] })];
    expect(allTags(refs)).toEqual([{ tag: "b", count: 3 }, { tag: "a", count: 1 }, { tag: "c", count: 1 }]);
  });

  it("filters by kind, tag and a search over the title, note, address, file name and tags", () => {
    const refs = [
      ref({ id: "r-00000001", title: "Pricing", tags: ["landing"], note: "Clear tiers" }),
      ref({ id: "r-00000002", kind: "image", title: "Hero", url: undefined, file: "r-00000002/hero.png", original_name: "Mockup v2.png", tags: ["design"] }),
      ref({ id: "r-00000003", kind: "deck", title: "Talk", url: "https://speakerdeck.com/x", tags: ["landing", "design"] }),
    ];
    const f = (o: Partial<{ query: string; tag: string; kind: string }>) => filterRefs(refs, { query: "", tag: "", kind: "", ...o }).map((r) => r.id);
    expect(f({})).toHaveLength(3);
    expect(f({ kind: "image" })).toEqual(["r-00000002"]);
    expect(f({ tag: "landing" })).toEqual(["r-00000001", "r-00000003"]);
    expect(f({ tag: "landing", kind: "deck" })).toEqual(["r-00000003"]);
    expect(f({ query: "TIERS" })).toEqual(["r-00000001"]);
    expect(f({ query: "mockup v2" })).toEqual(["r-00000002"]);
    expect(f({ query: "speakerdeck" })).toEqual(["r-00000003"]);
    expect(f({ query: "design" })).toEqual(["r-00000002", "r-00000003"]);
    expect(f({ query: "nothing like this" })).toEqual([]);
  });

  it("puts the newest first", () => {
    const list = newestFirst([ref({ id: "r-00000001", captured_at: "2026-11-24T10:00:00Z" }), ref({ id: "r-00000002", captured_at: "2026-11-26T10:00:00Z" }), ref({ id: "r-00000003", captured_at: "2026-11-25T10:00:00Z" })]);
    expect(list.map((r) => r.id)).toEqual(["r-00000002", "r-00000003", "r-00000001"]);
  });

  it("only links an http or https address, and shows a host", () => {
    expect(safeHttpUrl("https://example.com/a")).toBe("https://example.com/a");
    for (const bad of [undefined, "", "javascript:alert(1)", "data:text/html,<script>", "file:///etc/passwd", "not a url"]) expect(safeHttpUrl(bad as string | undefined), String(bad)).toBeNull();
    expect(hostOf("https://www.stripe.com/pricing")).toBe("stripe.com");
    expect(hostOf(undefined)).toBe("");
    expect(hostOf("nonsense")).toBe("");
  });

  it("shows a screenshot when there is one, a small image itself, and nothing for the rest", () => {
    expect(pictureOf(ref({ id: "r-0a1b2c3d", thumb: "r-0a1b2c3d/thumb.png" }), 3)).toBe("/api/references/r-0a1b2c3d/thumb?v=3");
    expect(pictureOf(ref({ id: "r-0a1b2c3d", kind: "image", file: "r-0a1b2c3d/a.png", bytes: 1000 }))).toBe("/api/references/r-0a1b2c3d/file?v=0");
    expect(pictureOf(ref({ id: "r-0a1b2c3d", kind: "image", file: "r-0a1b2c3d/a.png", bytes: 20 * 1024 * 1024 }))).toBeNull(); // too big for a grid
    expect(pictureOf(ref({ kind: "site" }))).toBeNull();
    expect(pictureOf(ref({ kind: "pdf", file: "r-00000001/a.pdf" }))).toBeNull();
  });
});
