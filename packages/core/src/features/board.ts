import type { CritiqueRun } from "./schema";
import { MAX_PICKED, PICK_SCHEMA, CRITIQUE_SEVERITIES } from "./schema";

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
`.trim();

/** Static, never built from the findings: the data it reads is in attributes of the form, which are escaped. */
const SCRIPT = `
(function () {
  var form = document.getElementById("pick");
  var count = document.getElementById("count");
  var state = document.getElementById("state");
  var go = document.getElementById("go");
  var RUN = form.getAttribute("data-run");
  var MAX = Number(form.getAttribute("data-max"));
  var sent = false;
  function ids() { return Array.prototype.map.call(form.querySelectorAll("input[name=finding]:checked"), function (i) { return i.value; }); }
  function sync() {
    var n = ids().length;
    count.textContent = n + " selected";
    go.disabled = sent || n === 0;
    if (!sent) state.textContent = n === 0 ? "Nothing selected. Nothing will be sent." : "Selected here only. Not queued yet.";
  }
  form.addEventListener("change", sync);
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var picked = ids();
    if (sent || picked.length === 0) return;
    if (picked.length > MAX) { state.textContent = "Pick at most " + MAX + " findings at a time."; return; }
    var start = form.querySelector("input[name=start]").checked;
    var data = { schema: ${JSON.stringify(PICK_SCHEMA)}, run: RUN, start: start, items: picked };
    var text = "Create fix items for " + picked.length + " picked finding" + (picked.length === 1 ? "" : "s") + (start ? " and start their plans" : "") + ". Context data: " + JSON.stringify(data);
    window.lavish.queuePrompt(text, { tag: "tracked-batch", text: text, element: form, queueKey: "feature-fixes", data: data });
    sent = true;
    go.disabled = true;
    state.textContent = "Queued " + picked.length + ". Press Send to Agent. Nothing reaches the pipeline before that.";
  });
  sync();
})();
`.trim();

const list = (label: string, text: string) => (text.trim() ? `<dt>${label}</dt><dd>${esc(text)}</dd>` : "");

/**
 * The critique as one Lavish page: a summary, a section per feature and a card per finding with a checkbox that shows its id.
 * One form sends the final set once, as a `tracked-batch`. Findings that were already sent stay visible, ticked off and disabled.
 */
export function renderBoard(run: CritiqueRun, project: string): string {
  const all = run.critiques.flatMap((c) => c.findings);
  const bySev = CRITIQUE_SEVERITIES.map((s) => [s, all.filter((f) => f.severity === s).length] as const).filter(([, n]) => n > 0);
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
  return `<!doctype html>
<html lang="en" data-lavish-annotate="off">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Feature critique: ${esc(project)}</title><style>${STYLE}</style></head>
<body><main>
<h1>Feature critique: ${esc(project)}</h1>
<p class="muted">Run <span class="id">${esc(run.id)}</span> at commit <span class="id">${esc(run.commit.slice(0, 12))}</span>. Tick the findings you want fixed. Nothing is sent, and no code changes, until you queue your picks and press Send to Agent.</p>
<div class="strip"><span class="chip">${all.length} finding${all.length === 1 ? "" : "s"}</span>${bySev.map(([s, n]) => `<span class="chip sev-${s}">${n} ${s}</span>`).join("")}<span class="chip">${run.critiques.length} feature${run.critiques.length === 1 ? "" : "s"} reviewed</span></div>
<form id="pick" data-lavish-question="feature-fixes" data-run="${esc(run.id)}" data-max="${MAX_PICKED}">
${sections}
<div class="bar"><div><button id="go" type="submit" disabled>Queue my picks</button><label><input type="checkbox" name="start"> Also start the plan of each new item</label><span id="count" class="chip">0 selected</span><span id="state" class="state muted" role="status" aria-live="polite"></span></div></div>
</form>
</main>
<script>${SCRIPT}</script>
</body></html>
`;
}
