import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Loader } from "../loader/index.ts";
import { Maintainer } from "./maintain.ts";

const roots: string[] = [];

/** Permission tests are skipped as root, which can read and write any file. */
const isRoot = process.getuid?.() === 0;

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

/** Write repo-relative files under root; a path ending in `/` is an empty directory. */
const write = async (root: string, files: Record<string, string>): Promise<void> => {
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path);
    if (path.endsWith("/")) {
      await mkdir(absolute, { recursive: true });
      continue;
    }
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  }
};

const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-maintain-"));
  roots.push(root);
  await write(root, files);
  return root;
};

/** A repository with the files committed once. */
const repository = async (files: Record<string, string>): Promise<string> => {
  const root = await fixture(files);
  await git(root, "init", "-q", "-b", "main");
  await commit(root, "fixture");
  return root;
};

const commit = async (root: string, message: string): Promise<void> => {
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", message);
};

const maintainer = (root: string) => new Maintainer(new Loader(root));

/** Findings without messages, for compact assertions. */
const kinds = async (root: string, options: Parameters<Maintainer["maintain"]>[0] = {}) => {
  const result = await maintainer(root).maintain(options);
  return result.findings.map(({ kind, path, record, from }) => (from ? { kind, path, record, from } : { kind, path, record }));
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Maintainer.maintain without git", () => {
  test("reports nothing for a fully described tree", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries:\n  - README.md: Overview.\n  - src/\n",
      "README.md": "# demo\n",
      "src/.contextrie": "purpose: Source.\nentries:\n  - index.ts:\n      description: Main.\n      terms: [api]\n",
      "src/index.ts": "",
    });

    expect(await maintainer(root).maintain({ git: false })).toEqual({ findings: [], diagnostics: [] });
  });

  test("flags directories without a record, including the root and empty directories", async () => {
    const root = await fixture({
      "docs/guide.md": "",
      "docs/api/.contextrie": "purpose: API.\nentries: []\n",
      "empty/": "",
    });

    expect(await maintainer(root).maintain({ git: false })).toEqual({
      findings: [
        { kind: "missing-record", path: "/", record: "/", message: "no .contextrie record describes this directory" },
        { kind: "missing-record", path: "/docs/", record: "/docs/", message: "no .contextrie record describes this directory" },
        { kind: "missing-record", path: "/empty/", record: "/empty/", message: "no .contextrie record describes this directory" },
      ],
      diagnostics: [],
    });
  });

  test("flags additions and deletions of files and directories", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries:",
        "  - kept.md: Kept.",
        "  - gone.md: Removed from disk.",
        "  - old/",
        "  - tool: Now a directory.",
      ].join("\n"),
      "kept.md": "",
      "new.md": "",
      "lib/.contextrie": "purpose: Library.\nentries: []\n",
      "tool/.contextrie": "purpose: Tool.\nentries: []\n",
    });

    const result = await maintainer(root).maintain({ git: false });

    expect(result.diagnostics).toEqual([]);
    expect(result.findings).toEqual([
      {
        kind: "deleted",
        path: "/gone.md",
        record: "/",
        message: "the entry names a file that is not on disk; remove or update it",
      },
      { kind: "added", path: "/lib/", record: "/", message: "no entry points to this directory" },
      { kind: "added", path: "/new.md", record: "/", message: "no entry describes this file" },
      {
        kind: "deleted",
        path: "/old/",
        record: "/",
        message: "the entry names a directory that is not on disk; remove or update it",
      },
      {
        kind: "deleted",
        path: "/tool",
        record: "/",
        message: "the entry names a file that is not on disk; remove or update it",
      },
      { kind: "added", path: "/tool/", record: "/", message: "no entry points to this directory" },
    ]);
  });

  test("skips ignored paths and does not report entries for ignored paths as deleted", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries:",
        "  - dist/",
        "  - debug.log: Ignored but present.",
        "  - src/",
        "ignore:",
        '  - "dist"',
        '  - "*.log"',
        '  - "**/generated/**"',
      ].join("\n"),
      "debug.log": "",
      "other.log": "",
      "dist/bundle.js": "",
      "src/.contextrie": "purpose: Source.\nentries:\n  - a.ts: A.\n",
      "src/a.ts": "",
      "src/generated/out.ts": "",
    });

    expect(await maintainer(root).maintain({ git: false })).toEqual({ findings: [], diagnostics: [] });
  });

  test("does not flag a directory whose record is excluded by ignore", async () => {
    const root = await fixture({
      ".contextrie": 'purpose: Root.\nentries:\n  - vendor/\n  - other/\nignore:\n  - "vendor/.contextrie"\n',
      "vendor/.contextrie": "purpose: Not read.\nentries: []\n",
      "vendor/lib.js": "",
      "other/x.md": "",
    });

    expect(await kinds(root, { git: false })).toEqual([{ kind: "missing-record", path: "/other/", record: "/other/" }]);
  });

  test("reports load problems as diagnostics instead of a missing record", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries:\n  - bad/\nignore: dist\n",
      "bad/.contextrie": "purpose: [unclosed\n",
      "bad/a.md": "",
    });

    const result = await maintainer(root).maintain({ git: false });

    expect(result.findings).toEqual([]);
    expect(result.diagnostics.map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: "invalid-setting", path: "/.contextrie" },
      { kind: "syntax", path: "/bad/.contextrie" },
    ]);
  });

  test("reports entries whose names are not plain child names as deleted", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries:\n  - ../outside.md: Escapes.\n  - src/a.ts: Not immediate.\n",
      "src/a.ts": "",
      "src/.contextrie": "purpose: Source.\nentries:\n  - a.ts: A.\n",
    });

    expect(await kinds(root, { git: false })).toEqual([
      { kind: "deleted", path: "/../outside.md", record: "/" },
      { kind: "added", path: "/src/", record: "/" },
      { kind: "deleted", path: "/src/a.ts", record: "/" },
    ]);
  });

  test("reports an entry whose target cannot be inspected as a diagnostic and goes on", async () => {
    const long = `${"x".repeat(300)}.md`;
    const root = await fixture({ ".contextrie": `purpose: Root.\nentries:\n  - ${long}: Too long.\n`, "new.md": "" });

    const result = await maintainer(root).maintain({ git: false });

    expect(result.findings.map(({ kind, path }) => ({ kind, path }))).toEqual([{ kind: "added", path: "/new.md" }]);
    expect(result.diagnostics).toEqual([
      {
        kind: "inaccessible",
        path: `/${long}`,
        record: "/",
        message: expect.stringMatching(/^could not check the entry's target on disk \(.*ENAMETOOLONG.*\); the entry was not maintained$/),
      },
    ]);
  });

  test("reports only the load problem for a root that cannot be listed", async () => {
    const root = join(await fixture({}), "missing");

    const result = await maintainer(root).maintain();

    expect(result.findings).toEqual([]);
    expect(result.diagnostics.map(({ kind, path }) => ({ kind, path }))).toEqual([{ kind: "unreadable", path: "/" }]);
  });
});

