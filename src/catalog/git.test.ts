import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { diffChanges, hashFiles, parseRawDiff, readAtBase, resolveBase } from "./git.ts";

const roots: string[] = [];

/** Git for fixtures, isolated from the user's configuration and hooks. */
const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout;
};

const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-git-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
};

/** A repository with the files committed once. */
const repository = async (files: Record<string, string>): Promise<string> => {
  const root = await fixture(files);
  await git(root, "init", "-q", "-b", "main");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "fixture");
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("parseRawDiff", () => {
  test("collects renames, deleted blobs and modified paths", () => {
    const output = [
      ":100644 100644 aaa bbb M",
      "docs/a.md",
      ":100644 000000 ccc 000 D",
      "docs/gone.md",
      ":100644 100644 ddd eee R087",
      "old name.md",
      "new name.md",
      ":100644 100644 fff fff C100",
      "copy-from.md",
      "copy-to.md",
      ":000000 100644 000 ggg A",
      "added.md",
      "",
    ].join("\0");

    const changes = parseRawDiff(output);

    expect(changes.renames).toEqual([{ from: "old name.md", to: "new name.md", source: "ddd", target: "eee" }]);
    expect([...changes.deleted]).toEqual([["docs/gone.md", "ccc"]]);
    expect([...changes.modified]).toEqual([["docs/a.md", { source: "aaa", target: "bbb" }]]);
    expect(parseRawDiff("")).toEqual({ renames: [], deleted: new Map(), modified: new Map() });
  });
});

describe("resolveBase", () => {
  test("explains when the root is outside a git work tree", async () => {
    const root = await fixture({ "a.md": "" });

    const resolved = await resolveBase(root, "HEAD");

    expect(resolved).toEqual({ problem: expect.stringContaining("is not inside a git work tree") });
  });

  test("explains when git cannot be started", async () => {
    const root = await fixture({ "a.md": "" });
    const path = process.env.PATH;
    process.env.PATH = join(root, "no-bin");
    try {
      expect(await resolveBase(root, "HEAD")).toEqual({ problem: expect.stringMatching(/^git could not run: /) });
    } finally {
      process.env.PATH = path;
    }
  });

  test("explains a repository without commits and an unknown or option-like ref", async () => {
    const root = await fixture({ "a.md": "" });
    await git(root, "init", "-q", "-b", "main");

    expect(await resolveBase(root, "HEAD")).toEqual({
      problem: 'cannot resolve "HEAD" to a commit; the repository may have no commits yet',
    });
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "first");
    expect(await resolveBase(root, "no-such-branch")).toEqual({ problem: 'cannot resolve "no-such-branch" to a commit' });
    expect(await resolveBase(root, "--all")).toEqual({ problem: '"--all" is not a valid base ref' });
  });

  test("resolves a ref to the full commit id from a subdirectory", async () => {
    const root = await repository({ "src/a.ts": "" });
    const head = (await git(root, "rev-parse", "HEAD")).trim();

    expect(await resolveBase(join(root, "src"), "HEAD")).toEqual({ commit: head });
  });
});

describe("diffChanges, hashFiles and readAtBase", () => {
  test("report working-tree changes relative to the root", async () => {
    const root = await repository({
      "src/keep.ts": "keep\n",
      "src/edit.ts": "before\n",
      "src/gone.ts": "gone\n",
      "src/old.ts": "moved content\n",
      "outside.md": "outside\n",
    });
    const base = (await git(root, "rev-parse", "HEAD")).trim();
    const gone = (await git(root, "rev-parse", "HEAD:src/gone.ts")).trim();
    const edit = (await git(root, "rev-parse", "HEAD:src/edit.ts")).trim();
    await writeFile(join(root, "src/edit.ts"), "after\n");
    await rm(join(root, "src/gone.ts"));
    await git(root, "mv", "src/old.ts", "src/new.ts");
    await writeFile(join(root, "outside.md"), "changed\n");

    const changes = await diffChanges(join(root, "src"), base);

    const old = (await git(root, "rev-parse", "HEAD:src/old.ts")).trim();
    expect(changes.renames).toEqual([{ from: "old.ts", to: "new.ts", source: old, target: old }]);
    expect([...changes.deleted]).toEqual([["gone.ts", gone]]);
    expect([...changes.modified]).toEqual([["edit.ts", { source: edit, target: "0".repeat(edit.length) }]]);

    expect(await hashFiles(join(root, "src"), ["keep.ts", "new.ts"])).toEqual([
      (await git(root, "rev-parse", "HEAD:src/keep.ts")).trim(),
      (await git(root, "rev-parse", "HEAD:src/old.ts")).trim(),
    ]);
    expect(await hashFiles(root, [])).toEqual([]);

    expect(await readAtBase(join(root, "src"), base, ["edit.ts", "missing.ts", "gone.ts"])).toEqual([
      "before\n",
      undefined,
      "gone\n",
    ]);
    expect(await readAtBase(root, base, [])).toEqual([]);
  });

  test("readAtBase treats a directory at the base as not a file", async () => {
    const root = await repository({ "docs/a.md": "a\n", "b.md": "b\n" });
    const base = (await git(root, "rev-parse", "HEAD")).trim();

    expect(await readAtBase(root, base, ["docs", "b.md"])).toEqual([undefined, "b\n"]);
  });

  test("throw with git's message when git fails", async () => {
    const root = await repository({ "a.md": "a\n" });
    await symlink(join(root, "missing"), join(root, "dangling"));

    await expect(diffChanges(root, "0000000000000000000000000000000000000000")).rejects.toThrow("git diff failed");
    await expect(hashFiles(root, ["dangling"])).rejects.toThrow("git hash-object failed");
  });
});
