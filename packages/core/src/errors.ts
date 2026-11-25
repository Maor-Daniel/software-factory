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
  | "project-invalid";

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
