export type ErrorCode =
  | "home-exists"
  | "home-missing"
  | "schema-too-new"
  | "path-escape"
  | "invalid-name"
  | "bad-bundle"
  | "checksum-mismatch"
  | "unexpected-file"
  | "target-exists"
  | "export-blocked"
  | "skill-not-found"
  | "skill-exists"
  | "skill-invalid"
  | "skill-unsafe"
  | "skill-blocked"
  | "skill-conflict"
  | "skill-unavailable"
  | "project-invalid"
  | "project-not-git"
  | "project-no-origin"
  | "git-refused"
  | "git-failed"
  | "folder-not-found"
  | "folder-unreadable"
  | "item-not-found"
  | "pipeline-invalid"
  | "missions-unavailable"
  | "missions-not-confirmed"
  | "mission-failed"
  | "mission-deferred"
  | "gate-unavailable"
  | "gate-failed"
  | "account-not-found"
  | "account-exists"
  | "account-invalid"
  | "account-conflict"
  | "account-blocked"
  | "github-unavailable"
  | "github-rate-limited"
  | "github-failed"
  | "reference-not-found"
  | "reference-invalid"
  | "reference-conflict"
  | "reference-unavailable"
  | "workspace-not-found"
  | "workspace-invalid"
  | "workspace-conflict"
  | "worker-not-found"
  | "worker-invalid"
  | "worker-unavailable"
  | "worker-conflict"
  | "pull-not-found"
  | "interview-not-found"
  | "interview-invalid"
  | "interview-unavailable"
  | "interview-conflict"
  | "search-invalid";

/** Every error the core raises on purpose carries a stable code so the CLI and API can map it. */
export class FactoryError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "FactoryError";
  }
}
