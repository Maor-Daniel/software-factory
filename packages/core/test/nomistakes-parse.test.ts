import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeToon, parseLogs, parseRounds, parseStatus } from "../src";
import { fixturePath, readFixture } from "./fixtures";

const toonFixtures = readdirSync(fixturePath("")).filter((f) => /^nm-axi-.*\.toon$/.test(f));

describe("TOON decoding of real no-mistakes output", () => {
  it("decodes every captured axi fixture in strict mode", () => {
    expect(toonFixtures.length).toBeGreaterThan(10);
    for (const f of toonFixtures) expect(() => decodeToon(readFixture(f)), f).not.toThrow();
  });

  it("reads the TOON and JSON forms of round history as the same document", () => {
    // The oracle from docs/adapter-contracts.md section 3: the encoder is not versioned, so this pins it to the installed tool.
    expect(decodeToon(readFixture("nm-axi-rounds.review.gate.toon"))).toEqual(JSON.parse(readFixture("nm-axi-rounds.review.gate.json")));
  });

  it("refuses text that is not TOON in a way the factory can report", () => {
    expect(() => decodeToon("steps[3]{a,b}:\n  1,2\n")).toThrowError(expect.objectContaining({ code: "gate-failed" }));
  });
});

describe("parseStatus", () => {
  it("reads a run parked at the review gate", () => {
    const { run, error } = parseStatus(readFixture("nm-axi-status.gate-review.toon"));
    expect(error).toBeNull();
    expect(run).toMatchObject({
      id: "01M8926RWTKKZYSHX4XNC4BHDD",
      branch: "feature/divide",
      status: "running", // a run parked at a gate still says running
      parked_for: "parked 32s",
      outcome: null,
      pr: null,
    });
    expect(run?.steps).toHaveLength(9);
    expect(run?.steps[2]).toEqual({ step: "review", status: "awaiting_approval", findings: 2, duration_ms: 16399 });
    expect(run?.gate).toMatchObject({ step: "review", status: "awaiting_approval", risk: "high", coverage_incomplete: false });
    expect(run?.gate?.findings.map((f) => [f.id, f.severity, f.file, f.action])).toEqual([
      ["remove-subtract", "error", "calc.js", "ask-user"],
      ["divide-by-zero-untested", "info", "calc.js", "ask-user"],
    ]);
    expect(run?.gate?.findings[0]?.description).toContain("Intent conformance violation");
    expect(run?.sync).toMatchObject({ state: "pipeline_owned" });
  });

  it("reads the same run when it was asked for by id", () => {
    const byRun = parseStatus(readFixture("nm-axi-status-byrun.gate-review.toon")).run;
    const plain = parseStatus(readFixture("nm-axi-status.gate-review.toon")).run;
    expect(byRun).toEqual(plain);
  });

  it("reads a run that is waiting on CI with a PR", () => {
    const { run } = parseStatus(readFixture("nm-axi-status.checks-passed.toon"));
    expect(run).toMatchObject({ status: "running", pr: "https://github.com/<GH_USER>/sf-m0-spike-20261125/pull/1", gate: null, outcome: null });
    expect(run?.steps.map((s) => s.status)).toEqual([
      "completed", "completed", "completed", "completed", "completed", "completed", "completed", "completed", "running",
    ]);
  });

  it("reads the outcome and the skips of a finished run", () => {
    const { run } = parseStatus(readFixture("nm-axi-status.outcome-passed-with-skips.toon"));
    expect(run).toMatchObject({ status: "completed", outcome: "passed-with-skips", gate: null });
    expect(run?.skips).toEqual([
      { step: "pr", reason: "provider unknown is not supported yet" },
      { step: "ci", reason: "provider unknown is not supported yet" },
    ]);
    expect(run?.sync).toMatchObject({ state: "behind", relation: "behind" });
  });

  it("reads a failed run, which has no steps and carries the tool's reason", () => {
    const { run } = parseStatus(readFixture("nm-axi-run.error-no-trusted-main.toon"));
    expect(run).toMatchObject({ status: "failed", outcome: "failed", steps: [] });
    expect(run?.error).toContain("trusted default branch");
  });

  it("reads outcomes from run and respond output too", () => {
    expect(parseStatus(readFixture("nm-axi-run.outcome-checks-passed.toon")).run?.outcome).toBe("checks-passed");
    expect(parseStatus(readFixture("nm-axi-handoff.toon")).run).toMatchObject({ outcome: "handed-off" });
    expect(parseStatus(readFixture("nm-axi-respond.approve.next-gate.toon")).run?.outcome).toBe("passed-with-skips");
  });

  it("reads the gate that is left after a fix round", () => {
    const { run } = parseStatus(readFixture("nm-axi-respond.fix.gate-fix-review.toon"));
    expect(run?.gate).toMatchObject({ step: "review", status: "fix_review", risk: "low" });
  });

  it("returns the tool's message when it printed an error and no run", () => {
    expect(parseStatus('error: "run \\"NOSUCHRUN\\" not found"\n')).toEqual({ run: null, otherBranchRun: null, error: 'run "NOSUCHRUN" not found' });
  });

  it("does not take the plain run id that axi abort prints for a run", () => {
    const { run } = parseStatus(readFixture("nm-axi-abort.cancelled.toon"));
    expect(run).toBeNull();
  });

  it("reads a run the tool nested under other_branch_run, and never takes it for the checked out branch's own run", () => {
    // The shape of `axi status --run` asked from inside a repo on another branch, confirmed on a live run (fixtures/README.md).
    const { run, otherBranchRun, error } = parseStatus(readFixture("nm-axi-status.other-branch-run.toon"));
    expect(run).toBeNull();
    expect(error).toBeNull();
    expect(otherBranchRun).toMatchObject({ id: "01M8926RWTKKZYSHX4XNC4BHDD", status: "completed", outcome: "passed-with-skips" });
    expect(otherBranchRun?.steps).toHaveLength(9);
    expect(otherBranchRun?.skips).toHaveLength(2);
  });

  it("notices when the tool offers another coverage pass", () => {
    const text = `${readFixture("nm-axi-status.gate-review.toon").replace(/^help\[.*$/m, "")}help[2]: "Run \`no-mistakes axi respond --step review --action complete-coverage\` to review the remaining files",Other hint\n`;
    expect(parseStatus(text).run?.gate?.coverage_incomplete).toBe(true);
  });

  it("keeps an id that looks like a number as a string, and ignores fields it does not know", () => {
    const text = [
      "run:",
      '  id: "01M8926RWTKKZYSHX4XNC4BHDD"',
      "  status: running",
      "  new_field_from_a_later_version: true",
      "  steps[1]{step,status,findings,duration_ms}:",
      "    review,awaiting_approval,1,10",
      "gate:",
      "  step: review",
      "  status: awaiting_approval",
      "  findings[1]{id,severity,file,action,description}:",
      "    123,warning,a.ts,ask-user,Looks odd",
      "",
    ].join("\n");
    const { run } = parseStatus(text);
    expect(run?.gate?.findings).toEqual([{ id: "123", severity: "warning", file: "a.ts", line: null, action: "ask-user", description: "Looks odd" }]);
  });

  it("says when a run is in a shape it does not know", () => {
    expect(() => parseStatus("run:\n  nothing: here\n")).not.toThrow(); // no id or status, so it is not a run
    expect(parseStatus("run:\n  nothing: here\n").run).toBeNull();
  });
});

