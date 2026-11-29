import { describe, expect, it } from "vitest";
import { globalHref, parseRoute, redirectFor, workspaceHref } from "../src/route";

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
