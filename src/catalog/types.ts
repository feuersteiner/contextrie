import type { DirectoryPath, LoadDiagnostic } from "../loader/types.ts";
import type { FileError, Reason } from "../search/types.ts";
import type { ReferencePath } from "../types.ts";

export interface PlaceOptions {
  /** The recurring source the information comes from; its remembered destination is suggested first. */
  source?: string;
  /** Maximum number of suggestions returned, including the remembered one. Default 5. */
  limit?: number;
}

/**
 * Why a destination is suggested: find's record-text reasons (a purpose, description or term
 * that mentions words of the text), or the destination remembered for the source `id`.
 */
export type PlaceReason =
  | Extract<Reason, { source: "purpose" | "description" | "term" }>
  | { source: "remembered"; id: string };

export interface Suggestion {
  /** The destination directory: a crawled directory, ending in `/`. */
  directory: DirectoryPath;
  /** An existing file in `directory` whose entry matched, or the remembered file. */
  file?: ReferencePath;
  /** True for the destination remembered for the source, which always comes first. */
  remembered: boolean;
  /** One point per distinct word of the text that each of purpose, description and term matched; 0 without matches. */
  score: number;
  reasons: PlaceReason[];
}

/** A remembered destination in the root `sources` setting that could not be used. */
export interface PlaceProblem {
  /** The root record that holds the setting, `/.contextrie`. */
  path: ReferencePath;
  message: string;
}

export interface PlaceResult {
  /** The source given in the options, if any. */
  source?: string;
  /** The distinct searchable words of the text, lowercased, in text order. */
  words: string[];
  /** The remembered destination first, then by score, highest first, then by path in UTF-16 code unit order. */
  suggestions: Suggestion[];
  /** Number of suggestions before `limit` was applied. */
  total: number;
  problems: PlaceProblem[];
  /** Files whose content find could not read, passed through from find; placement does not rank by content. */
  errors: FileError[];
  /** Load problems; records that failed to load were not searched. */
  diagnostics: LoadDiagnostic[];
}

export interface ConfirmResult {
  source: string;
  /** The remembered destination: a crawled directory ending in `/`, or a crawled file. */
  destination: ReferencePath;
  /** False when the source already had this destination and the root record was left untouched. */
  changed: boolean;
  /** Load problems found while checking the destination; they do not affect the confirmation. */
  diagnostics: LoadDiagnostic[];
}
