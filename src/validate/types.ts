import type { DirectoryPath, LoadDiagnosticKind } from "../loader/types.ts";
import type { ReferencePath } from "../types.ts";

/**
 * The loader's diagnostic kinds, which Validate includes unchanged, plus Validate's own checks.
 * `unreadable` also reports a target path whose directory could not be listed.
 */
export type ValidationFindingKind =
  | LoadDiagnosticKind
  | "schema"
  | "duplicate-entry"
  | "duplicate-reference"
  | "missing-target"
  | "cycle";

export interface ValidationFinding {
  kind: ValidationFindingKind;
  /** Key of the record to edit: the directory that holds the `.contextrie` file. */
  record: DirectoryPath;
  /**
   * The path the finding concerns: an entry, the record's directory for top-level fields and directory references,
   * the first path of a cycle, or the file or directory a loader diagnostic names.
   */
  path: ReferencePath;
  message: string;
  /** Only on `cycle` findings: the full cycle, starting and ending at `path`. */
  cycle?: ReferencePath[];
}

export interface ValidationResult {
  /** Keys of the checked records, in crawl order. */
  records: DirectoryPath[];
  /** Every finding, in a deterministic order. Validation passes when this is empty. */
  findings: ValidationFinding[];
}

/** A well-formed reference path at position `index` in its `references` list. */
export interface ReferenceTarget {
  index: number;
  path: ReferencePath;
}

/** An entry with a valid child name, at position `index` in its record's `entries`. */
export interface ChildEntry {
  index: number;
  /** The child name without a trailing slash; `name` and `name/` name the same child. */
  name: string;
  /** Repository-rooted path; a directory pointer ends in `/`. */
  path: ReferencePath;
  /** The well-formed references of a file entry's metadata, in order. */
  references: ReferenceTarget[];
}

/** What the schema walk of one record yields for the duplicate, target and cycle checks. */
export interface RecordShape {
  findings: ValidationFinding[];
  /** The well-formed top-level references, in order. */
  references: ReferenceTarget[];
  children: ChildEntry[];
}

export type TargetKind = "file" | "directory" | "missing";

/** Reports one problem at a fixed path while walking a record. */
export type Report = (message: string) => void;

/**
 * Reference edges from each owner that has references: a directory, through its record's top-level references,
 * or a file entry.
 */
export type ReferenceGraph = Map<ReferencePath, Set<ReferencePath>>;

/** A cycle of paths that starts and ends at the same path. */
export type Cycle = [ReferencePath, ...ReferencePath[]];
