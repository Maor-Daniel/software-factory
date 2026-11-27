import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { FactoryHome } from "../home";

/** A note left for the first mate: by the person, or by the web app when it asked for something to be tidied. */
export interface LoggedNote {
  id: string;
  at: string;
  text: string;
  by: "person" | "factory";
}

const MAX_NOTES = 100;

/**
 * The notes the first mate was left, as the web app wrote them. What became of each is read from firstmate's own receipts.
 * It holds the factory's own words and the person's, never the first mate's.
 */
export class FirstMateLog {
  constructor(private readonly home: FactoryHome) {}

  private get file(): string {
    return this.home.resolve(".local", "first-mate", "messages.jsonl");
  }

  async read(): Promise<LoggedNote[]> {
    const text = await readFile(this.file, "utf8").catch(() => "");
    const out: LoggedNote[] = [];
    for (const line of text.split("\n").slice(-MAX_NOTES - 1)) {
      try {
        const parsed = JSON.parse(line) as Partial<LoggedNote>;
        if (typeof parsed.id === "string" && typeof parsed.at === "string" && typeof parsed.text === "string") {
          // A note written before the web app asked for anything itself is the person's.
          out.push({ id: parsed.id, at: parsed.at, text: parsed.text, by: parsed.by === "factory" ? "factory" : "person" });
        }
      } catch {
        // not a record
      }
    }
    return out.slice(-MAX_NOTES);
  }

  async append(note: LoggedNote): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await appendFile(this.file, `${JSON.stringify(note)}\n`);
  }
}
