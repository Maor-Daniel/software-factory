import { type ApplyRequest, type OrganizeResult, type OrganizeRun, type UndoResult, applyOrganize, organizeHistory, undoOrganize } from "./apply";
import { OrganizePlanner, type OrganizePreview, type PlannerOptions } from "./plan";

/** What the server asks for. Tests replace it. */
export interface OrganizerApi {
  preview(folder: string): Promise<OrganizePreview>;
  apply(folder: string, req?: ApplyRequest): Promise<OrganizeResult>;
  history(folder: string): Promise<OrganizeRun[]>;
  undo(folder: string, id?: string): Promise<UndoResult>;
}

/** The folder organizer: a file goes into the folder named for its kind. */
export class Organizer implements OrganizerApi {
  private readonly planner: OrganizePlanner;

  constructor(opts: PlannerOptions = {}) {
    this.planner = new OrganizePlanner(opts);
  }

  preview(folder: string): Promise<OrganizePreview> {
    return this.planner.preview(folder);
  }
  apply(folder: string, req: ApplyRequest = {}): Promise<OrganizeResult> {
    return applyOrganize(this.planner, folder, req);
  }
  history(folder: string): Promise<OrganizeRun[]> {
    return organizeHistory(this.planner, folder);
  }
  undo(folder: string, id?: string): Promise<UndoResult> {
    return undoOrganize(this.planner, folder, id);
  }
}
