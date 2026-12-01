import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DirectoryRecord } from "../types.ts";
import { entryItems, ignoreMatcher, Loader, resolveRepoPath } from "./index.ts";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents; a path ending in `/` is an empty directory. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-loader-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path);
    if (path.endsWith("/")) {
      await mkdir(absolute, { recursive: true });
      continue;
    }
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  }
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Loader.load", () => {
  test("loads nested records keyed by directory and reads the root settings", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Repository librarian for agents.",
        "entries:",
        "  - README.md: Project overview.",
        "  - src/",
        "mirror:",
        "  - AGENTS.md: true",
        "  - README.md: false",
        "ignore:",
        '  - "**/generated/**"',
      ].join("\n"),
      "README.md": "# demo\n",
      "src/.contextrie": [
        "purpose: Implementation.",
        "terms: [catalog]",
        "entries:",
        "  - index.ts:",
        "      description: Main class.",
        "      references:",
        "        - path: /README.md",
        "          why: Documents the class.",
        "  - catalog/",
      ].join("\n"),
      "src/index.ts": "",
      "src/catalog/.contextrie": "purpose: Catalog.\nentries: []\n",
      "src/catalog/index.ts": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect([...result.records.keys()]).toEqual(["/", "/src/", "/src/catalog/"]);
    expect(result.records.get("/src/")).toEqual({
      purpose: "Implementation.",
      terms: ["catalog"],
      entries: [
        {
          "index.ts": {
            description: "Main class.",
            references: [{ path: "/README.md", why: "Documents the class." }],
          },
        },
        "catalog/",
      ],
    });
    expect(result.records.get("/src/catalog/")).toEqual({ purpose: "Catalog.", entries: [] });
    expect(result.settings).toEqual({
      mirror: [{ "AGENTS.md": true }, { "README.md": false }],
      ignore: ["**/generated/**"],
    });
    expect(result.directories).toEqual(["/", "/src/", "/src/catalog/"]);
    expect(result.files).toEqual(["/README.md", "/src/catalog/index.ts", "/src/index.ts"]);
  });

  test("crawls through a directory without a record and lists it", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\n",
      "docs/guide.md": "",
      "docs/api/.contextrie": "purpose: API docs.\nentries: []\n",
      "empty/": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect([...result.records.keys()]).toEqual(["/", "/docs/api/"]);
    expect(result.records.has("/docs/")).toBe(false);
    expect(result.directories).toEqual(["/", "/docs/", "/docs/api/", "/empty/"]);
    expect(result.files).toEqual(["/docs/guide.md"]);
  });

  test("lists symbolic links as files without following them", async () => {
    const root = await fixture({
      "real/.contextrie": "purpose: Real.\nentries: []\n",
      "real/a.ts": "",
    });
    await symlink(join(root, "real"), join(root, "link"));

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect([...result.records.keys()]).toEqual(["/real/"]);
    expect(result.directories).toEqual(["/", "/real/"]);
    expect(result.files).toEqual(["/link", "/real/a.ts"]);
  });

  test("loads a repository without a root record", async () => {
    const root = await fixture({ "src/.contextrie": "purpose: Source.\nentries: []\n", "src/a.ts": "" });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect([...result.records.keys()]).toEqual(["/src/"]);
    expect(result.settings).toEqual({ mirror: [], ignore: [] });
    expect(result.files).toEqual(["/src/a.ts"]);
  });

  test("skips ignored paths and .git while crawling", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries: []",
        "ignore:",
        '  - "**/generated/**"',
        '  - "/dist"',
        '  - "*.log"',
        '  - "*/**/*.mjs"',
      ].join("\n"),
      ".git/.contextrie": "purpose: Not a record.\nentries: []\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      "nested/.git": "gitdir: elsewhere\n",
      "generated/.contextrie": "purpose: Ignored.\nentries: []\n",
      "src/generated/.contextrie": "purpose: Ignored.\nentries: []\n",
      "src/generated/out.ts": "",
      "src/dist/kept.ts": "",
      "dist/.contextrie": "purpose: Ignored.\nentries: []\n",
      "dist/bundle.js": "",
      "top.log": "",
      "src/deep.log": "",
      "top.mjs": "",
      "src/deep.mjs": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect([...result.records.keys()]).toEqual(["/"]);
    expect(result.directories).toEqual(["/", "/nested/", "/src/", "/src/dist/"]);
    expect(result.files).toEqual(["/src/deep.log", "/src/dist/kept.ts", "/top.mjs"]);
  });

  test("applies mirror and ignore only from the root record", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\n",
      "src/.contextrie": 'purpose: Source.\nentries: []\nignore: ["**"]\nmirror:\n  - AGENTS.md: true\n',
      "src/a.ts": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect(result.settings).toEqual({ mirror: [], ignore: [] });
    expect(result.files).toEqual(["/src/a.ts"]);
  });

  test("reports unusable root settings and keeps the usable values", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries: []",
        "mirror:",
        "  - AGENTS.md: true",
        "  - README.md",
        "  - CLAUDE.md: yes please",
        "ignore:",
        "  - 3",
        "  - dist",
      ].join("\n"),
      "dist/a.js": "",
    });

    const result = await new Loader(root).load();

    expect(result.settings).toEqual({ mirror: [{ "AGENTS.md": true }], ignore: ["dist"] });
    expect(result.files).toEqual([]);
    expect(result.diagnostics).toEqual([
      {
        kind: "invalid-setting",
        record: "/",
        path: "/.contextrie",
        message: 'mirror[1] must be a filename-to-boolean mapping, found "README.md"; ignoring it',
      },
      {
        kind: "invalid-setting",
        record: "/",
        path: "/.contextrie",
        message: "mirror[2] must be a filename-to-boolean mapping, found object; ignoring it",
      },
      {
        kind: "invalid-setting",
        record: "/",
        path: "/.contextrie",
        message: 'ignore[0] must be a glob string; "!" negation is unsupported, found number; ignoring it',
      },
    ]);
  });

  test("reports negated ignore patterns instead of applying them, even behind leading slashes", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries: []",
        "ignore:",
        '  - "docs/**"',
        '  - "!docs/keep/**"',
        '  - "!keep"',
        '  - "/!keep"',
        '  - "//!keep"',
      ].join("\n"),
      "docs/keep/a.md": "",
      "keep/b.md": "",
    });

    const result = await new Loader(root).load();

    expect(result.settings.ignore).toEqual(["docs/**"]);
    expect(result.directories).toEqual(["/", "/keep/"]);
    expect(result.files).toEqual(["/keep/b.md"]);
    expect(result.diagnostics.map(({ kind, message }) => ({ kind, message }))).toEqual(
      ["!docs/keep/**", "!keep", "/!keep", "//!keep"].map((pattern, index) => ({
        kind: "invalid-setting",
        message: `ignore[${index + 1}] must be a glob string; "!" negation is unsupported, found "${pattern}"; ignoring it`,
      })),
    );
  });

  test("ignores a literal leading ! when it is escaped", async () => {
    const root = await fixture({
      ".contextrie": 'purpose: Root.\nentries: []\nignore:\n  - "\\\\!draft.md"\n',
      "!draft.md": "",
      "final.md": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect(result.settings.ignore).toEqual(["\\!draft.md"]);
    expect(result.files).toEqual(["/final.md"]);
  });

  test("does not read nested records that match ignore and still lists their directories", async () => {
    const root = await fixture({
      ".contextrie": 'purpose: Root.\nentries: []\nignore:\n  - "vendor/**/*"\n  - "**/.contextrie"\n',
      "vendor/.contextrie": "purpose: [broken\n",
      "vendor/lib.js": "",
      "src/.contextrie": "purpose: Source.\nentries: []\n",
      "src/a.ts": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect([...result.records.keys()]).toEqual(["/"]);
    expect(result.directories).toEqual(["/", "/src/", "/vendor/"]);
    expect(result.files).toEqual(["/src/a.ts"]);
  });

  test("reads a record that starts with a byte order mark", async () => {
    const root = await fixture({
      ".contextrie": "\uFEFFignore:\n  - dist\nmirror:\n  - AGENTS.md: true\npurpose: Root.\nentries: []\n",
      "dist/a.js": "",
      "src/.contextrie": "\uFEFFpurpose: Source.\nentries: []\n",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect(result.settings).toEqual({ mirror: [{ "AGENTS.md": true }], ignore: ["dist"] });
    expect(result.files).toEqual([]);
    expect(Object.keys(result.records.get("/") ?? {})).toEqual(["ignore", "mirror", "purpose", "entries"]);
    expect(result.records.get("/src/")).toEqual({ purpose: "Source.", entries: [] });
  });

  test("keeps the last value of a duplicated key without a diagnostic, as Bun's parser does", async () => {
    const root = await fixture({
      ".contextrie": "purpose: First.\nentries: []\nignore:\n  - dist\nignore:\n  - build\npurpose: Second.\n",
      "build/a.js": "",
      "dist/b.js": "",
    });

    const result = await new Loader(root).load();

    expect(result.diagnostics).toEqual([]);
    expect(result.records.get("/")?.purpose).toBe("Second.");
    expect(result.settings.ignore).toEqual(["build"]);
    expect(result.files).toEqual(["/dist/b.js"]);
  });

  test("reports root settings that are not sequences", async () => {
    const root = await fixture({
      ".contextrie": 'purpose: Root.\nentries: []\nmirror:\nignore: "dist"\n',
      "dist/a.js": "",
    });

    const result = await new Loader(root).load();

    expect(result.settings).toEqual({ mirror: [], ignore: [] });
    expect(result.files).toEqual(["/dist/a.js"]);
    expect(result.diagnostics.map(({ kind, path, message }) => ({ kind, path, message }))).toEqual([
      { kind: "invalid-setting", path: "/.contextrie", message: "mirror must be a sequence, found null; ignoring it" },
      { kind: "invalid-setting", path: "/.contextrie", message: 'ignore must be a sequence, found "dist"; ignoring it' },
    ]);
  });

  test("reports a YAML syntax error with the record path and loads the other records", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\n",
      "bad/.contextrie": "purpose: [unclosed\nentries: :\n",
      "good/.contextrie": "purpose: Good.\nentries: []\n",
    });

    const result = await new Loader(root).load();

    expect([...result.records.keys()]).toEqual(["/", "/good/"]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ kind: "syntax", record: "/bad/", path: "/bad/.contextrie" });
    expect(result.diagnostics[0]?.message).toContain("YAML Parse error");
  });

  test("rejects records whose top level is not a mapping", async () => {
    const root = await fixture({
      "empty/.contextrie": "",
      "multi/.contextrie": "purpose: First.\nentries: []\n---\npurpose: Second.\nentries: []\n",
      "scalar/.contextrie": "just a sentence\n",
      "sequence/.contextrie": "- purpose: Wrong shape.\n",
    });

    const result = await new Loader(root).load();

    expect(result.records.size).toBe(0);
    expect(result.diagnostics).toEqual([
      {
        kind: "not-mapping",
        record: "/empty/",
        path: "/empty/.contextrie",
        message: "expected a mapping at the top level, found null",
      },
      {
        kind: "not-mapping",
        record: "/multi/",
        path: "/multi/.contextrie",
        message: "expected a mapping at the top level, found a sequence or several YAML documents",
      },
      {
        kind: "not-mapping",
        record: "/scalar/",
        path: "/scalar/.contextrie",
        message: "expected a mapping at the top level, found string",
      },
      {
        kind: "not-mapping",
        record: "/sequence/",
        path: "/sequence/.contextrie",
        message: "expected a mapping at the top level, found a sequence or several YAML documents",
      },
    ]);
  });

  test("reports an unreadable record without descending into it", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\n",
      "odd/.contextrie/inner.txt": "",
    });

    const result = await new Loader(root).load();

    expect([...result.records.keys()]).toEqual(["/"]);
    expect(result.directories).toEqual(["/", "/odd/"]);
    expect(result.files).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ kind: "unreadable", record: "/odd/", path: "/odd/.contextrie" });
  });

  test("reports a root directory that cannot be listed", async () => {
    const root = join(await fixture({}), "missing");

    const result = await new Loader(root).load();

    expect(result.directories).toEqual([]);
    expect(result.records.size).toBe(0);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ kind: "unreadable", record: "/", path: "/" });
    expect(result.diagnostics[0]?.message).toContain("ENOENT");
  });
});

