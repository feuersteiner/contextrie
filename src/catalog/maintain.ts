import { YAML } from "bun";
import { constants } from "node:fs";
import { access, lstat, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { entryItems, ignoreMatcher, resolveRepoPath, type Loader } from "../loader/index.ts";
import type { DirectoryPath, EntryItem, LoadDiagnostic, LoadResult } from "../loader/types.ts";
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

const BYTE_ORDER_MARK = "﻿";

const KIND_ORDER: MaintainFindingKind[] = ["missing-record", "added", "deleted", "moved", "edited"];

/** A path flagged as added or deleted, with the record that should describe it. */
interface Change {
  path: ReferencePath;
  record: DirectoryPath;
}

/** A record's text before and after an edit, computed before anything is written. */
interface RecordEdit {
  file: ReferencePath;
  absolute: string;
  before: string | undefined;
  after: string;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/** Base records get the loader's only narrowing too: the top level is a mapping. */
const isRecordMapping = (value: unknown): value is DirectoryRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Git writes an all-zero id for a working-tree file it did not hash. */
const isUnknownId = (id: string): boolean => /^0+$/.test(id);

/** The id of the empty blob in SHA-1 and SHA-256 repositories. */
const EMPTY_BLOBS = new Set([
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
]);

/** Git reads path lists one path per line, so a path with a line break cannot be passed to it. */
const hasLineBreak = (path: string): boolean => /[\n\r]/.test(path);

const LINE_BREAK = "its path contains a line break, which git path lists cannot carry";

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

/** The load problem of a record that exists but failed to load, if any. */
const loadProblem = (load: LoadResult, record: DirectoryPath): LoadDiagnostic | undefined =>
  load.diagnostics.find((diagnostic) => diagnostic.record === record && diagnostic.kind !== "invalid-setting");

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
 * Keep the regular files git can hash, with their sizes; a directory stands for its record. A file
 * that cannot be inspected or read becomes a diagnostic naming the check that needed it, and the run goes on.
 */
const readableFiles = async (
  root: string,
  changes: Change[],
  purpose: string,
  diagnostics: MaintainDiagnostic[],
): Promise<{ change: Change; size: number }[]> => {
  const files: { change: Change; size: number }[] = [];
  for (const change of changes) {
    const absolute = resolveRepoPath(root, `/${gitPath(change.path)}`);
    if (hasLineBreak(absolute)) {
      diagnostics.push({
        kind: "inaccessible",
        path: change.path,
        record: change.record,
        message: `could not read it ${purpose} (${LINE_BREAK})`,
      });
      continue;
    }
    try {
      const stats = await lstat(absolute);
      // Git cannot hash a dangling symbolic link, so only regular files are kept.
      if (!stats.isFile()) continue;
      await access(absolute, constants.R_OK);
      files.push({ change, size: stats.size });
    } catch (error) {
      diagnostics.push({
        kind: "inaccessible",
        path: change.path,
        record: change.record,
        message: `could not read it ${purpose} (${messageOf(error)})`,
      });
    }
  }
  return files;
};

/**
 * Pair deletions with additions: first through git's rename detection, then by identical content,
 * comparing the deleted path's blob at the base with the added file on disk. A directory pairs through
 * its record. Content pairs count only when exactly one deletion and one addition share a non-empty blob,
 * and git renames of empty files are not pairs either.
 */
const pairMoves = async (
  root: string,
  changes: GitChanges,
  additions: Change[],
  deletions: Change[],
  records: LoadResult["records"],
  diagnostics: MaintainDiagnostic[],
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
    // Git pairs any deleted empty file with any added one; empty content proves nothing, so those stay unpaired.
    if (EMPTY_BLOBS.has(rename.source)) continue;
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
    const candidates = [...fresh.values()].filter(
      (change) => !isDirectory(change.path) || records.has(change.path as DirectoryPath),
    );
    // Empty content proves nothing, so empty files are not candidates.
    const targets = (await readableFiles(root, candidates, "to detect moves", diagnostics))
      .filter(({ size }) => size > 0)
      .map(({ change }) => change);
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
   * `ignore` setting are skipped. A path that cannot be inspected becomes a diagnostic.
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

    const additions: Change[] = [];
    // Keyed by path, so duplicate entries for one path give one finding.
    const deletions = new Map<ReferencePath, Change>();
    const described = new Map<ReferencePath, EntryItem>();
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
          if (item.kind === "file" && !described.has(item.path)) described.set(item.path, item);
          continue;
        }
        const state = await this.#uncrawled(item);
        if (state === "gone") {
          deletions.set(item.path, { path: item.path, record: directory });
        } else if (state instanceof Error) {
          diagnostics.push({
            kind: "inaccessible",
            path: item.path,
            record: directory,
            message: `could not check the entry's target on disk (${state.message}); the entry was not maintained`,
          });
        }
      }
    }

    let base: string | undefined;
    let unpaired = { additions, deletions: [...deletions.values()] };
    // A root that cannot be listed already has a load diagnostic; git would only fail on it again.
    if (git && load.directories.includes("/")) {
      const resolved = await resolveBase(root, since);
      if ("problem" in resolved) {
        diagnostics.push({ kind: "git", path: "/", message: `${resolved.problem}; moves and edits were not checked` });
      } else {
        base = resolved.commit;
        const changes = await diffChanges(root, base);
        const paired = await pairMoves(root, changes, unpaired.additions, unpaired.deletions, load.records, diagnostics);
        findings.push(...paired.moves);
        unpaired = paired;
        findings.push(...(await this.#edits([...described.values()], changes, base, since, diagnostics)));
      }
    }
    findings.push(...unpaired.additions.map(added), ...unpaired.deletions.map(deleted));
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
   * Every edit is computed and every target checked for write access before anything is written, so a
   * refused edit or an unwritable record writes nothing. Records that failed to load are refused, and a
   * record excluded by `ignore` is never written.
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
      const edits = [await this.#edit(load, target, (text) => describeDirectory(text, description, terms))];
      const parent = parentOf(target);
      // A parent record that exists but failed to load is refused by #edit, not skipped.
      if (target !== "/" && !recordIgnored(parent) && (load.records.has(parent) || loadProblem(load, parent))) {
        edits.push(await this.#edit(load, parent, (text) => addPointer(text ?? "", nameOf(target))));
      }
      return { written: await this.#write(edits) };
    }

    if (!new Set<string>(load.files).has(path)) throw new Error(`${path} is not a crawled file: it does not exist or is ignored`);
    const record = parentOf(path as ReferencePath);
    refuseIgnored(record);
    if (!load.records.has(record) && !loadProblem(load, record)) {
      throw new Error(`${recordFile(record)} does not exist; describe the directory ${record} first`);
    }
    const edit = await this.#edit(load, record, (text) => describeFile(text ?? "", nameOf(path), description, terms));
    return { written: await this.#write([edit]) };
  }

  /**
   * Where the target of an entry that was not crawled is: still on disk with the entry's kind, because
   * `ignore` excludes it or it is `.git` or a `.contextrie`, which the loader always skips; gone; or not
   * inspectable, returned as the error. Checking the disk rather than only `ignoreMatcher` keeps entries
   * for ignored paths that are gone reported as deleted.
   */
  async #uncrawled(item: EntryItem): Promise<"on disk" | "gone" | Error> {
    if (item.name === "" || item.name === "." || item.name === ".." || item.name.includes("/")) return "gone";
    try {
      const stats = await lstat(resolveRepoPath(this.loader.root, item.path));
      return stats.isDirectory() === (item.kind === "directory") ? "on disk" : "gone";
    } catch (error) {
      if (isMissing(error)) return "gone";
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Described files whose content changed since `base` while their entries are unchanged in their record
   * at `base`. A mode-only change keeps the blob id, so it is not an edit.
   */
  async #edits(
    described: EntryItem[],
    changes: GitChanges,
    base: string,
    since: string,
    diagnostics: MaintainDiagnostic[],
  ): Promise<MaintainFinding[]> {
    const root = this.loader.root;
    const findings: MaintainFinding[] = [];
    const idsOf = (path: ReferencePath) => changes.modified.get(path.slice(1)) ?? { source: "", target: "" };
    const modified = described.filter(({ path }) => {
      if (!changes.modified.has(path.slice(1))) return false;
      // The file and its record are read through git path lists, which a line break would split.
      if (!hasLineBreak(path)) return true;
      diagnostics.push({
        kind: "inaccessible",
        path,
        record: parentOf(path),
        message: `could not check it for edits (${LINE_BREAK})`,
      });
      return false;
    });
    // Hash the working-tree files whose id git left unknown; one that cannot be read counts as changed.
    const unknown = modified.filter(({ path }) => isUnknownId(idsOf(path).target));
    const readable = await readableFiles(
      root,
      unknown.map(({ path }) => ({ path, record: parentOf(path) })),
      "to compare its content",
      diagnostics,
    );
    const hashes = await hashFiles(root, readable.map(({ change }) => gitPath(change.path)));
    const current = new Map(readable.map(({ change }, index) => [change.path, hashes[index]]));
    const candidates = modified.filter(({ path }) => {
      const { source, target } = idsOf(path);
      return (isUnknownId(target) ? current.get(path) : target) !== source;
    });

    const records = [...new Set(candidates.map(({ path }) => parentOf(path)))];
    const texts = await readAtBase(root, base, records.map(gitPath));
    records.forEach((record, index) => {
      const text = texts[index];
      // A record that did not exist at the base is new, so all its entries changed.
      if (text === undefined) return;
      let data: unknown;
      try {
        data = YAML.parse(text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text);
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
    return findings;
  }

  /**
   * Compute a record's new text with `edit`, which receives `undefined` when the record does not exist yet.
   * Throws, naming the record, when the record failed to load or the edit is unsafe.
   */
  async #edit(load: LoadResult, record: DirectoryPath, edit: (text: string | undefined) => string): Promise<RecordEdit> {
    const file = recordFile(record);
    const problem = loadProblem(load, record);
    if (problem) throw new Error(`${file} cannot be edited until this load problem is fixed: ${problem.message}`);
    const absolute = resolveRepoPath(this.loader.root, file);
    const before = load.records.has(record) ? await readFile(absolute, "utf8") : undefined;
    try {
      return { file, absolute, before, after: edit(before) };
    } catch (error) {
      throw new Error(`${file}: ${messageOf(error)}`, { cause: error });
    }
  }

  /**
   * Write the edits that change their record and return the record files written. Every target is checked
   * for write access before anything is written, and a new record is created before existing records change,
   * so an unwritable target, or a record created by someone else since loading, writes nothing. An I/O failure
   * during the writes themselves, such as a full disk, can still leave an earlier file written.
   */
  async #write(edits: RecordEdit[]): Promise<ReferencePath[]> {
    const changed = edits.filter(({ before, after }) => after !== before);
    const ordered = [...changed.filter(({ before }) => before === undefined), ...changed.filter(({ before }) => before !== undefined)];
    for (const { file, absolute, before } of ordered) {
      try {
        await access(before === undefined ? dirname(absolute) : absolute, constants.W_OK);
      } catch (error) {
        throw new Error(`${file} cannot be written: ${messageOf(error)}`, { cause: error });
      }
    }
    for (const { absolute, before, after } of ordered) {
      // A new record is created exclusively, so a record written since loading is never overwritten.
      await writeFile(absolute, after, before === undefined ? { flag: "wx" } : {});
    }
    return ordered.map(({ file }) => file);
  }
}
