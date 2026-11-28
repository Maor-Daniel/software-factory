import { describe, expect, it } from "vitest";
import { type ChatMessage, MAX_CONVERSATION_BYTES, MAX_MESSAGES, buildGenerateRequest, canSend, capMessages, generateErrorText, previewOf, rawSkillMd } from "../src/skills-generate-ui";

const checked = { name: "commit-message", description: "Use when asked for one.", body: "# Commit\n", problems: [] as string[], exists: false };
const msg = (i: number, content = `m${i}`): ChatMessage => ({ role: i % 2 === 0 ? "user" : "assistant", content });

describe("capMessages", () => {
  it("keeps a short conversation whole", () => {
    const m = [msg(0), msg(1), msg(2)];
    expect(capMessages(m)).toEqual(m);
  });

  it("keeps the newest messages when there are too many", () => {
    const m = Array.from({ length: MAX_MESSAGES + 5 }, (_, i) => msg(i));
    const out = capMessages(m);
    expect(out).toHaveLength(MAX_MESSAGES);
    expect(out[out.length - 1]).toBe(m[m.length - 1]);
    expect(out[0]).toBe(m[5]);
  });

  it("keeps the newest messages when there are too many bytes, and never drops the last one", () => {
    const big = "x".repeat(MAX_CONVERSATION_BYTES / 2 + 1);
    const m = [msg(0, big), msg(1, big), msg(2, "last")];
    expect(capMessages(m).map((x) => x.content)).toEqual([big, "last"]);
    expect(capMessages([msg(0, "x".repeat(MAX_CONVERSATION_BYTES + 10))])).toHaveLength(1);
  });
});

describe("buildGenerateRequest", () => {
  it("sends only what the server takes", () => {
    const req = buildGenerateRequest({ kind: "global" }, [msg(0)], { ...checked, problems: ["x"], exists: true } as never);
    expect(req).toEqual({ scope: { kind: "global" }, messages: [msg(0)], draft: { name: "commit-message", description: checked.description, body: checked.body } });
    expect(buildGenerateRequest({ kind: "global" }, [msg(0)], null).draft).toBeNull();
  });
});

describe("canSend", () => {
  it("needs text, no run in flight, and a message the server will take", () => {
    expect(canSend("hi", false)).toBe(true);
    expect(canSend("   ", false)).toBe(false);
    expect(canSend("hi", true)).toBe(false);
    expect(canSend("x".repeat(20_001), false)).toBe(false);
  });
});

describe("previewOf", () => {
  it("lets a clean draft be created", () => {
    expect(previewOf(checked, checked.name)).toMatchObject({ nameProblem: null, problems: [], exists: false, canCreate: true });
  });

  it("blocks a draft with problems or a name that is taken", () => {
    expect(previewOf({ ...checked, problems: ["SKILL.md is larger than 256 KiB"] }, checked.name).canCreate).toBe(false);
    expect(previewOf({ ...checked, exists: true }, checked.name)).toMatchObject({ exists: true, canCreate: false });
  });

  it("judges a new name itself, and lets a rename answer the problems about the name", () => {
    const bad = { ...checked, name: "bad name", problems: ["Invalid skill name: bad name", "A skill needs instructions for the agent"], exists: true };
    expect(previewOf(bad, "bad name").problems).toHaveLength(2);
    const fixed = previewOf(bad, "good-name");
    expect(fixed.nameProblem).toBeNull();
    expect(fixed.problems).toEqual(["A skill needs instructions for the agent"]);
    expect(fixed.exists).toBe(false);
    expect(fixed.canCreate).toBe(false);
    expect(previewOf(checked, "has space").nameProblem).toMatch(/spaces/);
    expect(previewOf(checked, "").canCreate).toBe(false);
    expect(previewOf({ ...checked, name: "synced", problems: ["synced is a name that another tool manages, so a skill cannot be made with it"] }, "mine").canCreate).toBe(true);
  });
});

describe("rawSkillMd", () => {
  it("shows the frontmatter and the body", () => {
    expect(rawSkillMd(checked)).toBe("---\nname: commit-message\ndescription: Use when asked for one.\n---\n\n# Commit\n");
    expect(rawSkillMd({ ...checked, description: "Use it: now" })).toContain('description: "Use it: now"');
  });
});

describe("generateErrorText", () => {
  it("rewords a stop and keeps other messages", () => {
    expect(generateErrorText("Stopped")).toMatch(/Nothing was changed/);
    expect(generateErrorText("Claude Code is not installed")).toBe("Claude Code is not installed");
  });
});
