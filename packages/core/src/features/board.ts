import type { CritiqueRun, CritiqueIntent } from "./schema";
import { CRITIQUE_SEVERITIES, INTENT_LIMITS, INTENT_SCHEMA, MAX_ASK_PER_SEND, MAX_PICKED, PICK_SCHEMA } from "./schema";

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const STYLE = `
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#57534e;--card:#fff;--line:#d6d3d1;--accent:#4338ca;--crit:#b91c1c;--high:#c2410c;--med:#a16207;--low:#4d7c0f}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--card:#292524;--line:#44403c;--accent:#a5b4fc;--crit:#fca5a5;--high:#fdba74;--med:#fde047;--low:#bef264}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:56rem;margin:0 auto;padding:1.5rem 1rem 8rem}
h1{font-size:1.4rem;margin:0 0 .25rem}h2{font-size:1.1rem;margin:2rem 0 .25rem}
.muted{color:var(--muted)}
.strip{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}
.chip{border:1px solid var(--line);border-radius:999px;padding:.15rem .7rem;font-size:.85rem}
.card{display:block;background:var(--card);border:1px solid var(--line);border-radius:.6rem;padding:.8rem 1rem;margin:.6rem 0;min-width:0}
.card:has(input:checked){border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.head{display:flex;gap:.6rem;align-items:baseline;flex-wrap:wrap}
.id{font:.8rem ui-monospace,monospace;color:var(--muted)}
.sev{font-weight:700;font-size:.78rem;text-transform:uppercase}
.sev-critical{color:var(--crit)}.sev-high{color:var(--high)}.sev-medium{color:var(--med)}.sev-low{color:var(--low)}
.unverified{font-size:.78rem;border:1px dashed var(--muted);border-radius:.3rem;padding:0 .35rem}
dl{margin:.5rem 0 0}dt{font-weight:600;font-size:.85rem;margin-top:.4rem}dd{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
code,pre{font:.85rem ui-monospace,monospace}
.bar{position:fixed;inset:auto 0 0 0;background:var(--card);border-top:1px solid var(--line);padding:.7rem 1rem}
.bar div{max-width:56rem;margin:0 auto;display:flex;flex-wrap:wrap;gap:.75rem;align-items:center}
button{font:inherit;padding:.45rem 1.1rem;border-radius:.4rem;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}
.state{margin-inline-start:auto}
input[type=checkbox]{inline-size:1.1rem;block-size:1.1rem;flex:none;align-self:center}
.intent{background:var(--card);border:1px solid var(--line);border-radius:.6rem;padding:.8rem 1rem 1rem;margin:1.2rem 0}
.intent h2{margin-top:.2rem}
.field{display:block;margin:.9rem 0 0}
.field>.lbl{display:block;font-weight:600;font-size:.88rem;margin-bottom:.25rem}
.field small{display:block;margin-top:.2rem;color:var(--muted)}
textarea,input[type=text]{display:block;width:100%;font:inherit;padding:.45rem .6rem;border:1px solid var(--line);border-radius:.4rem;background:var(--bg);color:var(--fg)}
textarea{min-height:5rem;resize:vertical}
.row{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin-top:1rem}
.row label{display:flex;gap:.5rem;align-items:center}
details.update{margin-top:.9rem}
details.update>summary{cursor:pointer;font-weight:600}
`.trim();

/**
 * Static, never built from the findings or the intent: the data it reads is in attributes of the forms, which are escaped.
 * Each form queues exactly one prompt for its final answer: a short label, and the data as the prompt's `data`, which Lavish writes after the label as `Context data:` and the JSON.
 * The label never carries the data itself, or the prompt would hold it twice. The pick form is sent once, and the intent form may be queued again, which replaces the unsent answer.
 */
