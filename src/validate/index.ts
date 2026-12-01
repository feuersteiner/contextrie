import { readdir } from "node:fs/promises";
import type { Loader } from "../loader/index.ts";
import { resolveRepoPath } from "../loader/index.ts";
import type { DirectoryPath } from "../loader/types.ts";
import type { DirectoryRecord, ReferencePath } from "../types.ts";
import type {
  ChildEntry,
  RecordShape,
  ReferenceGraph,
  ReferenceList,
  Report,
  TargetKind,
  ValidationFinding,
  ValidationResult,
} from "./types.ts";

const RECORD_KEYS = ["purpose", "terms", "references", "entries"];
const ROOT_ONLY_KEYS = ["mirror", "ignore"];
const METADATA_KEYS = ["description", "terms", "references"];
const REFERENCE_KEYS = ["path", "why"];

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const typeName = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "a sequence" : typeof value;

/** Why a name is not a plain child name or filename, or undefined when it is one. */
const nameProblem = (name: string): string | undefined => {
  if (name === "") return "is empty";
  if (name === "." || name === "..") return "is not a child name";
  if (name.includes("/")) return 'contains "/"';
  return undefined;
};

/** Why a reference path is unusable, or undefined when it is a canonical repository-rooted path. */
const pathProblem = (path: unknown): string | undefined => {
  if (path === undefined) return "is required";
  if (typeof path !== "string") return `must be a string, found ${typeName(path)}`;
  if (!path.startsWith("/")) return `must be repository-rooted, starting with "/", found "${path}"`;
  const segments = path.slice(1, path.endsWith("/") ? -1 : undefined).split("/");
  if (path !== "/" && segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return `must not contain empty, "." or ".." segments, found "${path}"`;
  }
  return undefined;
};

const reportUnknownKeys = (mapping: Record<string, unknown>, known: string[], subject: string, report: Report) => {
  for (const key of Object.keys(mapping)) if (!known.includes(key)) report(`${subject} has unknown key "${key}"`);
};

const checkTerms = (terms: unknown, report: Report) => {
  if (terms === undefined) return;
  if (!Array.isArray(terms)) return report(`terms must be a sequence, found ${typeName(terms)}`);
  terms.forEach((term: unknown, index) => {
    if (typeof term !== "string") report(`terms[${index}] must be a string, found ${typeName(term)}`);
  });
};

/** Check a `references` list and return its well-formed paths with their positions. */
const checkReferences = (references: unknown, report: Report): ReferenceList["targets"] => {
  if (references === undefined) return [];
  if (!Array.isArray(references)) {
    report(`references must be a sequence, found ${typeName(references)}`);
    return [];
  }
  return references.flatMap((reference: unknown, index) => {
    const label = `references[${index}]`;
    if (!isMapping(reference)) {
      report(`${label} must be a mapping, found ${typeName(reference)}`);
      return [];
    }
    reportUnknownKeys(reference, REFERENCE_KEYS, label, report);
    if (reference.why !== undefined && typeof reference.why !== "string") {
      report(`${label}.why must be a string, found ${typeName(reference.why)}`);
    }
    const problem = pathProblem(reference.path);
    if (problem) {
      report(`${label}.path ${problem}`);
      return [];
    }
    return [{ index, path: reference.path as ReferencePath }];
  });
};

/** Check a file entry's value and return its well-formed reference paths. */
const checkMetadata = (value: unknown, report: Report): ReferenceList["targets"] => {
  if (typeof value === "string") return [];
  if (!isMapping(value)) {
    report(`entry must be a description string or a mapping, found ${typeName(value)}`);
    return [];
  }
  reportUnknownKeys(value, METADATA_KEYS, "entry", report);
  if (value.description === undefined) report("description is required");
  else if (typeof value.description !== "string") {
    report(`description must be a string, found ${typeName(value.description)}`);
  }
  checkTerms(value.terms, report);
  return checkReferences(value.references, report);
};

