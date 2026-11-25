import { z } from "zod";

/**
 * What `no-mistakes axi status|run|respond|logs` print (TOON) and `axi rounds --json` prints, as far as the factory reads them.
 * See docs/adapter-contracts.md 2.5 and 2.6. The tool does not version these shapes, so every object is `.passthrough()`,
 * only what the factory needs is required, and anything unknown is ignored.
 */

/** A run id as no-mistakes writes it: a ULID. Checked before an id is used in a command line. */
export const RUN_ID = /^[0-9A-Z]{26}$/;

/** A finding id is chosen by a model. Only plain slugs are ever put into a command that is sent to a worker. */
export const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A step name: the nine core steps or a repo's own gate name. */
export const STEP_NAME = /^[a-z][a-z0-9_-]{0,40}$/;

const num = z.union([z.number(), z.string()]).transform((v) => Number(v)).pipe(z.number().finite());

export const FindingSchema = z
  .object({
    // The decoder keeps a bare number as a number, so an id like 123 still has to come out as a string.
    id: z.coerce.string(),
    severity: z.string().default("info"),
    file: z.string().nullish(),
    line: num.nullish(),
    action: z.string().default("ask-user"),
    description: z.string().default(""),
  })
  .passthrough();

const StepRowSchema = z
  .object({
    step: z.string(),
    status: z.string(),
    findings: num.default(0),
    duration_ms: num.default(0),
  })
  .passthrough();

const RunSchema = z
  .object({
    id: z.coerce.string(),
    branch: z.string().default(""),
    status: z.string(),
    awaiting_agent: z.string().nullish(),
    head: z.coerce.string().nullish(),
    pr: z.string().nullish(),
    steps: z.array(StepRowSchema).default([]),
    automatic_skips: z.array(z.object({ step: z.string(), reason: z.string() }).passthrough()).default([]),
  })
  .passthrough();

const GateSchema = z
  .object({
    step: z.string(),
    status: z.string(),
    risk: z.string().nullish(),
    note: z.string().nullish(),
    findings: z.array(FindingSchema).default([]),
  })
  .passthrough();

const BranchSyncSchema = z
  .object({
    state: z.string().nullish(),
    relation: z.string().nullish(),
    note: z.string().nullish(),
  })
  .passthrough();

export const StatusDocSchema = z
  .object({
    // `axi abort` prints `run: <id>` as a plain string, which is not a run description.
    run: RunSchema.optional().catch(undefined),
    // Asked from inside a repo on another branch, the tool nests the run it found under this key and names the checked out branch.
    other_branch_run: RunSchema.optional().catch(undefined),
    current_branch: z.string().optional(),
    gate: GateSchema.optional().catch(undefined),
    branch_sync: BranchSyncSchema.optional(),
    outcome: z.string().optional(),
    error: z.string().optional(),
    help: z.array(z.string()).default([]),
  })
  .passthrough();

export const RoundSchema = z
  .object({
    round: num,
    trigger: z.string().default(""),
    summary: z.string().nullish(),
    findings: z.array(FindingSchema).nullish(),
    selected_finding_ids: z.array(z.coerce.string()).nullish(),
    selection_source: z.string().nullish(),
    fix_summary: z.string().nullish(),
    duration_ms: num.nullish(),
    created_at: num.nullish(),
  })
  .passthrough();

export const RoundsDocSchema = z
  .object({
    schema_version: z.number(),
    run_id: z.string().optional(),
    step: z.string().optional(),
    rounds: z.array(RoundSchema).default([]),
    error: z.string().optional(),
  })
  .passthrough();

export const LogsDocSchema = z
  .object({
    step: z.string().optional(),
    run: z.coerce.string().optional(),
    findings: z.array(FindingSchema).default([]),
    lines: z.union([z.string(), z.number()]).optional(),
    log: z.array(z.object({ line: z.coerce.string() }).passthrough()).default([]),
    error: z.string().optional(),
  })
  .passthrough();

// ---- the shapes the factory hands to the rest of the app -------------------------------------------------------------

export interface GateFinding {
  id: string;
  severity: string;
  file: string | null;
  line: number | null;
  action: string;
  description: string;
}

export interface GateStep {
  step: string;
  status: string;
  findings: number;
  duration_ms: number;
}

/** A gate that is parked and waiting for a decision. */
export interface GateWait {
  step: string;
  /** awaiting_approval or fix_review. */
  status: string;
  risk: string | null;
  note: string | null;
  findings: GateFinding[];
  /** The review is only partly done and the tool offers another coverage pass. Approving would accept unreviewed files. */
  coverage_incomplete: boolean;
}

export interface GateRun {
  id: string;
  branch: string;
  /** running, completed, failed, cancelled, checks_passed, handed_off. A run parked at a gate still says running. */
  status: string;
  head: string | null;
  pr: string | null;
  /** "parked 32s" while a gate waits for a human. */
  parked_for: string | null;
  steps: GateStep[];
  skips: { step: string; reason: string }[];
  gate: GateWait | null;
  /** passed, checks-passed, passed-with-skips, passed-with-override, handed-off, failed, cancelled. */
  outcome: string | null;
  error: string | null;
  /** Whether the pipeline branch has moved away from the local one. */
  sync: { state: string | null; relation: string | null; note: string | null } | null;
}

export interface GateRound {
  round: number;
  trigger: string;
  findings: GateFinding[];
  selected: string[];
  selection_source: string | null;
  fix_summary: string | null;
  duration_ms: number | null;
  created_at: number | null;
}

export interface GateLog {
  step: string;
  /** The bounded tail the tool prints, unless the full log was asked for. */
  lines: string[];
  /** How many reviewable files were still unverified, when the log says so. */
  unverified_files: number | null;
}
