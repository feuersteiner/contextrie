import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Loader } from "../loader/index.ts";
import type { DirectoryPath } from "../loader/types.ts";
import type { ReferencePath } from "../types.ts";
import { Validate } from "./index.ts";
import type { ValidationFinding, ValidationFindingKind } from "./types.ts";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents; a path ending in `/` is an empty directory. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-validate-"));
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

const validate = async (files: Record<string, string>) => new Validate(new Loader(await fixture(files))).validate();

const lines = (...text: string[]) => text.join("\n");

const finding = (kind: ValidationFindingKind, record: DirectoryPath, path: ReferencePath, message: string) => ({
  kind,
  record,
  path,
  message,
});

const cycle = (record: DirectoryPath, start: ReferencePath, ...rest: ReferencePath[]): ValidationFinding => ({
  kind: "cycle",
  record,
  path: start,
  message: `circular reference: ${[start, ...rest].join(" → ")}`,
  cycle: [start, ...rest],
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Validate.validate", () => {
  test("passes a well-formed repository", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Repository root.",
        "terms: [librarian]",
        "references:",
        "  - path: /docs/",
        "    why: The documentation lives here.",
        "entries:",
        "  - README.md: Project overview.",
        "  - docs/",
        "  - dist/",
        "mirror:",
        "  - AGENTS.md: true",
        "  - README.md: false",
        "ignore:",
        "  - dist",
      ),
      "README.md": "# demo\n",
      "dist/bundle.js": "",
      "docs/.contextrie": lines(
        "purpose: Documentation.",
        "entries:",
        "  - guide.md:",
        "      description: How to use the tool.",
        "      terms: [usage, how-to]",
        "      references:",
        "        - path: /README.md",
        "          why: The guide repeats the overview.",
        "        - path: /dist/bundle.js",
        "        - path: /",
        "  - api/",
      ),
      "docs/guide.md": "",
      "docs/api/": "",
    });

    expect(result).toEqual({ records: ["/", "/docs/"], findings: [] });
  });

  test("includes the loader's diagnostics before the record findings", async () => {
    const result = await validate({
      ".contextrie": "purpose: Root.\nentries: []\nignore: dist\n",
      "bad/.contextrie": "purpose: [unclosed\n",
      "list/.contextrie": "- purpose: Wrong shape.\n",
      "z/.contextrie": "purpose: 3\nentries: []\n",
    });

    expect(result.records).toEqual(["/", "/z/"]);
    expect(result.findings.map(({ kind, record, path }) => ({ kind, record, path }))).toEqual([
      { kind: "invalid-setting", record: "/", path: "/.contextrie" },
      { kind: "syntax", record: "/bad/", path: "/bad/.contextrie" },
      { kind: "not-mapping", record: "/list/", path: "/list/.contextrie" },
      { kind: "schema", record: "/z/", path: "/z/" },
    ]);
  });

  test("reports record-level schema problems, unknown keys and root-only settings elsewhere", async () => {
    const result = await validate({
      ".contextrie": "purpose: Root.\nentries: []\n",
      "a/.contextrie": "terms: tags\nsummary: Old field.\n",
      "b/.contextrie": lines(
        "purpose: 3",
        "terms: [ok, 4]",
        "entries: {x: y}",
        "mirror:",
        "  - AGENTS.md: true",
        "ignore: [dist]",
      ),
    });

    expect(result.findings).toEqual([
      finding("schema", "/a/", "/a/", 'record has unknown key "summary"'),
      finding("schema", "/a/", "/a/", "purpose is required"),
      finding("schema", "/a/", "/a/", "terms must be a sequence, found string"),
      finding("schema", "/a/", "/a/", "entries is required"),
      finding("schema", "/b/", "/b/", "mirror is allowed only in the root record"),
      finding("schema", "/b/", "/b/", "ignore is allowed only in the root record"),
      finding("schema", "/b/", "/b/", "purpose must be a string, found number"),
      finding("schema", "/b/", "/b/", "terms[1] must be a string, found number"),
      finding("schema", "/b/", "/b/", "entries must be a sequence, found object"),
    ]);
  });

  test("reports entries that are not a directory pointer or a single-key mapping with a valid child name", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - notes.txt",
        "  - 42",
        "  - ~",
        "  - [a, b]",
        "  - {}",
        "  - a.md: A.",
        "    b.md: B.",
        "  - sub/dir.md: Nested.",
        "  - '..': Parent.",
        "  - /",
        "  - tools/: Described in the parent.",
        "  - ok.md: Fine.",
      ),
      "notes.txt": "",
      "tools/": "",
      "ok.md": "",
    });

    expect(result.findings).toEqual([
      finding(
        "schema",
        "/",
        "/notes.txt",
        'entries[0] "notes.txt" is a bare file name: map it to a description, or end a directory pointer with "/"',
      ),
      finding("schema", "/", "/", "entries[1] must be a directory pointer or a single-key mapping, found number"),
      finding("schema", "/", "/", "entries[2] must be a directory pointer or a single-key mapping, found null"),
      finding("schema", "/", "/", "entries[3] must be a directory pointer or a single-key mapping, found a sequence"),
      finding("schema", "/", "/", "entries[4] must map exactly one child name, found 0"),
      finding("schema", "/", "/", "entries[5] must map exactly one child name, found 2"),
      finding("schema", "/", "/", 'entries[6] name "sub/dir.md" contains "/"'),
      finding("schema", "/", "/", 'entries[7] name ".." is not a child name'),
      finding("schema", "/", "/", 'entries[8] name "" is empty'),
      finding(
        "schema",
        "/",
        "/tools/",
        'entries[9] "tools/" carries metadata: a directory entry is a bare pointer, and the directory\'s own record describes it',
      ),
    ]);
  });

  test("reports file entry values that do not fit the metadata format", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - a.md:",
        "  - b.md: 7",
        "  - c.md:",
        "      terms: [x]",
        "  - d.md:",
        "      description: 7",
        "      summary: Old field.",
        "      terms: x",
      ),
      "a.md": "",
      "b.md": "",
      "c.md": "",
      "d.md": "",
    });

    expect(result.findings).toEqual([
      finding("schema", "/", "/a.md", "entry must be a description string or a mapping, found null"),
      finding("schema", "/", "/b.md", "entry must be a description string or a mapping, found number"),
      finding("schema", "/", "/c.md", "description is required"),
      finding("schema", "/", "/d.md", 'entry has unknown key "summary"'),
      finding("schema", "/", "/d.md", "description must be a string, found number"),
      finding("schema", "/", "/d.md", "terms must be a sequence, found string"),
    ]);
  });

  test("reports malformed references on entries and at a record's top level", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "references: /README.md",
        "entries:",
        "  - README.md:",
        "      description: Overview.",
        "      references:",
        "        - /docs/",
        "        - why: No path.",
        "        - path: 5",
        "        - path: docs/guide.md",
        "        - path: /docs/../README.md",
        "        - path: /docs//guide.md",
        "        - path: /./README.md",
        "        - path: /docs/",
        "          why: 3",
        "          reason: Typo.",
        "  - docs/",
      ),
      "README.md": "",
      "docs/.contextrie": lines("purpose: Docs.", "references:", "  - path: guide.md", "entries: []"),
    });

    expect(result.findings).toEqual([
      finding("schema", "/", "/", "references must be a sequence, found string"),
      finding("schema", "/", "/README.md", "references[0] must be a mapping, found string"),
      finding("schema", "/", "/README.md", "references[1].path is required"),
      finding("schema", "/", "/README.md", "references[2].path must be a string, found number"),
      finding(
        "schema",
        "/",
        "/README.md",
        'references[3].path must be repository-rooted, starting with "/", found "docs/guide.md"',
      ),
      finding(
        "schema",
        "/",
        "/README.md",
        'references[4].path must not contain empty, "." or ".." segments, found "/docs/../README.md"',
      ),
      finding(
        "schema",
        "/",
        "/README.md",
        'references[5].path must not contain empty, "." or ".." segments, found "/docs//guide.md"',
      ),
      finding(
        "schema",
        "/",
        "/README.md",
        'references[6].path must not contain empty, "." or ".." segments, found "/./README.md"',
      ),
      finding("schema", "/", "/README.md", 'references[7] has unknown key "reason"'),
      finding("schema", "/", "/README.md", "references[7].why must be a string, found number"),
      finding(
        "schema",
        "/docs/",
        "/docs/",
        'references[0].path must be repository-rooted, starting with "/", found "guide.md"',
      ),
    ]);
  });

  test("reports root mirror items that do not map exactly one filename, next to the loader's diagnostics", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries: []",
        "mirror:",
        "  - AGENTS.md: true",
        "    README.md: true",
        "  - {}",
        "  - docs/AGENTS.md: true",
        "  - README.md",
        "  - CLAUDE.md: true",
      ),
    });

    expect(result.findings).toEqual([
      finding(
        "invalid-setting",
        "/",
        "/.contextrie",
        'mirror[3] must be a filename-to-boolean mapping, found "README.md"; ignoring it',
      ),
      finding("schema", "/", "/", "mirror[0] must map exactly one filename, found 2"),
      finding("schema", "/", "/", "mirror[1] must map exactly one filename, found 0"),
      finding("schema", "/", "/", 'mirror[2] filename "docs/AGENTS.md" contains "/"'),
    ]);
  });

  test("reports duplicate entries, counting name and name/ as the same child", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - guide.md: First.",
        "  - guide.md: Second.",
        "  - docs/",
        "  - docs: The same child as a file.",
        "  - gone.md: Missing.",
        "  - gone.md: Missing again.",
      ),
      "guide.md": "",
      "docs/": "",
    });

    expect(result.findings).toEqual([
      finding("duplicate-entry", "/", "/guide.md", 'entries[1] repeats "guide.md" from entries[0]'),
      finding("duplicate-entry", "/", "/docs", 'entries[3] repeats "docs" from entries[2]'),
      finding("duplicate-entry", "/", "/gone.md", 'entries[5] repeats "gone.md" from entries[4]'),
      finding("missing-target", "/", "/gone.md", "entry /gone.md does not exist"),
    ]);
  });

  test("reports duplicate references on one entry and on one record's top level", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "references:",
        "  - path: /guide.md",
        "  - path: /guide.md",
        "    why: Again.",
        "entries:",
        "  - guide.md:",
        "      description: Guide.",
        "      references:",
        "        - path: /docs/",
        "        - path: /notes.md",
        "        - path: /docs/",
        "        - path: /docs/",
        "  - notes.md:",
        "      description: Notes.",
        "      references:",
        "        - path: /docs/",
      ),
      "guide.md": "",
      "notes.md": "",
      "docs/": "",
    });

    expect(result.findings).toEqual([
      finding("duplicate-reference", "/", "/", "references[1] repeats /guide.md from references[0]"),
      finding("duplicate-reference", "/", "/guide.md", "references[2] repeats /docs/ from references[0]"),
      finding("duplicate-reference", "/", "/guide.md", "references[3] repeats /docs/ from references[0]"),
    ]);
  });

  test("reports entries and references whose target is missing or of the other kind", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "references:",
        "  - path: /nowhere/",
        "entries:",
        "  - gone.md: Missing file.",
        "  - lost/",
        "  - docs: A directory described as a file.",
        "  - README.md/",
        "  - guide.md:",
        "      description: Guide.",
        "      references:",
        "        - path: /policies/refunds.md",
        "        - path: /README.md/",
        "        - path: /docs",
        "        - path: /README.md/inner.md",
        "        - path: /dist/bundle.js",
        "        - path: /docs/",
        "        - path: /",
        "ignore: [dist]",
      ),
      "README.md": "",
      "guide.md": "",
      "docs/": "",
      "dist/bundle.js": "",
    });

    expect(result.findings).toEqual([
      finding("missing-target", "/", "/", "reference /nowhere/ does not exist"),
      finding("missing-target", "/", "/gone.md", "entry /gone.md does not exist"),
      finding("missing-target", "/", "/lost/", "entry /lost/ does not exist"),
      finding("missing-target", "/", "/docs", 'entry /docs is a directory; add a trailing "/"'),
      finding("missing-target", "/", "/README.md/", 'entry /README.md/ is a file, not a directory; remove the trailing "/"'),
      finding("missing-target", "/", "/guide.md", "reference /policies/refunds.md does not exist"),
      finding(
        "missing-target",
        "/",
        "/guide.md",
        'reference /README.md/ is a file, not a directory; remove the trailing "/"',
      ),
      finding("missing-target", "/", "/guide.md", 'reference /docs is a directory; add a trailing "/"'),
      finding("missing-target", "/", "/guide.md", "reference /README.md/inner.md does not exist"),
    ]);
  });

  test("matches target names case-exactly, even on case-insensitive filesystems", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - readme.md: Wrong case.",
        "  - docs/",
        "  - guide.md:",
        "      description: Guide.",
        "      references:",
        "        - path: /Readme.md",
        "        - path: /DOCS/intro.md",
      ),
      "README.md": "",
      "guide.md": "",
      "docs/intro.md": "",
    });

    expect(result.findings).toEqual([
      finding("missing-target", "/", "/readme.md", "entry /readme.md does not exist"),
      finding("missing-target", "/", "/guide.md", "reference /Readme.md does not exist"),
      finding("missing-target", "/", "/guide.md", "reference /DOCS/intro.md does not exist"),
    ]);
  });

  test("skips ignored records but still finds ignored targets that exist", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - dist/",
        "  - generated/",
        "  - main.md:",
        "      description: Main.",
        "      references: [{path: /dist/bundle.js}, {path: /generated/.contextrie}]",
        "ignore:",
        "  - dist",
        "  - generated/.contextrie",
        '  - "!keep.md"',
      ),
      "dist/.contextrie": "purpose: 1\n",
      "dist/bundle.js": "",
      "generated/.contextrie": "purpose: 2\n",
      "main.md": "",
    });

    expect(result).toEqual({
      records: ["/"],
      findings: [
        finding(
          "invalid-setting",
          "/",
          "/.contextrie",
          'ignore[2] must be a glob string; "!" negation is unsupported, found "!keep.md"; ignoring it',
        ),
      ],
    });
  });

  test.skipIf(process.getuid?.() === 0)("reports a target whose directory cannot be listed as unreadable", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - locked/",
        "  - a.md:",
        "      description: A.",
        "      references:",
        "        - path: /locked/secret.md",
      ),
      "a.md": "",
      "locked/secret.md": "",
    });
    await chmod(join(root, "locked"), 0o000);
    try {
      const result = await new Validate(new Loader(root)).validate();

      expect(result.findings.map(({ kind, record, path }) => ({ kind, record, path }))).toEqual([
        { kind: "unreadable", record: "/locked/", path: "/locked/" },
        { kind: "unreadable", record: "/", path: "/a.md" },
      ]);
      expect(result.findings[1]?.message).toStartWith("could not check reference /locked/secret.md: ");
      expect(result.findings[1]?.message).toContain("EACCES");
    } finally {
      await chmod(join(root, "locked"), 0o755);
    }
  });

  describe("cycles", () => {
    test("reports a file that references itself", async () => {
      const result = await validate({
        ".contextrie": lines(
          "purpose: Root.",
          "entries:",
          "  - a.md:",
          "      description: A.",
          "      references:",
          "        - path: /a.md",
          "          why: Itself.",
        ),
        "a.md": "",
      });

      expect(result.findings).toEqual([cycle("/", "/a.md", "/a.md")]);
    });

    test("reports a directory whose record references the directory itself", async () => {
      const result = await validate({
        ".contextrie": "purpose: Root.\nentries:\n  - docs/\n",
        "docs/.contextrie": "purpose: Docs.\nreferences:\n  - path: /docs/\nentries: []\n",
      });

      expect(result.findings).toEqual([cycle("/docs/", "/docs/", "/docs/")]);
    });

    test("reports the full cycle between two records", async () => {
      const result = await validate({
        "docs/support/.contextrie": lines(
          "purpose: Explains company policies to customers.",
          "entries:",
          "  - refunds.md:",
          "      description: Explains when a customer can request a refund.",
          "      references:",
          "        - path: /policies/refunds.md",
          "          why: The refund deadline quoted here comes from this policy.",
        ),
        "docs/support/refunds.md": "",
        "policies/.contextrie": lines(
          "purpose: Company policies.",
          "entries:",
          "  - refunds.md:",
          "      description: The refund policy.",
          "      references:",
          "        - path: /docs/support/refunds.md",
        ),
        "policies/refunds.md": "",
      });

      expect(result.findings).toEqual([
        cycle("/docs/support/", "/docs/support/refunds.md", "/policies/refunds.md", "/docs/support/refunds.md"),
      ]);
    });

    test("follows a directory through its record's top-level references", async () => {
      const result = await validate({
        ".contextrie": lines(
          "purpose: Root.",
          "entries:",
          "  - a.md:",
          "      description: A.",
          "      references:",
          "        - path: /docs/",
          "  - docs/",
        ),
        "a.md": "",
        "docs/.contextrie": lines(
          "purpose: Docs.",
          "references:",
          "  - path: /docs/b.md",
          "entries:",
          "  - b.md:",
          "      description: B.",
          "      references:",
          "        - path: /a.md",
        ),
        "docs/b.md": "",
      });

      expect(result.findings).toEqual([cycle("/", "/a.md", "/docs/", "/docs/b.md", "/a.md")]);
    });

    test("reports one shortest cycle per strongly connected component, in a repeatable order", async () => {
      const files = {
        ".contextrie": lines(
          "purpose: Root.",
          "entries:",
          "  - e.md:",
          "      description: E.",
          "      references: [{path: /d.md}]",
          "  - c.md:",
          "      description: C.",
          "      references: [{path: /a.md}]",
          "  - a.md:",
          "      description: A.",
          "      references: [{path: /c.md}, {path: /b.md}]",
          "  - b.md:",
          "      description: B.",
          "      references: [{path: /c.md}]",
          "  - d.md:",
          "      description: D.",
          "      references: [{path: /e.md}]",
        ),
        "a.md": "",
        "b.md": "",
        "c.md": "",
        "d.md": "",
        "e.md": "",
      };

      const first = await validate(files);
      const second = await validate(files);

      // a, b and c form one component, whose shortest cycle through a skips b; d and e form a second one.
      expect(first.findings).toEqual([cycle("/", "/a.md", "/c.md", "/a.md"), cycle("/", "/d.md", "/e.md", "/d.md")]);
      expect(second).toEqual(first);
    });

    test("reports every self-reference, including those inside a larger component", async () => {
      const result = await validate({
        ".contextrie": lines(
          "purpose: Root.",
          "entries:",
          "  - a.md:",
          "      description: A.",
          "      references: [{path: /a.md}, {path: /b.md}]",
          "  - b.md:",
          "      description: B.",
          "      references: [{path: /a.md}, {path: /b.md}]",
          "  - c.md:",
          "      description: C.",
          "      references: [{path: /c.md}]",
        ),
        "a.md": "",
        "b.md": "",
        "c.md": "",
      });

      expect(result.findings).toEqual([
        cycle("/", "/a.md", "/a.md"),
        cycle("/", "/a.md", "/b.md", "/a.md"),
        cycle("/", "/b.md", "/b.md"),
        cycle("/", "/c.md", "/c.md"),
      ]);
    });

    test("reports a single cycle for files that all cite each other", async () => {
      const names = Array.from({ length: 30 }, (_, index) => `f${String(index).padStart(2, "0")}.md`);
      const files: Record<string, string> = {
        ".contextrie": lines(
          "purpose: Root.",
          "entries:",
          ...names.flatMap((name) => [
            `  - ${name}:`,
            "      description: Cites every other file.",
            `      references: [${names
              .filter((other) => other !== name)
              .map((other) => `{path: /${other}}`)
              .join(", ")}]`,
          ]),
        ),
      };
      for (const name of names) files[name] = "";

      const result = await validate(files);

      expect(result.findings).toEqual([cycle("/", "/f00.md", "/f01.md", "/f00.md")]);
    });

    test("reports the full cycle of a 2000-file reference chain closed by one back-reference", async () => {
      const paths = Array.from({ length: 2000 }, (_, index): ReferencePath => `/n${String(index).padStart(4, "0")}.md`);
      const files: Record<string, string> = {
        ".contextrie": lines(
          "purpose: Root.",
          "entries:",
          ...paths.flatMap((path, index) => [
            `  - ${path.slice(1)}:`,
            "      description: Cites the next file.",
            `      references: [{path: ${paths[(index + 1) % paths.length]}}]`,
          ]),
        ),
      };
      for (const path of paths) files[path.slice(1)] = "";

      const result = await validate(files);

      expect(result.findings).toEqual([cycle("/", "/n0000.md", ...paths.slice(1), "/n0000.md")]);
    });

    test("reports nothing for references that converge without a cycle", async () => {
      const result = await validate({
        ".contextrie": lines(
          "purpose: Root.",
          "references: [{path: /a.md}]",
          "entries:",
          "  - a.md:",
          "      description: A.",
          "      references: [{path: /b.md}, {path: /c.md}]",
          "  - b.md:",
          "      description: B.",
          "      references: [{path: /d.md}]",
          "  - c.md:",
          "      description: C.",
          "      references: [{path: /d.md}]",
          "  - d.md: D.",
        ),
        "a.md": "",
        "b.md": "",
        "c.md": "",
        "d.md": "",
      });

      expect(result.findings).toEqual([]);
    });
  });

  test("orders findings: loader diagnostics, then each record by kind, then cycles", async () => {
    const result = await validate({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - a.md:",
        "      description: A.",
        "      references: [{path: /b/b.md}]",
        "  - gone.md: Missing.",
        "  - gone.md: Again.",
        "  - b/",
        "ignore: [3]",
      ),
      "a.md": "",
      "b/.contextrie": lines(
        "purpose: 4",
        "entries:",
        "  - b.md:",
        "      description: B.",
        "      references: [{path: /a.md}, {path: /a.md}]",
      ),
      "b/b.md": "",
    });

    expect(result.findings).toEqual([
      finding(
        "invalid-setting",
        "/",
        "/.contextrie",
        'ignore[0] must be a glob string; "!" negation is unsupported, found number; ignoring it',
      ),
      finding("duplicate-entry", "/", "/gone.md", 'entries[2] repeats "gone.md" from entries[1]'),
      finding("missing-target", "/", "/gone.md", "entry /gone.md does not exist"),
      finding("schema", "/b/", "/b/", "purpose must be a string, found number"),
      finding("duplicate-reference", "/b/", "/b/b.md", "references[1] repeats /a.md from references[0]"),
      cycle("/", "/a.md", "/b/b.md", "/a.md"),
    ]);
  });
});