/** Check one record against the record format and collect its children and reference lists for the later checks. */
const checkShape = (record: DirectoryPath, data: DirectoryRecord): RecordShape => {
  const fields: Record<string, unknown> = { ...data };
  const shape: RecordShape = { findings: [], children: [], references: [] };
  const reportAt =
    (path: ReferencePath): Report =>
    (message) =>
      shape.findings.push({ kind: "schema", record, path, message });
  const report = reportAt(record);

  for (const key of Object.keys(fields)) {
    if (ROOT_ONLY_KEYS.includes(key)) {
      if (record !== "/") report(`${key} is allowed only in the root record`);
    } else if (!RECORD_KEYS.includes(key)) report(`record has unknown key "${key}"`);
  }
  if (fields.purpose === undefined) report("purpose is required");
  else if (typeof fields.purpose !== "string") report(`purpose must be a string, found ${typeName(fields.purpose)}`);
  checkTerms(fields.terms, report);
  shape.references.push({ owner: record, targets: checkReferences(fields.references, report) });

  const entries = fields.entries;
  if (entries === undefined) report("entries is required");
  else if (!Array.isArray(entries)) report(`entries must be a sequence, found ${typeName(entries)}`);
  else {
    entries.forEach((entry: unknown, index) => {
      const label = `entries[${index}]`;
      let key: string;
      if (typeof entry === "string") key = entry;
      else if (isMapping(entry)) {
        const keys = Object.keys(entry);
        const [only] = keys;
        if (keys.length !== 1 || only === undefined) {
          return report(`${label} must map exactly one child name, found ${keys.length}`);
        }
        key = only;
      } else return report(`${label} must be a directory pointer or a single-key mapping, found ${typeName(entry)}`);

      const directory = key.endsWith("/");
      const name = directory ? key.slice(0, -1) : key;
      const problem = nameProblem(name);
      if (problem) return report(`${label} name "${name}" ${problem}`);
      const path: ReferencePath = `${record}${key}`;
      shape.children.push({ index, name, path });
      const at = reportAt(path);
      if (typeof entry === "string") {
        if (!directory) {
          at(`${label} "${key}" is a bare file name: map it to a description, or end a directory pointer with "/"`);
        }
      } else if (directory) {
        at(
          `${label} "${key}" carries metadata: a directory entry is a bare pointer, and the directory's own record describes it`,
        );
      } else shape.references.push({ owner: path, targets: checkMetadata(entry[key], at) });
    });
  }

  // The loader reports root mirror items that are not filename-to-boolean mappings; Validate adds the single-filename rule.
  if (record === "/" && Array.isArray(fields.mirror)) {
    fields.mirror.forEach((item: unknown, index) => {
      if (!isMapping(item)) return;
      const keys = Object.keys(item);
      const [file] = keys;
      if (keys.length !== 1 || file === undefined) {
        return report(`mirror[${index}] must map exactly one filename, found ${keys.length}`);
      }
      const problem = nameProblem(file);
      if (problem) report(`mirror[${index}] filename "${file}" ${problem}`);
    });
  }
  return shape;
};

/**
 * Look up whether repository paths are files, directories or missing, from cached directory listings.
 * Matching names in listings keeps lookups exact-case on case-insensitive filesystems. Symbolic links count as files,
 * as in the loader. A directory that cannot be listed rejects the lookup.
 */
const targetKinds = (root: string) => {
  const listings = new Map<DirectoryPath, Promise<Map<string, boolean>>>();
  const listing = (directory: DirectoryPath) => {
    let children = listings.get(directory);
    if (!children) {
      children = readdir(resolveRepoPath(root, directory), { withFileTypes: true }).then(
        (dirents) => new Map(dirents.map((dirent) => [dirent.name, dirent.isDirectory()])),
      );
      listings.set(directory, children);
    }
    return children;
  };
  const kindOf = async (path: ReferencePath): Promise<TargetKind> => {
    if (path === "/") return "directory";
    const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
    const cut = trimmed.lastIndexOf("/") + 1;
    const parent = trimmed.slice(0, cut) as DirectoryPath;
    if ((await kindOf(parent)) !== "directory") return "missing";
    const directory = (await listing(parent)).get(trimmed.slice(cut));
    return directory === undefined ? "missing" : directory ? "directory" : "file";
  };
  return kindOf;
};

/**
 * Report every elementary cycle once, with Johnson's algorithm. Each cycle starts and ends at its smallest path;
 * cycles come in order of that path, then of the successor paths, compared by UTF-16 code units.
 */
