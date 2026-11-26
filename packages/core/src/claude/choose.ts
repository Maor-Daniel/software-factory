import { FactoryError } from "../errors";
import type { ScreenKey } from "../missions/types";
import type { ScreenDialog } from "./screen";

/** How often, and how many times, the screen is looked at after a key press to see the highlight move. Claude Code redraws within a moment. */
const HIGHLIGHT_LOOKS = 8;
const HIGHLIGHT_WAIT_MS = 150;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface ChooseOptions {
  /** Reads the dialog on screen right now, or null when there is none. */
  read(): Promise<ScreenDialog | null>;
  /** Presses one key in the window. */
  press(key: ScreenKey): Promise<void>;
  /** The dialog and the option as the person was shown them. */
  dialogId: string;
  option: string;
  /** Whose screen it is, for the words of an error: "worker" or "first mate". */
  owner?: string;
  /** Waits between looks. Tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Chooses the option of a Claude Code dialog that the person clicked. The highlight is moved there one key at a time, with a look at the screen
 * after each, and Enter is pressed only once the highlight is on that option. Dialogs open with the cursor on the safe choice, such as "No, exit",
 * so a press of Enter alone would be the wrong answer. If the screen is no longer the one that was shown, or does not move as expected,
 * nothing is chosen. Whoever calls it makes sure two choices on one window never run at once.
 */
export async function chooseDialogOption(opts: ChooseOptions): Promise<void> {
  const owner = opts.owner ?? "worker";
  const changed = () => new FactoryError("pipeline-invalid", `The ${owner}'s screen has changed. Look at it again before you choose`);
  let dialog = await opts.read();
  if (!dialog || dialog.id !== opts.dialogId) throw changed();
  const target = dialog.options.findIndex((o) => o.label === opts.option);
  if (target < 0) throw changed();
  let at = dialog.options.findIndex((o) => o.selected);
  while (at !== target) {
    const step = target > at ? 1 : -1;
    await opts.press(step > 0 ? "Down" : "Up");
    dialog = await waitForHighlight(opts, at + step);
    if (!dialog) throw new FactoryError("pipeline-invalid", `The ${owner}'s screen did not move as expected, so nothing was chosen`);
    at += step;
  }
  await opts.press("Enter");
}

/** The dialog once its highlight is on the option expected, or null when it did not get there after a few looks. */
async function waitForHighlight(opts: ChooseOptions, expected: number): Promise<ScreenDialog | null> {
  for (let look = 1; look <= HIGHLIGHT_LOOKS; look++) {
    const dialog = await opts.read();
    if (dialog?.id === opts.dialogId && dialog.options.findIndex((o) => o.selected) === expected) return dialog;
    if (look < HIGHLIGHT_LOOKS) await (opts.sleep ?? wait)(HIGHLIGHT_WAIT_MS);
  }
  return null;
}
