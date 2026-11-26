import { describe, expect, it } from "vitest";
import { codeParts } from "../src/text-ui";

describe("codeParts", () => {
  it("marks what is between backticks as code and the rest as text", () => {
    expect(codeParts("Add one with `git remote add origin <address>`.")).toEqual([
      { text: "Add one with ", code: false },
      { text: "git remote add origin <address>", code: true },
      { text: ".", code: false },
    ]);
  });

  it("handles several pieces of code, one at the very start and one at the very end", () => {
    expect(codeParts("`a` and `b`")).toEqual([
      { text: "a", code: true },
      { text: " and ", code: false },
      { text: "b", code: true },
    ]);
  });

  it("leaves a message with no backticks as one piece of text", () => {
    expect(codeParts("Not a folder: /x")).toEqual([{ text: "Not a folder: /x", code: false }]);
    expect(codeParts("")).toEqual([]);
  });

  it("keeps every character, even when a backtick has no partner", () => {
    const parts = codeParts("one `two three");
    expect(parts.map((p) => p.text).join("")).toBe("one two three");
    const joined = (m: string) => codeParts(m).map((p) => p.text).join("");
    for (const m of ["a`b`c", "`", "``", "x`y", "`x`y`z`"]) expect(joined(m)).toBe(m.replaceAll("`", ""));
  });

  it("keeps markup characters as plain text, because they are never read as HTML", () => {
    expect(codeParts("`<b>x</b>` <i>")).toEqual([
      { text: "<b>x</b>", code: true },
      { text: " <i>", code: false },
    ]);
  });
});