const cycleFindings = (graph: ReferenceGraph): ValidationFinding[] => {
  const findings: ValidationFinding[] = [];
  const successors = new Map([...graph].map(([owner, { targets }]) => [owner, [...targets].sort()]));
  for (const [start, { record }] of [...graph].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // Cycles through smaller paths were found from those paths; targets without references end every path.
    const next = (node: ReferencePath) =>
      (successors.get(node) ?? []).filter((target) => target >= start && graph.has(target));
    const blocked = new Set<ReferencePath>();
    const blockers = new Map<ReferencePath, Set<ReferencePath>>();
    const stack: ReferencePath[] = [];
    const unblock = (node: ReferencePath): void => {
      blocked.delete(node);
      const waiting = blockers.get(node) ?? new Set<ReferencePath>();
      blockers.delete(node);
      for (const other of waiting) if (blocked.has(other)) unblock(other);
    };
    const circuit = (node: ReferencePath): boolean => {
      let closed = false;
      stack.push(node);
      blocked.add(node);
      for (const target of next(node)) {
        if (target === start) {
          const cycle = [...stack, start];
          const message = `circular reference: ${cycle.join(" → ")}`;
          findings.push({ kind: "cycle", record, path: start, message, cycle });
          closed = true;
        } else if (!blocked.has(target) && circuit(target)) closed = true;
      }
      if (closed) unblock(node);
      else for (const target of next(node)) blockers.set(target, (blockers.get(target) ?? new Set()).add(node));
      stack.pop();
      return closed;
    };
    circuit(start);
  }
  return findings;
};

/** Validates every loaded `.contextrie` record: schema, duplicates, missing targets and reference cycles. */
export class Validate {
  readonly loader: Loader;

  constructor(loader: Loader) {
    this.loader = loader;
  }

  /**
   * Load and check every record. Findings come in this order: the loader's diagnostics; then each record in crawl
   * order with its schema, duplicate-entry, duplicate-reference and missing-target findings in document order;
   * then every reference cycle.
   */
  async validate(): Promise<ValidationResult> {
    const load = await this.loader.load();
    const kindOf = targetKinds(this.loader.root);
    const graph: ReferenceGraph = new Map();
    const pending: (ValidationFinding | Promise<ValidationFinding | undefined>)[] = [...load.diagnostics];

    const checkTarget = (record: DirectoryPath, subject: ReferencePath, target: ReferencePath, what: string) =>
      kindOf(target).then(
        (found): ValidationFinding | undefined => {
          const expected: TargetKind = target.endsWith("/") ? "directory" : "file";
          if (found === expected) return undefined;
          const message =
            found === "missing"
              ? `${what} ${target} does not exist`
              : found === "directory"
                ? `${what} ${target} is a directory; add a trailing "/"`
                : `${what} ${target} is a file, not a directory; remove the trailing "/"`;
          return { kind: "missing-target", record, path: subject, message };
        },
        (error: unknown): ValidationFinding => ({
          kind: "unreadable",
          record,
          path: subject,
          message: `could not check ${what} ${target}: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );

    for (const [record, data] of load.records) {
      const { findings, children, references } = checkShape(record, data);
      pending.push(...findings);

      const firstChildren = new Map<string, ChildEntry>();
      for (const child of children) {
        const first = firstChildren.get(child.name);
        if (first === undefined) firstChildren.set(child.name, child);
        else {
          pending.push({
            kind: "duplicate-entry",
            record,
            path: child.path,
            message: `entries[${child.index}] repeats "${child.name}" from entries[${first.index}]`,
          });
        }
      }

      const cited = references.map(({ owner, targets }) => {
        const firstIndex = new Map<ReferencePath, number>();
        for (const { index, path } of targets) {
          const first = firstIndex.get(path);
          if (first === undefined) firstIndex.set(path, index);
          else {
            pending.push({
              kind: "duplicate-reference",
              record,
              path: owner,
              message: `references[${index}] repeats ${path} from references[${first}]`,
            });
          }
        }
        return { owner, paths: [...firstIndex.keys()] };
      });

      for (const { path } of firstChildren.values()) pending.push(checkTarget(record, path, path, "entry"));
      for (const { owner, paths } of cited) {
        for (const path of paths) pending.push(checkTarget(record, owner, path, "reference"));
        if (paths.length === 0) continue;
        const edges = graph.get(owner) ?? { record, targets: new Set<ReferencePath>() };
        for (const path of paths) edges.targets.add(path);
        graph.set(owner, edges);
      }
    }

    const findings = (await Promise.all(pending)).filter((finding) => finding !== undefined);
    return { records: [...load.records.keys()], findings: [...findings, ...cycleFindings(graph)] };
  }
}
