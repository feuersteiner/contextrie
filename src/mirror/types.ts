import type { DirectoryPath, LoadDiagnostic } from "../loader/types.ts";
import type { ReferencePath } from "../types.ts";

export interface MirrorOptions {
  /** Report stale or missing sections without writing any file. */
  check?: boolean;
}

/** A mirror file whose `## Contextrie` section did not match its record. Refresh rewrote it; check only reports it. */
export interface MirrorChange {
  /** The mirror file. */
  path: ReferencePath;
  /** Key of the record the section is generated from. */
  record: DirectoryPath;
  /** `stale`: the section differs from the record. `missing`: the file had no section, so one is appended. */
  reason: "stale" | "missing";
}

/** A mirror file that could not be refreshed or checked. Its content is left untouched. */
export interface MirrorFailure {
  path: ReferencePath;
  record: DirectoryPath;
  message: string;
}

export interface MirrorResult {
  /** Mirror files that were out of date, in record crawl order and then mirror setting order. */
  changes: MirrorChange[];
  /** Mirror files whose section already matched their record. */
  current: ReferencePath[];
  failures: MirrorFailure[];
  /** Problems found while loading the records; an affected record's mirrors are not refreshed. */
  diagnostics: LoadDiagnostic[];
}
