import type { Project } from "../schemas";
import type { FleetSnapshot } from "./firstmate/snapshot";

export interface PreflightCheck {
  id: string;
  ok: boolean;
  /** A failing required check blocks dispatching missions. */
  required: boolean;
  detail: string;
}

export interface DispatchRequest {
  /** The firstmate task id, for example w-0a1b2c3d-build. */
  task: string;
  role: "plan" | "build";
  project: Project;
  /** Text for the brief's "Captain's intent": the user's own ask, with no speaker labels. */
  taskText: string;
  /** Text for the brief's "Firstmate spec": build instructions. */
  specText: string;
}

export interface DispatchResult {
  task: string;
  window: string | null;
  worktree: string | null;
}

/** What the pipeline needs from a mission runner. firstmate (headless) is the implementation. */
export interface MissionRunner {
  preflight(): Promise<PreflightCheck[]>;
  dispatch(req: DispatchRequest): Promise<DispatchResult>;
  steer(task: string, text: string, opts?: { resolveKey?: string }): Promise<void>;
  peek(task: string, lines?: number): Promise<string>;
  control(task: string, action: "interrupt" | "exit" | "relaunch"): Promise<void>;
  teardown(task: string, opts?: { force?: boolean }): Promise<void>;
  prCheck(task: string, pr: string): Promise<void>;
  prMerge(task: string, pr: string): Promise<void>;
  /** The scout's report, if it wrote one. */
  readReport(task: string): Promise<string | null>;
  snapshot(): Promise<FleetSnapshot>;
}
