import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Loader } from "../loader/index.ts";
import { Search } from "../search/index.ts";
import type { RootRecord } from "../types.ts";
import { Placement } from "./index.ts";
import type { Suggestion } from "./types.ts";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents; a path ending in `/` is an empty directory. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-place-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    if (path.endsWith("/")) {
      await mkdir(absolute, { recursive: true });
      continue;
    }
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const lines = (...text: string[]) => `${text.join("\n")}\n`;

const ROOT = lines("purpose: Demo repository.", "entries:", "  - docs/", "  - policies/");

/** The issue's support-docs example, a file without an entry, and an ignorable build directory. */
const supportRepo = (root = ROOT) =>
  fixture({
    ".contextrie": root,
    "docs/support/.contextrie": lines(
      "purpose: Explains company policies to customers.",
      "terms: [helpdesk]",
      "entries:",
      "  - refunds.md:",
      "      description: Explains when a customer can request a refund.",
      "      terms: [reimbursement, money back]",
      "      references:",
      "        - path: /policies/refunds.md",
      "          why: The refund deadline quoted here comes from this policy.",
      "  - faq.md: Common questions.",
    ),
    "docs/support/refunds.md": lines("# Refunds"),
    "docs/support/faq.md": lines("# FAQ"),
    "docs/support/read me.md": lines("Start here."),
    "policies/.contextrie": lines("purpose: Company rules.", "entries:", "  - refunds.md: Policy text."),
    "policies/refunds.md": lines("# Policy"),
    "notes.txt": lines("refund deadline"),
    "build/out.txt": lines("refund"),
  });

const refundsEntry: Suggestion = {
  directory: "/docs/support/",
  file: "/docs/support/refunds.md",
  remembered: false,
  score: 2,
  reasons: [{ source: "description", words: ["customer", "refund"], text: "Explains when a customer can request a refund." }],
};

const supportPurpose: Suggestion = {
  directory: "/docs/support/",
  remembered: false,
  score: 1,
  reasons: [{ source: "purpose", words: ["customer"], text: "Explains company policies to customers." }],
};

const rootText = async (root: string) => readFile(join(root, ".contextrie"), "utf8");

