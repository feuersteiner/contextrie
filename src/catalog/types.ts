import type { Fetch } from "judgy";
import type { DirectoryPath, LoadDiagnostic } from "../loader/types.ts";
import type { FileError, SkippedFile } from "../search/types.ts";
import type { Reference, ReferencePath } from "../types.ts";

export interface AssessOptions {
  /** What changed, in the caller's words. Sent to Jev with every passage; empty or blank means none. */
  note?: string;
  /** The Jev model that judges the passages. Default `jev-latest`. */
  model?: string;
  /** The `fetch` judgy sends Jev requests with. Defaults to the global `fetch`; tests inject a fake. */
  fetch?: Fetch;
}

/** Why a passage may need an edit after a change. */
export type AssessReason =
  /**
   * The passage's entry cites the changed path, or an ancestor directory of it.
   * `record` is the record holding the citing references and `references` lists them in record order.
   */
  | { kind: "reference"; record: DirectoryPath; references: Reference[]; description?: string }
  /**
   * The passage mentions the changed path's name, and its file's own entry does not cite it. A citation on the
   * file's directory record does not count; that directory is a separate `reference` passage.
   */
  | { kind: "mention" };

/** Jev's answer to whether a passage needs an edit. */
export type AssessJudgment =
  /** No API key was available, so the passage was not sent. */
  | { status: "unjudged" }
  /** `probability` is how likely the passage needs an edit, 0 to 1; `needsEdit` is true from 0.5. */
  | { status: "judged"; needsEdit: boolean; probability: number }
  /** The Jev request or its answer failed; the message says why. */
  | { status: "failed"; message: string };

/** A passage that may need an edit because of one changed path. */
export interface AssessPassage {
  /** The file holding the passage, or the citing directory, ending in `/`. */
  path: ReferencePath;
  /** The changed path this passage was found for. */
  changed: ReferencePath;
  /**
   * 1-based first and last line of the passage in its file. Both are absent for a record passage: a citing
   * directory's purpose, or the description of a citing file with no readable text (empty, skipped or unreadable).
   */
  line?: number;
  end?: number;
  /** The passage's lines joined with `\n`, or a record passage's purpose or description; empty when none is recorded. */
  text: string;
  reason: AssessReason;
  judgment: AssessJudgment;
}

export interface AssessResult {
  /** The changed paths, normalized: repository-rooted, directories ending in `/`, without duplicates, in the order given. */
  changed: ReferencePath[];
  /** False when `TYPESAFE_AI_API_KEY` is not set: then every passage is `unjudged` and `message` says why. */
  judged: boolean;
  message?: string;
  /** The Jev model that judged, or would have judged, the passages. */
  model: string;
  /**
   * One entry per passage and changed path, sorted by path in UTF-16 code unit order, then first line, then last line
   * (record passages first), then changed path.
   */
  passages: AssessPassage[];
  /** Paths with at least one passage judged to need an edit, in UTF-16 code unit order. */
  files: ReferencePath[];
  /** Files whose content was not searched, by path. */
  skipped: SkippedFile[];
  /** Files that could not be read, by path. */
  errors: FileError[];
  /** Load problems; records that failed to load were not consulted. */
  diagnostics: LoadDiagnostic[];
}
