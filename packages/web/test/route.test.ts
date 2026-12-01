import { describe, expect, it } from "vitest";
import { dreamerHref, globalHref, itemFromHash, itemHref, parseRoute, redirectFor, workspaceHref } from "../src/route";

describe("parseRoute", () => {
  it("names a deck inside presentations, and a conversation only inside chat", () => {
    expect(parseRoute("#/w/acme/presentations/abc")).toEqual({ scope: "workspace", project: "acme", page: "presentations", id: "abc" });
    expect(parseRoute("#/w/acme/pipeline/abc")).toEqual({ scope: "unknown" });
  });

  it("treats the plain address as the list of workspaces", () => {
    expect(parseRoute("")).toEqual({ scope: "global", page: "workspaces" });
    expect(parseRoute("#/")).toEqual({ scope: "global", page: "workspaces" });
  });

  it("finds factory-wide pages", () => {
    expect(parseRoute("#/skills")).toEqual({ scope: "global", page: "skills" });
    expect(parseRoute("#/chat")).toEqual({ scope: "global", page: "chat" });
    expect(parseRoute("#/pipeline")).toEqual({ scope: "global", page: "pipeline" });
  });

  it("finds Dreamer, and one dream inside it", () => {
    expect(parseRoute("#/dreamer")).toEqual({ scope: "global", page: "dreamer" });
    expect(parseRoute("#/dreamer/")).toEqual({ scope: "global", page: "dreamer" });
    expect(parseRoute("#/dreamer/abc-1")).toEqual({ scope: "global", page: "dreamer", id: "abc-1" });
    expect(parseRoute("#/dreamer/a%20b")).toEqual({ scope: "global", page: "dreamer", id: "a b" });
    expect(parseRoute("#/dreamer/a/b")).toEqual({ scope: "unknown" });
    expect(parseRoute("#/dreamer/%E0%A4%A")).toEqual({ scope: "unknown" });
    // Pages that name nothing still take no id.
    expect(parseRoute("#/skills/abc")).toEqual({ scope: "unknown" });
    expect(globalHref("dreamer")).toBe("#/dreamer");
    expect(dreamerHref()).toBe("#/dreamer");
    expect(dreamerHref("a b")).toBe("#/dreamer/a%20b");
  });

  it("links to a work item in a project's pipeline, and reads the item back", () => {
    expect(itemHref("acme", "w-0000abcd")).toBe("#/w/acme/pipeline?item=w-0000abcd");
    expect(parseRoute(itemHref("acme", "w-0000abcd"))).toEqual({ scope: "workspace", project: "acme", page: "pipeline", id: null });
    expect(itemFromHash(itemHref("acme", "w-0000abcd"))).toBe("w-0000abcd");
    expect(itemFromHash("#/w/acme/pipeline")).toBeNull();
  });

  it("finds pages inside a workspace", () => {
    expect(parseRoute("#/w/acme")).toEqual({ scope: "workspace", project: "acme", page: "overview", id: null });
    expect(parseRoute("#/w/acme/pipeline")).toEqual({ scope: "workspace", project: "acme", page: "pipeline", id: null });
    expect(parseRoute("#/w/acme/presentations")).toEqual({ scope: "workspace", project: "acme", page: "presentations", id: null });
  });

  it("reads the conversation in a workspace chat", () => {
    expect(parseRoute("#/w/acme/chat/abc-1")).toEqual({ scope: "workspace", project: "acme", page: "chat", id: "abc-1" });
  });

  it("does not take an id on a page that has none", () => {
    expect(parseRoute("#/w/acme/pipeline/x")).toEqual({ scope: "unknown" });
  });

  it("rejects what is not an address", () => {
    expect(parseRoute("#/w")).toEqual({ scope: "unknown" });
    expect(parseRoute("#/w/acme/nope")).toEqual({ scope: "unknown" });
    expect(parseRoute("#/w/acme/chat/a/b")).toEqual({ scope: "unknown" });
    expect(parseRoute("#/w/%E0%A4%A")).toEqual({ scope: "unknown" });
    expect(parseRoute("#/nowhere")).toEqual({ scope: "unknown" });
    expect(parseRoute("#/skills/extra")).toEqual({ scope: "unknown" });
  });

  it("round-trips the addresses it builds", () => {
    expect(parseRoute(workspaceHref("my app", "chat", "c 1"))).toEqual({ scope: "workspace", project: "my app", page: "chat", id: "c 1" });
    expect(parseRoute(workspaceHref("acme"))).toEqual({ scope: "workspace", project: "acme", page: "overview", id: null });
    expect(parseRoute(globalHref("skills"))).toEqual({ scope: "global", page: "skills" });
    expect(parseRoute(globalHref("workspaces"))).toEqual({ scope: "global", page: "workspaces" });
  });
});

describe("redirectFor", () => {
  it("moves the old dashboard address", () => {
    expect(redirectFor("#/dashboard")).toBe("#/status");
  });
  it("leaves current addresses alone", () => {
    expect(redirectFor("#/status")).toBeNull();
    expect(redirectFor("#/w/acme")).toBeNull();
  });
});
