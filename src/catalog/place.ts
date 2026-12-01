import { YAML } from "bun";
import { readFile, writeFile } from "node:fs/promises";
import { resolveRepoPath } from "../loader/index.ts";
import type { DirectoryPath, LoadResult } from "../loader/types.ts";
import { Search } from "../search/index.ts";
import type { Reason } from "../search/types.ts";
import type { ReferencePath, RootRecord } from "../types.ts";
import type { ConfirmResult, PlaceOptions, PlaceProblem, PlaceResult, Suggestion } from "./types.ts";

const ROOT_RECORD: ReferencePath = "/.contextrie";
const DEFAULT_LIMIT = 5;
const MIN_WORD_LENGTH = 3;

/** Common English function words. Find matches substrings, so these would match most record text ("the" in "other"). */
const STOP_WORDS = new Set([
  "about", "also", "and", "are", "been", "but", "can", "could", "for", "from", "had", "has", "have", "how",
  "into", "its", "not", "our", "should", "some", "such", "than", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "those", "was", "were", "what", "when", "where", "which", "while",
  "who", "will", "with", "would", "you", "your",
]);

type RecordReason = Extract<Reason, { source: "purpose" | "description" | "term" }>;

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRecordText = (reason: Reason): reason is RecordReason =>
  reason.source === "purpose" || reason.source === "description" || reason.source === "term";

