import type { DirectoryRecord, MirrorSetting, Reference, ReferencePath } from "../types.ts";

/** A repository-rooted directory path and record key: `/`, `/src/`. */
export type DirectoryPath = "/" | `/${string}/`;

/** Root-only settings read from the root record, keeping only values the loader can use. */
export interface RootSettings {
  mirror: MirrorSetting[];
  ignore: string[];
}

export type LoadDiagnosticKind = "unreadable" | "syntax" | "not-mapping" | "invalid-setting";

export interface LoadDiagnostic {
  kind: LoadDiagnosticKind;
  /** Key of the affected record: the directory that holds the `.contextrie` file. */
  record: DirectoryPath;
  /** The path that failed: the `.contextrie` file, or the directory when it could not be listed. */
  path: ReferencePath;
  message: string;
}

export interface LoadResult {
  /** Parsed records keyed by directory, in crawl order. Values are unvalidated disk data. */
  records: Map<DirectoryPath, DirectoryRecord>;
  settings: RootSettings;
  /** Every crawled directory, with or without a record, in crawl order. */
  directories: DirectoryPath[];
  /** Every crawled file except `.contextrie` records, in crawl order. */
  files: ReferencePath[];
  diagnostics: LoadDiagnostic[];
}

interface EntryItemFields {
  /** The child name on disk, without a trailing slash. */
  name: string;
  description?: string;
  terms: string[];
  references: Reference[];
}

/**
 * One record entry normalized for iteration. Narrow on `kind`: a directory's `path` ends in `/`
 * and is the key of its own record, so `records.get(item.path)` type-checks.
 */
export type EntryItem =
  | (EntryItemFields & { kind: "file"; path: ReferencePath })
  | (EntryItemFields & { kind: "directory"; path: DirectoryPath });
