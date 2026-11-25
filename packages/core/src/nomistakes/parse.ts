import { decode } from "@toon-format/toon";
import type { z } from "zod";
import { FactoryError } from "../errors";
import {
  FindingSchema,
  type GateFinding,
  type GateLog,
  type GateRound,
  type GateRun,
  LogsDocSchema,
  RoundsDocSchema,
  StatusDocSchema,
} from "./types";

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** The official TOON decoder, in strict mode. no-mistakes writes TOON on stdout and progress on stderr, so only stdout is passed in. */
export function decodeToon(text: string): unknown {
  try {
    return decode(text.replace(ANSI, ""), { strict: true });
  } catch (err) {
    throw new FactoryError("gate-failed", `no-mistakes printed output the factory could not read (${(err as Error).message.slice(0, 120)})`);
  }
}

/**
 * The tool offers `complete-coverage` in its help hints when a review stopped with files it did not look at. The hints are prose, so this
 * only looks for the action name in them, which is the signal the M0 spike observed (docs/adapter-contracts.md 2.8b and 2.8d).
 */
function offersCoverage(help: string[]): boolean {
  return help.some((h) => /--action complete-coverage/.test(h));
}

function finding(f: { id: string; severity: string; file?: string | null; line?: number | null; action: string; description: string }): GateFinding {
  return { id: f.id, severity: f.severity, file: f.file ?? null, line: f.line ?? null, action: f.action, description: f.description };
}

export interface ParsedStatus {
  /** The run, when the output describes one. */
  run: GateRun | null;
  /**
   * A run of some other branch than the one checked out where the tool was asked. The tool nests it under `other_branch_run`, and it is
   * also how it answers "this branch has no run yet" when other branches have some, so it is never taken for the checked out branch's run.
   */
  otherBranchRun: GateRun | null;
  /** The tool's own error message, when it printed one instead. */
  error: string | null;
}

type StatusDoc = z.infer<typeof StatusDocSchema>;

function toGateRun(doc: StatusDoc, source: NonNullable<StatusDoc["run"]>): GateRun {
  const gate = doc.gate
    ? {
        step: doc.gate.step,
        status: doc.gate.status,
        risk: doc.gate.risk ?? null,
        note: doc.gate.note ?? null,
        findings: doc.gate.findings.map(finding),
        coverage_incomplete: offersCoverage(doc.help),
      }
    : null;
  return {
    id: source.id,
    branch: source.branch,
    status: source.status,
    head: source.head ?? null,
    pr: source.pr ?? null,
    parked_for: source.awaiting_agent ?? null,
    steps: source.steps.map((s) => ({ step: s.step, status: s.status, findings: s.findings, duration_ms: s.duration_ms })),
    skips: source.automatic_skips.map((s) => ({ step: s.step, reason: s.reason })),
    gate,
    outcome: doc.outcome ?? null,
    // A failed outcome carries its reason in `error`.
    error: doc.error ?? null,
    sync: doc.branch_sync
      ? { state: doc.branch_sync.state ?? null, relation: doc.branch_sync.relation ?? null, note: doc.branch_sync.note ?? null }
      : null,
  };
}

/** `axi status`, `axi run` and `axi respond` output. A failed run still prints its `run:` object, so it is read whatever the exit code was. */
export function parseStatus(text: string): ParsedStatus {
  const raw = decodeToon(text);
  const parsed = StatusDocSchema.safeParse(raw);
  if (!parsed.success) throw new FactoryError("gate-failed", "no-mistakes printed a run in a shape the factory does not know");
  const doc = parsed.data;
  const run = doc.run ? toGateRun(doc, doc.run) : null;
  const otherBranchRun = !run && doc.other_branch_run ? toGateRun(doc, doc.other_branch_run) : null;
  return { run, otherBranchRun, error: run || otherBranchRun ? null : (doc.error ?? null) };
}

/** `axi rounds --step <s> --json`. */
export function parseRounds(text: string): GateRound[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new FactoryError("gate-failed", "no-mistakes printed round history that is not JSON");
  }
  const parsed = RoundsDocSchema.safeParse(raw);
  if (!parsed.success) throw new FactoryError("gate-failed", "no-mistakes printed round history in a shape the factory does not know");
  if (parsed.data.schema_version !== 1) {
    throw new FactoryError("gate-failed", `no-mistakes round history is schema version ${parsed.data.schema_version}, and the factory reads version 1`);
  }
  if (parsed.data.error) throw new FactoryError("gate-failed", parsed.data.error);
  return parsed.data.rounds.map((r) => ({
    round: r.round,
    trigger: r.trigger,
    findings: (r.findings ?? []).map(finding),
    selected: r.selected_finding_ids ?? [],
    selection_source: r.selection_source ?? null,
    fix_summary: r.fix_summary ?? null,
    duration_ms: r.duration_ms ?? null,
    created_at: r.created_at ?? null,
  }));
}

const UNVERIFIED = /(\d+)\s+reviewable files?\(?s?\)?\s+unverified/i;

/** `axi logs --step <s>`: the tail of the step's log, and the unverified file count a partly done review reports in it. */
export function parseLogs(text: string, step: string): GateLog {
  const parsed = LogsDocSchema.safeParse(decodeToon(text));
  if (!parsed.success) throw new FactoryError("gate-failed", "no-mistakes printed a step log in a shape the factory does not know");
  if (parsed.data.error) throw new FactoryError("gate-failed", parsed.data.error);
  const lines = parsed.data.log.map((l) => l.line);
  let unverified: number | null = null;
  for (const line of lines) {
    const m = UNVERIFIED.exec(line);
    if (m) unverified = Number(m[1]);
  }
  return { step: parsed.data.step ?? step, lines, unverified_files: unverified };
}