/** The distinct lowercased runs of letters and digits, at least three characters long and not stop words, in text order. */
const searchableWords = (text: string): string[] =>
  [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter(
    (word) => word.length >= MIN_WORD_LENGTH && !STOP_WORDS.has(word),
  );

/** One point per distinct word matched by each record-text source, as find counts them. */
const scoreOf = (reasons: RecordReason[]): number =>
  (["purpose", "description", "term"] as const).reduce(
    (sum, source) => sum + new Set(reasons.filter((reason) => reason.source === source).flatMap(({ words }) => words)).size,
    0,
  );

/** A directory destination, or a file destination in its parent directory. */
const placeOf = (path: ReferencePath): Pick<Suggestion, "directory" | "file"> =>
  path.endsWith("/")
    ? { directory: path as DirectoryPath }
    : { directory: path.slice(0, path.lastIndexOf("/") + 1) as DirectoryPath, file: path };

const keyOf = (suggestion: Suggestion): string => suggestion.file ?? suggestion.directory;

/**
 * Resolve a destination to a crawled directory, ending in `/`, or a crawled file; a directory may omit its trailing slash.
 * Throws a RangeError when the destination is not repository-rooted, or is missing or ignored.
 */
const crawledDestination = (load: LoadResult, destination: string): ReferencePath => {
  if (!destination.startsWith("/")) {
    throw new RangeError(`Destination ${JSON.stringify(destination)} is not repository-rooted: it must start with /`);
  }
  const crawled = new Set<string>([...load.directories, ...load.files]);
  const found = [destination, `${destination}/`].find((path) => crawled.has(path));
  if (found === undefined) {
    throw new RangeError(`Destination ${destination} is not a crawled directory or file: it is missing or ignored`);
  }
  return found as ReferencePath;
};

/** The destination remembered for `source` in the root `sources` setting, or the problem that makes it unusable. */
const rememberedFor = (load: LoadResult, source: string): { suggestion?: Suggestion; problem?: PlaceProblem } => {
  const sources: unknown = (load.records.get("/") as RootRecord | undefined)?.sources;
  const problem = (message: string) => ({ problem: { path: ROOT_RECORD, message } });
  if (sources === undefined) return {};
  if (!isMapping(sources)) return problem("sources must be a mapping from source ids to destinations");
  if (!Object.hasOwn(sources, source)) return {};
  const setting = `sources[${JSON.stringify(source)}]`;
  const value = sources[source];
  if (typeof value !== "string") return problem(`${setting} must be a repository-rooted path string`);
  let destination: ReferencePath;
  try {
    destination = crawledDestination(load, value);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return problem(`${setting}: ${error.message}`);
  }
  return { suggestion: { ...placeOf(destination), remembered: true, score: 0, reasons: [{ source: "remembered", id: source }] } };
};

/** A YAML scalar for a string: plain when it reads back as the same string, otherwise JSON-quoted, which YAML accepts. */
const scalar = (value: string): string =>
  /^[\w/][\w./@-]*$/.test(value) && YAML.parse(value) === value ? value : JSON.stringify(value);

/**
 * Replace the top-level `sources:` block of a record's text, or append one, leaving every other line as it was.
 * The block runs from its key line through the indented lines after it and is written with one line per source,
 * sorted by id. Returns undefined when the number of top-level `sources:` lines does not match `present`,
 * whether the parsed record has the setting.
 */
const withSources = (text: string, sources: Record<string, string>, present: boolean): string | undefined => {
  const lines = text.split("\n");
  const starts = lines.flatMap((line, index) => (/^sources[ \t]*:/.test(line) ? [index] : []));
  if (starts.length !== (present ? 1 : 0)) return undefined;
  const cr = text.includes("\r\n") ? "\r" : "";
  const items = Object.entries(sources).sort(([a], [b]) => compareCodeUnits(a, b));
  const block = ["sources:", ...items.map(([id, path]) => `  ${scalar(id)}: ${scalar(path)}`)].map((line) => `${line}${cr}`);
  const [start] = starts;
  if (start === undefined) return `${text}${text.endsWith("\n") ? "" : `${cr}\n`}${block.join("\n")}\n`;

  // The block ends before the next line that starts in the first column; blank lines before that line stay outside.
  const next = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  let end = next === -1 ? lines.length : next;
  while (end > start + 1 && lines[end - 1]?.trim() === "") end -= 1;
  return [...lines.slice(0, start), ...block, ...lines.slice(end)].join("\n");
};

const isSources = (value: unknown): value is Record<string, string> =>
  isMapping(value) && Object.values(value).every((path) => typeof path === "string");

/** Suggests where incoming information belongs and remembers confirmed destinations of recurring sources. */
export class Placement {
  readonly search: Search;

  constructor(root: string) {
    this.search = new Search(root);
  }

  /**
   * Suggest destinations for `text`: directories whose purpose or terms, and files whose entry description or terms,
   * mention its searchable words, ranked by score. With a source, its remembered destination comes first.
   * See README "Place". Throws a RangeError when the source is empty or the limit is not a non-negative integer.
   */
  async suggest(text: string, options: PlaceOptions = {}): Promise<PlaceResult> {
    const { source, limit = DEFAULT_LIMIT } = options;
    if (source === "") throw new RangeError("The source id is empty");
    if (!Number.isInteger(limit) || limit < 0) throw new RangeError(`limit must be a non-negative integer, got ${limit}`);
    const words = searchableWords(text);

    // Placement ranks find's candidates by record text alone, so it needs all of them, without passages.
    const found = words.length
      ? await this.search.find(words.join(" "), { limit: Number.MAX_SAFE_INTEGER, passages: 0 })
      : undefined;
    const ranked = (found?.candidates ?? []).flatMap((candidate): Suggestion[] => {
      const reasons = candidate.reasons.filter(isRecordText);
      return reasons.length ? [{ ...placeOf(candidate.path), remembered: false, score: scoreOf(reasons), reasons }] : [];
    });
    ranked.sort((a, b) => b.score - a.score || compareCodeUnits(keyOf(a), keyOf(b)));

    // Find does not return its load, so the remembered destination is checked against a load of its own.
    const load = source === undefined ? undefined : await this.search.loader.load();
    const { suggestion, problem } = load && source !== undefined ? rememberedFor(load, source) : {};
    let suggestions = ranked;
    if (suggestion) {
      const match = ranked.find((candidate) => keyOf(candidate) === keyOf(suggestion));
      const first = match ? { ...suggestion, score: match.score, reasons: [...suggestion.reasons, ...match.reasons] } : suggestion;
      suggestions = [first, ...ranked.filter((candidate) => candidate !== match)];
    }

    return {
      ...(source === undefined ? {} : { source }),
      words,
      suggestions: suggestions.slice(0, limit),
      total: suggestions.length,
      problems: problem ? [problem] : [],
      errors: found?.errors ?? [],
      // Both loads crawl the same tree; find's diagnostics are used when it ran.
      diagnostics: found?.diagnostics ?? load?.diagnostics ?? [],
    };
  }

  /**
   * Remember `destination` for `source` in the root record's `sources` setting, rewriting only that setting's block.
   * The destination must be a repository-rooted, crawled directory or file. Throws a RangeError for an empty source
   * or an invalid destination, and an Error when the root record is missing or cannot be updated safely.
   */
  async confirm(source: string, destination: string): Promise<ConfirmResult> {
    if (source === "") throw new RangeError("The source id is empty");
    const load = await this.search.loader.load();
    if (!load.records.has("/")) {
      const cause = load.diagnostics.find((diagnostic) => diagnostic.record === "/");
      throw new Error(
        cause
          ? `Cannot remember the destination: ${cause.path}: ${cause.kind}: ${cause.message}`
          : `Cannot remember the destination: there is no root record ${ROOT_RECORD}`,
      );
    }
    const target = crawledDestination(load, destination);

    const file = resolveRepoPath(this.search.loader.root, ROOT_RECORD);
    const raw = await readFile(file, "utf8");
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const text = raw.slice(bom.length);
    const before: unknown = YAML.parse(text);
    if (!isMapping(before)) throw new Error(`Cannot remember the destination: ${ROOT_RECORD} is not a mapping`);
    const { sources, ...rest } = before;
    if (sources !== undefined && !isSources(sources)) {
      throw new Error(`Cannot remember the destination: sources in ${ROOT_RECORD} must map source ids to path strings`);
    }
    if (sources && Object.hasOwn(sources, source) && sources[source] === target) {
      return { source, destination: target, changed: false, diagnostics: load.diagnostics };
    }

    // Edit the text so comments and formatting elsewhere survive, then check that only `sources` changed.
    const next = { ...sources, [source]: target };
    const unsafe = `Cannot update the sources setting in ${ROOT_RECORD} without changing the rest of the record; edit it by hand`;
    const updated = withSources(text, next, sources !== undefined);
    if (updated === undefined) throw new Error(unsafe);
    let after: unknown;
    try {
      after = YAML.parse(updated);
    } catch (error) {
      throw new Error(unsafe, { cause: error });
    }
    if (!isMapping(after)) throw new Error(unsafe);
    const { sources: written, ...kept } = after;
    if (!Bun.deepEquals(written, next) || !Bun.deepEquals(kept, rest)) throw new Error(unsafe);
    await writeFile(file, `${bom}${updated}`);
    return { source, destination: target, changed: true, diagnostics: load.diagnostics };
  }
}
