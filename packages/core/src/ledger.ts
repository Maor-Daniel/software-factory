import { appendJsonl, readJsonl } from "./fsx";
import type { FactoryHome } from "./home";
import { type LedgerEvent, LedgerEventSchema } from "./schemas";

const FILE = "ledger/events.jsonl";

/**
 * The factory ledger records structured facts about what the factory did (mission dispatched,
 * PR ready, merged). It must never carry firstmate's verbatim status text, which can contain
 * secrets. Keeping that invariant is what makes the ledger safe to include in an export.
 */
const FORBIDDEN_DATA_KEYS = new Set(["text", "status_text", "message"]);

export async function recordEvent(
  home: FactoryHome,
  event: { type: string; project?: string; item?: string; data?: Record<string, unknown> },
): Promise<LedgerEvent> {
  for (const key of Object.keys(event.data ?? {})) {
    if (FORBIDDEN_DATA_KEYS.has(key)) {
      throw new TypeError(`Ledger data must not contain verbatim text (key "${key}")`);
    }
  }
  const entry = LedgerEventSchema.parse({ ts: new Date().toISOString(), ...event });
  await appendJsonl(home.resolve(FILE), entry);
  return entry;
}

export async function readEvents(home: FactoryHome): Promise<LedgerEvent[]> {
  return (await readJsonl(home.resolve(FILE), LedgerEventSchema)).items;
}
