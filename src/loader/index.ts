import { Glob, YAML } from "bun";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DirectoryRecord, MirrorSetting, Reference, ReferencePath, RootRecord } from "../types.ts";
import type { DirectoryPath, EntryItem, LoadDiagnostic, LoadResult } from "./types.ts";

const RECORD_FILE = ".contextrie";

/** YAML allows a byte order mark at the start of the stream; Bun's parser would keep it in the first key. */
const BYTE_ORDER_MARK = "\uFEFF";

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The loader's only narrowing to the disk type: the top level is a mapping. Validate checks the rest. */
const isRecordMapping = (value: unknown): value is DirectoryRecord => isMapping(value);

const isString = (value: unknown): value is string => typeof value === "string";

/** Ignore patterns match repository-relative paths, so leading slashes are dropped before anything else. */
const relativePattern = (pattern: string): string => pattern.replace(/^\/+/, "");

/**
 * A usable ignore pattern is a string that is not a negation once its leading slashes are dropped.
 * Bun.Glob negates a pattern that starts with `!`, which cannot be combined coherently in a list,
 * so such patterns are reported instead of half-applied. Escape a literal leading `!` as `\!`.
 */
const isIgnorePattern = (value: unknown): value is string => isString(value) && !relativePattern(value).startsWith("!");

const isMirrorSetting = (value: unknown): value is MirrorSetting =>
  isMapping(value) && Object.values(value).every((enabled) => typeof enabled === "boolean");

const typeName = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "a sequence" : typeof value;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Resolve a repository-rooted path (`/`, `/src/`, `/src/index.ts`) to an absolute filesystem path.
 * Throws a RangeError when the path does not start with `/` or climbs out of the root.
 */
export const resolveRepoPath = (root: string, path: string): string => {
  if (!path.startsWith("/")) throw new RangeError(`Not a repository-rooted path: ${path}`);
  const base = resolve(root);
  const absolute = resolve(base, `.${path}`);
  const inside = relative(base, absolute);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new RangeError(`Path escapes the repository root: ${path}`);
  }
  return absolute;
};

/**
 * Build the ignore test for repository-rooted paths from root `ignore` patterns, such as `settings.ignore`.
 * Patterns use Bun.Glob syntax and match the path without its leading slash; a directory path (`/dist/`)
 * matches with or without its trailing slash. Throws a RangeError for a negated pattern.
 */
export const ignoreMatcher = (patterns: string[]): ((path: ReferencePath) => boolean) => {
  const globs = patterns.map((pattern) => {
    if (!isIgnorePattern(pattern)) throw new RangeError(`Negated ignore patterns are unsupported: ${pattern}`);
    return new Glob(relativePattern(pattern));
  });
  return (path) => {
    const relativePath = path.slice(1);
    const bare = relativePath.endsWith("/") ? relativePath.slice(0, -1) : relativePath;
    return globs.some((glob) => glob.match(relativePath) || (bare !== relativePath && glob.match(bare)));
  };
};

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isString) : []);

const references = (value: unknown): Reference[] =>
  Array.isArray(value)
    ? value.flatMap((reference: unknown): Reference[] => {
        if (!isMapping(reference) || !isString(reference.path) || !reference.path.startsWith("/")) return [];
        const path = reference.path as ReferencePath;
        return [isString(reference.why) ? { path, why: reference.why } : { path }];
      })
    : [];

const entryItem = (record: DirectoryPath, key: string, value: unknown): EntryItem => {
  const metadata = isString(value) ? { description: value } : isMapping(value) ? value : {};
  const fields = {
    description: isString(metadata.description) ? metadata.description : undefined,
    terms: strings(metadata.terms),
    references: references(metadata.references),
  };
  if (!key.endsWith("/")) return { name: key, kind: "file", path: `${record}${key}`, ...fields };
  const name = key.slice(0, -1);
  return { name, kind: "directory", path: `${record}${name}/`, ...fields };
};

/**
 * Iterate a record's entries as normalized items, in entry order.
 * A key ending in `/` is a directory; its own metadata lives in its record at `item.path`.
 * Normalization is lenient and Validate reports the format violations it lets through:
 * a bare string without `/` or a key whose value is neither a string nor a mapping becomes an item with no description,
 * every key of a multi-key mapping becomes an item,
 * and a directory key keeps metadata written in the parent. Entries that are neither strings nor mappings,
 * non-string descriptions, terms and `why` values, and references without a repository-rooted string `path` are dropped.
 */
