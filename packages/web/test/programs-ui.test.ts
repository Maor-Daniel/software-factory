import type { Chunk } from "@factory/core";
import { describe, expect, it } from "vitest";
import { acceptanceToText, launchAction, nextChunkId, newChunk, removeChunk, splitChunk, textToAcceptance } from "../src/programs-ui";
import { parseRoute, workspaceHref } from "../src/route";

const c = (id: string, depends_on: string[] = [], extra: Partial<Chunk> = {}): Chunk => ({ id, title: id, spec: "s", acceptance: [], depends_on, queued: false, ...extra });

describe("programs-ui", () => {
  it("launches ready and queued chunks, relaunches a detached one, and nothing else", () => {
    expect(launchAction("ready")).toBe("launch");
    expect(launchAction("queued")).toBe("launch");
    expect(launchAction("detached")).toBe("relaunch");
    for (const s of ["not-ready", "running", "needs-you", "done"] as const) expect(launchAction(s)).toBeNull();
  });

  it("makes ids that no chunk has, and a new chunk has none of the others' dependencies", () => {
    expect(nextChunkId([])).toBe("chunk");
    expect(nextChunkId([c("chunk"), c("chunk-2")])).toBe("chunk-3");
    expect(newChunk([c("chunk")]).id).toBe("chunk-2");
  });

  it("removing a chunk also removes it from the dependencies of the rest", () => {
    expect(removeChunk([c("a"), c("b", ["a"]), c("d", ["a", "b"])], "a").map((x) => [x.id, x.depends_on])).toEqual([["b", []], ["d", ["b"]]]);
  });

  it("splitting adds a part 2 that waits for the first and takes over its unlaunched dependents", () => {
    const out = splitChunk([c("a"), c("b", ["a"]), c("done", ["a"], { item: "w-00000001" })], "a");
    expect(out.map((x) => x.id)).toEqual(["a", "b", "done", "a-part-2"]);
    expect(out.find((x) => x.id === "a-part-2")?.depends_on).toEqual(["a"]);
    expect(out.find((x) => x.id === "b")?.depends_on).toEqual(["a-part-2"]);
    expect(out.find((x) => x.id === "done")?.depends_on).toEqual(["a"]);
    expect(splitChunk([c("a")], "zz")).toHaveLength(1);
  });

  it("turns acceptance lines into a list and back, dropping blank lines", () => {
    expect(textToAcceptance(" one \n\n two\n")).toEqual(["one", "two"]);
    expect(acceptanceToText(["one", "two"])).toBe("one\ntwo");
  });

  it("has a programs page inside a workspace, with an optional program id", () => {
    expect(parseRoute("#/w/acme/programs")).toEqual({ scope: "workspace", project: "acme", page: "programs", id: null });
    expect(parseRoute("#/w/acme/programs/pg-12345678")).toEqual({ scope: "workspace", project: "acme", page: "programs", id: "pg-12345678" });
    expect(parseRoute("#/w/acme/pipeline/x")).toEqual({ scope: "unknown" });
    expect(workspaceHref("acme", "programs", "pg-12345678")).toBe("#/w/acme/programs/pg-12345678");
  });
});