describe("Placement.suggest", () => {
  test("ranks directories and files by the words their purposes, descriptions and terms mention", async () => {
    const root = await supportRepo();
    const text = "A customer asked for a refund (reimbursement) by e-mail.";

    const result = await new Placement(root).suggest(text);

    expect(result).toEqual({
      words: ["customer", "asked", "refund", "reimbursement", "mail"],
      suggestions: [
        {
          directory: "/docs/support/",
          file: "/docs/support/refunds.md",
          remembered: false,
          score: 3,
          reasons: [
            { source: "description", words: ["customer", "refund"], text: "Explains when a customer can request a refund." },
            { source: "term", words: ["reimbursement"], text: "reimbursement" },
          ],
        },
        supportPurpose,
      ],
      total: 2,
      problems: [],
      errors: [],
      diagnostics: [],
    });
    expect(await new Placement(root).suggest(text)).toEqual(result);
    // Find also returns a reference target and content matches, which do not place text.
    const found = await new Search(root).find(result.words.join(" "));
    expect(found.candidates.map(({ path }) => path)).toEqual(
      expect.arrayContaining(["/policies/refunds.md", "/notes.txt", "/build/out.txt"]),
    );
  });

  test("breaks score ties by path and applies the limit", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - b.md: Refund form.",
        "  - a.md: Refund guide.",
        "  - c.md: Refund policy.",
        "  - team/",
      ),
      "a.md": "",
      "b.md": "",
      "c.md": "",
      "team/.contextrie": lines("purpose: Refund team.", "entries: []"),
    });
    const placement = new Placement(root);

    const all = await placement.suggest("refund policy");
    const limited = await placement.suggest("refund policy", { limit: 2 });

    expect(all.suggestions.map(({ file, directory, score }) => [file ?? directory, score])).toEqual([
      ["/c.md", 2],
      ["/a.md", 1],
      ["/b.md", 1],
      ["/team/", 1],
    ]);
    expect(limited.suggestions).toEqual(all.suggestions.slice(0, 2));
    expect(limited.total).toBe(4);
    expect((await placement.suggest("refund", { limit: 0 })).suggestions).toEqual([]);
    for (const limit of [-1, 1.5]) {
      await expect(placement.suggest("refund", { limit })).rejects.toThrow(
        new RangeError(`limit must be a non-negative integer, got ${limit}`),
      );
    }
  });

  test("returns at most five suggestions by default", async () => {
    const files: Record<string, string> = {};
    const entries = ["purpose: Root.", "entries:"];
    for (let index = 1; index <= 6; index += 1) {
      entries.push(`  - f${index}.md: Refund note.`);
      files[`f${index}.md`] = "";
    }
    const root = await fixture({ ...files, ".contextrie": lines(...entries) });

    const result = await new Placement(root).suggest("refund");

    expect(result.suggestions.map(({ file }) => file)).toEqual(["/f1.md", "/f2.md", "/f3.md", "/f4.md", "/f5.md"]);
    expect(result.total).toBe(6);
  });

  test("searches runs of letters, marks, digits and joiners of three or more code points, without stop words", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - other.md: Other matters.",
        "  - refund.md: Refund matters.",
        "  - antrag.md: R\u00fcckerstattung beantragen.",
        "  - hindi.md: \u0917\u094d\u0930\u093e\u0939\u0915 \u0930\u093f\u092b\u0902\u0921 \u0928\u0940\u0924\u093f",
        "  - tamil.md: \u0baa\u0ba3\u0bae\u0bcd \u0ba4\u0bbf\u0bb0\u0bc1\u0bae\u0bcd\u0baa \u0b95\u0bca\u0bb3\u0bcd\u0b95\u0bc8",
        "  - sinhala.md: \u0dc1\u0dca\u200d\u0dbb\u0dd3 \u0dbd\u0d82\u0d9a\u0dcf",
      ),
      "other.md": "",
      "refund.md": "",
      "antrag.md": "",
      "hindi.md": "",
      "tamil.md": "",
      "sinhala.md": "",
    });
    const placement = new Placement(root);
    const files = (result: { suggestions: Suggestion[] }) => result.suggestions.map(({ file, score }) => [file, score]);

    const latin = await placement.suggest("R\u00fcckerstattung: the REFUND is due in 30 days; refund again!");
    // Vowel signs and viramas are combining marks; the two-code-point postposition is dropped.
    const hindi = await placement.suggest(
      "\u0917\u094d\u0930\u093e\u0939\u0915 \u0915\u094b \u0930\u093f\u092b\u0902\u0921 \u091a\u093e\u0939\u093f\u090f",
    );
    const tamil = await placement.suggest(
      "\u0bb5\u0bbe\u0b9f\u0bbf\u0b95\u0bcd\u0b95\u0bc8\u0baf\u0bbe\u0bb3\u0bb0\u0bcd \u0baa\u0ba3\u0bae\u0bcd \u0ba4\u0bbf\u0bb0\u0bc1\u0bae\u0bcd\u0baa",
    );
    // A zero-width joiner stays inside the word.
    const sinhala = await placement.suggest("\u0dc1\u0dca\u200d\u0dbb\u0dd3");
    // Decomposed text is normalized to NFC first, so the combining diaeresis stays inside the word.
    const decomposed = await placement.suggest("Ru\u0308ckerstattung");

    expect(latin.words).toEqual(["r\u00fcckerstattung", "refund", "due", "days", "again"]);
    expect(files(latin)).toEqual([
      ["/antrag.md", 1],
      ["/refund.md", 1],
    ]);
    expect(hindi.words).toEqual([
      "\u0917\u094d\u0930\u093e\u0939\u0915",
      "\u0930\u093f\u092b\u0902\u0921",
      "\u091a\u093e\u0939\u093f\u090f",
    ]);
    expect(files(hindi)).toEqual([["/hindi.md", 2]]);
    expect(tamil.words).toEqual([
      "\u0bb5\u0bbe\u0b9f\u0bbf\u0b95\u0bcd\u0b95\u0bc8\u0baf\u0bbe\u0bb3\u0bb0\u0bcd",
      "\u0baa\u0ba3\u0bae\u0bcd",
      "\u0ba4\u0bbf\u0bb0\u0bc1\u0bae\u0bcd\u0baa",
    ]);
    expect(files(tamil)).toEqual([["/tamil.md", 2]]);
    expect(sinhala.words).toEqual(["\u0dc1\u0dca\u200d\u0dbb\u0dd3"]);
    expect(files(sinhala)).toEqual([["/sinhala.md", 1]]);
    expect(decomposed.words).toEqual(["r\u00fcckerstattung"]);
    expect(files(decomposed)).toEqual([["/antrag.md", 1]]);
  });

  test("suggests nothing for text without searchable words", async () => {
    const root = await supportRepo();

    const result = await new Placement(root).suggest("It is to be, or not.");

    expect(result).toEqual({ words: [], suggestions: [], total: 0, problems: [], errors: [], diagnostics: [] });
  });

  test("passes through load diagnostics from find", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries:", "  - a.md: Refund guide."),
      "a.md": "",
      "broken/.contextrie": "purpose: [unclosed\n",
    });

    const result = await new Placement(root).suggest("refund");

    expect(result.suggestions.map(({ file }) => file)).toEqual(["/a.md"]);
    expect(result.diagnostics).toMatchObject([{ kind: "syntax", record: "/broken/", path: "/broken/.contextrie" }]);
  });

  // Root can read any file, so the permission fixture only works for other users.
  test.skipIf(process.getuid?.() === 0)("passes through files find could not read", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries:", "  - a.md: Refund guide."),
      "a.md": "",
      "locked.md": "refund\n",
    });
    await chmod(join(root, "locked.md"), 0o000);

    const result = await new Placement(root).suggest("refund");

    expect(result.suggestions.map(({ file }) => file)).toEqual(["/a.md"]);
    expect(result.errors).toMatchObject([{ path: "/locked.md" }]);
  });

  test("rejects an empty source", async () => {
    const root = await supportRepo();

    await expect(new Placement(root).suggest("refund", { source: "" })).rejects.toBeInstanceOf(RangeError);
    await expect(new Placement(root).suggest("refund", { source: "" })).rejects.toThrow("The source id is empty");
  });
});

