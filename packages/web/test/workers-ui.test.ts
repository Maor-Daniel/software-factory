import { PRESETS, type WorkerView } from "@factory/core";
import { describe, expect, it } from "vitest";
import { PRESET_OPTIONS, createBody, formFor, isLive, notesWithAnswer, runningCount, workerLine } from "../src/workers-ui";

const view = (over: Partial<WorkerView>): WorkerView => ({ id: "wk-00000001", entry: "n-00000001", title: "Ask: Why", preset: "ask", prompt: "p", agent: null, skills: [], interview: null, options: { notes: true, references: true, web: false }, status: "done", session_id: null, created_at: "", started_at: null, finished_at: null, error: null, turns: 2, kept_private: [], result: "Because.", files: [], activity: null, ...over });

describe("workers-ui", () => {
  it("keeps the preset table in step with core", () => {
    for (const p of PRESET_OPTIONS) expect(p).toMatchObject({ label: PRESETS[p.id].label, web: PRESETS[p.id].web, scaffold: PRESETS[p.id].scaffold });
    expect(PRESET_OPTIONS.map((p) => p.id)).toEqual(Object.keys(PRESETS));
  });

  it("fills the form from a preset and refuses to start before anything was written", () => {
    const f = formFor("research");
    expect(f).toMatchObject({ preset: "research", web: true, notes: true, agent: "" });
    expect(createBody(f)).toEqual({ ok: false, why: "Say what the worker should do" });
    expect(createBody({ ...f, prompt: "  " }).ok).toBe(false);
    const made = createBody({ ...f, prompt: `${f.prompt}vector databases`, agent: "agent:deck", skills: ["a"] });
    expect(made).toMatchObject({ ok: true, body: { preset: "research", agent: "agent:deck", skills: ["a"], options: { web: true } } });
    expect(createBody({ ...formFor("custom"), prompt: "do it" })).toMatchObject({ ok: true, body: { agent: null } });
  });

  it("adds the answer to the end of the notes, and says when there is none", () => {
    expect(notesWithAnswer("# Notes\n", view({}))).toBe("# Notes\n\n### Ask: Why\n\nBecause.\n");
    expect(notesWithAnswer("", view({}))).toBe("### Ask: Why\n\nBecause.\n");
    expect(notesWithAnswer("x", view({ result: null }))).toBeNull();
    expect(notesWithAnswer("x", view({ result: "  " }))).toBeNull();
  });

  it("counts live workers and describes each state in a line", () => {
    const ws = [view({ status: "running" }), view({ status: "queued" }), view({ status: "done" })];
    expect(runningCount(ws)).toBe(2);
    expect(isLive(ws[2] as WorkerView)).toBe(false);
    expect(workerLine(view({ status: "running", activity: "Reading notes.md" }))).toBe("Reading notes.md");
    expect(workerLine(view({ status: "running" }))).toBe("Starting");
    expect(workerLine(view({ status: "failed", error: { code: "x", summary: "It broke" } }))).toBe("It broke");
    expect(workerLine(view({ files: [{ path: "a.md", bytes: 1 }] }))).toBe("2 turns, 1 file");
  });
});
