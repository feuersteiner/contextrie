import { YAML } from "bun";
import type { Stats } from "node:fs";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { entryItems, ignoreMatcher, resolveRepoPath, type Loader } from "../loader/index.ts";
import type { DirectoryPath, EntryItem, LoadResult } from "../loader/types.ts";
import type { DirectoryRecord, ReferencePath } from "../types.ts";
import { addPointer, describeDirectory, describeFile } from "./describe.ts";
import { diffChanges, hashFiles, readAtBase, resolveBase, type GitChanges } from "./git.ts";
import type {
  DescribeResult,
  MaintainDiagnostic,
  MaintainFinding,
  MaintainFindingKind,
  MaintainOptions,
  MaintainResult,
} from "./types.ts";

const RECORD_FILE = ".contextrie";

const KIND_ORDER: MaintainFindingKind[] = ["missing-record", "added", "deleted", "moved", "edited"];

/** A path flagged as added or deleted, with the record that should describe it. */
interface Change {
  path: ReferencePath;
  record: DirectoryPath;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/** Base records get the loader's only narrowing too: the top level is a mapping. */
const isRecordMapping = (value: unknown): value is DirectoryRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isDirectory = (path: string): boolean => path.endsWith("/");

const trimSlash = (path: string): string => (isDirectory(path) ? path.slice(0, -1) : path);

const parentOf = (path: ReferencePath): DirectoryPath => {
  const trimmed = trimSlash(path);
  return trimmed.slice(0, trimmed.lastIndexOf("/") + 1) as DirectoryPath;
};

const nameOf = (path: string): string => {
  const trimmed = trimSlash(path);
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
};

const recordFile = (record: DirectoryPath): ReferencePath => `${record}${RECORD_FILE}`;

/** Tests whether `ignore` excludes a directory's record. The loader always reads the root record, so it never is. */
const ignoredRecord = (load: LoadResult): ((directory: DirectoryPath) => boolean) => {
  const ignored = ignoreMatcher(load.settings.ignore);
  return (directory) => directory !== "/" && ignored(recordFile(directory));
};

/** The root-relative git path that stands for a path's content: a file itself, or a directory's record. */
const gitPath = (path: ReferencePath): string => (isDirectory(path) ? `${path.slice(1)}${RECORD_FILE}` : path.slice(1));

const added = ({ path, record }: Change): MaintainFinding => ({
  kind: "added",
  path,
  record,
  message: isDirectory(path) ? "no entry points to this directory" : "no entry describes this file",
});

const deleted = ({ path, record }: Change): MaintainFinding => ({
  kind: "deleted",
  path,
  record,
  message: `the entry names a ${isDirectory(path) ? "directory" : "file"} that is not on disk; remove or update it`,
});

const moved = (from: Change, to: Change): MaintainFinding => ({
  kind: "moved",
  path: to.path,
  record: to.record,
  from: from.path,
  message:
    from.record === to.record
      ? `renamed from ${nameOf(from.path)}; rename its entry`
      : `moved from ${from.path}; move its entry from ${recordFile(from.record)} to ${recordFile(to.record)}`,
});

/**
 * Pair deletions with additions: first through git's rename detection, then by identical content,
 * comparing the deleted path's blob at the base with the added file on disk. A directory pairs through
 * its record. Content pairs count only when exactly one deletion and one addition share a blob.
 */
const pairMoves = async (
  root: string,
  changes: GitChanges,
  additions: Change[],
  deletions: Change[],
  records: LoadResult["records"],
): Promise<{ moves: MaintainFinding[]; additions: Change[]; deletions: Change[] }> => {
  const gone = new Map(deletions.map((change) => [gitPath(change.path), change]));
  const fresh = new Map(additions.map((change) => [gitPath(change.path), change]));
  const moves: MaintainFinding[] = [];
  const pair = (from: Change, to: Change) => {
    moves.push(moved(from, to));
    gone.delete(gitPath(from.path));
    fresh.delete(gitPath(to.path));
  };

  for (const rename of changes.renames) {
    const from = gone.get(rename.from);
    const to = fresh.get(rename.to);
    if (from && to && isDirectory(from.path) === isDirectory(to.path)) pair(from, to);
  }

  const sources = new Map<string, Change[]>();
  for (const [path, change] of gone) {
    const blob = changes.deleted.get(path);
    if (blob) sources.set(blob, [...(sources.get(blob) ?? []), change]);
  }
  if (sources.size > 0) {
    const targets: Change[] = [];
    for (const change of fresh.values()) {
      if (isDirectory(change.path) && !records.has(change.path as DirectoryPath)) continue;
      // Only regular files are hashed: git cannot hash a dangling symbolic link.
      const stats = await lstat(resolveRepoPath(root, `/${gitPath(change.path)}`));
      if (stats.isFile()) targets.push(change);
    }
    const blobs = await hashFiles(root, targets.map((change) => gitPath(change.path)));
    const matches = new Map<string, Change[]>();
    targets.forEach((change, index) => {
      const blob = blobs[index] ?? "";
      if (sources.has(blob)) matches.set(blob, [...(matches.get(blob) ?? []), change]);
    });
    for (const [blob, [to, ...more]] of matches) {
      const [from, ...others] = sources.get(blob) ?? [];
      if (from && to && others.length === 0 && more.length === 0 && isDirectory(from.path) === isDirectory(to.path)) {
        pair(from, to);
      }
    }
  }
  return { moves, additions: [...fresh.values()], deletions: [...gone.values()] };
};

/** Flags missing and stale descriptions and writes agent-supplied descriptions back to records. */
export class Maintainer {
  readonly loader: Loader;

