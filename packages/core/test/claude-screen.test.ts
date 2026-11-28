import { describe, expect, it } from "vitest";
import { parseScreenDialog } from "../src";

const RULE = "─".repeat(66);

/** The folder dialog Claude Code shows a worker, as it looks on a worker's terminal. Paths are made up. */
function folderDialog(selected: 0 | 1, dir = "/home/example/fm-home/state/operational-inbox"): string {
  const options = ["No, exit", "Yes, add it"].map((o, i) => (i === selected ? ` ❯ ${o}` : `   ${o}`));
  return [
    "treehouse get",
    "$ export FM_TASK_ID=w-1234-build",
    RULE,
    " Adding a new directory:",
    ` ${dir}`,
    " This session hasn't worked here before. Is this a directory you created or one",
    " you trust?",
    "",
    " Claude Code'll be able to read, edit, and execute files here.",
    " Security guide",
    "",
    ...options,
    "",
    " Enter to confirm · Esc to cancel",
    "",
  ].join("\n");
}

describe("parseScreenDialog", () => {
  it("reads the folder dialog: what it says, its options, and which one is highlighted", () => {
    const dialog = parseScreenDialog(folderDialog(0));
    expect(dialog).not.toBeNull();
    expect(dialog?.options).toEqual([
      { label: "No, exit", selected: true },
      { label: "Yes, add it", selected: false },
    ]);
    expect(dialog?.text).toBe(
      [
        "Adding a new directory:",
        "/home/example/fm-home/state/operational-inbox",
        "This session hasn't worked here before. Is this a directory you created or one",
        "you trust?",
        "",
        "Claude Code'll be able to read, edit, and execute files here.",
        "Security guide",
      ].join("\n"),
    );
  });

  it("stops what it says at the line drawn across the screen, so earlier terminal lines are not part of it", () => {
    const text = parseScreenDialog(folderDialog(0))?.text ?? "";
    expect(text).not.toContain("treehouse");
    expect(text).not.toContain("FM_TASK_ID");
  });

  it("follows the highlight and names the dialog the same wherever it is", () => {
    const first = parseScreenDialog(folderDialog(0));
    const second = parseScreenDialog(folderDialog(1));
    expect(second?.options.map((o) => o.selected)).toEqual([false, true]);
    expect(second?.id).toBe(first?.id);
    expect(first?.id).toMatch(/^[0-9a-f]{12}$/);
  });

  it("names a dialog differently when what it asks or offers is different", () => {
    const a = parseScreenDialog(folderDialog(0));
    const b = parseScreenDialog(folderDialog(0, "/home/example/fm-home/data/w-1234-build"));
    const c = parseScreenDialog(folderDialog(0).replace("Yes, add it", "Yes, trust it"));
    expect(new Set([a?.id, b?.id, c?.id]).size).toBe(3);
  });

  it("reads a numbered menu and drops the numbers from the labels", () => {
    const screen = [
      RULE,
      " Do you want to run this command?",
      "   npm test",
      "",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again for npm test",
      "   3. No, and tell Claude what to do differently",
      "",
      " Esc to cancel",
    ].join("\n");
    expect(parseScreenDialog(screen)?.options).toEqual([
      { label: "Yes", selected: true },
      { label: "Yes, and don't ask again for npm test", selected: false },
      { label: "No, and tell Claude what to do differently", selected: false },
    ]);
  });

  it("reads a highlight in the middle, with options above and below it", () => {
    const screen = [" Pick one", "", "   Alpha", " ❯ Beta", "   Gamma", "", " Enter to select"].join("\n");
    expect(parseScreenDialog(screen)?.options).toEqual([
      { label: "Alpha", selected: false },
      { label: "Beta", selected: true },
      { label: "Gamma", selected: false },
    ]);
  });

  it("copes with windows line ends and trailing spaces", () => {
    const screen = folderDialog(0).replace(/\n/g, "  \r\n");
    expect(parseScreenDialog(screen)?.options.map((o) => o.label)).toEqual(["No, exit", "Yes, add it"]);
  });

  it("is not a dialog when the worker is at its normal prompt", () => {
    const screen = ["⏺ Reading 1 file…", "✳ Working…", RULE, "❯ ", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt"].join("\n");
    expect(parseScreenDialog(screen)).toBeNull();
  });

  it("is not a dialog when the words are only quoted in the conversation above the end of the screen", () => {
    const screen = [folderDialog(0), "", "⏺ I saw a dialog saying Enter to confirm", "✳ Working…", RULE, "❯ ", RULE, "  ⏵⏵ auto mode on"].join("\n");
    expect(parseScreenDialog(screen)).toBeNull();
  });

  it("is not a dialog without a highlighted option, or with more than one block of options it cannot read", () => {
    expect(parseScreenDialog([" Some notice", "", " Enter to confirm · Esc to cancel"].join("\n"))).toBeNull();
    expect(parseScreenDialog([" Pick", "   Alpha", "   Beta", " Enter to confirm"].join("\n"))).toBeNull();
  });

  it("is not a dialog when a line between the highlight and the key hint is not in the same column as the options", () => {
    const screen = [" Pick one", " ❯ Alpha", "     a description that belongs to Alpha", "   Beta", " Enter to confirm"].join("\n");
    expect(parseScreenDialog(screen)).toBeNull();
  });

  it("is not a dialog with a single option, with two options of the same name, or with more than nine", () => {
    expect(parseScreenDialog([" Only one", " ❯ Alpha", " Enter to confirm"].join("\n"))).toBeNull();
    expect(parseScreenDialog([" Same", " ❯ Alpha", "   Alpha", " Enter to confirm"].join("\n"))).toBeNull();
    const ten = ["❯ one", ...["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].map((o) => `  ${o}`)];
    expect(parseScreenDialog([" Many", ...ten, " Enter to confirm"].join("\n"))).toBeNull();
    const nine = ["❯ one", ...["two", "three", "four", "five", "six", "seven", "eight", "nine"].map((o) => `  ${o}`)];
    expect(parseScreenDialog([" Nine", ...nine, " Enter to confirm"].join("\n"))?.options).toHaveLength(9);
  });

  it("still reads the dialog when a line follows the key hint, such as a notice, but not when several do", () => {
    expect(parseScreenDialog(`${folderDialog(0)}\n  ✔ Update installed · Restart to apply\n`)?.options).toHaveLength(2);
    expect(parseScreenDialog(`${folderDialog(0)}\n  ✔ Update installed\n  one more\n  and another\n`)).toBeNull();
  });

  it("does not take a highlight from far up the screen, such as an old prompt line, for the dialog's", () => {
    const far = ["❯ an old prompt line", ...Array.from({ length: 14 }, (_, i) => ` line ${i}`), "   Alpha", "   Beta", " Enter to confirm"].join("\n");
    expect(parseScreenDialog(far)).toBeNull();
  });

  it("keeps what it says to a bounded number of characters, however long its lines are", () => {
    const body = Array.from({ length: 20 }, (_, i) => ` ${"y".repeat(300)} ${i}`);
    const dialog = parseScreenDialog([...body, "", " ❯ Yes", "   No", "", " Enter to confirm"].join("\n"));
    expect(dialog?.text.length).toBe(4000);
  });

  it("keeps what it says to a bounded size", () => {
    const body = Array.from({ length: 80 }, (_, i) => ` ${"x".repeat(100)} ${i}`);
    const screen = [...body, "", " ❯ Yes", "   No", "", " Enter to confirm"].join("\n");
    const dialog = parseScreenDialog(screen);
    expect(dialog?.text.split("\n").length).toBeLessThanOrEqual(30);
    expect(dialog?.text.length).toBeLessThanOrEqual(4000);
  });

  it("gives nothing for an empty screen", () => {
    expect(parseScreenDialog("")).toBeNull();
    expect(parseScreenDialog("\n\n  \n")).toBeNull();
  });
});
