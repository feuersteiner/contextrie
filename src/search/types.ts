import type { LoadDiagnostic } from "../loader/types.ts";
import type { ReferencePath } from "../types.ts";

/** One matching line of a file. */
export interface Passage {
  /** 1-based line number. */
  line: number;
  /** The whole line, without its line break. */
  text: string;
}

/** Every matching line of one file, in line order. */
export interface FilePassages {
  path: ReferencePath;
  passages: Passage[];
}

/**
 * Why a file was not searched:
 * `not-regular` for symbolic links and other non-regular files, which are never followed;
 * `too-large` above 1 MiB; `binary` when a NUL byte appears in the first 8000 bytes.
 */
export type SkipReason = "not-regular" | "too-large" | "binary";

export interface SkippedFile {
  path: ReferencePath;
  reason: SkipReason;
}

/** A file that could not be read; its content was not searched. */
export interface FileError {
  path: ReferencePath;
  message: string;
}

export interface GrepResult {
  /** Files with at least one matching line, in the order the files were given. */
  matches: FilePassages[];
  skipped: SkippedFile[];
  errors: FileError[];
}

/** The kind of evidence behind a candidate. */
export type MatchSource = "purpose" | "description" | "term" | "reference" | "content";

/** Why a candidate matched. `words` lists the matched query words in query order. */
export type Reason =
  | { source: "purpose" | "description" | "term"; words: string[]; text: string }
  /** The candidate is the target of a reference recorded on `from`; `words` are those that led to `from`. */
  | { source: "reference"; words: string[]; from: ReferencePath; why?: string }
  /** `lines` counts every matching line, including those beyond the passage limit. */
  | { source: "content"; words: string[]; lines: number };

export interface Candidate {
  /** Repository-rooted path; directories end in `/`. */
  path: ReferencePath;
  score: number;
  reasons: Reason[];
  /** The first matching content lines, up to the passage limit. Empty for directories. */
  passages: Passage[];
}

export interface FindOptions {
  /** Maximum number of candidates returned. Default 20. */
  limit?: number;
  /** Maximum number of passages per candidate. Default 3. */
  passages?: number;
}

export interface FindResult {
  query: string;
  /** The distinct query words, lowercased, in query order. */
  words: string[];
  /** Ranked by score, highest first, then by path in UTF-16 code unit order. */
  candidates: Candidate[];
  /** Number of candidates before `limit` was applied. */
  total: number;
  skipped: SkippedFile[];
  errors: FileError[];
  /** Load problems; records that failed to load were not searched. */
  diagnostics: LoadDiagnostic[];
}
