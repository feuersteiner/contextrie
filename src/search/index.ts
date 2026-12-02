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
   * record-matched paths are followed transitively, carrying the words that led to each citing path.
   * See README "Find" for the scoring.
   * Throws a RangeError when the query has no words or an option is not a non-negative integer.
   */
  async find(query: string, options: FindOptions = {}): Promise<FindResult> {
    // Lowercasing only drops repeats and names the words. Each pattern also matches the query's own spellings,
    // because lowercasing can change a word ("İ" becomes "i" plus a combining dot) so that it misses identical text.
    const spellings = new Map<string, Set<string>>();
    for (const spelling of query.split(/\s+/).filter(Boolean)) {
      const word = spelling.toLowerCase();
      spellings.set(word, new Set([...(spellings.get(word) ?? [word]), spelling]));
    }
    const words = [...spellings.keys()];
    if (!words.length) throw new RangeError("The query has no words");
    const limit = nonNegativeInteger("limit", options.limit, DEFAULT_LIMIT);
    const passageLimit = nonNegativeInteger("passages", options.passages, DEFAULT_PASSAGES);
    const patterns = [...spellings].map(([word, forms]) => {
      const literals = [...forms].map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      return { word, regex: new RegExp(literals.join("|"), "iu") };
    });
    const wordsIn = (text: string) => patterns.filter(({ regex }) => regex.test(text)).map(({ word }) => word);

    const load = await this.loader.load();
    const crawled = new Set<string>([...load.directories, ...load.files]);
    const reasons = new Map<ReferencePath, Reason[]>();
    const add = (path: ReferencePath, reason: Reason) => reasons.set(path, [...(reasons.get(path) ?? []), reason]);

    // Record text: purposes and directory terms belong to the directory, descriptions and entry terms to the entry.
    const carried = new Map<ReferencePath, Set<string>>();
    const references = new Map<ReferencePath, Reference[]>();
    const matchText = (path: ReferencePath, source: "purpose" | "description" | "term", text: string) => {
      const matched = wordsIn(text);
      if (!matched.length || !crawled.has(path)) return;
      add(path, { source, words: matched, text });
      carried.set(path, new Set([...(carried.get(path) ?? []), ...matched]));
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

    // References: a path carries its record-matched words plus the words carried by every path citing it.
    // A path is expanded again only when its words grow, and word sets are finite, so cycles end.
    const targetOf = (reference: Reference): ReferencePath | undefined => {
      const directory: ReferencePath = `${reference.path}/`;
      return crawled.has(reference.path) ? reference.path : crawled.has(directory) ? directory : undefined;
    };
    let pending = new Set(carried.keys());
    while (pending.size) {
      const grown = new Set<ReferencePath>();
      for (const [from, fromWords] of [...carried].filter(([path]) => pending.has(path))) {
        for (const reference of references.get(from) ?? []) {
          const target = targetOf(reference);
          if (!target) continue;
          const before = carried.get(target);
          const after = new Set([...(before ?? []), ...fromWords]);
          if (after.size === before?.size) continue;
          carried.set(target, after);
          grown.add(target);
        }
      }
      pending = grown;
    }
    // Once the words settle, every reference from a reached path is a reason on its target.
    for (const [from, fromWords] of [...carried].sort(([a], [b]) => compareCodeUnits(a, b))) {
      for (const reference of references.get(from) ?? []) {
        const target = targetOf(reference);
        if (!target) continue;
        const why = reference.why === undefined ? {} : { why: reference.why };
        add(target, { source: "reference", words: words.filter((word) => fromWords.has(word)), from, ...why });
      }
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