const SCRIPT = `
(function () {
  var pickForm = document.getElementById("pick");
  if (pickForm) {
    var count = document.getElementById("count");
    var state = document.getElementById("state");
    var go = document.getElementById("go");
    var RUN = pickForm.getAttribute("data-run");
    var MAX = Number(pickForm.getAttribute("data-max"));
    var sent = false;
    var ids = function () { return Array.prototype.map.call(pickForm.querySelectorAll("input[name=finding]:checked"), function (i) { return i.value; }); };
    var sync = function () {
      var n = ids().length;
      count.textContent = n + " selected";
      go.disabled = sent || n === 0;
      if (!sent) state.textContent = n === 0 ? "Nothing selected. Nothing will be sent." : "Selected here only. Not queued yet.";
    };
    pickForm.addEventListener("change", sync);
    pickForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var picked = ids();
      if (sent || picked.length === 0) return;
      if (picked.length > MAX) { state.textContent = "Pick at most " + MAX + " findings at a time."; return; }
      var start = pickForm.querySelector("input[name=start]").checked;
      var data = { schema: ${JSON.stringify(PICK_SCHEMA)}, run: RUN, start: start, items: picked };
      var text = "Create fix items for " + picked.length + " picked finding" + (picked.length === 1 ? "" : "s") + (start ? " and start their plans" : "");
      window.lavish.queuePrompt(text, { tag: "tracked-batch", text: text, element: pickForm, queueKey: "feature-fixes", data: data });
      sent = true;
      go.disabled = true;
      state.textContent = "Queued " + picked.length + ". Press Send to Agent. Nothing reaches the pipeline before that.";
    });
    sync();
  }

  var intentForm = document.getElementById("intent");
  if (intentForm) {
    var istate = document.getElementById("intent-state");
    var igo = document.getElementById("intent-go");
    var again = intentForm.querySelector("input[name=rereview]");
    var first = intentForm.getAttribute("data-mode") === "first";
    var MAX_ASK = ${MAX_ASK_PER_SEND};
    var lines = function (v) { return v.split("\\n").map(function (l) { return l.trim(); }).filter(function (l) { return l !== ""; }); };
    var label = function () { igo.textContent = first ? "Queue my answers" : again && again.checked ? "Queue my intent and review again" : "Queue my update"; };
    intentForm.addEventListener("change", label);
    intentForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var asks = lines(intentForm.elements["ask"].value);
      if (asks.length > MAX_ASK) { istate.textContent = "Ask at most " + MAX_ASK + " questions at a time."; return; }
      var answers = Array.prototype.map.call(intentForm.querySelectorAll("input[data-question]"), function (i) { return { id: i.getAttribute("data-question"), answer: i.value.trim() }; });
      var data = { schema: ${JSON.stringify(INTENT_SCHEMA)}, run: intentForm.getAttribute("data-run"), goal: intentForm.elements["goal"].value.trim(), details: intentForm.elements["details"].value.trim(), answers: answers, ask: asks, rereview: !!(again && again.checked) };
      var text = "Use my intent" + (asks.length ? " and answer my " + asks.length + " question" + (asks.length === 1 ? "" : "s") : "") + (data.rereview ? ", then review again" : first ? ", then start the reviews" : "");
      window.lavish.queuePrompt(text, { tag: "choice", text: text, element: intentForm, queueKey: "feature-intent", data: data });
      istate.textContent = first ? "Queued. Press Send to Agent. The reviews start after that." : "Queued. Press Send to Agent. Nothing changes before that.";
    });
    label();
  }
})();
`.trim();

const list = (label: string, text: string) => (text.trim() ? `<dt>${label}</dt><dd>${esc(text)}</dd>` : "");

// ---- the intent --------------------------------------------------------------------------------------------------------

