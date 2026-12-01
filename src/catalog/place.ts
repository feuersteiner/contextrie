import { YAML } from "bun";
import { constants } from "node:fs";
import { access, chmod, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolveRepoPath } from "../loader/index.ts";
import type { DirectoryPath, LoadResult } from "../loader/types.ts";
import { Search } from "../search/index.ts";
import type { Reason } from "../search/types.ts";
import type { ReferencePath, RootRecord } from "../types.ts";
import type { ConfirmResult, PlaceOptions, PlaceProblem, PlaceResult, Suggestion } from "./types.ts";

const ROOT_RECORD: ReferencePath = "/.contextrie";
const DEFAULT_LIMIT = 5;
/** Minimum word length in code points, so that Indic vowel signs and viramas count. */
const MIN_WORD_LENGTH = 3;

/** Common English function words. Find matches substrings, so these would match most record text ("the" in "other"). */
const STOP_WORDS = new Set([
  "about", "also", "and", "are", "been", "but", "can", "could", "for", "from", "had", "has", "have", "how",
  "into", "its", "not", "our", "should", "some", "such", "than", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "those", "was", "were", "what", "when", "where", "which", "while",
  "who", "will", "with", "would", "you", "your",
]);

/** A mapping key at the start of a line: a quoted or plain scalar (where `#` starts a comment only after a space), then `:`. */
const KEY_LINE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?:[^\s#"'-]|-(?=\S))(?:[^#]|(?<=\S)#)*?)[ \t]*:(?=[ \t]|$)/;
/** After an entry's key and `:`: the spacing, a single-line quoted or plain value, and the trailing spacing and comment. */
const ENTRY_VALUE = /^([ \t]+)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#"'](?:[^#]|(?<=\S)#)*?)([ \t]*(?:#.*)?)$/;
const BLANK_OR_COMMENT = /^[ \t]*(?:#.*)?$/;

type RecordReason = Extract<Reason, { source: "purpose" | "description" | "term" }>;

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSources = (value: unknown): value is Record<string, string> =>
  isMapping(value) && Object.values(value).every((path) => typeof path === "string");

const isRecordText = (reason: Reason): reason is RecordReason =>
  reason.source === "purpose" || reason.source === "description" || reason.source === "term";

/**
 * The distinct runs of letters, combining marks, digits and zero-width (non-)joiners of the NFC-normalized text, in their
 * own spelling and text order, that are at least three code points long and not stop words.
 */
const searchableSpellings = (text: string): string[] =>
  [...new Set(text.normalize("NFC").match(/[\p{L}\p{M}\p{N}\u200C\u200D]+/gu) ?? [])].filter(
    (run) => [...run].length >= MIN_WORD_LENGTH && !STOP_WORDS.has(run.toLowerCase()),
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
  // An empty `sources:` placeholder parses as null and means no remembered destinations.
  if (sources === undefined || sources === null) return {};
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

/** The text's lines without their line breaks. */
const linesOf = (text: string): string[] => text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

const indentOf = (line: string): string => line.slice(0, line.length - line.trimStart().length);

/** A key token without its quotes. */
const keyName = (token: string): string =>
  token.startsWith('"') || token.startsWith("'") ? String(YAML.parse(token)) : token;

/** The key a line starts with, unquoted; undefined when the line does not start with a key. */
const keyOfLine = (line: string): string | undefined => {
  const token = KEY_LINE.exec(line)?.[1];
  return token === undefined ? undefined : keyName(token);
};

/**
 * The first key repeated at the top level or among the entries of a block-style `sources`, found line by line
 * because Bun.YAML keeps the last of repeated keys without an error. Comments and blank lines are skipped.
 */
const repeatedKey = (lines: string[]): string | undefined => {
  const topLevel = new Set<string>();
  let inSources = false;
  let entries: { indent: number; ids: Set<string> } | undefined;
  for (const line of lines) {
    if (BLANK_OR_COMMENT.test(line)) continue;
    const indent = indentOf(line).length;
    if (indent === 0) {
      const name = keyOfLine(line);
      inSources = name === "sources";
      entries = undefined;
      if (name === undefined) continue;
      if (topLevel.has(name)) return `the key ${JSON.stringify(name)}`;
      topLevel.add(name);
    } else if (inSources) {
      entries ??= { indent, ids: new Set() };
      const id = indent === entries.indent ? keyOfLine(line.trimStart()) : undefined;
      if (id === undefined) continue;
      if (entries.ids.has(id)) return `the source ${JSON.stringify(id)}`;
      entries.ids.add(id);
    }
  }
  return undefined;
};

/**
 * Split a `sources` entry line at `indent` into its id and the text around its value; undefined unless the line is one
 * `id: value` pair with a single-line value and at most a trailing comment.
 */
const entryParts = (line: string, indent: string): { id: string; head: string; tail: string } | undefined => {
  if (indentOf(line) !== indent) return undefined;
  const rest = line.slice(indent.length);
  const key = KEY_LINE.exec(rest);
  const value = key && ENTRY_VALUE.exec(rest.slice(key[0].length));
  if (!key?.[1] || !value) return undefined;
  return { id: keyName(key[1]), head: `${indent}${key[0]}${value[1]}`, tail: value[3] ?? "" };
};

/**
 * Insert lines after `lines[index]` of a text split on "\n", ending each like that line. When that line is the last one
 * and has no line break, it takes the ending of the line before it and the last inserted line gets none.
 */
const insertAfter = (lines: string[], index: number, added: string[]): string[] => {
  const last = index === lines.length - 1;
  const cr = ((last ? lines[index - 1] : lines[index]) ?? "").endsWith("\r") ? "\r" : "";
  const ended = added.map((line, position) => (last && position === added.length - 1 ? line : `${line}${cr}`));
  const kept = last ? [...lines.slice(0, index), `${lines[index]}${cr}`] : lines.slice(0, index + 1);
  return [...kept, ...ended, ...lines.slice(index + 1)];
};

/**
 * Write `source: destination` into a record's text by changing one line and keeping every other line verbatim. An existing
 * entry for the source gets the new value, keeping its key, spacing and trailing comment. A new source gets one line after
 * the block's last entry, indented like the entries, or two spaces after the key line when the block has none. Without the
 * setting (`present` false), a `sources:` block is appended. The block ends before the next line that starts in the first
 * column and is neither blank nor a comment. Throws when the setting cannot be located or edited one line at a time.
 */
const withSource = (text: string, source: string, destination: string, present: boolean): string => {
  const lines = text.split("\n");
  const bare = linesOf(text);
  const entry = (indent: string) => `${indent}${scalar(source)}: ${scalar(destination)}`;
  const starts = bare.flatMap((line, index) => (keyOfLine(line) === "sources" ? [index] : []));
  if (starts.length !== (present ? 1 : 0)) {
    throw new Error(`Cannot locate the sources setting in ${ROOT_RECORD} to update it; edit it by hand`);
  }
  const [start] = starts;
  if (start === undefined) {
    return insertAfter(lines, text.endsWith("\n") ? lines.length - 2 : lines.length - 1, ["sources:", entry("  ")]).join("\n");
  }

  const keyLine = bare[start] ?? "";
  if (!BLANK_OR_COMMENT.test(keyLine.slice(KEY_LINE.exec(keyLine)?.[0].length))) {
    throw new Error(`Cannot update sources in ${ROOT_RECORD}: write it in block style, with only a comment after "sources:"`);
  }
  const next = bare.findIndex((line, index) => index > start && /^[^\s#]/.test(line));
  const block = bare.slice(start + 1, next === -1 ? lines.length : next);
  const entryLines = block.flatMap((line, offset) => (BLANK_OR_COMMENT.test(line) ? [] : [{ index: start + 1 + offset, line }]));
  const indent = entryLines[0] ? indentOf(entryLines[0].line) : "  ";
  const entries = entryLines.map(({ index, line }) => ({ index, parts: entryParts(line, indent) }));
  if (entries.some(({ parts }) => parts === undefined)) {
    throw new Error(
      `Cannot update sources in ${ROOT_RECORD}: write each source as one "id: destination" line at the same indentation`,
    );
  }
  const existing = entries.find(({ parts }) => parts?.id === source);
  if (!existing?.parts) return insertAfter(lines, entries.at(-1)?.index ?? start, [entry(indent)]).join("\n");
  const { head, tail } = existing.parts;
  const cr = lines[existing.index]?.endsWith("\r") ? "\r" : "";
  return lines.map((line, index) => (index === existing.index ? `${head}${scalar(destination)}${tail}${cr}` : line)).join("\n");
};

/**
 * Replace a file, following a symbolic link to its target, through a temporary file beside the target that gets the
 * target's mode, so a failed write never truncates it. Refuses a target that is not writable.
 */
const replaceFile = async (path: string, text: string): Promise<void> => {
  const target = await realpath(path);
  await access(target, constants.W_OK);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text);
    await chmod(temporary, (await stat(target)).mode & 0o7777);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
};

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
    const spellings = searchableSpellings(text);
    const words = [...new Set(spellings.map((spelling) => spelling.toLowerCase()))];

    // Placement ranks find's candidates by record text alone, so it needs all of them, without passages.
    // Find lowercases the words itself and also matches each spelling as written.
    const found = spellings.length
      ? await this.search.find(spellings.join(" "), { limit: Number.MAX_SAFE_INTEGER, passages: 0 })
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
   * Remember `destination` for `source` in the root record's `sources` setting by changing or adding one line.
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
    // An empty `sources:` placeholder parses as null and is filled like an empty mapping.
    const { sources = null, ...rest } = before;
    const current = sources ?? {};
    if (!isSources(current)) {
      throw new Error(`Cannot remember the destination: sources in ${ROOT_RECORD} must map source ids to path strings`);
    }
    if (Object.hasOwn(current, source) && current[source] === target) {
      return { source, destination: target, changed: false, diagnostics: load.diagnostics };
    }
    const repeated = repeatedKey(linesOf(text));
    if (repeated) {
      throw new Error(`Cannot remember the destination: ${ROOT_RECORD} repeats ${repeated}, and YAML keeps only the last`);
    }

    // Edit one line of the text so every other line survives, then check that only this source changed.
    const next = { ...current, [source]: target };
    const updated = withSource(text, source, target, Object.hasOwn(before, "sources"));
    const unsafe = `Cannot update the sources setting in ${ROOT_RECORD} without changing the rest of the record; edit it by hand`;
    let after: unknown;
    try {
      after = YAML.parse(updated);
    } catch (error) {
      throw new Error(unsafe, { cause: error });
    }
    if (!isMapping(after)) throw new Error(unsafe);
    const { sources: written, ...kept } = after;
    // Repeated keys parse without an error, so they are looked for in the text as well.
    if (!Bun.deepEquals(written, next) || !Bun.deepEquals(kept, rest) || repeatedKey(linesOf(updated))) {
      throw new Error(unsafe);
    }
    await replaceFile(file, `${bom}${updated}`);
    return { source, destination: target, changed: true, diagnostics: load.diagnostics };
  }
}
