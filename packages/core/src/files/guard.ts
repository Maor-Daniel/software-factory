import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { FactoryError } from "../errors";

/**
 * Names that hold secrets, as regular expression sources so the safety hook (plain JavaScript, no imports) can use the very same list.
 * They are matched against each path segment. Such a file is listed, but never opened, attached or written: it is the one thing in a
 * project that a model and a screen must not be handed by accident.
 */
export const SENSITIVE_SEGMENTS: readonly string[] = [
  "^\\.env($|\\.)",
  "\\.(pem|key|p12|pfx|jks|keystore)$",
  "^id_(rsa|dsa|ecdsa|ed25519)$",
  "^\\.(npmrc|netrc|pypirc|git-credentials)$",
  "^(credentials|secrets?)(\\.(json|ya?ml|toml|ini))?$",
];
const SENSITIVE = SENSITIVE_SEGMENTS.map((s) => new RegExp(s, "i"));

/** Folders that are the tool's own business, not the person's files. */
export const HIDDEN_FOLDERS: readonly string[] = [".git"];

export function isSensitiveName(name: string): boolean {
  return SENSITIVE.some((re) => re.test(name));
}

/** A path inside the project that is never opened, attached or written: a secret by name, or inside `.git`. */
export function isProtectedPath(rel: string): boolean {
  return rel.split("/").some((seg) => isSensitiveName(seg) || HIDDEN_FOLDERS.includes(seg));
}

/** Where a path really is, following links, even when its last parts do not exist yet. */
export async function realish(abs: string): Promise<string> {
  let cur = path.resolve(abs);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(abs);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export const inside = (child: string, root: string): boolean => child === root || child.startsWith(root + path.sep);

export function cleanRel(raw: unknown): string {
  const rel = typeof raw === "string" ? raw.trim().replaceAll("\\", "/") : "";
  if (rel.includes("\0")) throw new FactoryError("file-invalid", "That is not a path");
  const segments = rel.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === "..")) throw new FactoryError("path-escape", "A path may not use .. to leave the project folder");
  if (path.isAbsolute(rel)) throw new FactoryError("path-escape", "Use a path inside the project folder, not an absolute one");
  return segments.join("/");
}

export interface Resolved {
  /** Relative to the project folder, with forward slashes. Empty for the folder itself. */
  rel: string;
  /** Where it is on disk, with links followed. */
  abs: string;
}

/**
 * A path inside a project folder, checked: relative, no `..`, and its real place (links followed) still inside the real folder.
 * A link that leads out is refused, whatever it points at.
 */
export async function resolveInside(root: string, raw: unknown, opts: { allowProtected?: boolean } = {}): Promise<Resolved> {
  const rel = cleanRel(raw);
  if (!opts.allowProtected && isProtectedPath(rel)) throw new FactoryError("file-blocked", `"${rel.split("/").at(-1)}" is kept private: it can look like it holds a secret, so it is not opened, attached or changed here`);
  const rootReal = await realish(root);
  const abs = await realish(path.join(rootReal, rel));
  if (!inside(abs, rootReal)) throw new FactoryError("path-escape", `${rel} leads outside the project folder`);
  return { rel, abs };
}

export async function statOrNull(abs: string) {
  return lstat(abs).catch(() => null);
}
