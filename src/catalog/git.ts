/**
 * Git plumbing for Maintain. Git always runs through `Bun.spawn` with an argument array, in the
 * repository root, so paths are relative to that root and never pass through a shell.
 */
import { join } from "node:path";

interface GitRun {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

/** Changes between a base commit and the working tree, with paths relative to the root (no leading slash). */
export interface GitChanges {
  /** Renamed paths with their blob ids at the base (`source`) and now (`target`). */
  renames: { from: string; to: string; source: string; target: string }[];
  /** Deleted paths and their blob ids at the base. */
  deleted: Map<string, string>;
  /**
   * Modified paths with their blob ids at the base (`source`) and now (`target`). Git leaves `target`
   * all zeros when the working-tree file differs from the index, because it does not hash it.
   */
  modified: Map<string, { source: string; target: string }>;
}

const decoder = new TextDecoder();

/** Run git in `root` and collect its output. Throws only when git cannot be started. */
const git = async (root: string, args: string[], input?: string): Promise<GitRun> => {
  const child = Bun.spawn(["git", ...args], {
    cwd: root,
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    // Never take optional locks: maintain only reads the repository.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  // `arrayBuffer()` rather than `bytes()`: Bun 1.3.4's `bytes()` sometimes resolves to an ArrayBuffer for process output.
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout: new Uint8Array(stdout), stderr };
};

/** Run git and return its stdout, throwing with git's message when it fails. */
const gitOutput = async (root: string, args: string[], input?: string): Promise<Uint8Array> => {
  const run = await git(root, args, input);
  if (run.code !== 0) throw new Error(`git ${args[0]} failed in ${root}: ${run.stderr.trim() || `exit code ${run.code}`}`);
  return run.stdout;
};

/**
 * Resolve `ref` to a full commit id in the work tree that contains `root`.
 * Returns the reason instead when git cannot run, `root` is outside a work tree, or `ref` names no commit.
 */
export const resolveBase = async (root: string, ref: string): Promise<{ commit: string } | { problem: string }> => {
  let inside: GitRun;
  try {
    inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch (error) {
    return { problem: `git could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (inside.code !== 0 || decoder.decode(inside.stdout).trim() !== "true") {
    const detail = inside.stderr.trim();
    return { problem: `${root} is not inside a git work tree${detail ? ` (${detail})` : ""}` };
  }
  if (ref === "" || ref.startsWith("-")) return { problem: `"${ref}" is not a valid base ref` };
  const commit = await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (commit.code !== 0) {
    const hint = ref === "HEAD" ? "; the repository may have no commits yet" : "";
    return { problem: `cannot resolve "${ref}" to a commit${hint}` };
  }
  return { commit: decoder.decode(commit.stdout).trim() };
};

/** Parse `git diff --raw -z` output: `:<modes> <src> <dst> <status>\0<path>\0`, with a second path for renames and copies. */
export const parseRawDiff = (output: string): GitChanges => {
  const changes: GitChanges = { renames: [], deleted: new Map(), modified: new Map() };
  const tokens = output.split("\0");
  let index = 0;
  while (index < tokens.length) {
    const header = tokens[index++];
    if (!header) continue;
    const [, , source = "", target = "", status = ""] = header.slice(1).split(" ");
    const path = tokens[index++] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const to = tokens[index++] ?? "";
      if (status.startsWith("R")) changes.renames.push({ from: path, to, source, target });
    } else if (status === "D") {
      changes.deleted.set(path, source);
    } else if (status === "M") {
      changes.modified.set(path, { source, target });
    }
  }
  return changes;
};

/** Diff the working tree against `base` with rename detection, limited to and relative to `root`. */
export const diffChanges = async (root: string, base: string): Promise<GitChanges> =>
  parseRawDiff(
    decoder.decode(
      await gitOutput(root, ["diff", "--raw", "-z", "-M", "--no-abbrev", "--no-color", "--relative", base, "--"]),
    ),
  );

/** Blob ids of files on disk, in the order given. Paths are relative to `root`. */
export const hashFiles = async (root: string, paths: string[]): Promise<string[]> => {
  if (paths.length === 0) return [];
  // `--stdin-paths` reads paths relative to the top of the work tree, not the working directory, so pass absolute paths.
  const input = paths.map((path) => `${join(root, path)}\n`).join("");
  const output = decoder.decode(await gitOutput(root, ["hash-object", "--stdin-paths"], input));
  return output.trimEnd().split("\n");
};

/** File contents at `base`, in the order given; `undefined` where the path is not a file at `base`. Paths are relative to `root`. */
export const readAtBase = async (root: string, base: string, paths: string[]): Promise<(string | undefined)[]> => {
  if (paths.length === 0) return [];
  const output = await gitOutput(root, ["cat-file", "--batch"], paths.map((path) => `${base}:./${path}\n`).join(""));
  let offset = 0;
  return paths.map((path) => {
    // Each answer is `<input> missing\n` or `<id> <type> <size>\n<content>\n`.
    const end = output.indexOf(10, offset);
    const header = decoder.decode(output.subarray(offset, end < 0 ? output.length : end));
    offset = end < 0 ? output.length : end + 1;
    if (header.endsWith(" missing")) return undefined;
    const [, type, size = ""] = header.split(" ");
    const length = Number(size);
    if (size === "" || !Number.isInteger(length)) {
      throw new Error(`git cat-file returned an unexpected answer for ${path}: "${header}"`);
    }
    const content = output.subarray(offset, offset + length);
    offset += length + 1;
    return type === "blob" ? decoder.decode(content) : undefined;
  });
};