  constructor(loader: Loader) {
    this.loader = loader;
  }

  /**
   * Flag directories without a record, children without entries, entries without children, moves,
   * and described files that changed in git while their entries did not. Paths excluded by the root
   * `ignore` setting are skipped.
   */
  async maintain({ since = "HEAD", git = true }: MaintainOptions = {}): Promise<MaintainResult> {
    const root = this.loader.root;
    const load = await this.loader.load();
    const findings: MaintainFinding[] = [];
    const diagnostics: MaintainDiagnostic[] = [...load.diagnostics];
    // A directory whose record failed to load already has a diagnostic, and one whose record is excluded
    // by `ignore` is not maintained; neither is reported as missing.
    const broken = new Set(load.diagnostics.filter(({ kind }) => kind !== "invalid-setting").map(({ record }) => record));
    const recordIgnored = ignoredRecord(load);

    const children = new Map<DirectoryPath, Set<ReferencePath>>();
    for (const path of [...load.directories, ...load.files]) {
      if (path === "/") continue;
      const parent = parentOf(path);
      children.set(parent, (children.get(parent) ?? new Set()).add(path));
    }

    let additions: Change[] = [];
    let deletions: Change[] = [];
    const described: EntryItem[] = [];
    for (const directory of load.directories) {
      const record = load.records.get(directory);
      if (!record) {
        if (!broken.has(directory) && !recordIgnored(directory)) {
          findings.push({
            kind: "missing-record",
            path: directory,
            record: directory,
            message: "no .contextrie record describes this directory",
          });
        }
        continue;
      }
      const present = children.get(directory) ?? new Set();
      const items = entryItems(directory, record);
      const listed = new Set(items.map(({ path }) => path));
      for (const path of present) if (!listed.has(path)) additions.push({ path, record: directory });
      for (const item of items) {
        if (present.has(item.path)) {
          if (item.kind === "file") described.push(item);
        } else if (!(await this.#ignoredOnDisk(item))) {
          deletions.push({ path: item.path, record: directory });
        }
      }
    }

    let base: string | undefined;
    if (git) {
      const resolved = await resolveBase(root, since);
      if ("problem" in resolved) {
        diagnostics.push({ kind: "git", path: "/", message: `${resolved.problem}; moves and edits were not checked` });
      } else {
        base = resolved.commit;
        const changes = await diffChanges(root, base);
        const paired = await pairMoves(root, changes, additions, deletions, load.records);
        findings.push(...paired.moves);
        additions = paired.additions;
        deletions = paired.deletions;
        const edits = await this.#edits(described, changes, base, since);
        findings.push(...edits.findings);
        diagnostics.push(...edits.diagnostics);
      }
    }
    findings.push(...additions.map(added), ...deletions.map(deleted));
    findings.sort(
      (a, b) => compare(a.path, b.path) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || compare(a.from ?? "", b.from ?? ""),
    );
    return base === undefined ? { findings, diagnostics } : { findings, diagnostics, base };
  }

  /**
   * Write an agent-supplied description, and terms when given, for a crawled path.
   * A file's description goes into its entry in the containing record, which must exist; the entry is
   * created or updated. A directory's description becomes its own record's `purpose`, creating the record
   * when missing, and the parent record (when there is one) gets a pointer to it.
   * `terms` replaces existing terms, an empty list removes them, and omitting it keeps them.
   * A record excluded by `ignore` is never written.
   */
  async describe(path: string, description: string, terms?: string[]): Promise<DescribeResult> {
    if (description.trim() === "") throw new Error("the description must not be empty");
    if (!path.startsWith("/")) throw new RangeError(`Not a repository-rooted path: ${path}`);
    const load = await this.loader.load();
    const directories = new Set<string>(load.directories);
    const directory = isDirectory(path) ? path : directories.has(`${path}/`) ? `${path}/` : undefined;
    const recordIgnored = ignoredRecord(load);
    const refuseIgnored = (record: DirectoryPath) => {
      if (recordIgnored(record)) throw new Error(`${recordFile(record)} is excluded by ignore, so it is never read or written`);
    };

    if (directory !== undefined) {
      if (!directories.has(directory)) throw new Error(`${path} is not a crawled directory: it does not exist or is ignored`);
      const target = directory as DirectoryPath;
      refuseIgnored(target);
      const written = await this.#update(load, target, (text) => describeDirectory(text, description, terms));
      if (target === "/") return { written };
      const parent = parentOf(target);
      if (!load.records.has(parent)) return { written };
      return { written: [...written, ...(await this.#update(load, parent, (text) => addPointer(text ?? "", nameOf(target))))] };
    }

    if (!new Set<string>(load.files).has(path)) throw new Error(`${path} is not a crawled file: it does not exist or is ignored`);
    const record = parentOf(path as ReferencePath);
    refuseIgnored(record);
    if (!load.records.has(record) && !load.diagnostics.some((diagnostic) => diagnostic.record === record)) {
      throw new Error(`${recordFile(record)} does not exist; describe the directory ${record} first`);
    }
    return { written: await this.#update(load, record, (text) => describeFile(text ?? "", nameOf(path), description, terms)) };
  }

  /**
   * An entry whose child is on disk with the entry's kind but was not crawled: `ignore` excludes it, or it is
   * `.git` or a `.contextrie`, which the loader always skips. Checking the disk rather than only `ignoreMatcher`
   * keeps entries for ignored paths that are gone reported as deleted.
   */
  async #ignoredOnDisk(item: EntryItem): Promise<boolean> {
    if (item.name === "" || item.name === "." || item.name === ".." || item.name.includes("/")) return false;
    let stats: Stats;
    try {
      stats = await lstat(resolveRepoPath(this.loader.root, item.path));
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    return stats.isDirectory() === (item.kind === "directory");
  }

  /** Described files modified since `base` whose entries are unchanged in their record at `base`. */
  async #edits(
    described: EntryItem[],
    changes: GitChanges,
    base: string,
    since: string,
  ): Promise<{ findings: MaintainFinding[]; diagnostics: MaintainDiagnostic[] }> {
    const findings: MaintainFinding[] = [];
    const diagnostics: MaintainDiagnostic[] = [];
    const candidates = described.filter(({ path }) => changes.modified.has(path.slice(1)));
    const records = [...new Set(candidates.map(({ path }) => parentOf(path)))];
    const texts = await readAtBase(this.loader.root, base, records.map(gitPath));
    records.forEach((record, index) => {
      const text = texts[index];
      // A record that did not exist at the base is new, so all its entries changed.
      if (text === undefined) return;
      let data: unknown;
      try {
        data = YAML.parse(text);
      } catch (error) {
        diagnostics.push({
          kind: "git",
          path: recordFile(record),
          message: `the record at ${since} does not parse (${messageOf(error)}); edits under ${record} were not checked`,
        });
        return;
      }
      const before = isRecordMapping(data) ? entryItems(record, data) : [];
      for (const item of candidates) {
        if (parentOf(item.path) !== record) continue;
        const previous = before.find(({ path }) => path === item.path);
        if (previous && Bun.deepEquals(previous, item)) {
          findings.push({
            kind: "edited",
            path: item.path,
            record,
            message: `changed since ${since} while its entry did not; check that the description still fits`,
          });
        }
      }
    });
    return { findings, diagnostics };
  }

  /**
   * Apply `edit` to a record's text, `undefined` when the record does not exist yet, and write the
   * result when it changed. Returns the record file when written. Records that failed to load are refused.
   */
  async #update(load: LoadResult, record: DirectoryPath, edit: (text: string | undefined) => string): Promise<ReferencePath[]> {
    const file = recordFile(record);
    const problem = load.diagnostics.find((diagnostic) => diagnostic.record === record && diagnostic.kind !== "invalid-setting");
    if (problem) throw new Error(`${file} cannot be edited until this load problem is fixed: ${problem.message}`);
    const absolute = resolveRepoPath(this.loader.root, file);
    const before = load.records.has(record) ? await readFile(absolute, "utf8") : undefined;
    let after: string;
    try {
      after = edit(before);
    } catch (error) {
      throw new Error(`${file}: ${messageOf(error)}`, { cause: error });
    }
    if (after === before) return [];
    // A new record is created exclusively, so a record written since loading is never overwritten.
    await writeFile(absolute, after, before === undefined ? { flag: "wx" } : {});
    return [file];
  }
}