/** The form that sends the person's intent. `first` is before the reviews, where the critiquer's guesses are the starting answers. After them it holds what the person already sent. */
function intentForm(run: CritiqueRun, i: CritiqueIntent, first: boolean): string {
  const questions = i.questions
    .map((q) => {
      const value = first ? q.answer || q.guess : q.answer;
      // Before the reviews the field already holds the critiquer's guess, so the guess is not said again. Later it holds what the person answered, and the guess is what was assumed where they did not.
      const hint = first || !q.guess ? "Your answer" : `No answer, so the critiquer assumes: ${q.guess}`;
      return `<label class="field"><span class="lbl">${esc(q.question)}</span><input type="text" dir="auto" data-question="${esc(q.id)}" maxlength="${INTENT_LIMITS.answer}" value="${esc(value)}" placeholder="${esc(hint)}">${first || !q.guess ? "" : `<small>The critiquer would assume: ${esc(q.guess)}</small>`}</label>`;
    })
    .join("\n");
  return [
    `<form id="intent" data-lavish-question="feature-intent" data-run="${esc(run.id)}" data-mode="${first ? "first" : "update"}">`,
    `<label class="field"><span class="lbl">What you are trying to achieve</span><textarea name="goal" dir="auto" rows="4" maxlength="${INTENT_LIMITS.goal}"${first ? " required" : ""}>${esc(i.goal)}</textarea><small>${first ? "The critiquer's best guess from the code. Correct it, so every review is measured against your goal." : "Leave it empty to keep the goal as it is."}</small></label>`,
    `<label class="field"><span class="lbl">Anything else it should know</span><textarea name="details" dir="auto" rows="3" maxlength="${INTENT_LIMITS.details}" placeholder="Who uses it, what already annoys you, constraints, what is out of scope">${esc(i.details)}</textarea></label>`,
    questions ? `<h3>The critiquer's questions</h3>\n${questions}` : "",
    `<label class="field"><span class="lbl">Your own questions</span><textarea name="ask" dir="auto" rows="3" placeholder="One question per line, at most ${MAX_ASK_PER_SEND}"></textarea><small>A read-only run answers them from the code${first ? " before the reviews start" : ""}. The answers are kept with the run.</small></label>`,
    `<div class="row">`,
    first ? "" : `<label><input type="checkbox" name="rereview"> Review these features again with this intent (starts a new run)</label>`,
    `<button id="intent-go" type="submit">${first ? "Queue my answers" : "Queue my update"}</button>`,
    `<span id="intent-state" class="muted" role="status" aria-live="polite"></span>`,
    `</div>`,
    first ? "" : `<p class="muted">The goal, details and answers above are used only when you review again. Questions are answered either way.</p>`,
    `</form>`,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** What the person sent, as the reviews read it. */
function intentSummary(i: CritiqueIntent): string {
  const answered = i.questions.filter((q) => q.answer).map((q) => list(esc(q.question), q.answer));
  const asked = i.asked.map((a) => list(`You asked: ${esc(a.question)}`, a.status === "pending" ? "Being answered..." : a.status === "failed" ? `Could not be answered: ${a.error ?? "unknown error"}` : a.answer));
  return `<dl>${list("End goal", i.goal)}${list("More from you", i.details)}${answered.join("")}${asked.join("")}</dl>`;
}

function intentSection(run: CritiqueRun): string {
  const i = run.intent;
  if (!i) return "";
  if (i.status === "preparing") return `<section class="intent"><h2>Your intent</h2><p class="muted">The critiquer is reading the code to prepare its questions. This takes a minute or two. Open this page again when the factory says they are ready.</p></section>`;
  if (i.status === "failed") return `<section class="intent"><h2>Your intent</h2><p class="muted">The questions could not be prepared: ${esc(i.error ?? "unknown error")}. Retry them, or review without them, in the factory.</p></section>`;
  if (i.status === "awaiting") {
    return `<section class="intent"><h2>Before the reviews start</h2><p class="muted">A review is only useful against the right goal. Check the goal the critiquer guessed from the code, answer its questions, and ask your own. Nothing is reviewed until you queue your answers and press Send to Agent.</p>\n${intentForm(run, i, true)}</section>`;
  }
  const lead =
    i.status === "skipped"
      ? "The reviews were made on a goal the critiquer assumed, which each review states in its scope. Tell it what you are trying to achieve, and review again."
      : "The reviews were measured against this. Change it, ask more, or review again with a new goal.";
  return `<section class="intent"><h2>Your intent</h2><p class="muted">${lead}</p>${intentSummary(i)}<details class="update"><summary>Change or ask more</summary>\n${intentForm(run, i, false)}</details></section>`;
}

// ---- the page ----------------------------------------------------------------------------------------------------------

/**
 * The critique as one Lavish page: the person's intent, a summary, a section per feature and a card per finding with a checkbox that shows its id.
 * Before the reviews the page holds only the intent form. The pick form sends the final set once, as a `tracked-batch`. Findings that were already sent stay visible, ticked off and disabled.
 */
export function renderBoard(run: CritiqueRun, project: string): string {
  const all = run.critiques.flatMap((c) => c.findings);
  const bySev = CRITIQUE_SEVERITIES.map((s) => [s, all.filter((f) => f.severity === s).length] as const).filter(([, n]) => n > 0);
  const showFindings = !run.intent || run.critiques.some((c) => c.status === "done");
  const sections = run.critiques
    .map((c) => {
      const head = `<h2>${esc(c.title)} <span class="id">${esc(c.feature)}</span></h2>`;
      if (c.status === "failed") return `${head}<p class="muted">This review failed: ${esc(c.error ?? "unknown error")}. Retry it in the factory.</p>`;
      if (c.status !== "done") return `${head}<p class="muted">Not finished yet.</p>`;
      const scope = c.scope ? `<p class="muted">${esc(c.scope)}</p>` : "";
      if (c.findings.length === 0) return `${head}${scope}<p>No findings.</p>`;
      const cards = c.findings
        .map((f) => {
          const item = run.sent[f.id];
          return `<label class="card"><span class="head"><input type="checkbox" name="finding" value="${esc(f.id)}"${item ? " disabled" : ""}> <span class="sev sev-${f.severity}">${f.severity}</span> <strong>${esc(f.title)}</strong> <span class="id">${esc(f.id)}</span>${f.verified ? "" : ' <span class="unverified">Unverified suspicion</span>'}${item ? ` <span class="id">already sent as ${esc(item)}</span>` : ""}</span><dl>${list("Evidence", f.evidence || "None given")}${list("Why it matters", f.why)}${list("Suggested fix", f.fix)}</dl></label>`;
        })
        .join("\n");
      return `${head}${scope}${cards}`;
    })
    .join("\n");
  const findings = showFindings
    ? `<p class="muted">Run <span class="id">${esc(run.id)}</span> at commit <span class="id">${esc(run.commit.slice(0, 12))}</span>${run.from ? `, made from <span class="id">${esc(run.from)}</span> with a changed intent` : ""}. Tick the findings you want fixed. Nothing is sent, and no code changes, until you queue your picks and press Send to Agent.</p>
<div class="strip"><span class="chip">${all.length} finding${all.length === 1 ? "" : "s"}</span>${bySev.map(([s, n]) => `<span class="chip sev-${s}">${n} ${s}</span>`).join("")}<span class="chip">${run.critiques.length} feature${run.critiques.length === 1 ? "" : "s"} reviewed</span></div>
<form id="pick" data-lavish-question="feature-fixes" data-run="${esc(run.id)}" data-max="${MAX_PICKED}">
${sections}
<div class="bar"><div><button id="go" type="submit" disabled>Queue my picks</button><label><input type="checkbox" name="start"> Also start the plan of each new item</label><span id="count" class="chip">0 selected</span><span id="state" class="state muted" role="status" aria-live="polite"></span></div></div>
</form>`
    : run.intent?.status === "confirmed"
      ? `<p class="muted">The reviews are running. This page shows their findings when they have all finished.</p>`
      : "";
  return `<!doctype html>
<html lang="en" data-lavish-annotate="off">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Feature critique: ${esc(project)}</title><style>${STYLE}</style></head>
<body><main>
<h1>Feature critique: ${esc(project)}</h1>
${intentSection(run)}
${findings}
</main>
<script>${SCRIPT}</script>
</body></html>
`;
}