describe("Maintainer.maintain with git", () => {
  test("reports a git diagnostic outside a repository and still reports the other kinds", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries:\n  - a.md: A.\n", "b.md": "" });

    const result = await maintainer(root).maintain();

    expect(result.base).toBeUndefined();
    expect(result.findings.map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: "deleted", path: "/a.md" },
      { kind: "added", path: "/b.md" },
    ]);
    expect(result.diagnostics).toEqual([
      {
        kind: "git",
        path: "/",
        message: expect.stringMatching(/is not inside a git work tree.*; moves and edits were not checked$/),
      },
    ]);
  });

  test("reports an unresolvable base ref as a git diagnostic", async () => {
    const root = await repository({ ".contextrie": "purpose: Root.\nentries: []\n" });

    const result = await maintainer(root).maintain({ since: "nope" });

    expect(result.findings).toEqual([]);
    expect(result.diagnostics).toEqual([
      { kind: "git", path: "/", message: 'cannot resolve "nope" to a commit; moves and edits were not checked' },
    ]);
  });

  test("reports the resolved base and nothing else for a clean repository", async () => {
    const root = await repository({ ".contextrie": "purpose: Root.\nentries:\n  - a.md: A.\n", "a.md": "a\n" });
    const head = (await git(root, "rev-parse", "HEAD")).trim();

    expect(await maintainer(root).maintain()).toEqual({ findings: [], diagnostics: [], base: head });
  });

  test("pairs a staged rename into one move", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - old.md: Notes.\n",
      "old.md": "Some notes\nwith several lines\n",
    });
    await git(root, "mv", "old.md", "new.md");
    await writeFile(join(root, "new.md"), "Some notes\nwith several lines\nand one more\n");

    expect(await maintainer(root).maintain()).toMatchObject({
      findings: [
        { kind: "moved", path: "/new.md", record: "/", from: "/old.md", message: "renamed from old.md; rename its entry" },
      ],
      diagnostics: [],
    });
  });

  test("pairs an unstaged move by identical content, across directories", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - a/\n  - b/\n",
      "a/.contextrie": "purpose: A.\nentries:\n  - notes.md: Notes.\n",
      "a/notes.md": "unique notes\n",
      "b/.contextrie": "purpose: B.\nentries: []\n",
    });
    await rename(join(root, "a/notes.md"), join(root, "b/moved.md"));

    expect(await maintainer(root).maintain()).toMatchObject({
      findings: [
        {
          kind: "moved",
          path: "/b/moved.md",
          record: "/b/",
          from: "/a/notes.md",
          message: "moved from /a/notes.md; move its entry from /a/.contextrie to /b/.contextrie",
        },
      ],
      diagnostics: [],
    });
  });

  test("pairs a committed rename against a base ref", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - old.md: Notes.\n",
      "old.md": "notes\n",
    });
    const base = (await git(root, "rev-parse", "HEAD")).trim();
    await git(root, "mv", "old.md", "new.md");
    await commit(root, "rename");

    expect(await kinds(root)).toEqual([
      { kind: "added", path: "/new.md", record: "/" },
      { kind: "deleted", path: "/old.md", record: "/" },
    ]);
    expect(await kinds(root, { since: base })).toEqual([{ kind: "moved", path: "/new.md", record: "/", from: "/old.md" }]);
  });

  test("pairs a moved directory through its record", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - old/\n",
      "old/.contextrie": "purpose: Old.\nentries:\n  - a.md: A.\n",
      "old/a.md": "a\n",
    });
    await rename(join(root, "old"), join(root, "new"));

    expect(await kinds(root)).toEqual([{ kind: "moved", path: "/new/", record: "/", from: "/old/" }]);
  });

  test("leaves identical content that matches several paths unpaired", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - one.md: One.\n  - two.md: Two.\n",
      "one.md": "",
      "two.md": "",
    });
    await rename(join(root, "one.md"), join(root, "three.md"));
    await rename(join(root, "two.md"), join(root, "four.md"));

    expect(await kinds(root)).toEqual([
      { kind: "added", path: "/four.md", record: "/" },
      { kind: "deleted", path: "/one.md", record: "/" },
      { kind: "added", path: "/three.md", record: "/" },
      { kind: "deleted", path: "/two.md", record: "/" },
    ]);
  });

  describe("never pairs empty files", () => {
    const emptyFiles = () =>
      repository({
        ".contextrie": "purpose: Root.\nentries:\n  - a/\n  - b/\n",
        "a/.contextrie": "purpose: A.\nentries:\n  - .gitkeep: Keeps the directory.\n",
        "a/.gitkeep": "",
        "b/.contextrie": "purpose: B.\nentries: []\n",
      });

    test("by content, when the new file is untracked", async () => {
      const root = await emptyFiles();
      await rm(join(root, "a/.gitkeep"));
      await writeFile(join(root, "b/__init__.py"), "");

      expect(await kinds(root)).toEqual([
        { kind: "deleted", path: "/a/.gitkeep", record: "/a/" },
        { kind: "added", path: "/b/__init__.py", record: "/b/" },
      ]);
    });

    test("through git's rename detection, when the change is staged", async () => {
      const root = await emptyFiles();
      await rm(join(root, "a/.gitkeep"));
      await writeFile(join(root, "b/__init__.py"), "");
      await git(root, "add", "-A");

      expect(await kinds(root)).toEqual([
        { kind: "deleted", path: "/a/.gitkeep", record: "/a/" },
        { kind: "added", path: "/b/__init__.py", record: "/b/" },
      ]);
    });

    test("through git's rename detection, when the change is committed", async () => {
      const root = await emptyFiles();
      const base = (await git(root, "rev-parse", "HEAD")).trim();
      await rm(join(root, "a/.gitkeep"));
      await writeFile(join(root, "b/empty.txt"), "");
      await commit(root, "replace an empty file");

      expect(await git(root, "diff", "--raw", "-M", base, "HEAD")).toContain("R100");
      expect(await kinds(root, { since: base })).toEqual([
        { kind: "deleted", path: "/a/.gitkeep", record: "/a/" },
        { kind: "added", path: "/b/empty.txt", record: "/b/" },
      ]);
    });
  });

  test.skipIf(isRoot)("reports an added file it cannot read as a diagnostic and goes on", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - old.md: Notes.\n",
      "old.md": "moved notes\n",
    });
    await rename(join(root, "old.md"), join(root, "new.md"));
    await writeFile(join(root, "locked.md"), "secret\n");
    await chmod(join(root, "locked.md"), 0o000);

    const result = await maintainer(root).maintain();
    await chmod(join(root, "locked.md"), 0o644);

    expect(result.findings.map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: "added", path: "/locked.md" },
      { kind: "moved", path: "/new.md" },
    ]);
    expect(result.diagnostics).toEqual([
      {
        kind: "inaccessible",
        path: "/locked.md",
        record: "/",
        message: expect.stringMatching(/^could not read it to detect moves \(.*EACCES.*\)$/),
      },
    ]);
  });

  test("reports duplicate entries for one missing path once, with or without git", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - gone.md: First.\n  - gone.md: Second.\n",
      "gone.md": "gone\n",
    });
    await rm(join(root, "gone.md"));

    expect(await kinds(root)).toEqual([{ kind: "deleted", path: "/gone.md", record: "/" }]);
    expect(await kinds(root, { git: false })).toEqual([{ kind: "deleted", path: "/gone.md", record: "/" }]);
  });

  test.skipIf(isRoot)("counts a modified file it cannot read as changed and reports it", async () => {
    const root = await repository({ ".contextrie": "purpose: Root.\nentries:\n  - a.md: A.\n", "a.md": "a\n" });
    await writeFile(join(root, "a.md"), "changed\n");
    await chmod(join(root, "a.md"), 0o000);

    const result = await maintainer(root).maintain();
    await chmod(join(root, "a.md"), 0o644);

    expect(result.findings.map(({ kind, path }) => ({ kind, path }))).toEqual([{ kind: "edited", path: "/a.md" }]);
    expect(result.diagnostics).toEqual([
      {
        kind: "inaccessible",
        path: "/a.md",
        record: "/",
        message: expect.stringMatching(/^could not read it to compare its content \(.*EACCES.*\)$/),
      },
    ]);
  });

  test("reports paths with line breaks per path instead of passing them to git", async () => {
    const root = await repository({
      ".contextrie": 'purpose: Root.\nentries:\n  - old.md: Notes.\n  - "odd\\nname.md": Odd.\n',
      "old.md": "moved notes\n",
      "odd\nname.md": "odd\n",
    });
    await rename(join(root, "old.md"), join(root, "new.md"));
    await writeFile(join(root, "odd\nname.md"), "odd, changed\n");
    await writeFile(join(root, "bad\nname.md"), "unrelated\n");

    const result = await maintainer(root).maintain();

    expect(result.findings.map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: "added", path: "/bad\nname.md" },
      { kind: "moved", path: "/new.md" },
    ]);
    expect(result.diagnostics).toEqual([
      {
        kind: "inaccessible",
        path: "/bad\nname.md",
        record: "/",
        message: "could not read it to detect moves (its path contains a line break, which git path lists cannot carry)",
      },
      {
        kind: "inaccessible",
        path: "/odd\nname.md",
        record: "/",
        message: "could not check it for edits (its path contains a line break, which git path lists cannot carry)",
      },
    ]);
  });

  test("does not count a mode-only change as an edit", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - run.sh: Runs it.\n",
      "run.sh": "echo hi\n",
    });
    const base = (await git(root, "rev-parse", "HEAD")).trim();
    await chmod(join(root, "run.sh"), 0o755);

    expect(await kinds(root)).toEqual([]);
    await commit(root, "make executable");
    expect(await kinds(root, { since: base })).toEqual([]);
    await writeFile(join(root, "run.sh"), "echo changed\n");
    expect(await kinds(root, { since: base })).toEqual([{ kind: "edited", path: "/run.sh", record: "/" }]);
  });

  test("flags a described file edited while its entry did not change", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - a.md: A.\n  - b.md: B.\n  - c.md: C.\n",
      "a.md": "a\n",
      "b.md": "b\n",
      "c.md": "c\n",
    });
    await writeFile(join(root, "a.md"), "a changed\n");
    await writeFile(join(root, "b.md"), "b changed\n");
    // b.md's entry changed in the same range; reformatting a.md's entry does not count as a change.
    await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries:\n  - a.md: 'A.'\n  - b.md: B, updated.\n  - c.md: C.\n");

    expect(await maintainer(root).maintain()).toMatchObject({
      findings: [
        {
          kind: "edited",
          path: "/a.md",
          record: "/",
          message: "changed since HEAD while its entry did not; check that the description still fits",
        },
      ],
      diagnostics: [],
    });
  });

  test("flags edits against a base ref, including committed ones", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - src/\n",
      "src/.contextrie": "purpose: Source.\nentries:\n  - a.ts: A.\n",
      "src/a.ts": "one\n",
    });
    const base = (await git(root, "rev-parse", "HEAD")).trim();
    await writeFile(join(root, "src/a.ts"), "two\n");
    await commit(root, "edit");

    expect(await kinds(root)).toEqual([]);
    expect(await kinds(root, { since: base })).toEqual([{ kind: "edited", path: "/src/a.ts", record: "/src/" }]);
    expect(await kinds(root, { since: base, git: false })).toEqual([]);
  });

  test("does not flag edits under a record that is new since the base", async () => {
    const root = await repository({ "src/a.ts": "one\n" });
    await writeFile(join(root, "src/a.ts"), "two\n");
    await write(root, {
      ".contextrie": "purpose: Root.\nentries:\n  - src/\n",
      "src/.contextrie": "purpose: Source.\nentries:\n  - a.ts: A.\n",
    });

    expect(await kinds(root)).toEqual([]);
  });

  test("reports a base record that does not parse instead of guessing", async () => {
    const root = await repository({
      ".contextrie": "purpose: [unclosed\n",
      "a.md": "a\n",
    });
    await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries:\n  - a.md: A.\n");
    await writeFile(join(root, "a.md"), "changed\n");

    const result = await maintainer(root).maintain();

    expect(result.findings).toEqual([]);
    expect(result.diagnostics).toEqual([
      {
        kind: "git",
        path: "/.contextrie",
        message: expect.stringMatching(/^the record at HEAD does not parse \(.+\); edits under \/ were not checked$/),
      },
    ]);
  });

  test("respects ignore for the git-based kinds", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - a.md: A.\nignore:\n  - out\n",
      "a.md": "a\n",
      "out/old.md": "content\n",
    });
    await rename(join(root, "out/old.md"), join(root, "out/new.md"));

    expect(await kinds(root)).toEqual([]);
  });

  test("works from a root inside a larger repository", async () => {
    const root = await repository({
      "pkg/.contextrie": "purpose: Package.\nentries:\n  - a.md: A.\n",
      "pkg/a.md": "first line\nsecond line\nthird line\n",
      "elsewhere.md": "",
    });
    await writeFile(join(root, "pkg/a.md"), "first line\nsecond line\nthird line\nfourth line\n");
    await git(root, "mv", "pkg/a.md", "pkg/b.md");

    expect(await kinds(join(root, "pkg"))).toEqual([{ kind: "moved", path: "/b.md", record: "/", from: "/a.md" }]);
  });

  test("rejects with git's message when git fails after resolving the base", async () => {
    const root = await repository({ ".contextrie": "purpose: Root.\nentries: []\n" });
    const tree = (await git(root, "rev-parse", "HEAD^{tree}")).trim();
    await rm(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    await expect(maintainer(root).maintain()).rejects.toThrow("git diff failed in ");
  });

  test("orders findings by path, then kind", async () => {
    const root = await repository({
      ".contextrie": "purpose: Root.\nentries:\n  - z.md: Z.\n  - a.md: A.\n",
      "z.md": "z\n",
      "a.md": "a\n",
      "m/x.md": "",
    });
    await writeFile(join(root, "z.md"), "changed\n");
    await rm(join(root, "a.md"));

    const first = await kinds(root);
    expect(first).toEqual([
      { kind: "deleted", path: "/a.md", record: "/" },
      { kind: "missing-record", path: "/m/", record: "/m/" },
      { kind: "added", path: "/m/", record: "/" },
      { kind: "edited", path: "/z.md", record: "/" },
    ]);
    expect(await kinds(root)).toEqual(first);
  });
});

