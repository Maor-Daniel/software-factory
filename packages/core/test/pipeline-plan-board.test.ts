import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type WorkItem, PLAN_BOARD_NOTE_MAX, buildBrief, planBoardForm } from "../src";

const ADAPTER = join(process.env.HOME ?? "", ".software-factory/.tools/firstmate/bin/fm-procevent-lavish.sh");

const item: WorkItem = {
  id: "w-0a1b2c3d",
  project: "acme-web",
  title: "Add OAuth login",
  idea: "Let people sign in with Google.",
  references: [],
  skills: [],
  created_at: "2026-01-01T00:00:00Z",
};

interface Queued {
  text: string;
  options: { tag: string; text: string; queueKey: string; data: Record<string, unknown> };
}

/** Runs the form's own script against a minimal stand-in for the page, then submits it with the given picks. */
function submit(pick: string | null, comment: string): { queued: Queued[]; status: string; noteRequired: boolean } {
  const html = planBoardForm("w-0a1b2c3d");
  const code = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  const queued: Queued[] = [];
  const handlers: Record<string, (e: { preventDefault(): void }) => void> = {};
  const note = { value: comment, required: false, focus() {} };
  const status = { textContent: "" };
  const form = {
    querySelector(sel: string) {
      if (sel === "textarea") return note;
      if (sel === "[data-plan-status]") return status;
      if (sel === "input[name=answer]:checked") return pick ? { value: pick } : null;
      return null;
    },
    addEventListener(name: string, fn: (e: { preventDefault(): void }) => void) {
      handlers[name] = fn;
    },
  };
  new Function("document", "window", code)(
    { currentScript: { previousElementSibling: form } },
    { lavish: { queuePrompt: (text: string, options: Queued["options"]) => queued.push({ text, options }) } },
  );
  handlers.submit?.({ preventDefault() {} });
  return { queued, status: status.textContent, noteRequired: note.required };
}

describe("planBoardForm", () => {
  it("has the three choices, the task id, and a comment box that picks its own direction", () => {
    const html = planBoardForm("w-0a1b2c3d");
    for (const value of ["approve", "changes", "question"]) expect(html).toContain(`value="${value}"`);
    expect(html).toContain("w-0a1b2c3d");
    expect(html).toContain('dir="auto"');
    expect(html).toContain(`maxlength="${PLAN_BOARD_NOTE_MAX}"`);
    expect(html).not.toMatch(/\b(margin|padding)-(left|right)/);
  });

  it("refuses a key the adapter would not read, so nothing can break out of the markup", () => {
    for (const bad of ["", "has space", 'w-1"</script>', "x".repeat(129)]) expect(() => planBoardForm(bad)).toThrow();
  });

  it("queues one keyed choice for Approve, with no note", () => {
    const { queued } = submit("approve", "ignored words");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.options.tag).toBe("choice");
    expect(queued[0]?.options.data).toEqual({ schema: "fm-bearings-answer.v1", question: "w-0a1b2c3d", selection: "approve", note: "" });
  });

  it("needs text for a change request or a question, and queues nothing without it", () => {
    for (const pick of ["changes", "question"]) {
      const empty = submit(pick, "   ");
      expect(empty.queued).toHaveLength(0);
      expect(empty.status).toMatch(/first/);
      expect(empty.noteRequired).toBe(true);
      const ok = submit(pick, "what about RTL?");
      expect(ok.queued[0]?.options.data).toMatchObject({ selection: pick, note: "what about RTL?" });
    }
  });

  it("queues nothing when no choice is picked, so a typed word alone never approves", () => {
    const { queued, status } = submit(null, "approved");
    expect(queued).toHaveLength(0);
    expect(status).toMatch(/Pick/);
  });

  it("clips a long comment to what the adapter accepts", () => {
    const { queued } = submit("changes", "x".repeat(2000));
    const data = queued[0]?.options.data as { note: string };
    expect(data.note).toHaveLength(PLAN_BOARD_NOTE_MAX);
    expect(queued[0]?.options.text.length).toBeLessThanOrEqual(PLAN_BOARD_NOTE_MAX);
  });
});

describe.skipIf(!existsSync(ADAPTER))("the form's answers through firstmate's Lavish adapter", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-board-"));
  const answers = (pick: string, comment: string): { out: string; code: number | null } => {
    const { queued } = submit(pick, comment);
    const q = queued[0] as Queued;
    const prompt = `${q.text} Context data: ${JSON.stringify(q.options.data)}`;
    const file = join(dir, `${pick}.result`);
    writeFileSync(
      file,
      [
        "session:",
        "  file: /plan.html",
        "  status: feedback",
        "  session_ended: false",
        "prompts[1]{uid,prompt,selector,tag,text}:",
        `  "",${JSON.stringify(prompt)},"",choice,${JSON.stringify(q.options.text)}`,
        "",
      ].join("\n"),
    );
    const run = spawnSync(ADAPTER, ["answers", file], { encoding: "utf8" });
    return { out: run.stdout, code: run.status };
  };

  it("reads Approve as <task>\\tapprove", () => {
    const { out, code } = answers("approve", "");
    expect(code).toBe(0);
    expect(out.split("\t").slice(0, 2)).toEqual(["w-0a1b2c3d", "approve"]);
  });

  it("reads a change request and a question under the same key", () => {
    for (const pick of ["changes", "question"]) {
      const { out, code } = answers(pick, "what about RTL?");
      expect(code).toBe(0);
      expect(out.split("\t").slice(0, 2)).toEqual(["w-0a1b2c3d", pick]);
      expect(out).toContain("what about RTL?");
    }
  });

  it("a typed comment alone is not a choice row", () => {
    const file = join(dir, "free.result");
    writeFileSync(file, ["session:", "  file: /plan.html", "  status: feedback", "  session_ended: true", "  ended_by: user", "prompts[1]{uid,prompt,selector,tag,text}:", '  "",approved,"",message,Freeform message', ""].join("\n"));
    const run = execFileSync(ADAPTER, ["answers", file], { encoding: "utf8" });
    expect(run).toBe("");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
});

describe("the plan brief's board section", () => {
  it("carries the form verbatim for the plan worker, inside one fence, with the answering rules", () => {
    const { specText } = buildBrief({ item, role: "plan", references: [], skills: [], plan: null });
    expect(specText).toContain("### Plan board");
    expect(specText).toContain(planBoardForm("w-0a1b2c3d"));
    expect(specText).toMatch(/Never treat a typed word such as "approved" as approval/);
    expect(specText).toContain("--reopen");
    expect(specText.split("\n").filter((l) => l.startsWith("```"))).toHaveLength(2);
  });

  it("does not put the board section in a build brief", () => {
    const { specText } = buildBrief({ item, role: "build", references: [], skills: [], plan: "1. do it" });
    expect(specText).not.toContain("Plan board");
  });
});
