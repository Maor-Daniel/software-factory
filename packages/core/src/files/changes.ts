import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { z } from "zod";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { serial } from "../queue";
import { resolveInside, statOrNull } from "./guard";
import { sha256 } from "./service";

/** The largest earlier version that is kept for Undo. A bigger file is still changed, but cannot be undone from here. */
export const SNAPSHOT_MAX_BYTES = 1024 * 1024;
const KEEP = 300;

const ChangeSchema = z.object({
  id: z.string(),
  conversation: z.string(),
  path: z.string(),
  action: z.enum(["created", "edited"]),
  /** The text before the change. Null for a file that did not exist. */
  before: z.string().nullable(),
  /** False when the file was too big or not text, so there is nothing to put back. */
  undoable: z.boolean(),
  afterHash: z.string(),
  at: z.string(),
  undone: z.boolean(),
});
export type WorkspaceChange = z.infer<typeof ChangeSchema>;
/** What the page needs: no snapshot text. */
export type WorkspaceChangeInfo = Omit<WorkspaceChange, "before">;

/**
 * What Claude changed in a project, and what each file was before, so a change can be undone and a file can say "changed by Claude".
 * Machine-local, like conversations: it holds file contents, so it is never exported.
 */
export class ChangeLog {
  constructor(private readonly home: FactoryHome) {}

  private file(root: string): string {
    return this.home.resolve(".local", "files", "changes", `${createHash("sha1").update(root).digest("hex")}.json`);
  }

  private async read(root: string): Promise<WorkspaceChange[]> {
    try {
      const parsed = z.array(ChangeSchema).safeParse(JSON.parse(await readFile(this.file(root), "utf8")));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  private async write(root: string, all: WorkspaceChange[]): Promise<void> {
    await atomicWrite(this.file(root), `${JSON.stringify(all.slice(-KEEP))}\n`);
  }

  /** Notes one change Claude made. `before` is the file as it was just before, or null when the file is new. */
  async record(root: string, input: { conversation: string; path: string; before: string | null; after: string | null; beforeTooBig?: boolean }): Promise<WorkspaceChange> {
    const change: WorkspaceChange = {
      id: randomUUID(),
      conversation: input.conversation,
      path: input.path,
      action: input.before === null && !input.beforeTooBig ? "created" : "edited",
      before: input.before !== null && Buffer.byteLength(input.before) <= SNAPSHOT_MAX_BYTES ? input.before : null,
      undoable: !input.beforeTooBig && (input.before === null || Buffer.byteLength(input.before) <= SNAPSHOT_MAX_BYTES),
      afterHash: input.after === null ? "" : sha256(input.after),
      at: new Date().toISOString(),
      undone: false,
    };
    await serial(`changes:${root}`, async () => this.write(root, [...(await this.read(root)), change]));
    return change;
  }

  async list(root: string): Promise<WorkspaceChangeInfo[]> {
    return (await this.read(root)).map(({ before: _before, ...info }) => info);
  }

  /** The latest change that is still in effect, per path: what the "by Claude" badge shows. */
  async latestByPath(root: string): Promise<Record<string, WorkspaceChangeInfo>> {
    const out: Record<string, WorkspaceChangeInfo> = {};
    for (const c of await this.list(root)) {
      if (c.undone) delete out[c.path];
      else out[c.path] = c;
    }
    return out;
  }

  /** Puts the file back as it was before the change, if nothing has touched it since. */
  async undo(root: string, id: string): Promise<WorkspaceChangeInfo> {
    return serial(`changes:${root}`, async () => {
      const all = await this.read(root);
      const change = all.find((c) => c.id === id);
      if (!change) throw new FactoryError("file-not-found", "There is no such change to undo");
      if (change.undone) throw new FactoryError("file-conflict", "That change was already undone");
      if (!change.undoable) throw new FactoryError("file-conflict", "That file was too large to keep an earlier version of, so it cannot be undone here");
      const r = await resolveInside(root, change.path, { allowProtected: true });
      const st = await statOrNull(r.abs);
      const now = st?.isFile() ? sha256(await readFile(r.abs)) : "";
      if (now !== change.afterHash) throw new FactoryError("file-conflict", `${change.path} was changed again after Claude's edit, so undoing it would lose that work`);
      if (change.before === null) await rm(r.abs, { force: true });
      else await atomicWrite(r.abs, change.before, (st?.mode ?? 0o644) & 0o777);
      const next = all.map((c) => (c.id === id ? { ...c, undone: true } : c));
      await this.write(root, next);
      const { before: _b, ...info } = next.find((c) => c.id === id) as WorkspaceChange;
      return info;
    });
  }
}