describe("remembered destinations", () => {
  test("come first and are marked, ahead of better matches, only for their source", async () => {
    const root = await supportRepo(`${ROOT}sources:\n  newsletter: /policies\n`);
    const placement = new Placement(root);

    const result = await placement.suggest("customer refund", { source: "newsletter" });

    expect(result).toEqual({
      source: "newsletter",
      words: ["customer", "refund"],
      suggestions: [
        { directory: "/policies/", remembered: true, score: 0, reasons: [{ source: "remembered", id: "newsletter" }] },
        refundsEntry,
        supportPurpose,
      ],
      total: 3,
      problems: [],
      errors: [],
      diagnostics: [],
    });
    expect((await placement.suggest("customer refund")).suggestions).toEqual([refundsEntry, supportPurpose]);
    expect((await placement.suggest("customer refund", { source: "other" })).suggestions).toEqual([
      refundsEntry,
      supportPurpose,
    ]);
  });

  test("merge with the destination's own match instead of repeating it", async () => {
    const root = await supportRepo(`${ROOT}sources:\n  newsletter: /docs/support/refunds.md\n`);

    const result = await new Placement(root).suggest("customer refund", { source: "newsletter" });

    expect(result.suggestions).toEqual([
      { ...refundsEntry, remembered: true, reasons: [{ source: "remembered", id: "newsletter" }, ...refundsEntry.reasons] },
      supportPurpose,
    ]);
    expect(result.total).toBe(2);
  });

  test("are suggested for text without searchable words", async () => {
    const root = await supportRepo(`${ROOT}sources:\n  newsletter: /docs/\n`);

    const result = await new Placement(root).suggest("", { source: "newsletter" });

    expect(result.suggestions).toEqual([
      { directory: "/docs/", remembered: true, score: 0, reasons: [{ source: "remembered", id: "newsletter" }] },
    ]);
    expect(result.diagnostics).toEqual([]);
  });

  test("are absent while sources is an empty placeholder", async () => {
    const root = await supportRepo(`${ROOT}sources:\n`);

    const result = await new Placement(root).suggest("customer refund", { source: "newsletter" });

    expect(result.problems).toEqual([]);
    expect(result.suggestions).toEqual([refundsEntry, supportPurpose]);
  });

  test("are read from a root record that starts with a byte order mark and sources", async () => {
    const root = await supportRepo(`\uFEFFsources:\n  newsletter: /docs/\n${ROOT}`);

    const result = await new Placement(root).suggest("customer refund", { source: "newsletter" });

    expect(result.problems).toEqual([]);
    expect(result.suggestions[0]).toEqual({
      directory: "/docs/",
      remembered: true,
      score: 0,
      reasons: [{ source: "remembered", id: "newsletter" }],
    });
    await new Placement(root).confirm("alerts", "/policies/");
    expect(await rootText(root)).toBe(`\uFEFFsources:\n  newsletter: /docs/\n  alerts: /policies/\n${ROOT}`);
  });

  test("are read only from the root record", async () => {
    const nested = lines("purpose: Documentation.", "entries:", "  - support/", "sources:", "  newsletter: /policies/");
    const root = await fixture({
      ".contextrie": ROOT,
      "docs/.contextrie": nested,
      "docs/support/.contextrie": lines("purpose: Explains company policies to customers.", "entries: []"),
      "policies/.contextrie": lines("purpose: Company rules.", "entries: []"),
    });
    const placement = new Placement(root);

    const result = await placement.suggest("customer", { source: "newsletter" });
    await placement.confirm("newsletter", "/docs/");

    expect(result.problems).toEqual([]);
    expect(result.suggestions.map(({ directory, remembered }) => [directory, remembered])).toEqual([["/docs/support/", false]]);
    expect(await rootText(root)).toBe(`${ROOT}sources:\n  newsletter: /docs/\n`);
    expect(await readFile(join(root, "docs", ".contextrie"), "utf8")).toBe(nested);
  });

  test("that cannot be used are reported while the matches are still suggested", async () => {
    const cases: [string, string][] = [
      ["sources: [newsletter]\n", "sources must be a mapping from source ids to destinations"],
      ["sources:\n  newsletter: 5\n", 'sources["newsletter"] must be a repository-rooted path string'],
      [
        "sources:\n  newsletter: /gone/\n",
        'sources["newsletter"]: Destination /gone/ is not a crawled directory or file: it is missing or ignored',
      ],
      [
        "ignore:\n  - build\nsources:\n  newsletter: /build/out.txt\n",
        'sources["newsletter"]: Destination /build/out.txt is not a crawled directory or file: it is missing or ignored',
      ],
      [
        "sources:\n  newsletter: docs/support/\n",
        'sources["newsletter"]: Destination "docs/support/" is not repository-rooted: it must start with /',
      ],
    ];
    for (const [setting, message] of cases) {
      const root = await supportRepo(`${ROOT}${setting}`);

      const result = await new Placement(root).suggest("customer refund", { source: "newsletter" });

      expect(result.problems).toEqual([{ path: "/.contextrie", message }]);
      expect(result.suggestions).toEqual([refundsEntry, supportPurpose]);
    }
  });
});

