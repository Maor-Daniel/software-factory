import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import { scanText } from "../secrets";
import { type SyncState, syncState } from "../skills/inventory";
import { readLock, updateLock } from "../skills/lock";
import {
  type AccountContext,
  type ItemKind,
  type ItemRef,
  MAX_COMMAND_DEPTH,
  itemRef,
  lockKeyFor,
  parseItemId,
  storePathFor,
  targetPathFor,
} from "./paths";

export const MAX_ITEM_BYTES = 256 * 1024;
const MAX_ITEMS = 500;

export type AccountSource = "factory" | "unmanaged" | "linked";
export type AccountAction = "adopt" | "install" | "overwrite" | "pull" | "uninstall" | "edit" | "delete";

export interface AccountRow {
  id: string;
  kind: ItemRef["kind"];
  name: string;
  source: AccountSource;
  /**
   * How the factory's copy (S), the account's file today (T) and what the factory last wrote there (L) relate. Only factory items have one.
   * The same words as for skills: missing, in-sync, outdated, drift, conflict, foreign-copy, blocked.
   */
  state: SyncState | null;
  description: string | null;
  /** Things that stop the factory from carrying this file: too large, not text, or a secret in it. */
  problems: string[];
  /** Things worth knowing that do not stop anything. */
  warnings: string[];
  note: string | null;
  inStore: boolean;
  /** The factory has written this file into the account. */
  installed: boolean;
  targetPath: string;
  bytes: number | null;
  actions: AccountAction[];
}

export interface AccountInventory {
  configDir: string;
  rows: AccountRow[];
  /** Things the listing skipped and why. */
  notes: string[];
}

function fail(code: ConstructorParameters<typeof FactoryError>[0], message: string): FactoryError {
  return new FactoryError(code, message);
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

interface ItemFile {
  buf: Buffer;
  hash: string;
  bytes: number;
  text: string | null;
  problems: string[];
}

/** Read a file the factory might carry, and say what is wrong with it, if anything. */
async function readItem(file: string): Promise<ItemFile> {
  const buf = await readFile(file);
  return { buf, ...checkContent(buf) };
}

function checkContent(buf: Buffer): Omit<ItemFile, "buf"> {
  const problems: string[] = [];
  let text: string | null = null;
  if (buf.length > MAX_ITEM_BYTES) problems.push(`is larger than ${MAX_ITEM_BYTES / 1024} KiB`);
  else if (buf.subarray(0, 8192).includes(0)) problems.push("is not a text file");
  else {
    text = buf.toString("utf8");
    // A secret carried into the factory would make every later export fail, so it is refused up front.
    for (const hit of scanText(text)) problems.push(`appears to contain a secret (${hit.rule}, line ${hit.line})`);
  }
  return { hash: sha256(buf), bytes: buf.length, text, problems };
}

export function frontmatter(text: string): Record<string, unknown> | null {
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) return null;
  try {
    const value: unknown = parseYaml(m[1] as string);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function describeItem(ref: ItemRef, text: string | null): { description: string | null; warnings: string[] } {
  if (text === null || ref.kind === "claude-md") return { description: null, warnings: [] };
  const fm = frontmatter(text);
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  const description = fm ? str(fm.description) : null;
  const warnings: string[] = [];
  // Claude Code needs a name and a description to use an agent. A command works without frontmatter.
  if (ref.kind === "agent") {
    if (!fm) warnings.push("The agent has no frontmatter, which Claude Code needs to use it");
    else {
      if (!str(fm.name)) warnings.push("The frontmatter has no name");
      if (!description) warnings.push("The frontmatter has no description");
    }
  }
  return { description, warnings };
}

/** The first folder between the config folder and an item that is a symlink or is not a folder, if any. */
async function badParent(ctx: AccountContext, ref: ItemRef): Promise<string | null> {
  let dir = ctx.configDir;
  for (const part of ref.rel.split("/").slice(0, -1)) {
    dir = path.join(dir, part);
    const info = await lstatOrNull(dir);
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isDirectory()) return dir;
  }
  return null;
}

function parentNote(ctx: AccountContext, dir: string): string {
  return `${path.relative(ctx.configDir, dir)} is a symlink or not a folder. Another tool manages it, so the factory will not write through it`;
}

// ---- listing ------------------------------------------------------------------------------------------------------------

interface Found {
  rel: string;
  kind: "file" | "symlink";
}

/** The .md files under a folder, down to `maxDepth` levels. It never follows a link out of the folder. */
async function walkMarkdown(root: string, base: string, maxDepth: number, skipped: { count: number }): Promise<Found[]> {
  const out: Found[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(path.join(root, rel), { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || out.length >= MAX_ITEMS) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(childRel, depth + 1);
        else skipped.count++;
      } else if (entry.name.endsWith(".md") && (entry.isFile() || entry.isSymbolicLink())) {
        out.push({ rel: `${base}/${childRel}`, kind: entry.isSymbolicLink() ? "symlink" : "file" });
      }
    }
  }
  await walk("", 1);
  return out;
}