describe("entryItems", () => {
  test("normalizes directory pointers and file entries", () => {
    const record: DirectoryRecord = {
      purpose: "Support docs.",
      entries: [
        "templates/",
        { "faq.md": "Common questions." },
        {
          "refunds.md": {
            description: "When a refund applies.",
            terms: ["reimbursement", "money back"],
            references: [{ path: "/policies/refunds.md", why: "Source of the deadline." }, { path: "/policies/" }],
          },
        },
      ],
    };

    expect(entryItems("/docs/support/", record)).toEqual([
      { name: "templates", kind: "directory", path: "/docs/support/templates/", terms: [], references: [] },
      {
        name: "faq.md",
        kind: "file",
        path: "/docs/support/faq.md",
        description: "Common questions.",
        terms: [],
        references: [],
      },
      {
        name: "refunds.md",
        kind: "file",
        path: "/docs/support/refunds.md",
        description: "When a refund applies.",
        terms: ["reimbursement", "money back"],
        references: [{ path: "/policies/refunds.md", why: "Source of the deadline." }, { path: "/policies/" }],
      },
    ]);
  });

  test("keeps what fits the format from malformed entries", () => {
    const record = {
      purpose: "Root.",
      entries: [
        "notes.txt",
        42,
        null,
        { "a.md": "A.", "b.md": "B." },
        { "tools/": "A directory described in its parent." },
        { "d.md": null },
        {
          "c.md": {
            description: 7,
            terms: ["kept", 3],
            references: [{ path: "/ok.md", why: 1 }, { path: "relative.md" }, "bare", { why: "No path." }],
          },
        },
      ],
    } as unknown as DirectoryRecord;

    expect(entryItems("/", record)).toEqual([
      { name: "notes.txt", kind: "file", path: "/notes.txt", terms: [], references: [] },
      { name: "a.md", kind: "file", path: "/a.md", description: "A.", terms: [], references: [] },
      { name: "b.md", kind: "file", path: "/b.md", description: "B.", terms: [], references: [] },
      {
        name: "tools",
        kind: "directory",
        path: "/tools/",
        description: "A directory described in its parent.",
        terms: [],
        references: [],
      },
      { name: "d.md", kind: "file", path: "/d.md", terms: [], references: [] },
      { name: "c.md", kind: "file", path: "/c.md", terms: ["kept"], references: [{ path: "/ok.md" }] },
    ]);
  });

  test("returns no items when entries is missing or not a sequence", () => {
    expect(entryItems("/", { purpose: "No entries." } as DirectoryRecord)).toEqual([]);
    expect(entryItems("/", { purpose: "Wrong.", entries: "a.md" } as unknown as DirectoryRecord)).toEqual([]);
  });

  test("a directory item's path is the key of its own record", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries:\n  - README.md: Overview.\n  - src/\n",
      "README.md": "",
      "src/.contextrie": "purpose: Source.\nentries: []\n",
    });
    const { records } = await new Loader(root).load();
    const rootRecord = records.get("/");
    if (!rootRecord) throw new Error("the root record did not load");

    // Narrowing on kind makes item.path a DirectoryPath, so tsc accepts it as a records key.
    const childPurposes = entryItems("/", rootRecord).flatMap((item) =>
      item.kind === "directory" ? [records.get(item.path)?.purpose] : [],
    );

    expect(childPurposes).toEqual(["Source."]);
  });
});

