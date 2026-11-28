import { describe, expect, it } from "vitest";
import { type ItemForIntent, MAX_INTENT_TEXT, MAX_PLAN_EXCERPT, namesPull, resolveIntent } from "../src";

const REPO = { owner: "acme", name: "web" };
const pull = (over: Partial<{ number: number; title: string; body: string }> = {}) => ({ number: 7, title: "Add login", body: "", ...over });
const item = (id: string, prs: string[], over: Partial<ItemForIntent> = {}): ItemForIntent => ({ id, title: `Item ${id}`, idea: "Let people sign in.", prs, ...over });

describe("namesPull", () => {
  it("only matches the pull request of this repository", () => {
    expect(namesPull(REPO, "https://github.com/acme/web/pull/7", 7)).toBe(true);
    expect(namesPull(REPO, "https://github.com/Acme/Web/pull/7", 7)).toBe(true);
    for (const url of ["https://github.com/other/web/pull/7", "https://github.com/acme/other/pull/7", "https://github.com/acme/web/pull/8", "https://github.com/acme/web/pull/7/files", "http://github.com/acme/web/pull/7", "https://evil.example/https://github.com/acme/web/pull/7", ""]) {
      expect(namesPull(REPO, url, 7), url).toBe(false);
    }
  });
});

describe("resolveIntent", () => {
  it("prefers the factory item that opened the pull request over the description", () => {
    const got = resolveIntent(REPO, pull({ body: "Some text" }), [item("a", ["https://github.com/acme/web/pull/7"])], () => "# Plan\nDo it.");
    expect(got).toEqual({ source: "factory-item", title: "Item a", text: "Let people sign in.", item_id: "a", plan_excerpt: "# Plan\nDo it." });
  });

  it("leaves the plan out when none is asked for", () => {
    expect(resolveIntent(REPO, pull(), [item("a", ["https://github.com/acme/web/pull/7"])]).plan_excerpt).toBeNull();
  });

  it("takes the newest item when two name the same pull request", () => {
    const url = "https://github.com/acme/web/pull/7";
    expect(resolveIntent(REPO, pull(), [item("new", [url]), item("old", [url])]).item_id).toBe("new");
  });

  it("refuses an item whose pull request is in another repository", () => {
    const got = resolveIntent(REPO, pull({ body: "From the author" }), [item("a", ["https://github.com/other/web/pull/7"])]);
    expect(got).toMatchObject({ source: "pr", text: "From the author", item_id: null });
  });

  it("uses the pull request's own title and description when no item matches", () => {
    expect(resolveIntent(REPO, pull({ body: "  Why: because.  " }), [])).toEqual({ source: "pr", title: "Add login", text: "Why: because.", item_id: null, plan_excerpt: null });
  });

  it("says there is no stated intent rather than making one up", () => {
    expect(resolveIntent(REPO, pull({ body: "   " }), [])).toEqual({ source: "none", title: null, text: null, item_id: null, plan_excerpt: null });
  });

  it("cuts long text", () => {
    const got = resolveIntent(REPO, pull(), [item("a", ["https://github.com/acme/web/pull/7"], { idea: "x".repeat(20_000) })], () => "y".repeat(20_000));
    expect(got.text?.length).toBe(MAX_INTENT_TEXT);
    expect(got.plan_excerpt?.length).toBe(MAX_PLAN_EXCERPT);
  });
});
