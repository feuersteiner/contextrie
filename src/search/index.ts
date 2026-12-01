import { entryItems, Loader } from "../loader/index.ts";
import type { DirectoryRecord, Reference, ReferencePath } from "../types.ts";
import { grep } from "./grep.ts";
import type { Candidate, FindOptions, FindResult, MatchSource, Passage, Reason } from "./types.ts";

export { grep } from "./grep.ts";

const DEFAULT_LIMIT = 20;
const DEFAULT_PASSAGES = 3;

/** Points per distinct matched query word for each source: record text, then references, then raw content. */
const WEIGHTS: Record<MatchSource, number> = { purpose: 3, description: 3, term: 3, reference: 2, content: 1 };
const SOURCE_ORDER: MatchSource[] = ["purpose", "description", "term", "reference", "content"];

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isString = (value: unknown): value is string => typeof value === "string";

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A record's own terms and references, keeping only values that fit the record format; Validate reports the rest. */
const recordTerms = (record: DirectoryRecord): string[] => {
  const terms: unknown = record.terms;
  return Array.isArray(terms) ? terms.filter(isString) : [];
};

const recordReferences = (record: DirectoryRecord): Reference[] => {
  const references: unknown = record.references;
  if (!Array.isArray(references)) return [];
  return references.flatMap((reference: unknown): Reference[] => {
    if (!isMapping(reference) || !isString(reference.path) || !reference.path.startsWith("/")) return [];
    const path = reference.path as ReferencePath;
    return [isString(reference.why) ? { path, why: reference.why } : { path }];
  });
};

const nonNegativeInteger = (name: string, value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  return value;
};

/** Finds evidence for a query in record text, references and file contents. */
export class Search {
  readonly loader: Loader;

  constructor(root: string) {
    this.loader = new Loader(root);
  }

  /**
   * Rank the paths that match any query word. Words are whitespace-separated and matched case-insensitively
   * as substrings of record purposes, entry descriptions, terms and file lines. References recorded on
   * record-matched paths are followed transitively, once per path. See README "Find" for the scoring.
   * Throws a RangeError when the query has no words or an option is not a non-negative integer.
   */
  async find(query: string, options: FindOptions = {}): Promise<FindResult> {
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
    if (!words.length) throw new RangeError("The query has no words");
    const limit = nonNegativeInteger("limit", options.limit, DEFAULT_LIMIT);
    const passageLimit = nonNegativeInteger("passages", options.passages, DEFAULT_PASSAGES);
    const patterns = words.map((word) => {
      const literal = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return { word, regex: new RegExp(literal, "iu") };
    });
    const wordsIn = (text: string) => patterns.filter(({ regex }) => regex.test(text)).map(({ word }) => word);

    const load = await this.loader.load();
    const crawled = new Set<string>([...load.directories, ...load.files]);
    const reasons = new Map<ReferencePath, Reason[]>();
    const add = (path: ReferencePath, reason: Reason) => reasons.set(path, [...(reasons.get(path) ?? []), reason]);

    // Record text: purposes and directory terms belong to the directory, descriptions and entry terms to the entry.
    const direct = new Map<ReferencePath, Set<string>>();
    const references = new Map<ReferencePath, Reference[]>();
    const matchText = (path: ReferencePath, source: "purpose" | "description" | "term", text: string) => {
      const matched = wordsIn(text);
      if (!matched.length || !crawled.has(path)) return;
      add(path, { source, words: matched, text });
      direct.set(path, new Set([...(direct.get(path) ?? []), ...matched]));
    };
    const cite = (path: ReferencePath, cited: Reference[]) =>
      references.set(path, [...(references.get(path) ?? []), ...cited]);
    for (const [directory, record] of load.records) {
      if (isString(record.purpose)) matchText(directory, "purpose", record.purpose);
      for (const term of recordTerms(record)) matchText(directory, "term", term);
      cite(directory, recordReferences(record));
      for (const item of entryItems(directory, record)) {
        if (item.description !== undefined) matchText(item.path, "description", item.description);
        for (const term of item.terms) matchText(item.path, "term", term);
        cite(item.path, item.references);
      }
    }

    // References: breadth-first from record matches; each path is expanded once, so cycles end.
    // A target carries the words that led to the paths citing it.
    let level = [...direct].sort(([a], [b]) => compareCodeUnits(a, b));
    const visited = new Set<string>(direct.keys());
    while (level.length) {
      const next = new Map<ReferencePath, Set<string>>();
      for (const [from, carried] of level) {
        for (const reference of references.get(from) ?? []) {
          const directory: ReferencePath = `${reference.path}/`;
          const target = crawled.has(reference.path) ? reference.path : crawled.has(directory) ? directory : undefined;
          if (!target) continue;
          const inherited = words.filter((word) => carried.has(word));
          const why = reference.why === undefined ? {} : { why: reference.why };
          add(target, { source: "reference", words: inherited, from, ...why });
          if (!visited.has(target)) next.set(target, new Set([...(next.get(target) ?? []), ...carried]));
        }
      }
      for (const path of next.keys()) visited.add(path);
      level = [...next].sort(([a], [b]) => compareCodeUnits(a, b));
    }

    // Content: one alternation of every word, then the words found across all matching lines.
    const anyWord = new RegExp(patterns.map(({ regex }) => regex.source).join("|"), "iu");
    const content = await grep(this.loader.root, load.files, anyWord);
    const passages = new Map<ReferencePath, Passage[]>();
    for (const match of content.matches) {
      const matched = wordsIn(match.passages.map(({ text }) => text).join("\n"));
      add(match.path, { source: "content", words: matched, lines: match.passages.length });
      passages.set(match.path, match.passages.slice(0, passageLimit));
    }

    const candidates = [...reasons].map(([path, found]): Candidate => {
      const ordered = found.toSorted((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source));
      const score = SOURCE_ORDER.reduce((sum, source) => {
        const matched = new Set(ordered.filter((reason) => reason.source === source).flatMap((reason) => reason.words));
        return sum + WEIGHTS[source] * matched.size;
      }, 0);
      return { path, score, reasons: ordered, passages: passages.get(path) ?? [] };
    });
    candidates.sort((a, b) => b.score - a.score || compareCodeUnits(a.path, b.path));

    return {
      query,
      words,
      candidates: candidates.slice(0, limit),
      total: candidates.length,
      skipped: content.skipped,
      errors: content.errors,
      diagnostics: load.diagnostics,
    };
  }
}
