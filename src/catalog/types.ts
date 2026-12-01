import type { ReferencePath } from "../types.ts";
import type { DirectoryPath, LoadDiagnostic } from "../loader/types.ts";

/**
 * What Maintain flags:
 * - `missing-record`: a crawled directory has no `.contextrie`.
 * - `added`: an immediate child has no entry in its directory's record.
 * - `deleted`: an entry names a child that is not on disk.
 * - `moved`: a deleted entry's child reappeared at a new path, by git rename detection or identical content.
 * - `edited`: a described file changed in git while its entry did not.
 */
export type MaintainFindingKind = "missing-record" | "added" | "deleted" | "moved" | "edited";

export interface MaintainFinding {
  kind: MaintainFindingKind;
  /** The path whose description is missing or stale: the child, the entry's target, the move destination, or the directory without a record. */
  path: ReferencePath;
  /** Key of the record to edit or create: the directory that holds the `.contextrie` file. */
  record: DirectoryPath;
  /** For `moved`: the old path, whose entry should move to `record` under the new name. */
  from?: ReferencePath;
  message: string;
}

/** A git problem that kept moves or edits from being checked, or a base record that could not be read. */
export interface GitDiagnostic {
  kind: "git";
  /** The affected path; `/` for repository-wide problems. */
  path: ReferencePath;
  message: string;
}

/** A path that could not be inspected or read; Maintain leaves it out of the check that needed it and goes on. */
export interface PathDiagnostic {
  kind: "inaccessible";
  path: ReferencePath;
  /** Key of the record that names, or should name, the path. */
  record: DirectoryPath;
  message: string;
}

export type MaintainDiagnostic = LoadDiagnostic | GitDiagnostic | PathDiagnostic;

export interface MaintainOptions {
  /** Base ref for moves and edits, compared against the working tree. Defaults to `HEAD`. */
  since?: string;
  /** `false` skips the git-based kinds (`moved` and `edited`); deletions and additions are then reported unpaired. */
  git?: boolean;
}

export interface MaintainResult {
  /** Findings sorted by path, then kind. */
  findings: MaintainFinding[];
  /** Load diagnostics, then git diagnostics. Any diagnostic means the check is incomplete. */
  diagnostics: MaintainDiagnostic[];
  /** The full commit id compared against the working tree; absent when the git-based kinds were not checked. */
  base?: string;
}

export interface DescribeResult {
  /** Repository-rooted paths of the `.contextrie` files created or changed, in write order. Empty when nothing changed. */
  written: ReferencePath[];
}
