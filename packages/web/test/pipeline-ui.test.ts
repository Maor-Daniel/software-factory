import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { GATE_BY_HAND, STATUS, attentionFirst, canContinue, canRestartPlan, continueText, countNeedsYou, deleteWarning, filterItemsByTitle, isConsentError, lostCardLine, lostHint, reflowScreenText, safeBoardUrl, stageBadge, waitsForDecision } from "../src/pipeline-ui";

describe("isConsentError", () => {
  it("is true for the answer the server gives when real workers are off", () => {
    expect(isConsentError(new ApiError(409, "Real workers are not enabled.", "missions-not-confirmed"))).toBe(true);
  });

  it("is false for any other answer, whatever its status or text", () => {
    expect(isConsentError(new ApiError(409, "Real workers are not enabled.", "pipeline-invalid"))).toBe(false);
    expect(isConsentError(new ApiError(409, "Real workers are not enabled."))).toBe(false);
    expect(isConsentError(new ApiError(503, "Missions cannot start", "missions-unavailable"))).toBe(false);
    expect(isConsentError(new ApiError(500, "missions-not-confirmed"))).toBe(false);
  });

  it("is false for something that is not an answer from the server", () => {
    expect(isConsentError(new Error("missions-not-confirmed"))).toBe(false);
    expect(isConsentError({ code: "missions-not-confirmed" })).toBe(false);
    expect(isConsentError("missions-not-confirmed")).toBe(false);
    expect(isConsentError(null)).toBe(false);
    expect(isConsentError(undefined)).toBe(false);
  });
});

describe("waitsForDecision", () => {
  it("is true when the worker of a stage has stopped for a person", () => {
    for (const stage of ["plan", "build", "pr_ci", "merge"] as const) expect(waitsForDecision(stage, "needs-human", false)).toBe(true);
  });

  it("is false when the review gate is what is waiting, which has its own screen", () => {
    expect(waitsForDecision("gate", "needs-human", true)).toBe(false);
    expect(waitsForDecision("build", "needs-human", true)).toBe(false);
  });

  it("is false for any other state, and when nothing is current", () => {
    for (const status of ["pending", "awaiting-approval", "running", "done", "failed", undefined] as const) expect(waitsForDecision("plan", status, false), String(status)).toBe(false);
    expect(waitsForDecision(null, "needs-human", false)).toBe(false);
  });

  it("is false for the brief, which has no worker", () => {
    expect(waitsForDecision("brief", "needs-human", false)).toBe(false);
  });
});

describe("reflowScreenText", () => {
  const line80 = "This session hasn't worked here before. Is this a directory you created or one";

  it("joins a sentence the terminal cut in the middle, so it fits the box it is shown in", () => {
    expect(reflowScreenText(`${line80}\nyou trust?`)).toBe(`${line80} you trust?`);
    const paragraph = [
      "Claude Code'll be able to read, edit, and execute files here. Its skills,",
      "commands, and agents load and can run commands, and so can the git settings of",
      "its repository. Your answer holds for this session.",
    ].join("\n");
    expect(reflowScreenText(paragraph)).toBe(
      "Claude Code'll be able to read, edit, and execute files here. Its skills, commands, and agents load and can run commands, and so can the git settings of its repository. Your answer holds for this session.",
    );
  });

  it("keeps blank lines, so paragraphs stay apart", () => {
    expect(reflowScreenText(`${line80}\nyou trust?\n\nSecond paragraph that is long enough to count as a cut line, yes it is\nand its end.`)).toBe(
      `${line80} you trust?\n\nSecond paragraph that is long enough to count as a cut line, yes it is and its end.`,
    );
  });

  it("keeps a blank line right after a long line, so the paragraph break is not lost", () => {
    expect(reflowScreenText(`${line80}\n\nNext paragraph`)).toBe(`${line80}\n\nNext paragraph`);
  });

  it("does not join a short line to the next, because it ends where the writer ended it", () => {
    expect(reflowScreenText("Adding a new directory:\n/home/example/inbox")).toBe("Adding a new directory:\n/home/example/inbox");
    expect(reflowScreenText("Security guide\nNext line")).toBe("Security guide\nNext line");
  });

  it("does not join a long path, which has no spaces to cut at, to what follows", () => {
    const path = `/home/example/${"x".repeat(70)}`;
    expect(reflowScreenText(`${path}\n${line80}`)).toBe(`${path}\n${line80}`);
  });

  it("does not join a line that starts a list, or a line that is indented differently", () => {
    expect(reflowScreenText(`${line80}\n- a second item`)).toBe(`${line80}\n- a second item`);
    expect(reflowScreenText(`${line80}\n1. a numbered item`)).toBe(`${line80}\n1. a numbered item`);
    expect(reflowScreenText(`${line80}\n    npm test`)).toBe(`${line80}\n    npm test`);
    expect(reflowScreenText(`  ${line80}\nyou trust?`)).toBe(`  ${line80}\nyou trust?`);
  });

  it("changes nothing in text that has no cut lines, and copes with empty text", () => {
    expect(reflowScreenText("one\ntwo\n\nthree")).toBe("one\ntwo\n\nthree");
    expect(reflowScreenText("")).toBe("");
  });

  it("joins only up to the end of a cut sentence: a line shorter than the cut width ends it", () => {
    expect(reflowScreenText(`${line80}\nyou trust?\nA separate short line`)).toBe(`${line80} you trust?\nA separate short line`);
  });
});

