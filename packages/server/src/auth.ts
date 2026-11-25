import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type FactoryHome, atomicWrite } from "@factory/core";

/**
 * The API token lives in FACTORY_HOME/.secret/token (mode 0600) and is never exported. The server
 * can start missions and edit skill files, so every /api route requires it.
 */
export async function loadOrCreateToken(home: FactoryHome): Promise<string> {
  const file = home.resolve(".secret", "token");
  try {
    const existing = (await readFile(file, "utf8")).trim();
    if (existing.length >= 32) return existing;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const token = randomBytes(32).toString("base64url");
  await atomicWrite(file, `${token}\n`, 0o600);
  return token;
}

export function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
