import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** How long a ticket opens its file. The page asks for a new one whenever it shows a deck, so this only has to outlast the load. */
export const TICKET_TTL_MS = 2 * 60_000;

export interface TicketScope {
  deck: string;
  file: string;
}

/**
 * Short-lived permission to read one file of one deck with a plain GET. A frame cannot send the Authorization header, so the page asks for
 * a ticket with its token and gives the frame a path that carries it. The key is random per process: a restart ends every ticket.
 */
export class DeckTickets {
  private readonly key = randomBytes(32);

  constructor(private readonly now: () => number = () => Date.now()) {}

  private mac(body: string): Buffer {
    return createHmac("sha256", this.key).update(body).digest();
  }

  issue(scope: TicketScope): string {
    const body = Buffer.from(JSON.stringify({ d: scope.deck, f: scope.file, e: this.now() + TICKET_TTL_MS })).toString("base64url");
    return `${body}.${this.mac(body).toString("base64url")}`;
  }

  /** The scope a ticket opens, or null when it is forged, expired or not a ticket at all. */
  verify(ticket: string): TicketScope | null {
    const [body, sig, ...rest] = ticket.split(".");
    if (body === undefined || sig === undefined || rest.length > 0) return null;
    const given = Buffer.from(sig, "base64url");
    const want = this.mac(body);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { d?: unknown; f?: unknown; e?: unknown };
      if (typeof parsed.d !== "string" || typeof parsed.f !== "string" || typeof parsed.e !== "number" || parsed.e < this.now()) return null;
      return { deck: parsed.d, file: parsed.f };
    } catch {
      return null;
    }
  }
}
