import { relative, sep } from "node:path";
import { context, createJudgy, question } from "judgy";
import type { Judgy } from "judgy";
import { entryItems, Loader, resolveRepoPath } from "../loader/index.ts";
import type { DirectoryPath } from "../loader/types.ts";
import { grep } from "../search/index.ts";
import type { FileError, SkippedFile } from "../search/types.ts";
import type { DirectoryRecord, Reference, ReferencePath } from "../types.ts";
import type { AssessJudgment, AssessOptions, AssessPassage, AssessReason, AssessResult } from "./types.ts";

const DEFAULT_MODEL = "jev-latest";
/** A citing file is judged in passages of at most this many lines. */
const BLOCK_LINES = 40;
const MISSING_KEY = "TYPESAFE_AI_API_KEY is not set, so the passages were not judged.";

type Candidate = Omit<AssessPassage, "judgment">;

/** An entry that records references: a file through its entry, a directory through its record's top level. */
interface Citing {
  path: ReferencePath;
  kind: "file" | "directory";
  record: DirectoryPath;
  references: Reference[];
  /** A file entry's description, or a directory record's purpose. */
  text?: string;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isString = (value: unknown): value is string => typeof value === "string";

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A record's top-level references, keeping only values that fit the record format; Validate reports the rest. */
const recordReferences = (record: DirectoryRecord): Reference[] => {
  const references: unknown = record.references;
  if (!Array.isArray(references)) return [];
  return references.flatMap((reference: unknown): Reference[] => {
    if (!isMapping(reference) || !isString(reference.path) || !reference.path.startsWith("/")) return [];
    const path = reference.path as ReferencePath;
    return [isString(reference.why) ? { path, why: reference.why } : { path }];
  });
};

/** A path without its trailing slashes, so the root becomes "". */
const bare = (path: string): string => path.replace(/\/+$/, "");

/** Whether a reference to `cited` names `changed` itself or an ancestor directory of it. */
const cites = (cited: string, changed: string): boolean =>
  bare(changed) === bare(cited) || bare(changed).startsWith(`${bare(cited)}/`);

/** Normalize a repository-rooted path, keeping a trailing slash; throws a RangeError for other paths. */
const normalize = (root: string, path: string): ReferencePath => {
  const inside = relative(root, resolveRepoPath(root, path)).split(sep).join("/");
  if (inside === "") return "/";
  return path.endsWith("/") ? `/${inside}/` : `/${inside}`;
};

/**
 * A line mentions a changed file when it contains the file name as a whole path segment: not preceded by a
 * letter, digit, `_`, `-` or `.`, and not followed by a letter, digit, `_`, `-` or a `.` that starts another
 * extension. A changed directory is mentioned by its name followed by `/`. The root has no name to mention.
 */
const mentionPattern = (changed: ReferencePath): RegExp | undefined => {
  const name = changed.split("/").filter(Boolean).at(-1);
  if (name === undefined) return undefined;
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = "(?<![\\p{L}\\p{N}_.-])";
  return changed.endsWith("/")
    ? new RegExp(`${before}${literal}/`, "u")
    : new RegExp(`${before}${literal}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, "u");
};

/** The focused yes/no question Jev answers for every passage. */
const editQuestion = (changed: ReferencePath) =>
  question("edit")
    .ask(`Given that ${changed} changed, does this passage need an edit?`)
    .bool({
      true: `The passage relies on ${changed}, and the change may have made it wrong, outdated or broken.`,
      false: `The passage is still accurate after the change, or it does not rely on ${changed}.`,
    });

/** The text Jev judges: the change, why the passage is a candidate, and the passage itself. */
const passageContext = ({ path, changed, line, end, text, reason }: Candidate, note: string | undefined): string => {
  const parts = [`Changed path: ${changed}`];
  if (note !== undefined) parts.push(`What changed: ${note}`);
  if (reason.kind === "reference") {
    parts.push(`${path} records that it relies on:`);
    for (const reference of reason.references) {
      parts.push(reference.why === undefined ? `- ${reference.path}` : `- ${reference.path}: ${reference.why}`);
    }
    if (reason.description !== undefined) parts.push(`Description of ${path}: ${reason.description}`);
  } else {
    parts.push(`${path} mentions ${changed} without recording a reference to it.`);
  }
  if (line === undefined) parts.push(`Purpose of ${path}:`);
  else parts.push(line === end ? `Passage from ${path}, line ${line}:` : `Passage from ${path}, lines ${line}-${end}:`);
  parts.push(text);
  return parts.join("\n");
};

/**
 * Ask Jev whether one passage needs an edit. judgy returns a failed request or answer as a value, which becomes a
 * failed judgment; the message keeps the underlying error's message, such as a network error, when there is one.
 */
const judge = async (judgy: Judgy, candidate: Candidate, note: string | undefined): Promise<AssessJudgment> => {
  const answer = await judgy.run(context().text(passageContext(candidate, note)), editQuestion(candidate.changed));
  if (answer.ok) return { status: "judged", needsEdit: answer.value, probability: answer.probability };
  const { message, cause } = answer.error;
  return { status: "failed", message: cause instanceof Error ? `${message} (${cause.message})` : message };
};

/** Keep one report per path, sorted by path. */
const byPath = <T extends { path: ReferencePath }>(items: T[]): T[] =>
  [...new Map(items.map((item) => [item.path, item])).values()].sort((a, b) => compareCodeUnits(a.path, b.path));

/** Finds the passages a change may make stale and has Jev judge each one. */
export class Assessor {
  readonly loader: Loader;

  constructor(root: string) {
    this.loader = new Loader(root);
  }

  /**
   * Collect the passages that changed paths may make stale: blocks of files and purposes of directories whose
   * references cite a changed path or an ancestor of it, and lines that mention a changed path without a reference.
   * Each passage is judged by Jev with a yes/no question when `TYPESAFE_AI_API_KEY` is set; see README "Assess changes".
   * Throws a RangeError when no path is given, a path is not repository-rooted or escapes the root, or the model is empty.
   */
  async assess(paths: readonly string[], options: AssessOptions = {}): Promise<AssessResult> {
    if (!paths.length) throw new RangeError("No changed paths to assess");
    const model = options.model ?? DEFAULT_MODEL;
    if (model.trim() === "") throw new RangeError("The model name is empty");
    const note = options.note?.trim() || undefined;
    const root = this.loader.root;
    const given = paths.map((path) => normalize(root, path));

    const load = await this.loader.load();
    const files = new Set<string>(load.files);
    const directories = new Set<string>(load.directories);
    const changed = [
      ...new Set(given.map((path): ReferencePath => (!path.endsWith("/") && directories.has(`${path}/`) ? `${path}/` : path))),
    ];

    const citing: Citing[] = [...load.records].flatMap(([directory, record]): Citing[] => [
      {
        path: directory,
        kind: "directory",
        record: directory,
        references: recordReferences(record),
        ...(isString(record.purpose) ? { text: record.purpose } : {}),
      },
      ...entryItems(directory, record)
        .filter((item) => item.kind === "file" && files.has(item.path))
        .map((item): Citing => ({
          path: item.path,
          kind: "file",
          record: directory,
          references: item.references,
          ...(item.description === undefined ? {} : { text: item.description }),
        })),
    ]);

    // For each changed path, the entries citing it or an ancestor, merged per entry; the changed path itself is left out.
    const citations = changed.map((path) => {
      const merged = new Map<ReferencePath, Citing>();
      for (const entry of citing) {
        const references = entry.references.filter((reference) => cites(reference.path, path));
        if (!references.length || bare(entry.path) === bare(path)) continue;
        const known = merged.get(entry.path);
        merged.set(entry.path, { ...entry, references: [...(known?.references ?? []), ...references] });
      }
      return { path, entries: [...merged.values()] };
    });

    const citingFiles = [
      ...new Set(citations.flatMap(({ entries }) => entries.filter((entry) => entry.kind === "file").map((entry) => entry.path))),
    ];
    const contents = await grep(root, citingFiles, /^/);
    const lines = new Map(contents.matches.map(({ path, passages }) => [path, passages]));
    const skipped: SkippedFile[] = [...contents.skipped];
    const errors: FileError[] = [...contents.errors];

    const candidates: Candidate[] = [];
    for (const { path: changedPath, entries } of citations) {
      for (const entry of entries) {
        const reason: AssessReason = {
          kind: "reference",
          record: entry.record,
          references: entry.references,
          ...(entry.kind === "file" && entry.text !== undefined ? { description: entry.text } : {}),
        };
        if (entry.kind === "directory") {
          candidates.push({ path: entry.path, changed: changedPath, text: entry.text ?? "", reason });
          continue;
        }
        const all = lines.get(entry.path) ?? [];
        for (let start = 0; start < all.length; start += BLOCK_LINES) {
          const block = all.slice(start, start + BLOCK_LINES);
          candidates.push({
            path: entry.path,
            changed: changedPath,
            line: block[0]?.line,
            end: block.at(-1)?.line,
            text: block.map(({ text }) => text).join("\n"),
            reason,
          });
        }
      }

      // Unlinked mentions: files citing this changed path are covered by their blocks, and the changed file is left out.
      const pattern = mentionPattern(changedPath);
      if (!pattern) continue;
      const covered = new Set<string>(entries.map((entry) => entry.path));
      const searched = load.files.filter((file) => file !== changedPath && !covered.has(file));
      const mentions = await grep(root, searched, pattern);
      skipped.push(...mentions.skipped);
      errors.push(...mentions.errors);
      for (const match of mentions.matches) {
        for (const { line, text } of match.passages) {
          candidates.push({ path: match.path, changed: changedPath, line, end: line, text, reason: { kind: "mention" } });
        }
      }
    }
    candidates.sort(
      (a, b) =>
        compareCodeUnits(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || compareCodeUnits(a.changed, b.changed),
    );

    const report = { changed, model, skipped: byPath(skipped), errors: byPath(errors), diagnostics: load.diagnostics };
    const key = process.env.TYPESAFE_AI_API_KEY;
    if (!key) {
      const passages = candidates.map((candidate): AssessPassage => ({ ...candidate, judgment: { status: "unjudged" } }));
      return { ...report, judged: false, message: MISSING_KEY, passages, files: [] };
    }

    // One Jev request per passage, sent one at a time in output order.
    const judgy = createJudgy({ fetch: options.fetch }).jev(key, model);
    const passages: AssessPassage[] = [];
    for (const candidate of candidates) passages.push({ ...candidate, judgment: await judge(judgy, candidate, note) });
    const needing = passages.filter(({ judgment }) => judgment.status === "judged" && judgment.needsEdit);
    return { ...report, judged: true, passages, files: [...new Set(needing.map(({ path }) => path))] };
  }
}