describe("Placement.confirm", () => {
  const commented = lines(
    "# Repository root",
    "purpose: Demo repository. # inline comment",
    "entries:",
    "  - docs/",
    "  - policies/",
    "mirror:",
    "  - AGENTS.md: false",
    "ignore:",
    "  - build",
  );

  test("appends a sources block and keeps the rest of the root record byte for byte", async () => {
    const root = await supportRepo(commented);
    const placement = new Placement(root);

    const result = await placement.confirm("newsletter", "/docs/support/");

    expect(result).toEqual({ source: "newsletter", destination: "/docs/support/", changed: true, diagnostics: [] });
    expect(await rootText(root)).toBe(`${commented}sources:\n  newsletter: /docs/support/\n`);
    const load = await new Loader(root).load();
    expect(load.diagnostics).toEqual([]);
    expect(load.settings).toEqual({ mirror: [{ "AGENTS.md": false }], ignore: ["build"] });
    expect((await placement.suggest("customer refund", { source: "newsletter" })).suggestions[0]).toEqual({
      ...supportPurpose,
      remembered: true,
      reasons: [{ source: "remembered", id: "newsletter" }, ...supportPurpose.reasons],
    });
  });

  test("changes the source's own line or adds one line after the last entry, keeping every other line", async () => {
    const before = (news: string, added: string[] = []) =>
      lines(
        "purpose: Demo repository.",
        "sources: # remembered destinations",
        "  # Weekly newsletter from marketing",
        `  news@example.com: ${news}   # weekly digest, owned by Ana`,
        "",
        "  # Support inbox",
        "  support@example.com: /docs/support/",
        ...added,
        "#  old-feed@example.com: /policies/",
        "  # Add feeds above.",
        "",
        "# Generated files.",
        "ignore:",
        "  - build",
        "entries:",
        "  - docs/",
        "  - policies/",
      );
    const root = await supportRepo(before("/docs/"));
    const placement = new Placement(root);

    await placement.confirm("alerts@example.com", "/policies/");
    expect(await rootText(root)).toBe(before("/docs/", ["  alerts@example.com: /policies/"]));

    await placement.confirm("news@example.com", "/docs/support/read me.md");
    expect(await rootText(root)).toBe(before('"/docs/support/read me.md"', ["  alerts@example.com: /policies/"]));
  });

  test("keeps the comments above each entry when another source is added", async () => {
    const block = [
      "sources:",
      "  # Weekly newsletter from marketing",
      "  news@example.com: /docs/",
      "  # Support inbox",
      "  support@example.com: /docs/support/",
    ];
    const root = await supportRepo(lines(...block, ROOT.trimEnd()));

    await new Placement(root).confirm("alerts@example.com", "/policies/");

    expect(await rootText(root)).toBe(lines(...block, "  alerts@example.com: /policies/", ROOT.trimEnd()));
  });

  test("keeps a quoted key, spacing and comment on the line it changes", async () => {
    const root = await supportRepo(`${ROOT}sources:\n  "news":    /docs/ # digest\n  'other': '/policies/'\n`);
    const placement = new Placement(root);

    await placement.confirm("news", "/policies/");
    await placement.confirm("other", "/docs/support/read me.md");

    expect(await rootText(root)).toBe(
      `${ROOT}sources:\n  "news":    /policies/ # digest\n  'other': "/docs/support/read me.md"\n`,
    );
  });

  test("ends the block at the next top-level key, not at a comment in the first column", async () => {
    const block = [
      "sources:",
      "  news@example.com: /docs/",
      "#  old-feed@example.com: /policies/",
      "  support@example.com: /docs/support/",
    ];
    const root = await supportRepo(lines(...block, ROOT.trimEnd()));

    await new Placement(root).confirm("slack", "/docs/support/");

    expect(await rootText(root)).toBe(lines(...block, "  slack: /docs/support/", ROOT.trimEnd()));
    expect(((await new Loader(root).load()).records.get("/") as RootRecord).sources).toEqual({
      "news@example.com": "/docs/",
      slack: "/docs/support/",
      "support@example.com": "/docs/support/",
    });
  });

  test("fills an empty sources placeholder and follows a quoted key and the block's indentation", async () => {
    const cases: [string, string][] = [
      [`sources:\n${ROOT}`, `sources:\n  newsletter: /docs/\n${ROOT}`],
      [`sources: # none yet\n  # id: destination\n${ROOT}`, `sources: # none yet\n  newsletter: /docs/\n  # id: destination\n${ROOT}`],
      [`'sources': # remembered\n  other: /policies/\n${ROOT}`, `'sources': # remembered\n  other: /policies/\n  newsletter: /docs/\n${ROOT}`],
      [`sources:\n    other: /policies/\n${ROOT}`, `sources:\n    other: /policies/\n    newsletter: /docs/\n${ROOT}`],
    ];
    for (const [before, after] of cases) {
      const root = await supportRepo(before);

      await new Placement(root).confirm("newsletter", "/docs/");

      expect(await rootText(root)).toBe(after);
    }
  });

  test("quotes ids and paths that YAML would not read back as the same string", async () => {
    const root = await supportRepo();
    const placement = new Placement(root);

    await placement.confirm("yes", "/docs/support/read me.md");
    await placement.confirm("chat: #support", "/docs/support");
    await placement.confirm("news@example.com", "/");

    expect(await rootText(root)).toBe(
      `${ROOT}sources:\n  "yes": "/docs/support/read me.md"\n  "chat: #support": /docs/support/\n  news@example.com: /\n`,
    );
    const record = (await new Loader(root).load()).records.get("/") as RootRecord;
    expect(record.sources).toEqual({
      yes: "/docs/support/read me.md",
      "chat: #support": "/docs/support/",
      "news@example.com": "/",
    });
  });

  test("leaves the root record untouched when the source already has the destination", async () => {
    const text = `${ROOT}sources:\n  # kept\n  newsletter: /docs/\n`;
    const root = await supportRepo(text);

    const result = await new Placement(root).confirm("newsletter", "/docs");

    expect(result).toEqual({ source: "newsletter", destination: "/docs/", changed: false, diagnostics: [] });
    expect(await rootText(root)).toBe(text);
  });

  test("ends a new line like the line it follows and keeps a byte order mark and a missing final newline", async () => {
    const cases: [string, string][] = [
      ["\uFEFFpurpose: Root.\r\nentries: []\r\n", "\uFEFFpurpose: Root.\r\nentries: []\r\nsources:\r\n  s: /\r\n"],
      ["purpose: Root.\nentries: []", "purpose: Root.\nentries: []\nsources:\n  s: /"],
      ["purpose: Root.\r\nentries: []\r\nsources:\r\n  a: /", "purpose: Root.\r\nentries: []\r\nsources:\r\n  a: /\r\n  s: /"],
      ["purpose: Root.\r\nentries: []\r\nsources:", "purpose: Root.\r\nentries: []\r\nsources:\r\n  s: /"],
      // Mixed endings: only the inserted line gets one, copied from the line before it.
      ["purpose: Root.\r\nentries: []\nsources:\n  a: /\n", "purpose: Root.\r\nentries: []\nsources:\n  a: /\n  s: /\n"],
      ["purpose: Root.\nentries: []\nsources:\n  a: /\r\n", "purpose: Root.\nentries: []\nsources:\n  a: /\r\n  s: /\r\n"],
      ["purpose: Root.\nsources:\r\n  s: /old/\r\nentries: []\n", "purpose: Root.\nsources:\r\n  s: /\r\nentries: []\n"],
    ];
    for (const [before, after] of cases) {
      const root = await fixture({ ".contextrie": before });

      await new Placement(root).confirm("s", "/");

      expect(await rootText(root)).toBe(after);
    }
  });

  test("replaces the root record through a temporary file and keeps its mode", async () => {
    const root = await supportRepo();
    await chmod(join(root, ".contextrie"), 0o640);

    await new Placement(root).confirm("newsletter", "/docs/");

    expect((await stat(join(root, ".contextrie"))).mode & 0o777).toBe(0o640);
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("writes through a symbolic link to the root record's target", async () => {
    const root = await supportRepo();
    await writeFile(join(root, "shared.yaml"), ROOT);
    await rm(join(root, ".contextrie"));
    await symlink("shared.yaml", join(root, ".contextrie"));

    await new Placement(root).confirm("newsletter", "/docs/");

    expect((await lstat(join(root, ".contextrie"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(root, "shared.yaml"), "utf8")).toBe(`${ROOT}sources:\n  newsletter: /docs/\n`);
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  // Root can write anywhere, so the permission fixtures only work for other users.
  test.skipIf(process.getuid?.() === 0)("refuses a root record that is not writable", async () => {
    const root = await supportRepo();
    await chmod(join(root, ".contextrie"), 0o444);

    await expect(new Placement(root).confirm("newsletter", "/docs/")).rejects.toThrow("EACCES");

    expect(await rootText(root)).toBe(ROOT);
  });

  test.skipIf(process.getuid?.() === 0)("leaves the root record and no temporary file when writing fails", async () => {
    const root = await supportRepo();
    await chmod(root, 0o555);
    try {
      await expect(new Placement(root).confirm("newsletter", "/docs/")).rejects.toThrow("EACCES");
    } finally {
      await chmod(root, 0o755);
    }

    expect(await rootText(root)).toBe(ROOT);
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("rejects a destination that is not repository-rooted, missing or ignored and leaves the record unchanged", async () => {
    const root = await supportRepo(commented);
    const crawlMessage = (path: string) => `Destination ${path} is not a crawled directory or file: it is missing or ignored`;
    const cases: [string, string][] = [
      ["docs/support/", 'Destination "docs/support/" is not repository-rooted: it must start with /'],
      ["", 'Destination "" is not repository-rooted: it must start with /'],
      ["/gone/", crawlMessage("/gone/")],
      ["/docs/support/gone.md", crawlMessage("/docs/support/gone.md")],
      ["/build/", crawlMessage("/build/")],
      ["/build/out.txt", crawlMessage("/build/out.txt")],
      ["/.contextrie", crawlMessage("/.contextrie")],
      ["/../outside", crawlMessage("/../outside")],
    ];

    for (const [destination, message] of cases) {
      const error = await new Placement(root).confirm("newsletter", destination).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(RangeError);
      expect(error).toHaveProperty("message", message);
    }
    expect(await rootText(root)).toBe(commented);
  });

  test("refuses a root record it cannot update safely and leaves it unchanged", async () => {
    const notStrings = "Cannot remember the destination: sources in /.contextrie must map source ids to path strings";
    const blockStyle = 'Cannot update sources in /.contextrie: write it in block style, with only a comment after "sources:"';
    const oneLine =
      'Cannot update sources in /.contextrie: write each source as one "id: destination" line at the same indentation';
    const repeats = (what: string) =>
      `Cannot remember the destination: /.contextrie repeats ${what}, and YAML keeps only the last`;
    const cases: [string, string][] = [
      [`${ROOT}sources: [newsletter]\n`, notStrings],
      [`${ROOT}sources:\n  other: 5\n`, notStrings],
      [`${ROOT}sources: {other: /docs/}\n`, blockStyle],
      [`${ROOT}sources: {\n  other: /docs/\n}\n`, blockStyle],
      [`${ROOT}sources: ~\n`, blockStyle],
      [`${ROOT}sources:\n  other: >\n    /docs/\n`, oneLine],
      [`${ROOT}sources:\n  other:\n    /docs/\n`, oneLine],
      [`${ROOT}sources:\n  other: /docs/\n    support/\n`, oneLine],
      [`${ROOT}sources:\n  other: "/docs/\n    support/"\n`, oneLine],
      [`${ROOT}ignore: []\nignore: [build]\n`, repeats('the key "ignore"')],
      [`${ROOT}sources:\n  other: /docs/\n  other: /policies/\n`, repeats('the source "other"')],
      [`${ROOT}sources:\n  "2024": /docs/\n  2024: /policies/\n`, repeats('the source "2024"')],
      [
        "{purpose: Demo repository., entries: [docs/], sources: {other: /docs/}}\n",
        "Cannot locate the sources setting in /.contextrie to update it; edit it by hand",
      ],
    ];
    for (const [text, message] of cases) {
      const root = await supportRepo(text);

      await expect(new Placement(root).confirm("newsletter", "/docs/")).rejects.toThrow(message);
      expect(await rootText(root)).toBe(text);
    }
  });

  test("refuses an edit that would change other values", async () => {
    // Replacing the entry's value drops the redefined anchor, so the alias would resolve to /docs/ instead.
    const text = `base: &dest /docs/\n${ROOT}sources:\n  other: &dest /policies/\nalias: *dest\n`;
    const root = await supportRepo(text);

    await expect(new Placement(root).confirm("other", "/docs/support/")).rejects.toThrow(
      "Cannot update the sources setting in /.contextrie without changing the rest of the record; edit it by hand",
    );
    expect(await rootText(root)).toBe(text);
  });

  test("refuses an id that YAML cannot read back", async () => {
    const root = await supportRepo();

    // JSON quoting escapes a lone surrogate as \ud800, which the YAML parser rejects.
    await expect(new Placement(root).confirm("lone\ud800surrogate", "/docs/")).rejects.toThrow(
      "Cannot update the sources setting in /.contextrie without changing the rest of the record; edit it by hand",
    );
    expect(await rootText(root)).toBe(ROOT);
  });

  test("fails without a loadable root record", async () => {
    const missing = await fixture({ "docs/.contextrie": lines("purpose: Docs.", "entries: []") });
    const broken = await fixture({ ".contextrie": "purpose: [unclosed\n" });

    await expect(new Placement(missing).confirm("s", "/docs/")).rejects.toThrow(
      "Cannot remember the destination: there is no root record /.contextrie",
    );
    await expect(new Placement(broken).confirm("s", "/")).rejects.toThrow(
      "Cannot remember the destination: /.contextrie: syntax: ",
    );
    expect(await rootText(broken)).toBe("purpose: [unclosed\n");
  });

  test("reports load problems elsewhere without failing", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries: []"),
      "docs/.contextrie": "purpose: [unclosed\n",
    });

    const result = await new Placement(root).confirm("s", "/docs/");

    expect(result.changed).toBe(true);
    expect(result.diagnostics).toMatchObject([{ kind: "syntax", path: "/docs/.contextrie" }]);
  });

  test("rejects an empty source", async () => {
    const root = await supportRepo();

    await expect(new Placement(root).confirm("", "/docs/")).rejects.toBeInstanceOf(RangeError);
    await expect(new Placement(root).confirm("", "/docs/")).rejects.toThrow("The source id is empty");
    expect(await rootText(root)).toBe(ROOT);
  });
});