/** Turn a path under the config folder into an item, or null when its name is not one the factory can manage. */
function refFromRel(rel: string): ItemRef | null {
  try {
    if (rel === "CLAUDE.md") return itemRef("claude-md", "");
    if (rel.startsWith("agents/")) return itemRef("agent", rel.slice("agents/".length, -".md".length));
    if (rel.startsWith("commands/")) return itemRef("command", rel.slice("commands/".length, -".md".length));
  } catch {
    // a name with spaces or other characters
  }
  return null;
}

async function listFolder(dir: string, skipped: { count: number }): Promise<Found[]> {
  const found: Found[] = [];
  const claude = await lstatOrNull(path.join(dir, "CLAUDE.md"));
  if (claude && (claude.isFile() || claude.isSymbolicLink())) found.push({ rel: "CLAUDE.md", kind: claude.isSymbolicLink() ? "symlink" : "file" });
  // A folder that is itself a symlink holds somebody else's files, so it is not listed.
  const agents = await lstatOrNull(path.join(dir, "agents"));
  if (agents?.isDirectory()) found.push(...(await walkMarkdown(path.join(dir, "agents"), "agents", 1, skipped)));
  const commands = await lstatOrNull(path.join(dir, "commands"));
  if (commands?.isDirectory()) found.push(...(await walkMarkdown(path.join(dir, "commands"), "commands", MAX_COMMAND_DEPTH, skipped)));
  return found;
}

// ---- rows --------------------------------------------------------------------------------------------------------------------

async function factoryRow(ctx: AccountContext, ref: ItemRef, lock: Record<string, { sha256: string }>): Promise<AccountRow> {
  const targetPath = targetPathFor(ctx, ref);
  const store = await readItem(storePathFor(ctx, ref));
  const { description, warnings } = describeItem(ref, store.text);
  const l = lock[lockKeyFor(ref)]?.sha256 ?? null;

  let state: SyncState;
  let note: string | null = null;
  let targetReadable = false;

  const linked = await badParent(ctx, ref);
  const info = await lstatOrNull(targetPath);
  if (linked) {
    state = "blocked";
    note = parentNote(ctx, linked);
  } else if (!info) {
    state = "missing";
  } else if (info.isSymbolicLink()) {
    state = "blocked";
    note = "A symlink. Another tool manages it, so the factory will not write through it";
  } else if (!info.isFile()) {
    state = "blocked";
    note = "Something that is not a file is in the way";
  } else {
    const target = await readItem(targetPath);
    state = syncState(store.hash, target.hash, l);
    targetReadable = target.problems.length === 0;
  }

  const installed = l !== null;
  const valid = store.problems.length === 0;
  const actions: AccountAction[] = ["edit"];
  if (valid) {
    if (state === "missing" || state === "outdated" || (state === "in-sync" && !installed)) actions.push("install");
    if (state === "drift" || state === "conflict" || state === "foreign-copy") actions.push("overwrite");
  }
  if ((state === "drift" || state === "conflict" || state === "foreign-copy") && targetReadable) actions.push("pull");
  if (installed && (state === "in-sync" || state === "outdated" || state === "drift" || state === "conflict")) actions.push("uninstall");
  if (!installed) actions.push("delete");

  return {
    id: ref.id,
    kind: ref.kind,
    name: ref.name,
    source: "factory",
    state,
    description,
    problems: store.problems,
    warnings,
    note,
    inStore: true,
    installed,
    targetPath,
    bytes: store.bytes,
    actions,
  };
}