describe("canRestartPlan", () => {
  it("is true while the plan scout is working or waiting for a person", () => {
    expect(canRestartPlan("plan", "running")).toBe(true);
    expect(canRestartPlan("plan", "needs-human")).toBe(true);
  });

  it("is false when the plan has not started, failed, or is done, where there is no scout to throw away", () => {
    for (const status of ["pending", "awaiting-approval", "failed", "done"] as const) expect(canRestartPlan("plan", status)).toBe(false);
    expect(canRestartPlan("plan", undefined)).toBe(false);
  });

  it("is false for every other stage, because those workers change code", () => {
    for (const stage of ["brief", "build", "gate", "pr_ci", "merge"] as const) {
      for (const status of ["running", "needs-human"] as const) expect(canRestartPlan(stage, status), `${stage} ${status}`).toBe(false);
    }
    expect(canRestartPlan(null, "running")).toBe(false);
  });
});

describe("safeBoardUrl", () => {
  it("keeps a local Lavish address", () => {
    expect(safeBoardUrl("http://127.0.0.1:4387/session/0bd6e5b739cdc365")).toBe("http://127.0.0.1:4387/session/0bd6e5b739cdc365");
  });

  it("drops anything else, because the person is about to click it", () => {
    for (const bad of [
      "https://127.0.0.1:4387/session/0bd6e5b739cdc365",
      "http://localhost:4387/session/0bd6e5b739cdc365",
      "http://127.0.0.1.evil.example:4387/session/0bd6e5b739cdc365",
      "http://evil.example/session/0bd6e5b739cdc365",
      "http://127.0.0.1:4387/session/0bd6e5b739cdc365/extra",
      "http://127.0.0.1:4387/session/0bd6e5b739cdc365?token=x",
      "http://127.0.0.1:4387/session/NOTHEX",
      "x http://127.0.0.1:4387/session/0bd6e5b739cdc365",
      "javascript:alert(1)//http://127.0.0.1:4387/session/0bd6e5b739cdc365",
      "http://evil.example/http://127.0.0.1:4387/session/0bd6e5b739cdc365",
      "http://127.0.0.1/session/0bd6e5b739cdc365",
      "javascript:alert(1)",
      "",
    ]) {
      expect(safeBoardUrl(bad), bad).toBeNull();
    }
    expect(safeBoardUrl(null)).toBeNull();
    expect(safeBoardUrl(undefined)).toBeNull();
  });
});

describe("deleteWarning", () => {
  it("says nothing has run for an item that has not started", () => {
    expect(deleteWarning("plan", "pending")).toBe("Delete this item? Nothing has run.");
  });

  it("warns that a worker is stopped for an item that has started, and that a PR on GitHub stays open", () => {
    for (const [current, plan] of [["plan", "running"], ["plan", "needs-human"], ["build", "done"], ["pr_ci", "done"]] as const) {
      expect(deleteWarning(current, plan)).toContain("stops the worker");
    }
    expect(deleteWarning("build", "done")).toContain("not closed");
  });

  it("says only the record goes for a merged item", () => {
    expect(deleteWarning(null, "done")).toContain("record only");
  });
});

describe("filterItemsByTitle", () => {
  const items = [
    { title: "Add Search box", project: "alpha", detail: "needle" },
    { title: "Fix login", project: "needle-project", detail: "" },
  ];

  it("keeps every item for empty or whitespace-only text", () => {
    expect(filterItemsByTitle(items, "")).toEqual(items);
    expect(filterItemsByTitle(items, "   ")).toEqual(items);
  });

  it("matches a substring of the title, ignoring case and surrounding spaces", () => {
    expect(filterItemsByTitle(items, " SEARCH ")).toEqual([items[0]]);
    expect(filterItemsByTitle(items, "log")).toEqual([items[1]]);
  });

  it("returns nothing when no title matches, and does not look at other fields", () => {
    expect(filterItemsByTitle(items, "zzz")).toEqual([]);
    expect(filterItemsByTitle(items, "needle")).toEqual([]);
  });
});

