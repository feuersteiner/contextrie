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

/** An entry with a valid child name, at position `index` in its record's `entries`. */
export interface ChildEntry {
  index: number;
  /** The child name without a trailing slash; `name` and `name/` name the same child. */
  name: string;
  /** Repository-rooted path; a directory pointer ends in `/`. */
  path: ReferencePath;
}

/** The well-formed reference paths of one owner, each with its position in the `references` list. */
export interface ReferenceList {
  /** The entry that holds the references, or the record's directory for top-level references. */
  owner: ReferencePath;
  targets: { index: number; path: ReferencePath }[];
}

/** What the schema walk of one record yields for the duplicate, target and cycle checks. */
export interface RecordShape {
  findings: ValidationFinding[];
  children: ChildEntry[];
  references: ReferenceList[];
}

export type TargetKind = "file" | "directory" | "missing";

/** Reports one problem at a fixed path while walking a record. */
export type Report = (message: string) => void;

/** Reference edges by owner, with the record that declares them. */
export type ReferenceGraph = Map<ReferencePath, { record: DirectoryPath; targets: Set<ReferencePath> }>;
