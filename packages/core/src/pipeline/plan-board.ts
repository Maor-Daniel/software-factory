/**
 * The decision form every plan board carries, so approving a plan and asking about it are structured answers and never typed words.
 *
 * firstmate's Lavish adapter (`fm-procevent-lavish.sh answers`) reads only prompts tagged `choice`, and it drops the whole row when the
 * context data is off-contract. So this form follows that contract exactly: a `question` key of letters, digits, `.`, `_`, `-` (the task id),
 * a `selection` that is one of the three answers, and a `note` of at most 512 characters.
 */
export const PLAN_BOARD_ANSWERS = ["approve", "changes", "question"] as const;
export type PlanBoardAnswer = (typeof PLAN_BOARD_ANSWERS)[number];

/** The adapter drops a row whose note is longer than this, so the form must never send more. */
export const PLAN_BOARD_NOTE_MAX = 512;

const KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Accepts only a key the adapter will read, so a hostile or odd id cannot break out of the markup or the script. */
export function isPlanBoardKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

const STYLE = `
.plan-decision{max-width:42rem;margin:2rem auto;padding:1rem 1.25rem;border:1px solid currentColor;border-radius:.5rem;font:inherit}
.plan-decision fieldset{border:0;margin:0;padding:0}
.plan-decision legend{font-weight:600;margin-block-end:.5rem;padding:0}
.plan-decision label{display:flex;gap:.5rem;align-items:baseline;margin-block:.35rem}
.plan-decision textarea{display:block;box-sizing:border-box;inline-size:100%;min-block-size:5rem;margin-block-start:.5rem;font:inherit}
.plan-decision button{margin-block-start:.75rem;font:inherit;padding:.4rem 1rem}
.plan-decision [data-plan-status]{margin-block-start:.5rem}
.plan-decision [hidden]{display:none}
`.trim();

/**
 * The handler that runs on submit. It queues exactly one prompt for the final answer, and a typed word is never an approval:
 * the textarea is a comment, and a change request or a question without text is refused.
 */
function script(taskId: string): string {
  return `
(function () {
  var form = document.currentScript.previousElementSibling;
  var KEY = ${JSON.stringify(taskId)};
  var MAX = ${PLAN_BOARD_NOTE_MAX};
  var LABELS = { approve: "Approve the plan", changes: "Request changes", question: "Ask a question" };
  var note = form.querySelector("textarea");
  var status = form.querySelector("[data-plan-status]");
  var done = false;
  function sync() {
    var picked = form.querySelector("input[name=answer]:checked");
    note.required = !!picked && picked.value !== "approve";
  }
  form.addEventListener("change", sync);
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (done) return;
    var picked = form.querySelector("input[name=answer]:checked");
    if (!picked) { status.textContent = "Pick Approve, Request changes or Ask a question first."; return; }
    var answer = picked.value;
    var text = note.value.trim().slice(0, MAX);
    if (answer !== "approve" && !text) { status.textContent = "Write your " + (answer === "changes" ? "change request" : "question") + " first."; note.focus(); return; }
    var label = LABELS[answer] + (text ? ": " + text : "");
    window.lavish.queuePrompt(label, {
      tag: "choice",
      text: label.slice(0, MAX),
      element: form,
      queueKey: "plan-decision",
      data: { schema: "fm-bearings-answer.v1", question: KEY, selection: answer, note: answer === "approve" ? "" : text }
    });
    done = answer === "approve";
    status.textContent = done ? "Approval queued. Press Send to Agent." : "Queued. Press Send to Agent.";
  });
  sync();
})();
`.trim();
}

/**
 * The form a plan board includes verbatim, for `taskId` (the plan task's id, which is the answer's key).
 * It works left to right and right to left: spacing uses logical properties and the comment box picks its own direction.
 */
export function planBoardForm(taskId: string): string {
  if (!isPlanBoardKey(taskId)) throw new Error(`plan board key is not usable: ${JSON.stringify(taskId)}`);
  return [
    `<style>${STYLE}</style>`,
    `<form class="plan-decision" data-lavish-question="plan-decision">`,
    `  <fieldset>`,
    `    <legend>Your decision on this plan</legend>`,
    `    <label><input type="radio" name="answer" value="approve"> Approve: build it as written</label>`,
    `    <label><input type="radio" name="answer" value="changes"> Request changes: the plan needs to change first</label>`,
    `    <label><input type="radio" name="answer" value="question"> Ask a question: answer me before I decide</label>`,
    `  </fieldset>`,
    `  <textarea name="note" dir="auto" maxlength="${PLAN_BOARD_NOTE_MAX}" placeholder="Comment (required for changes or a question)"></textarea>`,
    `  <button type="submit">Queue my decision</button>`,
    `  <div data-plan-status role="status" aria-live="polite"></div>`,
    `</form>`,
    `<script>${script(taskId)}</script>`,
  ].join("\n");
}
