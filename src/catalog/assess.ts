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

/** The last segment of a changed path; the root has none. */
const nameOf = (changed: ReferencePath): string | undefined => changed.split("/").filter(Boolean).at(-1);

/**
 * A line mentions a changed file when it contains the file name as a whole path segment: not preceded by a
 * letter, digit, `_`, `-` or `.`, and not followed by a letter, digit, `_`, `-` or a `.` that starts another
 * extension. A changed directory is mentioned by its name followed by `/`. The root has no name to mention.
 */
const mentionPattern = (changed: ReferencePath): RegExp | undefined => {
  const name = nameOf(changed);
  if (name === undefined) return undefined;
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = "(?<![\\p{L}\\p{N}_.-])";
  return changed.endsWith("/")
    ? new RegExp(`${before}${literal}/`, "u")
    : new RegExp(`${before}${literal}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, "u");
};

/** Candidates with the same path and lines show the same passage, so they share one request. */
const samePassage = (a: Candidate, b: Candidate): boolean => a.path === b.path && a.line === b.line && a.end === b.end;

const compareCandidates = (a: Candidate, b: Candidate): number =>
  compareCodeUnits(a.path, b.path) ||
  (a.line ?? 0) - (b.line ?? 0) ||
  (a.end ?? 0) - (b.end ?? 0) ||
  compareCodeUnits(a.changed, b.changed);

/** The focused yes/no question Jev answers for a passage and one changed path; its id is the changed path. */
const editQuestion = (changed: ReferencePath) =>
  question(changed)
    .ask(`Given that ${changed} changed, does this passage need an edit?`)
    .bool({
      true: `The passage relies on ${changed}, and the change may have made it wrong, outdated or broken.`,
      false: `The passage is still accurate after the change, or it does not rely on ${changed}.`,
    });

/**
 * The text Jev judges for one passage: each changed path the passage relates to and why, the caller's note,
 * and the passage itself. A record passage stands for a directory's purpose or for a file without readable text.
 */
const passageContext = (group: [Candidate, ...Candidate[]], note: string | undefined): string => {
  const { path, line, end, text } = group[0];
  const parts: string[] = [];
  let description: string | undefined;
  for (const { changed, reason } of group) {
    parts.push(`Changed path: ${changed}`);
    if (reason.kind === "mention") {
      const name = changed.endsWith("/") ? `${nameOf(changed)}/` : nameOf(changed);
      parts.push(`${path} mentions the name ${name}, which may refer to ${changed}, without recording a reference to it.`);
      continue;
    }
    parts.push(`${path} records that it relies on:`);
    for (const reference of reason.references) {
      parts.push(reference.why === undefined ? `- ${reference.path}` : `- ${reference.path}: ${reference.why}`);
    }
    description ??= reason.description;
  }
  if (note !== undefined) parts.push(`What changed: ${note}`);
  if (line !== undefined) {
    if (description !== undefined) parts.push(`Description of ${path}: ${description}`);
    parts.push(line === end ? `Passage from ${path}, line ${line}:` : `Passage from ${path}, lines ${line}-${end}:`, text);
  } else if (path.endsWith("/")) {
    parts.push(...(text ? [`Purpose of ${path}:`, text] : [`No purpose is recorded for ${path}.`]));
  } else {
    parts.push(
      ...(text
        ? [`The content of ${path} is not available as text. Its description:`, text]
        : [`The content of ${path} is not available as text, and it has no description.`]),
    );
  }
  return parts.join("\n");
};

/**
 * Ask Jev, in one request, one question per changed path that a passage relates to. judgy returns a failed request
 * or answer as a value, which becomes a failed judgment; the message keeps the underlying error's message, such as
 * a network error, when there is one.
 */
const judge = async (
  judgy: Judgy,
  group: [Candidate, ...Candidate[]],
  note: string | undefined,
): Promise<AssessPassage[]> => {
  const answers = await judgy.run(
    context().text(passageContext(group, note)),
    group.map(({ changed }) => editQuestion(changed)),
  );
  return group.map((candidate): AssessPassage => {
    const answer = answers[candidate.changed];
    // judgy answers every question it was asked, failed or not, so this only guards against a broken contract.
    if (!answer) throw new Error(`judgy returned no answer for ${candidate.changed}`);
    if (answer.ok) return { ...candidate, judgment: { status: "judged", needsEdit: answer.value, probability: answer.probability } };
    const { message, cause } = answer.error;
    const judgment: AssessJudgment = {
      status: "failed",
      message: cause instanceof Error ? `${message} (${cause.message})` : message,
    };
    return { ...candidate, judgment };
  });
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
   * references cite a changed path or an ancestor of it (or a file's description when it has no readable text),
   * and lines that mention a changed path's name without a reference. When `TYPESAFE_AI_API_KEY` is set, Jev answers
   * one yes/no question per passage and changed path, one request per passage; see README "Assess changes".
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
        const all = entry.kind === "file" ? (lines.get(entry.path) ?? []) : [];
        // A record passage, without lines: a directory's purpose, or the description of a file with no readable
        // text (empty, skipped or unreadable), so that every citing entry is judged or listed.
        if (!all.length) candidates.push({ path: entry.path, changed: changedPath, text: entry.text ?? "", reason });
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
    candidates.sort(compareCandidates);

    const report = { changed, model, skipped: byPath(skipped), errors: byPath(errors), diagnostics: load.diagnostics };
    // A blank key is no key; the key itself is never logged or returned.
    const key = process.env.TYPESAFE_AI_API_KEY?.trim();
    if (!key) {
      const passages = candidates.map((candidate): AssessPassage => ({ ...candidate, judgment: { status: "unjudged" } }));
      return { ...report, judged: false, message: MISSING_KEY, passages, files: [] };
    }

    // One Jev request per distinct passage, with one question per changed path it relates to, sent one at a time
    // in output order. Sorting puts candidates for the same passage next to each other.
    const groups: [Candidate, ...Candidate[]][] = [];
    for (const candidate of candidates) {
      const group = groups.at(-1);
      if (group && samePassage(group[0], candidate)) group.push(candidate);
      else groups.push([candidate]);
    }
    const judgy = createJudgy({ fetch: options.fetch }).jev(key, model);
    const passages: AssessPassage[] = [];
    for (const group of groups) passages.push(...(await judge(judgy, group, note)));
    const needing = passages.filter(({ judgment }) => judgment.status === "judged" && judgment.needsEdit);
    return { ...report, judged: true, passages, files: [...new Set(needing.map(({ path }) => path))] };
  }
}
