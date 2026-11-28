import { describe, expect, it } from "vitest";
import { type ScreenKey, chooseDialogOption, parseScreenDialog } from "../src";

const RULE = "─".repeat(50);

function pane(options: string[], selected: number): string {
  return [RULE, " Adding a new directory:", " /home/example/inbox", "", ...options.map((o, i) => (i === selected ? ` ❯ ${o}` : `   ${o}`)), "", " Enter to confirm · Esc to cancel"].join("\n");
}

/** A window that behaves like the dialog: Down and Up move the highlight, Enter chooses. */
function window(options: string[], selected: number) {
  const state = { selected, text: pane(options, selected), keys: [] as ScreenKey[], chosen: null as string | null, reads: 0 };
  return {
    state,
    read: async () => {
      state.reads++;
      return parseScreenDialog(state.text);
    },
    press: async (key: ScreenKey) => {
      state.keys.push(key);
      if (key === "Down") state.selected = Math.min(options.length - 1, state.selected + 1);
      if (key === "Up") state.selected = Math.max(0, state.selected - 1);
      if (key === "Enter") {
        state.chosen = options[state.selected] ?? null;
        state.text = "working";
      } else {
        state.text = pane(options, state.selected);
      }
    },
  };
}

const OPTIONS = ["No, exit", "Yes, add it"];
const noSleep = async () => {};
const idOf = (w: ReturnType<typeof window>) => parseScreenDialog(w.state.text)?.id ?? "";

describe("chooseDialogOption", () => {
  it("moves the highlight to the chosen option and then presses Enter", async () => {
    const w = window(OPTIONS, 0);
    await chooseDialogOption({ read: w.read, press: w.press, dialogId: idOf(w), option: "Yes, add it", sleep: noSleep });
    expect(w.state.keys).toEqual(["Down", "Enter"]);
    expect(w.state.chosen).toBe("Yes, add it");
  });

  it("presses only Enter when the highlight is already there, and moves up when the option is above it", async () => {
    const same = window(OPTIONS, 1);
    await chooseDialogOption({ read: same.read, press: same.press, dialogId: idOf(same), option: "Yes, add it", sleep: noSleep });
    expect(same.state.keys).toEqual(["Enter"]);

    const up = window(["Yes", "Yes, and do not ask again", "No"], 2);
    await chooseDialogOption({ read: up.read, press: up.press, dialogId: idOf(up), option: "Yes", sleep: noSleep });
    expect(up.state.keys).toEqual(["Up", "Up", "Enter"]);
    expect(up.state.chosen).toBe("Yes");
  });

  it("looks at the screen after each key, so Enter comes only after the highlight was seen on the chosen option", async () => {
    const w = window(["One", "Two", "Three"], 0);
    await chooseDialogOption({ read: w.read, press: w.press, dialogId: idOf(w), option: "Three", sleep: noSleep });
    expect(w.state.keys).toEqual(["Down", "Down", "Enter"]);
    expect(w.state.reads).toBeGreaterThanOrEqual(3);
  });

  it("presses nothing when the screen is not the one that was shown, or the option is not on it", async () => {
    const w = window(OPTIONS, 0);
    const id = idOf(w);
    await expect(chooseDialogOption({ read: w.read, press: w.press, dialogId: "0".repeat(12), option: "Yes, add it", sleep: noSleep })).rejects.toMatchObject({
      code: "pipeline-invalid",
      message: "The worker's screen has changed. Look at it again before you choose",
    });
    await expect(chooseDialogOption({ read: w.read, press: w.press, dialogId: id, option: "Yes, add everything", sleep: noSleep })).rejects.toMatchObject({ code: "pipeline-invalid" });
    w.state.text = "working";
    await expect(chooseDialogOption({ read: w.read, press: w.press, dialogId: id, option: "Yes, add it", sleep: noSleep })).rejects.toMatchObject({ message: expect.stringContaining("screen has changed") });
    expect(w.state.keys).toEqual([]);
  });

  it("does not press Enter when the highlight does not move, or lands somewhere else, or another dialog took its place", async () => {
    const stuck = window(OPTIONS, 0);
    stuck.press = async (key) => void stuck.state.keys.push(key); // the screen ignores keys
    await expect(chooseDialogOption({ read: stuck.read, press: stuck.press, dialogId: idOf(stuck), option: "Yes, add it", sleep: noSleep })).rejects.toMatchObject({
      message: expect.stringContaining("did not move"),
    });
    expect(stuck.state.keys).toEqual(["Down"]);
    expect(stuck.state.reads).toBe(1 + 8);

    const jump = window(["One", "Two", "Three"], 0);
    jump.press = async (key) => {
      jump.state.keys.push(key);
      jump.state.text = pane(["One", "Two", "Three"], 2);
    };
    await expect(chooseDialogOption({ read: jump.read, press: jump.press, dialogId: idOf(jump), option: "Two", sleep: noSleep })).rejects.toMatchObject({ message: expect.stringContaining("did not move") });
    expect(jump.state.keys).toEqual(["Down"]);

    const swap = window(OPTIONS, 0);
    swap.press = async (key) => {
      swap.state.keys.push(key);
      swap.state.text = pane(["Deny", "Allow"], 1);
    };
    await expect(chooseDialogOption({ read: swap.read, press: swap.press, dialogId: idOf(swap), option: "Yes, add it", sleep: noSleep })).rejects.toMatchObject({ code: "pipeline-invalid" });
    expect(swap.state.keys).toEqual(["Down"]);
  });

  it("waits for a slow redraw, and names whose screen it is in what it says", async () => {
    const w = window(OPTIONS, 0);
    const press = w.press;
    let late = 0;
    w.press = async (key) => {
      await press(key);
      w.state.text = pane(OPTIONS, 0); // still shows the old highlight for now
    };
    const read = w.read;
    w.read = async () => {
      if (w.state.keys.length === 1 && late++ === 3) w.state.text = pane(OPTIONS, 1);
      return read();
    };
    await chooseDialogOption({ read: w.read, press: w.press, dialogId: idOf(w), option: "Yes, add it", sleep: noSleep });
    expect(w.state.keys).toEqual(["Down", "Enter"]);

    const gone = window(OPTIONS, 0);
    gone.state.text = "working";
    await expect(chooseDialogOption({ read: gone.read, press: gone.press, dialogId: "x", option: "Yes", owner: "first mate", sleep: noSleep })).rejects.toMatchObject({
      message: expect.stringContaining("first mate's screen has changed"),
    });
  });
});