describe("canContinue", () => {
  it("allows asking for changes once the PR is ready to merge or merged, and not while stopped", () => {
    expect(canContinue("awaiting-approval", false)).toBe(true);
    expect(canContinue("done", false)).toBe(true);
    expect(canContinue("done", true)).toBe(false);
    for (const s of ["pending", "running", "needs-human", "failed", undefined] as const) expect(canContinue(s, false)).toBe(false);
  });
});

describe("a worker that is gone", () => {
  it("is not shown as running: its stage badge says what is true, and every other stage keeps its own", () => {
    expect(stageBadge("running", true)).toEqual({ text: "Worker is gone", cls: "badge-soft badge-error" });
    expect(stageBadge("needs-human", true).text).toBe("Worker is gone");
    expect(stageBadge("running", false)).toBe(STATUS.running);
    expect(stageBadge("done", false)).toBe(STATUS.done);
  });

  it("tells the person what restarting does, by what the worker was doing", () => {
    const plan = lostHint({ stage: "plan", restartable: true });
    expect(plan).toContain("starts a new one from your idea");
    expect(plan).toContain("Nothing in your code changes");

    const build = lostHint({ stage: "build", restartable: true });
    expect(build).toContain("saves everything the worker wrote, committed or not");
    expect(build).toContain("from the plan.");
    expect(build).toContain("does not remember the old one");
    expect(build).toContain("Activity tab says where the saved copy is");
    expect(lostHint({ stage: "build", restartable: true }, 2)).toContain("from the plan and your request for changes");
  });

  it("says plainly why a gate worker is not restarted, and what to do instead", () => {
    const gate = lostHint({ stage: "gate", restartable: false });
    expect(gate).toContain("already finished and committed");
    expect(gate).toContain("would do the whole build again");
    expect(gate).toContain("inside that worker's own terminal");
    expect(gate).toContain("nothing is restarted for you");
    expect(gate).not.toContain("saves everything");
    // What to do instead depends on whether the gate's own pull request can be gone on from, so it is not part of this.
    expect(gate).not.toContain("by hand");
  });

  it("replaces the stage's stale detail on a board card, and only for a worker that is gone", () => {
    expect(lostCardLine({ kind: "worker-lost" })).toBe("Open it to restart the worker. Its changes are saved first.");
    expect(lostCardLine({ kind: "gate-lost" })).toBe("Open it: the gate may already have finished.");
    for (const kind of ["answer", "gate", "retry", "reopen", "approve-plan", "approve-merge"] as const) expect(lostCardLine({ kind })).toBeNull();
    expect(lostCardLine(null)).toBeNull();
    expect(lostCardLine(undefined)).toBeNull();
  });

  it("is shown among the problems: before items with nothing wrong, after the ones that wait for a person, and not counted as needing you", () => {
    const attention = (kind: "worker-lost" | "answer" | null) =>
      kind === "worker-lost" ? { level: "problem" as const, kind, stage: "build" as const, label: "Worker is gone" } : kind ? { level: "action" as const, kind, stage: "build" as const, label: "Answer the worker" } : null;
    const items = [{ id: "fine", attention: attention(null) }, { id: "lost", attention: attention("worker-lost") }, { id: "asks", attention: attention("answer") }];
    expect(attentionFirst(items).map((i) => i.id)).toEqual(["asks", "lost", "fine"]);
    expect(countNeedsYou(items)).toBe(1);
  });
});

describe("going on from the pull request a lost gate opened", () => {
  it("says nothing until the factory has read the gate's own run and GitHub", () => {
    expect(continueText(null)).toBeNull();
  });

  it("says what continuing does for a pull request that is merged, and for one that is open", () => {
    const merged = continueText({ available: true, reason: null, state: "merged" }) ?? "";
    expect(merged).toContain("GitHub shows it merged");
    expect(merged).toContain("the item is done");
    const open = continueText({ available: true, reason: null, state: "open" }) ?? "";
    expect(open).toContain("open with no failing checks");
    expect(open).toContain("PR & CI");
    expect(open).toContain("firstmate follow the pull request");
    expect(open).not.toContain("the item is done");
  });

  it("gives the factory's own reason when it cannot be done, and never offers it", () => {
    expect(continueText({ available: false, reason: "The pull request is a draft", state: "open" })).toBe(
      "Going on from the gate's own pull request is not possible: The pull request is a draft. Finish the gate by hand in its checkout, or delete this item.",
    );
    expect(continueText({ available: true, reason: null, state: "open" })).not.toContain("by hand");
    expect(continueText({ available: false, reason: null, state: null })).toContain("the gate has not finished");
  });
});
