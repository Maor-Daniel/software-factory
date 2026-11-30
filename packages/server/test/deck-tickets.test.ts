import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { TICKET_TTL_MS, DeckTickets } from "../src/deck-tickets";
import { BRIDGE_SCRIPT, DECK_RUN_CSP, withBridge } from "../src/deck-bridge";

describe("deck tickets", () => {
  it("open exactly the file they were issued for", () => {
    const t = new DeckTickets();
    expect(t.verify(t.issue({ deck: "d1", file: "final/deck.html" }))).toEqual({ deck: "d1", file: "final/deck.html" });
  });

  it("expire after the time to live", () => {
    let now = 1_000;
    const t = new DeckTickets(() => now);
    const ticket = t.issue({ deck: "d", file: "f.html" });
    now += TICKET_TTL_MS - 1;
    expect(t.verify(ticket)).not.toBeNull();
    now += 2;
    expect(t.verify(ticket)).toBeNull();
  });

  it("refuse a forged, altered, foreign or malformed ticket", () => {
    const a = new DeckTickets();
    const b = new DeckTickets();
    const ticket = a.issue({ deck: "d", file: "f.html" });
    const [body, sig] = ticket.split(".") as [string, string];
    const other = Buffer.from(JSON.stringify({ d: "x", f: "f.html", e: Date.now() + 60_000 })).toString("base64url");
    for (const bad of [b.verify(ticket), a.verify(`${other}.${sig}`), a.verify(`${body}.`), a.verify(body), a.verify(`${ticket}.x`), a.verify(""), a.verify("a.b")]) expect(bad).toBeNull();
  });
});

describe("deck bridge", () => {
  it("is added after the whole deck, even when a comment mentions the end of the body", () => {
    for (const html of ["<body><p>x</p></body></html>", "<p>x</p>", "<body>a</body><!-- </body> -->"]) {
      const out = withBridge(html);
      expect(out.startsWith(html)).toBe(true);
      expect(out).toBe(`${html}<script>${BRIDGE_SCRIPT}</script>`);
    }
  });

  it("answers the page that framed it, ignores any other sender, and sends only to its parent", () => {
    const classes = () => {
      const set = new Set<string>();
      return { add: (c: string) => set.add(c), contains: (c: string) => set.has(c), remove: (c: string) => set.delete(c), toggle: (c: string, on: boolean) => (on ? set.add(c) : set.delete(c)) };
    };
    const slide = (id: string) => ({ classList: classes(), getAttribute: (n: string) => (n === "data-id" ? id : null), querySelector: () => null });
    const slides = [slide("a"), slide("b"), slide("c")];
    slides[0]?.classList.add("on");
    const deck = { classList: classes() };
    const sent: unknown[] = [];
    const parent = { postMessage: (m: unknown) => sent.push(m) };
    let listener: (e: { source: unknown; data: unknown }) => void = () => {};
    const win: Record<string, unknown> = { parent, addEventListener: (t: string, f: typeof listener) => { if (t === "message") listener = f; } };
    win.window = win;
    vm.runInNewContext(BRIDGE_SCRIPT, {
      window: win,
      document: { querySelector: () => deck, querySelectorAll: () => slides, addEventListener: () => {}, body: deck },
      history: { replaceState: () => {} },
      setTimeout: () => 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ factory: "deck", index: 0, total: 3, slides: [{ id: "a" }, { id: "b" }, { id: "c" }] });
    sent.length = 0;

    listener({ source: { postMessage: () => {} }, data: { factory: "review", op: "go", index: 2 } });
    expect(sent).toEqual([]);
    expect(slides[2]?.classList.contains("on")).toBe(false);

    listener({ source: parent, data: { factory: "review", op: "go", index: 2 } });
    expect(sent).toEqual([expect.objectContaining({ index: 2, total: 3 })]);
    expect(slides[2]?.classList.contains("on")).toBe(true);
    expect(slides[0]?.classList.contains("on")).toBe(false);
  });

  it("runs the deck with no origin and no way to load or send anything", () => {
    const directives = new Map(DECK_RUN_CSP.split(";").map((d) => d.trim().split(/\s+/) as [string, ...string[]]).map(([k, ...v]) => [k, v] as const));
    expect(directives.get("sandbox")).toEqual(["allow-scripts"]);
    for (const k of ["default-src", "connect-src"]) expect(directives.get(k)).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
  });
});
