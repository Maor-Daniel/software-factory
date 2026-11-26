import type { Project } from "../schemas";
import type { Board } from "./firstmate/board";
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

/**
 * What a runner needs before it starts a build for a project that goes through a review gate: the gate's daemon running and the
 * runner's own clone registered with it. Kept apart from the runner so the runner does not need to know how the gate works.
 */
export interface GatePrep {
  /** Throws when a build for this project could not get through the gate. Does nothing for projects that do not use it. */
  ensure(project: Project, projectDir: string): Promise<void>;
  /** Extra things for the preflight list. None of them block a mission. */
  preflight(): Promise<PreflightCheck[]>;
}

/** The only keys the factory presses in a worker's terminal: to move the highlight in one of Claude Code's dialogs, and to choose. Never typed text. */
export type ScreenKey = "Down" | "Up" | "Enter";

/** What the pipeline needs from a mission runner. firstmate (headless) is the implementation. */
export interface MissionRunner {
  preflight(): Promise<PreflightCheck[]>;
  dispatch(req: DispatchRequest): Promise<DispatchResult>;
  steer(task: string, text: string, opts?: { resolveKey?: string }): Promise<void>;
  peek(task: string, lines?: number): Promise<string>;
  control(task: string, action: "interrupt" | "exit" | "relaunch"): Promise<void>;
  /** Presses one key in the worker's terminal. Firstmate's own steering can only send Enter, Escape and Ctrl-C, which cannot move a dialog's highlight. */
  pressKey(task: string, key: ScreenKey): Promise<void>;
  teardown(task: string, opts?: { force?: boolean }): Promise<void>;
  /**
   * Ends a task and throws away what it did, then sets its folder aside, so the same task can be dispatched again from scratch.
   * A worker that was started wrong cannot be restarted in place: its brief is written once, and is refused over an existing one.
   */
  retire(task: string): Promise<void>;
  prCheck(task: string, pr: string): Promise<void>;
  prMerge(task: string, pr: string): Promise<void>;
  /** The scout's report, if it wrote one. */
  readReport(task: string): Promise<string | null>;
  /** The Lavish page the task has open for the person to review, if it has one. */
  board(task: string): Promise<Board | null>;
  snapshot(): Promise<FleetSnapshot>;
  /** Makes the project's clone, the one workers branch from, and says where it is. A runner that has no such clone leaves this out. */
  prepareClone?(project: Project): Promise<string>;
}