async function foreignRow(ctx: AccountContext, ref: ItemRef, found: Found): Promise<AccountRow> {
  const targetPath = targetPathFor(ctx, ref);
  if (found.kind === "symlink") {
    return {
      id: ref.id,
      kind: ref.kind,
      name: ref.name,
      source: "linked",
      state: null,
      description: null,
      problems: [],
      warnings: [],
      note: "A symlink. Another tool manages it, so the factory leaves it alone",
      inStore: false,
      installed: false,
      targetPath,
      bytes: null,
      actions: [],
    };
  }
  const file = await readItem(targetPath);
  const { description, warnings } = describeItem(ref, file.text);
  return {
    id: ref.id,
    kind: ref.kind,
    name: ref.name,
    source: "unmanaged",
    state: null,
    description,
    problems: file.problems,
    warnings,
    note: null,
    inStore: false,
    installed: false,
    targetPath,
    bytes: file.bytes,
    actions: file.problems.length === 0 ? ["adopt"] : [],
  };
}

/** Everything the factory carries, and everything in the account's folder it could carry. */
export async function accountInventory(ctx: AccountContext): Promise<AccountInventory> {
  const lock = await readLock(ctx.home);
  const skipped = { count: 0 };
  const notes: string[] = [];

  const stored = (await listFolder(ctx.home.resolve("claude"), skipped)).filter((f) => f.kind === "file");
  const refs = new Map<string, ItemRef>();
  for (const f of stored) {
    const ref = refFromRel(f.rel);
    if (ref) refs.set(ref.id, ref);
    else skipped.count++;
  }

  const rows: AccountRow[] = [];
  for (const ref of refs.values()) rows.push(await factoryRow(ctx, ref, lock));

  for (const f of await listFolder(ctx.configDir, skipped)) {
    const ref = refFromRel(f.rel);
    if (!ref) {
      skipped.count++;
      continue;
    }
    if (!refs.has(ref.id)) rows.push(await foreignRow(ctx, ref, f));
  }

  if (skipped.count > 0) notes.push(`${skipped.count} files or folders were skipped because their names or depth are not ones the factory can manage`);
  for (const dir of ["agents", "commands"]) {
    const info = await lstatOrNull(path.join(ctx.configDir, dir));
    if (info?.isSymbolicLink()) notes.push(`${dir} is a symlink to another folder, so its files are not listed`);
  }

  const order = { "claude-md": 0, agent: 1, command: 2 } as const;
  rows.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
  return { configDir: ctx.configDir, rows, notes };
}

// ---- operations --------------------------------------------------------------------------------------------------------------

export interface AccountPlan {
  action: "create" | "update" | "overwrite" | "noop" | "blocked";
  state: SyncState;
  /** Why the plan is blocked, or why confirmation is needed. */
  reason: string | null;
  targetPath: string;
}

async function requireStore(ctx: AccountContext, id: string) {
  const ref = parseItemId(id);
  const storePath = storePathFor(ctx, ref);
  if (!(await lstatOrNull(storePath))?.isFile()) throw fail("account-not-found", `The factory has no copy of ${ref.name}`);
  const file = await readItem(storePath);
  if (file.problems.length > 0) throw fail("account-invalid", `${ref.name} ${file.problems.join(", ")}`);
  return { ref, storePath, file };
}