describe("ignoreMatcher", () => {
  test("matches repository-rooted paths without their leading slash", () => {
    const ignored = ignoreMatcher(["/dist", "*.log", "**/generated/**", "vendor/**/*"]);

    expect(ignored("/dist/")).toBe(true);
    expect(ignored("/dist")).toBe(true);
    expect(ignored("/src/dist/")).toBe(false);
    expect(ignored("/top.log")).toBe(true);
    expect(ignored("/src/deep.log")).toBe(false);
    expect(ignored("/src/generated/")).toBe(true);
    expect(ignored("/vendor/")).toBe(false);
    expect(ignored("/vendor/.contextrie")).toBe(true);
    expect(ignoreMatcher([])("/anything")).toBe(false);
  });

  test("rejects negated patterns, including behind leading slashes", () => {
    for (const pattern of ["!keep", "/!keep", "//!keep"]) {
      expect(() => ignoreMatcher([pattern])).toThrow(`Negated ignore patterns are unsupported: ${pattern}`);
    }
  });
});

describe("resolveRepoPath", () => {
  test("resolves repository-rooted paths against the root", () => {
    expect(resolveRepoPath("/repo", "/")).toBe("/repo");
    expect(resolveRepoPath("/repo", "/src/")).toBe("/repo/src");
    expect(resolveRepoPath("/repo/", "/src/index.ts")).toBe("/repo/src/index.ts");
    expect(resolveRepoPath("/repo", "/src/../README.md")).toBe("/repo/README.md");
  });

  test("rejects paths that are not rooted or escape the root", () => {
    expect(() => resolveRepoPath("/repo", "src/index.ts")).toThrow("Not a repository-rooted path: src/index.ts");
    expect(() => resolveRepoPath("/repo", "/../etc/passwd")).toThrow("Path escapes the repository root: /../etc/passwd");
    expect(() => resolveRepoPath("/repo", "/..")).toThrow(RangeError);
  });
});
