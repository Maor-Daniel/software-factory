import { randomBytes } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { FactoryError } from "../errors";
import { atomicWrite } from "../fsx";
import type { FactoryHome } from "../home";
import { scanText } from "../secrets";
import { type Finding, INTERVIEW_ID, type Interview, InterviewSchema } from "./schema";

const ENTRY_ID = /^n-[0-9a-f]{8}$/;
export const newInterviewId = () => `iv-${randomBytes(4).toString("hex")}`;

function assertIds(entry: string, id: string): void {
  if (!ENTRY_ID.test(entry)) throw new FactoryError("interview-invalid", `Not a workspace entry id: ${entry}`);
  if (!INTERVIEW_ID.test(id)) throw new FactoryError("interview-invalid", `Not an interview id: ${id}`);
}

/** Exported with the entry: the conversation and the brief. */
export const interviewDir = (home: FactoryHome, entry: string, id: string) => (assertIds(entry, id), home.resolve("workspace", entry, "interviews", id));
/** Machine local, never exported: what the model found in the files, which is the customer's data in short. */
export const findingsFile = (home: FactoryHome, id: string) => {
  if (!INTERVIEW_ID.test(id)) throw new FactoryError("interview-invalid", `Not an interview id: ${id}`);
  return home.resolve(".local", "interviews", id, "findings.json");
};

/** A secret is refused with the rule and line only, never the text: the entry is exported with the factory home, and one secret would fail every export. */
export function assertNoSecret(text: string, what: string): void {
  const found = scanText(text);
  if (found.length > 0) throw new FactoryError("interview-invalid", `${what} looks like it holds a secret (${found.map((f) => `${f.rule} on line ${f.line}`).join(", ")}). Take it out and try again`);
}

export async function writeInterview(home: FactoryHome, iv: Interview): Promise<void> {
  assertNoSecret(JSON.stringify([iv.brief, iv.messages]), "The interview");
  await atomicWrite(path.join(interviewDir(home, iv.entry, iv.id), "interview.yaml"), stringify(iv));
}

export async function readInterview(home: FactoryHome, entry: string, id: string): Promise<Interview | null> {
  try {
    return InterviewSchema.parse(parse(await readFile(path.join(interviewDir(home, entry, id), "interview.yaml"), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function names(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

export async function listEntryInterviews(home: FactoryHome, entry: string): Promise<Interview[]> {
  if (!ENTRY_ID.test(entry)) throw new FactoryError("interview-invalid", `Not a workspace entry id: ${entry}`);
  const out: Interview[] = [];
  for (const id of (await names(home.resolve("workspace", entry, "interviews"))).filter((n) => INTERVIEW_ID.test(n))) {
    const iv = await readInterview(home, entry, id);
    if (iv) out.push(iv);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
}

export async function listAllInterviews(home: FactoryHome): Promise<Interview[]> {
  const out: Interview[] = [];
  for (const entry of (await names(home.resolve("workspace"))).filter((n) => ENTRY_ID.test(n))) out.push(...(await listEntryInterviews(home, entry)));
  return out;
}

export async function findInterview(home: FactoryHome, id: string): Promise<Interview> {
  if (INTERVIEW_ID.test(id)) {
    for (const entry of (await names(home.resolve("workspace"))).filter((n) => ENTRY_ID.test(n))) {
      const iv = await readInterview(home, entry, id);
      if (iv) return iv;
    }
  }
  throw new FactoryError("interview-not-found", `No interview ${id}`);
}

export async function readFindings(home: FactoryHome, id: string): Promise<Finding[]> {
  try {
    const v = JSON.parse(await readFile(findingsFile(home, id), "utf8")) as unknown;
    return Array.isArray(v) ? (v as Finding[]).filter((f) => typeof f?.path === "string" && typeof f.summary === "string" && typeof f.fingerprint === "string") : [];
  } catch {
    return [];
  }
}

export async function writeFindings(home: FactoryHome, id: string, findings: Finding[]): Promise<void> {
  await atomicWrite(findingsFile(home, id), JSON.stringify(findings), 0o600);
}

export async function removeInterviewFiles(home: FactoryHome, iv: Interview): Promise<void> {
  await rm(interviewDir(home, iv.entry, iv.id), { recursive: true, force: true });
  await rm(path.dirname(findingsFile(home, iv.id)), { recursive: true, force: true });
}