/** Work out what installing a factory file into the account would do, without touching anything. */
export async function planInstallAccountItem(ctx: AccountContext, id: string): Promise<AccountPlan> {
  const { ref, file } = await requireStore(ctx, id);
  const targetPath = targetPathFor(ctx, ref);
  const blocked = (reason: string, state: SyncState = "blocked"): AccountPlan => ({ action: "blocked", state, reason, targetPath });

  const linked = await badParent(ctx, ref);
  if (linked) return blocked(parentNote(ctx, linked));
  const info = await lstatOrNull(targetPath);
  if (!info) return { action: "create", state: "missing", reason: null, targetPath };
  if (info.isSymbolicLink()) return blocked("A symlink is in the way. Another tool manages it, so the factory will not write through it");
  if (!info.isFile()) return blocked("Something that is not a file is in the way");

  const target = await readItem(targetPath);
  const l = (await readLock(ctx.home))[lockKeyFor(ref)]?.sha256 ?? null;
  const state = syncState(file.hash, target.hash, l);
  if (state === "in-sync") return { action: "noop", state, reason: null, targetPath };
  if (state === "outdated") return { action: "update", state, reason: null, targetPath };
  const reason =
    state === "drift"
      ? "The file in the account was edited outside the factory. Installing replaces those edits"
      : state === "conflict"
        ? "The file in the account and the factory's copy both changed. Installing replaces the account's file"
        : "A different file is already in the account and the factory did not write it. Installing replaces it";
  return { action: "overwrite", state, reason, targetPath };
}

function setRecord(ctx: AccountContext, ref: ItemRef, hash: string): Promise<void> {
  return updateLock(ctx.home, (entries) => {
    entries[lockKeyFor(ref)] = { sha256: hash, at: new Date().toISOString() };
  });
}

function clearRecord(ctx: AccountContext, ref: ItemRef): Promise<void> {
  return updateLock(ctx.home, (entries) => {
    delete entries[lockKeyFor(ref)];
  });
}

/** Before the factory replaces or removes something it did not write, the old content is kept on this machine. */
async function backUp(ctx: AccountContext, ref: ItemRef, buf: Buffer): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = ctx.home.resolve(".local", "backups", "claude", `${ref.id.replace(/[:/]/g, "-")}.${stamp}.md`);
  await atomicWrite(file, buf);
  return file;
}

export interface InstallAccountItemResult {
  plan: AccountPlan;
  written: boolean;
  /** Where the replaced content was kept, when something was replaced. */
  backup: string | null;
}

/**
 * Write a factory file into the account.
 * Anything the factory did not write itself, or that was edited since, is only replaced when the caller passes `overwrite`
 * after showing the person the plan, and the old content is kept in `.local/backups`.
 */
export async function installAccountItem(ctx: AccountContext, id: string, opts: { overwrite?: boolean } = {}): Promise<InstallAccountItemResult> {
  const plan = await planInstallAccountItem(ctx, id);
  if (plan.action === "blocked") throw fail("account-blocked", plan.reason ?? "Cannot install");
  if (plan.action === "overwrite" && !opts.overwrite) {
    throw fail("account-conflict", plan.reason ?? "Installing would replace changes that are not in the factory");
  }
  const { ref, file } = await requireStore(ctx, id);
  if (plan.action === "noop") {
    await setRecord(ctx, ref, file.hash);
    return { plan, written: false, backup: null };
  }

  let backup: string | null = null;
  if (plan.action === "overwrite") backup = await backUp(ctx, ref, await readFile(plan.targetPath));
  await atomicWrite(plan.targetPath, file.buf);
  if ((await readItem(plan.targetPath)).hash !== file.hash) throw fail("account-conflict", `${ref.name} changed while it was being written. Try again`);
  await setRecord(ctx, ref, file.hash);
  return { plan, written: true, backup };
}

/** Remove a file the factory installed. The factory's own copy stays. */
export async function uninstallAccountItem(ctx: AccountContext, id: string, opts: { force?: boolean } = {}): Promise<{ removed: boolean; backup: string | null }> {
  const ref = parseItemId(id);
  const targetPath = targetPathFor(ctx, ref);
  const l = (await readLock(ctx.home))[lockKeyFor(ref)]?.sha256 ?? null;

  const linked = await badParent(ctx, ref);
  if (linked) throw fail("account-blocked", parentNote(ctx, linked));
  const info = await lstatOrNull(targetPath);
  if (!info) {
    await clearRecord(ctx, ref);
    return { removed: false, backup: null };
  }
  if (info.isSymbolicLink() || !info.isFile()) throw fail("account-blocked", "That is not a file the factory installed");
  if (l === null) throw fail("account-blocked", "The factory did not install this file, so it will not remove it");

  const buf = await readFile(targetPath);
  if (sha256(buf) !== l && !opts.force) {
    throw fail("account-conflict", "The file was edited outside the factory. Removing it loses those edits");
  }
  const backup = sha256(buf) !== l ? await backUp(ctx, ref, buf) : null;
  await rm(targetPath);
  await clearRecord(ctx, ref);
  return { removed: true, backup };
}