export const entryItems = (path: DirectoryPath, record: DirectoryRecord): EntryItem[] => {
  const entries: unknown = record.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown): EntryItem[] => {
    if (isString(entry)) return [entryItem(path, entry, undefined)];
    if (isMapping(entry)) return Object.entries(entry).map(([key, value]) => entryItem(path, key, value));
    return [];
  });
};

/** Keep the usable items of a root setting list and report the rest. */
const settingList = <T>(
  name: string,
  value: unknown,
  keep: (item: unknown) => item is T,
  expected: string,
  diagnostics: LoadDiagnostic[],
): T[] => {
  const report = (message: string) =>
    diagnostics.push({ kind: "invalid-setting", record: "/", path: `/${RECORD_FILE}`, message });
  if (value === undefined) return [];
  const found = (item: unknown) => (isString(item) ? JSON.stringify(item) : typeName(item));
  if (!Array.isArray(value)) {
    report(`${name} must be a sequence, found ${found(value)}; ignoring it`);
    return [];
  }
  const kept: T[] = [];
  value.forEach((item: unknown, index) => {
    if (keep(item)) kept.push(item);
    else report(`${name}[${index}] must be ${expected}, found ${found(item)}; ignoring it`);
  });
  return kept;
};

/** Loads every `.contextrie` record by crawling the repository from its root. */
export class Loader {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async load(): Promise<LoadResult> {
    const result: LoadResult = {
      records: new Map(),
      settings: { mirror: [], ignore: [] },
      directories: [],
      files: [],
      diagnostics: [],
    };
    // Nothing is ignored until the root record is read, so the root record itself is always read.
    let ignored = ignoreMatcher([]);

    const visit = async (directory: DirectoryPath): Promise<void> => {
      let children: Dirent[];
      try {
        children = await readdir(resolveRepoPath(this.root, directory), { withFileTypes: true });
      } catch (error) {
        result.diagnostics.push({ kind: "unreadable", record: directory, path: directory, message: messageOf(error) });
        return;
      }
      result.directories.push(directory);
      children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      const recordPath: ReferencePath = `${directory}${RECORD_FILE}`;
      const record =
        children.some((child) => child.name === RECORD_FILE) && !ignored(recordPath)
          ? await this.#readRecord(directory, recordPath, result.diagnostics)
          : undefined;
      if (record) result.records.set(directory, record);
      if (directory === "/" && record) {
        const { mirror, ignore: patterns } = record as RootRecord;
        result.settings = {
          mirror: settingList("mirror", mirror, isMirrorSetting, "a filename-to-boolean mapping", result.diagnostics),
          ignore: settingList("ignore", patterns, isIgnorePattern, 'a glob string; "!" negation is unsupported', result.diagnostics),
        };
        ignored = ignoreMatcher(result.settings.ignore);
      }

      for (const child of children) {
        if (child.name === RECORD_FILE || child.name === ".git") continue;
        if (child.isDirectory()) {
          const path: DirectoryPath = `${directory}${child.name}/`;
          if (!ignored(path)) await visit(path);
        } else {
          const path: ReferencePath = `${directory}${child.name}`;
          if (!ignored(path)) result.files.push(path);
        }
      }
    };

    await visit("/");
    return result;
  }

  /** Read and parse one record; failures become diagnostics carrying the record path. */
  async #readRecord(
    directory: DirectoryPath,
    path: ReferencePath,
    diagnostics: LoadDiagnostic[],
  ): Promise<DirectoryRecord | undefined> {
    const report = (kind: LoadDiagnostic["kind"], message: string) =>
      diagnostics.push({ kind, record: directory, path, message });
    let text: string;
    try {
      text = await readFile(resolveRepoPath(this.root, path), "utf8");
    } catch (error) {
      report("unreadable", messageOf(error));
      return undefined;
    }
    let data: unknown;
    try {
      data = YAML.parse(text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text);
    } catch (error) {
      report("syntax", messageOf(error));
      return undefined;
    }
    if (!isRecordMapping(data)) {
      // Bun returns several YAML documents as a sequence, so the two cannot be told apart here.
      const found = Array.isArray(data) ? "a sequence or several YAML documents" : typeName(data);
      report("not-mapping", `expected a mapping at the top level, found ${found}`);
      return undefined;
    }
    return data;
  }
}
