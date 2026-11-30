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
  it("is added before the end of the body, or at the end when there is none", () => {
    expect(withBridge("<body><p>x</p></body></html>")).toMatch(/<p>x<\/p><script>.*<\/script><\/body><\/html>$/s);
    expect(withBridge("<p>x</p>")).toMatch(/^<p>x<\/p><script>/);
    expect(withBridge("<body>a</body><!-- </body> -->")).toContain(BRIDGE_SCRIPT);
  });

  it("only listens to the page that framed it and cannot reach out", () => {
    expect(BRIDGE_SCRIPT).toContain("e.source !== parent");
    expect(BRIDGE_SCRIPT).not.toMatch(/fetch|XMLHttpRequest|WebSocket|location\.(href|assign|replace)|top\./);
    expect(DECK_RUN_CSP).toBe("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
  });
});