/** Copy a file that already sits in the account into the factory so it can be carried. The account's file is not changed. */
export async function adoptAccountItem(ctx: AccountContext, id: string): Promise<{ id: string; sha256: string }> {
  const ref = parseItemId(id);
  const targetPath = targetPathFor(ctx, ref);
  const linked = await badParent(ctx, ref);
  if (linked) throw fail("account-blocked", parentNote(ctx, linked));
  const info = await lstatOrNull(targetPath);
  if (!info) throw fail("account-not-found", `There is no ${ref.name} in the account`);
  if (info.isSymbolicLink()) throw fail("account-blocked", `${ref.name} is a symlink managed by another tool. The factory leaves it alone`);
  if (!info.isFile()) throw fail("account-blocked", `${ref.name} is not a file`);
  if (await lstatOrNull(storePathFor(ctx, ref))) throw fail("account-exists", `The factory already has ${ref.name}`);

  const file = await readItem(targetPath);
  if (file.problems.length > 0) throw fail("account-invalid", `${ref.name} ${file.problems.join(", ")}`);
  await atomicWrite(storePathFor(ctx, ref), file.buf);
  await setRecord(ctx, ref, file.hash);
  return { id: ref.id, sha256: file.hash };
}

/**
 * Take the account's current file into the factory, replacing the factory's copy. On this machine the account is the live source,
 * so this is what to do after editing the file outside the factory. Replacing a factory copy that has edits of its own needs `overwrite`.
 */
export async function pullAccountItem(ctx: AccountContext, id: string, opts: { overwrite?: boolean } = {}): Promise<{ pulled: boolean; backup: string | null }> {
  const ref = parseItemId(id);
  const storePath = storePathFor(ctx, ref);
  if (!(await lstatOrNull(storePath))?.isFile()) throw fail("account-not-found", `The factory has no copy of ${ref.name}. Adopt it instead`);
  const targetPath = targetPathFor(ctx, ref);
  const linked = await badParent(ctx, ref);
  if (linked) throw fail("account-blocked", parentNote(ctx, linked));
  const info = await lstatOrNull(targetPath);
  if (!info?.isFile()) throw fail("account-blocked", `There is no regular file to pull for ${ref.name}`);

  const target = await readItem(targetPath);
  if (target.problems.length > 0) throw fail("account-invalid", `${ref.name} ${target.problems.join(", ")}`);
  const store = await readItem(storePath);
  const l = (await readLock(ctx.home))[lockKeyFor(ref)]?.sha256 ?? null;
  const state = syncState(store.hash, target.hash, l);
  if (state === "in-sync") {
    await setRecord(ctx, ref, store.hash);
    return { pulled: false, backup: null };
  }
  // Only a factory copy that has not changed since the last sync can be replaced without asking.
  if (state !== "drift" && !opts.overwrite) {
    throw fail("account-conflict", "The factory's copy has edits that are not in the account. Pulling replaces them");
  }
  const backup = state === "drift" ? null : await backUp(ctx, ref, store.buf);
  await atomicWrite(storePath, target.buf);
  await setRecord(ctx, ref, target.hash);
  return { pulled: true, backup };
}

/** Replace the factory's copy of a file with text a person edited. */
export async function saveAccountItem(ctx: AccountContext, id: string, content: string): Promise<void> {
  const ref = parseItemId(id);
  const storePath = storePathFor(ctx, ref);
  if (!(await lstatOrNull(storePath))?.isFile()) throw fail("account-not-found", `The factory has no copy of ${ref.name}`);
  const { problems } = checkContent(Buffer.from(content));
  if (problems.length > 0) throw fail("account-invalid", `${ref.name} ${problems.join(", ")}`);
  await atomicWrite(storePath, content);
}

