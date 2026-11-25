import { SKILL_NAME as CORE_SKILL_NAME } from "@factory/core";
import { describe, expect, it } from "vitest";
import { STARTER_BODY, SKILL_NAME, canImportFound, foundDetail, importSummary, skillNameProblem, suggestSkillName } from "../src/skills-ui";

describe("skillNameProblem", () => {
  const names = ["write-tests", "a", "A1", "my.skill_2", "x".repeat(100), "x".repeat(101), "has space", " lead", "trail ", "-dash", ".dot", "_under", "a/b", "../x", "über", "名前", "a:b", "tab\tname", "emoji😀", "ok-name", "0", "end-", "a..b"];

  it("agrees with the factory's own rule on every name, so the form never allows what the server refuses", () => {
    for (const name of names) {
      expect(SKILL_NAME.test(name), name).toBe(CORE_SKILL_NAME.test(name));
      expect(skillNameProblem(name) === null, JSON.stringify(name)).toBe(CORE_SKILL_NAME.test(name) || name === "");
    }
  });

  it("says what to do, in words", () => {
    expect(skillNameProblem("")).toBeNull();
    expect(skillNameProblem("has space")).toContain("dashes");
    expect(skillNameProblem("-x")).toContain("start with a letter or a digit");
    expect(skillNameProblem("a/b")).toContain("letters, digits, dots");
    expect(skillNameProblem("x".repeat(101))).toContain("100");
  });
});

describe("suggestSkillName", () => {
  it("makes a valid name from a few words, and does not make one from nothing", () => {
    const cases: [string, string][] = [["Write Tests", "write-tests"], ["  Use PDF files!  ", "use-pdf-files"], ["a   b", "a-b"], ["Lint, then commit", "lint-then-commit"], ["--dashes--", "dashes"], ["日本語", ""], ["", ""], ["x".repeat(150), "x".repeat(100)], ["_leading", "leading"]];
    for (const [words, name] of cases) {
      expect(suggestSkillName(words), words).toBe(name);
      if (name !== "") expect(CORE_SKILL_NAME.test(suggestSkillName(words)), words).toBe(true);
    }
  });
});

describe("the starter text", () => {
  it("is something to fill in: a title, when it applies and steps", () => {
    expect(STARTER_BODY).toMatch(/^# Title\n/);
    expect(STARTER_BODY).toContain("## Steps");
    expect(STARTER_BODY.endsWith("\n")).toBe(true);
  });
});

describe("what was found in a repository", () => {
  it("says how big a skill is and where it is", () => {
    expect(foundDetail({ files: 1, bytes: 120, path: "skills/pdf" })).toBe("1 file, 120 B, in skills/pdf");
    expect(foundDetail({ files: 3, bytes: 2048, path: "." })).toBe("3 files, 2.0 KiB, in the top folder");
  });

  it("can be chosen only when it is valid and not already in the factory", () => {
    expect(canImportFound({ problems: [], exists: false })).toBe(true);
    expect(canImportFound({ problems: [], exists: true })).toBe(false);
    expect(canImportFound({ problems: ["there is no SKILL.md"], exists: false })).toBe(false);
  });

  it("says what an import did in one sentence", () => {
    expect(importSummary({ imported: ["pdf", "docx"], skipped: [] })).toBe("Imported pdf, docx.");
    expect(importSummary({ imported: ["pdf"], skipped: [{ name: "x", reason: "it is not in that repository" }] })).toBe("Imported pdf. Skipped x (it is not in that repository).");
    expect(importSummary({ imported: [], skipped: [{ name: "x", reason: "r" }] })).toBe("Skipped x (r).");
    expect(importSummary({ imported: [], skipped: [] })).toBe("Nothing was imported.");
  });
});
