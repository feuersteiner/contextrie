import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  test("searches lowercased letter and digit runs of three or more characters, without stop words", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - other.md: Other matters.",
        "  - refund.md: Refund matters.",
        "  - antrag.md: Rückerstattung beantragen.",
      ),
      "other.md": "",
      "refund.md": "",
      "antrag.md": "",
    });

    const result = await new Placement(root).suggest("Rückerstattung: the REFUND is due in 30 days; refund again!");

    expect(result.words).toEqual(["rückerstattung", "refund", "due", "days", "again"]);
    expect(result.suggestions.map(({ file }) => file)).toEqual(["/antrag.md", "/refund.md"]);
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

  test("rewrites only an existing sources block, one line per source sorted by id", async () => {
    const before = (block: string) =>
      lines("purpose: Demo repository.", block, "", "# Generated files.", "ignore:", "  - build", "entries:", "  - docs/");
    const root = await supportRepo(before("sources:\n  # Newsletters land with the support docs.\n  newsletter: /docs/support/"));
    const placement = new Placement(root);

    await placement.confirm("2024", "/policies/refunds.md");
    expect(await rootText(root)).toBe(
      before("sources:\n  \"2024\": /policies/refunds.md\n  newsletter: /docs/support/"),
    );

    await placement.confirm("newsletter", "/policies");
    expect(await rootText(root)).toBe(before("sources:\n  \"2024\": /policies/refunds.md\n  newsletter: /policies/"));
  });

  test("quotes ids and paths that YAML would not read back as the same string", async () => {
    const root = await supportRepo();
    const placement = new Placement(root);

    await placement.confirm("yes", "/docs/support/read me.md");
    await placement.confirm("chat: #support", "/docs/support");
    await placement.confirm("news@example.com", "/");

    expect(await rootText(root)).toBe(
      `${ROOT}sources:\n  "chat: #support": /docs/support/\n  news@example.com: /\n  "yes": "/docs/support/read me.md"\n`,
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

  test("keeps CRLF line endings, a byte order mark and a missing final newline", async () => {
    const crlf = await fixture({ ".contextrie": "\uFEFFpurpose: Root.\r\nentries: []\r\n" });
    const bare = await fixture({ ".contextrie": "purpose: Root.\nentries: []" });

    await new Placement(crlf).confirm("s", "/");
    await new Placement(bare).confirm("s", "/");

    expect(await rootText(crlf)).toBe("\uFEFFpurpose: Root.\r\nentries: []\r\nsources:\r\n  s: /\r\n");
    expect(await rootText(bare)).toBe("purpose: Root.\nentries: []\nsources:\n  s: /\n");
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
    const unsafe =
      "Cannot update the sources setting in /.contextrie without changing the rest of the record; edit it by hand";
    const notStrings = "Cannot remember the destination: sources in /.contextrie must map source ids to path strings";
    const cases: [string, string][] = [
      ["sources: [newsletter]\n", notStrings],
      ["sources:\n  other: 5\n", notStrings],
      ['"sources":\n  other: /docs/\n', unsafe],
      ["sources: {\n  other: /docs/\n}\n", unsafe],
    ];
    for (const [setting, message] of cases) {
      const root = await supportRepo(`${ROOT}${setting}`);

      await expect(new Placement(root).confirm("newsletter", "/docs/")).rejects.toThrow(message);
      expect(await rootText(root)).toBe(`${ROOT}${setting}`);
    }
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