/**
 * Write a new instructions file, agent or command in the factory. It is not installed until the person installs it.
 * An agent needs a description, because Claude Code decides when to use it from that line. A command may have one.
 * The account's own folder is looked at, so a file that is already there is adopted and not written over by a new one.
 */
export async function createAccountItem(ctx: AccountContext, input: { kind: ItemKind; name: string; description?: string; body: string }): Promise<{ id: string }> {
  const ref = itemRef(input.kind, input.name);
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  if (body === "") throw fail("account-invalid", ref.kind === "agent" ? "An agent needs instructions" : ref.kind === "command" ? "A command needs the prompt it runs" : "CLAUDE.md needs some text");
  const description = (input.description ?? "").replace(/\s+/g, " ").trim();
  if (ref.kind === "agent" && description === "") throw fail("account-invalid", "An agent needs a description that says when Claude should use it");

  const front =
    ref.kind === "agent"
      ? stringifyYaml({ name: ref.name, description }, { lineWidth: 0 }).trimEnd()
      : ref.kind === "command" && description !== ""
        ? stringifyYaml({ description }, { lineWidth: 0 }).trimEnd()
        : null;
  const content = `${front === null ? "" : `---\n${front}\n---\n\n`}${body}\n`;
  const { problems } = checkContent(Buffer.from(content));
  if (problems.length > 0) throw fail("account-invalid", `${ref.name} ${problems.join(", ")}`);

  const storePath = storePathFor(ctx, ref);
  if (await lstatOrNull(storePath)) throw fail("account-exists", `The factory already has ${ref.name}`);
  if (await lstatOrNull(targetPathFor(ctx, ref))) {
    throw fail("account-exists", `The account already has ${ref.name}. Open it in the list and adopt it, and then it can be edited here`);
  }
  await atomicWrite(storePath, content);
  return { id: ref.id };
}

/** Delete the factory's copy. Refused while it is installed in the account. */
export async function deleteAccountItem(ctx: AccountContext, id: string): Promise<void> {
  const ref = parseItemId(id);
  const storePath = storePathFor(ctx, ref);
  if (!(await lstatOrNull(storePath))) throw fail("account-not-found", `The factory has no copy of ${ref.name}`);
  if ((await readLock(ctx.home))[lockKeyFor(ref)]) {
    throw fail("account-conflict", `${ref.name} is installed in the account. Uninstall it before deleting the factory's copy`);
  }
  await rm(storePath);
}

export interface AccountDetail {
  row: AccountRow;
  /** The factory's copy, or the account's file for one the factory does not carry yet. */
  content: string | null;
  /** The account's file today. */
  account_content: string | null;
  plan: AccountPlan | null;
  /** Unified diff from the account's file to the factory's copy, when they differ. */
  patch: string | null;
}

async function textOf(file: string): Promise<string | null> {
  const info = await lstatOrNull(file);
  if (!info?.isFile()) return null;
  return (await readItem(file).catch(() => null))?.text ?? null;
}

/** Everything the screen shows for one file. */
export async function getAccountItemDetail(ctx: AccountContext, id: string): Promise<AccountDetail> {
  const ref = parseItemId(id);
  const { rows } = await accountInventory(ctx);
  const row = rows.find((r) => r.id === ref.id);
  if (!row) throw fail("account-not-found", `No ${ref.name} in the factory or the account`);

  const accountText = await textOf(row.targetPath);
  const content = row.inStore ? await textOf(storePathFor(ctx, ref)) : accountText;
  let plan: AccountPlan | null = null;
  if (row.inStore) {
    try {
      plan = await planInstallAccountItem(ctx, ref.id);
    } catch (err) {
      if (!(err instanceof FactoryError)) throw err;
    }
  }
  const patch =
    row.inStore && accountText !== null && content !== null && accountText !== content
      ? createTwoFilesPatch(`account/${ref.rel}`, `factory/${ref.rel}`, accountText, content, undefined, undefined, { context: 3 })
      : null;
  return { row, content, account_content: accountText, plan, patch };
}