describe("Maintainer.describe", () => {
  test("adds a file entry to the containing record and keeps the rest of the file", async () => {
    const source = "# Hand-written.\npurpose: Source.   # why\nentries:\n  - a.ts: A.\n\n# end\n";
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries:\n  - src/\n", "src/.contextrie": source, "src/a.ts": "", "src/b.ts": "" });

    expect(await maintainer(root).describe("/src/b.ts", "Adds B.", ["b"])).toEqual({ written: ["/src/.contextrie"] });
    expect(await readFile(join(root, "src/.contextrie"), "utf8")).toBe(
      "# Hand-written.\npurpose: Source.   # why\nentries:\n  - a.ts: A.\n  - b.ts:\n      description: Adds B.\n      terms: [b]\n\n# end\n",
    );
    expect(await kinds(root, { git: false })).toEqual([]);
  });

  test("updates an existing entry and reports no write when nothing changes", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries:\n  - a.md: Old.\n", "a.md": "" });

    expect(await maintainer(root).describe("/a.md", "New.")).toEqual({ written: ["/.contextrie"] });
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe("purpose: Root.\nentries:\n  - a.md: New.\n");
    expect(await maintainer(root).describe("/a.md", "New.")).toEqual({ written: [] });
  });

  test("refuses a directory describe when the parent record cannot take the pointer, writing nothing", async () => {
    const broken = await fixture({ ".contextrie": "purpose: [unclosed\n", "docs/guide.md": "" });
    await expect(maintainer(broken).describe("/docs/", "Guides.")).rejects.toThrow(
      "/.contextrie cannot be edited until this load problem is fixed",
    );
    expect(await Bun.file(join(broken, "docs/.contextrie")).exists()).toBe(false);

    const flow = await fixture({
      ".contextrie": "purpose: Root.\nentries: [a.md]\n",
      "a.md": "",
      "docs/.contextrie": "purpose: Old.\nentries: []\n",
      "fresh/x.md": "",
    });
    await expect(maintainer(flow).describe("/fresh/", "Fresh.")).rejects.toThrow(
      "/.contextrie: cannot edit this record safely: entries is written in flow style; edit it by hand",
    );
    expect(await Bun.file(join(flow, "fresh/.contextrie")).exists()).toBe(false);
    await expect(maintainer(flow).describe("/docs/", "New.")).rejects.toThrow("entries is written in flow style");
    expect(await readFile(join(flow, "docs/.contextrie"), "utf8")).toBe("purpose: Old.\nentries: []\n");
  });

  test("describes a directory through its own record and points the parent at it", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n", "docs/guide.md": "" });

    expect(await maintainer(root).describe("/docs", "Guides.", ["help"])).toEqual({
      written: ["/docs/.contextrie", "/.contextrie"],
    });
    expect(await readFile(join(root, "docs/.contextrie"), "utf8")).toBe("purpose: Guides.\nterms: [help]\nentries: []\n");
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe("purpose: Root.\nentries:\n  - docs/\n");
    expect(await kinds(root, { git: false })).toEqual([{ kind: "added", path: "/docs/guide.md", record: "/docs/" }]);

    expect(await maintainer(root).describe("/", "New root purpose.")).toEqual({ written: ["/.contextrie"] });
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe("purpose: New root purpose.\nentries:\n  - docs/\n");
  });

  test("creates a directory record without touching a parent that has none", async () => {
    const root = await fixture({ "docs/guide.md": "" });

    expect(await maintainer(root).describe("/docs/", "Guides.")).toEqual({ written: ["/docs/.contextrie"] });
  });

  test("refuses paths it cannot describe", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\nignore:\n  - dist\n",
      "dist/a.js": "",
      "loose/a.md": "",
      "bad/.contextrie": "purpose: [unclosed\n",
      "bad/a.md": "",
    });
    const subject = maintainer(root);

    await expect(subject.describe("/missing.md", "X.")).rejects.toThrow(
      "/missing.md is not a crawled file: it does not exist or is ignored",
    );
    await expect(subject.describe("/dist/a.js", "X.")).rejects.toThrow("/dist/a.js is not a crawled file");
    await expect(subject.describe("/dist/", "X.")).rejects.toThrow("/dist/ is not a crawled directory");
    await expect(subject.describe("/loose/a.md", "X.")).rejects.toThrow(
      "/loose/.contextrie does not exist; describe the directory /loose/ first",
    );
    await expect(subject.describe("/bad/a.md", "X.")).rejects.toThrow(
      "/bad/.contextrie cannot be edited until this load problem is fixed",
    );
    await expect(subject.describe("/loose/a.md", "  ")).rejects.toThrow("the description must not be empty");
    await expect(subject.describe("loose/a.md", "X.")).rejects.toThrow("Not a repository-rooted path: loose/a.md");
  });

  test("describes a directory under a parent whose record is ignored without adding a pointer", async () => {
    const vendor = "purpose: Not read.\nentries: []\n";
    const root = await fixture({
      ".contextrie": 'purpose: Root.\nentries:\n  - vendor/\nignore:\n  - "vendor/.contextrie"\n',
      "vendor/.contextrie": vendor,
      "vendor/lib/a.js": "",
    });

    expect(await maintainer(root).describe("/vendor/lib/", "Library.")).toEqual({ written: ["/vendor/lib/.contextrie"] });
    expect(await readFile(join(root, "vendor/lib/.contextrie"), "utf8")).toBe("purpose: Library.\nentries: []\n");
    expect(await readFile(join(root, "vendor/.contextrie"), "utf8")).toBe(vendor);
  });

  test.skipIf(isRoot)("writes nothing when a record it needs cannot be written", async () => {
    const parent = "purpose: Root.\nentries: []\n";
    const root = await fixture({ ".contextrie": parent, "docs/guide.md": "", "notes/a.md": "" });
    await chmod(join(root, ".contextrie"), 0o444);
    await chmod(join(root, "notes"), 0o555);

    const subject = maintainer(root);
    const docs = subject.describe("/docs/", "Guides.");
    await expect(docs).rejects.toThrow("/.contextrie cannot be written: ");
    await chmod(join(root, ".contextrie"), 0o644);
    const notes = subject.describe("/notes/", "Notes.");
    await expect(notes).rejects.toThrow("/notes/.contextrie cannot be written: ");
    await chmod(join(root, "notes"), 0o755);

    expect(await Bun.file(join(root, "docs/.contextrie")).exists()).toBe(false);
    expect(await Bun.file(join(root, "notes/.contextrie")).exists()).toBe(false);
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe(parent);
  });

  test("never writes a record excluded by ignore, except the always-read root record", async () => {
    const vendor = "purpose: Not read.\nentries: []\n";
    const root = await fixture({
      ".contextrie": 'purpose: Root.\nentries:\n  - vendor/\nignore:\n  - "**/.contextrie"\n',
      "vendor/.contextrie": vendor,
      "vendor/lib.js": "",
    });
    const subject = maintainer(root);

    await expect(subject.describe("/vendor/lib.js", "Library.")).rejects.toThrow(
      "/vendor/.contextrie is excluded by ignore, so it is never read or written",
    );
    await expect(subject.describe("/vendor/", "Vendored code.")).rejects.toThrow("/vendor/.contextrie is excluded by ignore");
    expect(await readFile(join(root, "vendor/.contextrie"), "utf8")).toBe(vendor);
    expect(await subject.describe("/", "New root.")).toEqual({ written: ["/.contextrie"] });
  });

  test("names the record when an edit is unsafe and leaves the file unchanged", async () => {
    const source = "purpose: Root.\nentries: [a.md]\n";
    const root = await fixture({ ".contextrie": source, "a.md": "" });

    await expect(maintainer(root).describe("/a.md", "A.")).rejects.toThrow(
      "/.contextrie: cannot edit this record safely: entries is written in flow style; edit it by hand",
    );
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe(source);
  });
});
