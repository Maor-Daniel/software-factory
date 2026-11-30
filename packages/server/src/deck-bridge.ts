/**
 * The page the person reviews is the worker's own file, and it has to run: its one script shows one slide at a time and scales it.
 * This small script is the factory's own and is added to it, so the review page can ask for a slide by number and learn which slides there
 * are. It talks to the page that framed it and nothing else, and the page it is in has no origin, no storage and no way to reach a network.
 */
export const BRIDGE_SCRIPT = `(function () {
  var parent = window.parent;
  if (parent === window) return;
  var deck = document.querySelector(".deck") || document.body;
  var slides = [].slice.call(document.querySelectorAll(".slide"));
  function title(s) {
    var h = s.querySelector("h1,h2,h3,[data-title]");
    var t = h ? (h.getAttribute("data-title") || h.textContent) : "";
    return String(t || "").replace(/\\s+/g, " ").trim().slice(0, 140);
  }
  function current() {
    for (var k = 0; k < slides.length; k++) if (slides[k].classList.contains("on")) return k;
    return 0;
  }
  function say(extra) {
    var msg = { factory: "deck", index: current(), total: slides.length, grid: deck.classList.contains("grid"), flat: deck.classList.contains("flat") };
    for (var key in extra) msg[key] = extra[key];
    parent.postMessage(msg, "*");
  }
  function go(n) {
    if (!slides.length) return;
    var i = Math.max(0, Math.min(slides.length - 1, n | 0));
    deck.classList.remove("grid");
    slides.forEach(function (s, k) { s.classList.toggle("on", k === i); });
    try { history.replaceState(null, "", "#" + (i + 1)); } catch (e) {}
    say({});
  }
  window.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    var m = e.data;
    if (!m || m.factory !== "review") return;
    if (m.op === "go") go(m.index);
    else if (m.op === "grid") { deck.classList.toggle("grid", !!m.on); if (!m.on) go(current()); else say({}); }
    else if (m.op === "flat") { deck.classList.toggle("flat", !!m.on); say({}); }
    else if (m.op === "hello") say({ slides: slides.map(function (s, k) { return { id: s.getAttribute("data-id") || String(k + 1), title: title(s) }; }) });
  });
  window.addEventListener("keydown", function () { setTimeout(function () { say({}); }, 0); });
  document.addEventListener("click", function () { setTimeout(function () { say({}); }, 0); });
  say({ slides: slides.map(function (s, k) { return { id: s.getAttribute("data-id") || String(k + 1), title: title(s) }; }) });
})();`;

/** The deck with the bridge added before the end of the body, or at the end when there is no body tag. */
export function withBridge(html: string): string {
  const tag = `<script>${BRIDGE_SCRIPT}</script>`;
  const at = html.toLowerCase().lastIndexOf("</body>");
  return at === -1 ? html + tag : html.slice(0, at) + tag + html.slice(at);
}

/**
 * What a deck page may do when it runs. Scripts and styles are its own and inline, pictures and fonts are inline, and nothing else loads:
 * no request, no form, no navigation of the page that framed it. The `sandbox` directive gives it an origin of nothing even if it is opened on its own.
 */
export const DECK_RUN_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