describe("parseRounds", () => {
  it("reads a review step's rounds with what was decided in each", () => {
    const rounds = parseRounds(readFixture("nm-axi-rounds.review.final.json"));
    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toMatchObject({ round: 1, trigger: "initial", selected: ["remove-subtract"], selection_source: "user" });
    expect(rounds[0]?.findings.map((f) => f.id)).toEqual(["remove-subtract", "divide-by-zero-untested"]);
    expect(rounds[0]?.findings[0]?.line).toEqual(expect.any(Number));
    expect(rounds[1]).toMatchObject({ round: 2, trigger: "auto_fix", selected: [], selection_source: "user_declined", fix_summary: "changes applied" });
  });

  it("reads rounds of every captured step", () => {
    for (const f of ["nm-axi-rounds.ci.json", "nm-axi-rounds.review.gate.json", "nm-axi-rounds.test.final.json"]) {
      expect(() => parseRounds(readFixture(f)), f).not.toThrow();
    }
  });

  it("refuses a schema version it was not written for, and reports the tool's own error", () => {
    expect(() => parseRounds('{"schema_version":2,"rounds":[]}')).toThrowError(/version 2/);
    expect(() => parseRounds('{"schema_version":1,"error":"--step is required"}')).toThrowError("--step is required");
    expect(() => parseRounds("not json")).toThrowError(expect.objectContaining({ code: "gate-failed" }));
  });
});

describe("parseLogs", () => {
  it("reads the tail of a step's log", () => {
    const log = parseLogs(readFixture("nm-axi-logs.review.gate.toon"), "review");
    expect(log.step).toBe("review");
    expect(log.lines).toEqual(["reviewing changes...", "", "claude started pid=18518", "", "claude exited pid=18518 status=success"]);
    expect(log.unverified_files).toBeNull();
  });

  it("reads every captured log", () => {
    for (const f of ["nm-axi-logs.ci.toon", "nm-axi-logs.pr.toon", "nm-axi-logs.test.toon"]) expect(() => parseLogs(readFixture(f), "x"), f).not.toThrow();
  });

  it("finds how many files a partly done review left unverified, and uses the latest message", () => {
    const text = [
      "step: review",
      'run: "01M8926RWTKKZYSHX4XNC4BHDD"',
      "lines: 3 total",
      "log[3]{line}:",
      "  review coverage is incomplete; parking for approval with 93 reviewable file(s) unverified",
      "  focused pass",
      "  review coverage is incomplete; parking for approval with 76 reviewable file(s) unverified",
      "",
    ].join("\n");
    expect(parseLogs(text, "review").unverified_files).toBe(76);
  });
});
