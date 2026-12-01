import type { Feature } from "@factory/core";
import { describe, expect, it } from "vitest";
import { effectiveSelection, itemsOfRun, severityCounts, toggleFeature, topFinding } from "../src/features-ui";
import { parseRoute, workspaceHref } from "../src/route";

const child = (id: string) => ({ id, title: id, summary: "s", paths: ["p"] });
const features: Feature[] = [
  { ...child("auth"), children: [child("auth-session"), child("auth-login")] },
  { ...child("export"), children: [] },
];

describe("features-ui", () => {
  it("ticking a big feature takes its nested ticks out, and unticking leaves them off", () => {
    expect(toggleFeature(features, ["auth-session", "export"], "auth")).toEqual(["export", "auth"]);
    expect(toggleFeature(features, ["auth", "export"], "auth")).toEqual(["export"]);
    expect(toggleFeature(features, [], "auth-login")).toEqual(["auth-login"]);
    expect(toggleFeature(features, ["auth-login"], "auth-login")).toEqual([]);
  });

  it("starts a run from what is ticked, without nested features a ticked big one covers, and without unknown ids", () => {
    expect(effectiveSelection(features, ["auth", "auth-session", "export", "ghost"])).toEqual(["auth", "export"]);
    expect(effectiveSelection(features, [])).toEqual([]);
  });

  it("counts by severity, shows the worst finding, and groups sent findings by item", () => {
    const fs = [{ severity: "low" as const }, { severity: "critical" as const }, { severity: "low" as const }];
    expect(severityCounts(fs)).toEqual([["critical", 1], ["low", 2]]);
    expect(topFinding(fs)).toEqual({ severity: "critical" });
    expect(topFinding([])).toBeNull();
    expect(itemsOfRun({ "a-2": "w-1", "a-1": "w-1", "b-1": "w-2" })).toEqual([{ item: "w-1", findings: ["a-1", "a-2"] }, { item: "w-2", findings: ["b-1"] }]);
  });

  it("has a Features page in a workspace, with no id", () => {
    expect(parseRoute(workspaceHref("acme", "features"))).toEqual({ scope: "workspace", project: "acme", page: "features", id: null });
    expect(parseRoute("#/w/acme/features/x")).toEqual({ scope: "unknown" });
  });
});
