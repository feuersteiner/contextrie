import { readdir } from "node:fs/promises";
import type { Loader } from "../loader/index.ts";
import { resolveRepoPath } from "../loader/index.ts";
import type { DirectoryPath } from "../loader/types.ts";
import type { DirectoryRecord, ReferencePath } from "../types.ts";
import type {
  ChildEntry,
  Cycle,
  RecordShape,
  ReferenceGraph,
  ReferenceTarget,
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

/** Compare paths by UTF-16 code units, the order the loader crawls in. */
const comparePaths = (a: ReferencePath, b: ReferencePath): number => (a < b ? -1 : a > b ? 1 : 0);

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
const checkReferences = (references: unknown, report: Report): ReferenceTarget[] => {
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
const checkMetadata = (value: unknown, report: Report): ReferenceTarget[] => {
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

/**
 * Check one record against the record format and collect its children and references for the later checks.
 * Record-level problems come first, in a fixed order: unknown and misplaced keys in key order, then `purpose`,
 * `terms`, `references` and `mirror`. Entry problems follow in entry order.
 */
const checkShape = (record: DirectoryPath, data: DirectoryRecord): RecordShape => {
  const fields: Record<string, unknown> = { ...data };
  const findings: ValidationFinding[] = [];
  const children: ChildEntry[] = [];
  const reportAt =
    (path: ReferencePath): Report =>
    (message) =>
      findings.push({ kind: "schema", record, path, message });
  const report = reportAt(record);

  for (const key of Object.keys(fields)) {
    if (ROOT_ONLY_KEYS.includes(key)) {
      if (record !== "/") report(`${key} is allowed only in the root record`);
    } else if (!RECORD_KEYS.includes(key)) report(`record has unknown key "${key}"`);
  }
  if (fields.purpose === undefined) report("purpose is required");
  else if (typeof fields.purpose !== "string") report(`purpose must be a string, found ${typeName(fields.purpose)}`);
  checkTerms(fields.terms, report);
  const references = checkReferences(fields.references, report);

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
      const at = reportAt(path);
      let targets: ReferenceTarget[] = [];
      if (typeof entry === "string") {
        if (!directory) {
          at(`${label} "${key}" is a bare file name: map it to a description, or end a directory pointer with "/"`);
        }
      } else if (directory) {
        at(
          `${label} "${key}" carries metadata: a directory entry is a bare pointer, and the directory's own record describes it`,
        );
      } else targets = checkMetadata(entry[key], at);
      children.push({ index, name, path, references: targets });
    });
  }
  return { findings, references, children };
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
 * Tarjan's strongly connected components. The traversal keeps its own stack of frames, so a long reference chain
 * cannot overflow the call stack.
 */
const stronglyConnected = (nodes: ReferencePath[], next: (node: ReferencePath) => ReferencePath[]) => {
  const states = new Map<ReferencePath, { index: number; low: number }>();
  const onStack = new Set<ReferencePath>();
  const stack: ReferencePath[] = [];
  const components: ReferencePath[][] = [];
  const open = (node: ReferencePath) => {
    const state = { index: states.size, low: states.size };
    states.set(node, state);
    stack.push(node);
    onStack.add(node);
    return { node, state, child: 0 };
  };
  for (const root of nodes) {
    if (states.has(root)) continue;
    const frames = [open(root)];
    for (let frame = frames.at(-1); frame; frame = frames.at(-1)) {
      const target = next(frame.node)[frame.child++];
      if (target !== undefined) {
        const seen = states.get(target);
        if (!seen) frames.push(open(target));
        else if (onStack.has(target)) frame.state.low = Math.min(frame.state.low, seen.index);
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent) parent.state.low = Math.min(parent.state.low, frame.state.low);
      if (frame.state.low === frame.state.index) {
        const component = stack.splice(stack.lastIndexOf(frame.node));
        for (const member of component) onStack.delete(member);
        components.push(component);
      }
    }
  }
  return components;
};

/**
 * The shortest cycle through a component's smallest path, found by breadth-first search over sorted successors
 * inside the component, ignoring self-references. The component must hold at least two paths.
 */
const shortestCycle = (component: ReferencePath[], next: (node: ReferencePath) => ReferencePath[]): Cycle => {
  const members = new Set(component);
  const start = component.reduce((smallest, node) => (comparePaths(node, smallest) < 0 ? node : smallest));
  const parents = new Map<ReferencePath, ReferencePath>();
  const queue = [start];
  for (const node of queue) {
    for (const target of next(node)) {
      if (target === start && node !== start) {
        const path: ReferencePath[] = [];
        for (let step: ReferencePath | undefined = node; step !== undefined && step !== start; step = parents.get(step)) {
          path.push(step);
        }
        return [start, ...path.reverse(), start];
      }
      if (target !== start && members.has(target) && !parents.has(target)) {
        parents.set(target, node);
        queue.push(target);
      }
    }
  }
  throw new Error(`No cycle through ${start} in its strongly connected component`);
};

/** The record that declares an owner's references: a directory's own record, or a file entry's containing record. */
const recordOf = (owner: ReferencePath): DirectoryPath =>
  (owner.endsWith("/") ? owner : owner.slice(0, owner.lastIndexOf("/") + 1)) as DirectoryPath;

/**
 * Report every self-reference, plus one shortest cycle through the smallest path of each strongly connected component
 * of two or more paths. Cycles are ordered by their first path, then by length. Output stays linear in the graph:
 * fixing a reported cycle may reveal another cycle in the same component on the next run.
 */
const cycleFindings = (graph: ReferenceGraph): ValidationFinding[] => {
  // Targets without references of their own cannot lie on a cycle.
  const successors = new Map(
    [...graph].map(([owner, targets]) => [owner, [...targets].filter((target) => graph.has(target)).sort(comparePaths)]),
  );
  const next = (node: ReferencePath) => successors.get(node) ?? [];
  const cycles: Cycle[] = [];
  for (const [node, targets] of successors) if (targets.includes(node)) cycles.push([node, node]);
  for (const component of stronglyConnected([...successors.keys()].sort(comparePaths), next)) {
    if (component.length > 1) cycles.push(shortestCycle(component, next));
  }
  cycles.sort((a, b) => comparePaths(a[0], b[0]) || a.length - b.length);
  return cycles.map((cycle) => ({
    kind: "cycle",
    record: recordOf(cycle[0]),
    path: cycle[0],
    message: `circular reference: ${cycle.join(" → ")}`,
    cycle,
  }));
};

/** Validates every loaded `.contextrie` record: schema, duplicates, missing targets and reference cycles. */
export class Validate {
  readonly loader: Loader;

  constructor(loader: Loader) {
    this.loader = loader;
  }

  /**
   * Load and check every record. Findings come in this order: the loader's diagnostics; then each record in crawl
   * order, with its schema, duplicate-entry, duplicate-reference and missing-target findings grouped in that order;
   * then the reference cycles. Within each group, record-level problems come before entries, which follow entry order,
   * and an entry's own problem comes before problems with its references.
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

    /** Report repeated paths in one owner's references and return its distinct paths in order. */
    const distinct = (record: DirectoryPath, owner: ReferencePath, targets: ReferenceTarget[]) => {
      const firstIndex = new Map<ReferencePath, number>();
      for (const { index, path } of targets) {
        const first = firstIndex.get(path);
        if (first === undefined) firstIndex.set(path, index);
        else {
          const message = `references[${index}] repeats ${path} from references[${first}]`;
          pending.push({ kind: "duplicate-reference", record, path: owner, message });
        }
      }
      return [...firstIndex.keys()];
    };

    /** Check that an owner's reference targets exist, and add its references to the graph. */
    const cite = (record: DirectoryPath, owner: ReferencePath, paths: ReferencePath[]) => {
      for (const path of paths) pending.push(checkTarget(record, owner, path, "reference"));
      if (paths.length === 0) return;
      const targets = graph.get(owner) ?? new Set<ReferencePath>();
      for (const path of paths) targets.add(path);
      graph.set(owner, targets);
    };

    for (const [record, data] of load.records) {
      const shape = checkShape(record, data);
      pending.push(...shape.findings);

      const firstIndex = new Map<string, number>();
      const firstChildren = new Set<ChildEntry>();
      for (const child of shape.children) {
        const first = firstIndex.get(child.name);
        if (first === undefined) {
          firstIndex.set(child.name, child.index);
          firstChildren.add(child);
        } else {
          const message = `entries[${child.index}] repeats "${child.name}" from entries[${first}]`;
          pending.push({ kind: "duplicate-entry", record, path: child.path, message });
        }
      }

      const topLevel = distinct(record, record, shape.references);
      const children = shape.children.map((child) => ({ child, paths: distinct(record, child.path, child.references) }));

      cite(record, record, topLevel);
      for (const { child, paths } of children) {
        if (firstChildren.has(child)) pending.push(checkTarget(record, child.path, child.path, "entry"));
        cite(record, child.path, paths);
      }
    }

    const findings = (await Promise.all(pending)).filter((finding) => finding !== undefined);
    return { records: [...load.records.keys()], findings: [...findings, ...cycleFindings(graph)] };
  }
}
