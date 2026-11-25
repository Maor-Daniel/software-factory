import { open, readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { atomicWrite } from "../../fsx";
import { type LedgerRecord, parseLedgerRecord } from "./records";

const OffsetSchema = z.object({ offset: z.number().int().nonnegative(), ino: z.number().optional() });

export interface LedgerBatch {
  records: LedgerRecord[];
  /** Lines that were complete but not a known, well-formed record (unknown events are expected). */
  skipped: number;
  /** Persist the read position. Call it only after the records were handled, so a crash replays them (at-least-once). */
  commit(): Promise<void>;
}

/**
 * Follows firstmate's append-only fleet ledger by byte offset.
 * The ledger has no sequence numbers, never rotates and can lose its newest records in a crash, so this only reads complete
 * lines, restarts from the top if the file shrank or was replaced, and leaves correctness to the periodic snapshot reconcile.
 */
export class FleetLedgerTail {
  constructor(
    private readonly file: string,
    private readonly offsetFile: string,
  ) {}

  private async readOffset(): Promise<z.infer<typeof OffsetSchema>> {
    try {
      return OffsetSchema.parse(JSON.parse(await readFile(this.offsetFile, "utf8")));
    } catch {
      return { offset: 0 };
    }
  }

  async poll(): Promise<LedgerBatch> {
    const saved = await this.readOffset();
    let info;
    try {
      info = await stat(this.file);
    } catch {
      return { records: [], skipped: 0, commit: async () => undefined };
    }

    // A smaller file or a different inode means it was truncated or replaced: start again from the top.
    const replaced = info.size < saved.offset || (saved.ino !== undefined && saved.ino !== info.ino);
    const start = replaced ? 0 : saved.offset;
    if (info.size === start) {
      return { records: [], skipped: 0, commit: () => this.save(start, info.ino) };
    }

    const buf = Buffer.alloc(info.size - start);
    const fh = await open(this.file, "r");
    try {
      await fh.read(buf, 0, buf.length, start);
    } finally {
      await fh.close();
    }

    // Only complete lines: a record still being written has no trailing newline yet.
    const lastNewline = buf.lastIndexOf(0x0a);
    if (lastNewline === -1) return { records: [], skipped: 0, commit: () => this.save(start, info.ino) };
    const consumed = lastNewline + 1;

    const records: LedgerRecord[] = [];
    let skipped = 0;
    for (const line of buf.subarray(0, consumed).toString("utf8").split("\n")) {
      if (line.trim() === "") continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        skipped++;
        continue;
      }
      const rec = parseLedgerRecord(raw);
      if (rec) records.push(rec);
      else skipped++;
    }
    return { records, skipped, commit: () => this.save(start + consumed, info.ino) };
  }

  private save(offset: number, ino: number): Promise<void> {
    return atomicWrite(this.offsetFile, `${JSON.stringify({ offset, ino })}\n`);
  }
}
