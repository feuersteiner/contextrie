import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { grep, Search } from "./index.ts";
import type { Candidate } from "./types.ts";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents; a path ending in `/` is an empty directory. */
const fixture = async (files: Record<string, string | Uint8Array>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-search-"));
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

const byPath = (candidates: Candidate[], path: string) => candidates.find((candidate) => candidate.path === path);

/** The issue's support-docs example: a description that cites a policy file. */
const supportRepo = () =>
  fixture({
    ".contextrie": lines("purpose: Demo repository.", "entries:", "  - docs/", "  - policies/"),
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
    "docs/support/refunds.md": lines("# Refunds", "Ask within 30 days."),
    "docs/support/faq.md": lines("# FAQ", "How do I get my money back?"),
    "policies/.contextrie": lines("purpose: Company rules.", "entries:", "  - refunds.md: Policy text."),
    "policies/refunds.md": lines("# Policy", "Thirty days."),
  });

describe("Search.find", () => {
  test("matches entry descriptions case-insensitively and scores 3 per matched word", async () => {
    const root = await supportRepo();

    const result = await new Search(root).find("Customer REQUEST");

    expect(result.words).toEqual(["customer", "request"]);
    expect(byPath(result.candidates, "/docs/support/refunds.md")).toEqual({
      path: "/docs/support/refunds.md",
      score: 6,
      reasons: [
        { source: "description", words: ["customer", "request"], text: "Explains when a customer can request a refund." },
      ],
      passages: [],
    });
  });

  test("matches record purposes as directory candidates", async () => {
    const root = await supportRepo();

    const result = await new Search(root).find("customers");

    expect(result.candidates).toEqual([
      {
        path: "/docs/support/",
        score: 3,
        reasons: [{ source: "purpose", words: ["customers"], text: "Explains company policies to customers." }],
        passages: [],
      },
    ]);
  });

  test("matches entry terms and directory terms as substrings", async () => {
    const root = await supportRepo();

    const result = await new Search(root).find("reimburse help");

    expect(result.candidates.map(({ path, reasons }) => ({ path, reasons }))).toEqual([
      { path: "/docs/support/", reasons: [{ source: "term", words: ["help"], text: "helpdesk" }] },
      { path: "/docs/support/refunds.md", reasons: [{ source: "term", words: ["reimburse"], text: "reimbursement" }] },
      {
        path: "/policies/refunds.md",
        reasons: [
          {
            source: "reference",
            words: ["reimburse"],
            from: "/docs/support/refunds.md",
            why: "The refund deadline quoted here comes from this policy.",
          },
        ],
      },
    ]);
  });

  test("greps file contents and returns limited passages with the total line count", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries: []"),
      "notes.md": lines("refund one", "other", "Refund two", "refund three", "refund four"),
    });

    const result = await new Search(root).find("refund", { passages: 2 });

    expect(result.candidates).toEqual([
      {
        path: "/notes.md",
        score: 1,
        reasons: [{ source: "content", words: ["refund"], lines: 4 }],
        passages: [
          { line: 1, text: "refund one" },
          { line: 3, text: "Refund two" },
        ],
      },
    ]);
  });

  test("follows references from record matches with the reference why as the reason", async () => {
    const root = await supportRepo();

    const result = await new Search(root).find("customer");

    expect(byPath(result.candidates, "/policies/refunds.md")).toEqual({
      path: "/policies/refunds.md",
      score: 2,
      reasons: [
        {
          source: "reference",
          words: ["customer"],
          from: "/docs/support/refunds.md",
          why: "The refund deadline quoted here comes from this policy.",
        },
      ],
      passages: [],
    });
  });

  test("follows references transitively and stops at cycles and self-references", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "references:",
        "  - path: /c.md",
        "entries:",
        "  - a.md:",
        "      description: Alpha mentions the deadline.",
        "      references:",
        "        - path: /b.md",
        "          why: B explains A.",
        "        - path: /a.md",
        "  - b.md:",
        "      description: Beta.",
        "      references:",
        "        - path: /a.md",
        "          why: A depends on B.",
        "        - path: /c.md",
        "  - c.md: Gamma.",
      ),
      "a.md": "",
      "b.md": "",
      "c.md": "",
    });

    const result = await new Search(root).find("deadline");

    expect(result.candidates.map(({ path, score, reasons }) => ({ path, score, reasons }))).toEqual([
      {
        path: "/a.md",
        score: 5,
        reasons: [
          { source: "description", words: ["deadline"], text: "Alpha mentions the deadline." },
          { source: "reference", words: ["deadline"], from: "/a.md" },
          { source: "reference", words: ["deadline"], from: "/b.md", why: "A depends on B." },
        ],
      },
      { path: "/b.md", score: 2, reasons: [{ source: "reference", words: ["deadline"], from: "/a.md", why: "B explains A." }] },
      { path: "/c.md", score: 2, reasons: [{ source: "reference", words: ["deadline"], from: "/b.md" }] },
    ]);
  });

  test("expands a path again when a later citation adds words, so every word reaches the paths it cites", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - a.md:",
        "      description: Xray notes.",
        "      references:",
        "        - path: /c.md",
        "  - b.md:",
        "      description: Yankee notes.",
        "      references:",
        "        - path: /d.md",
        "  - c.md:",
        "      description: Gamma.",
        "      references:",
        "        - path: /e.md",
        "  - d.md:",
        "      description: Delta.",
        "      references:",
        "        - path: /c.md",
        "  - e.md: Echo.",
      ),
      "a.md": "",
      "b.md": "",
      "c.md": "",
      "d.md": "",
      "e.md": "",
    });

    const result = await new Search(root).find("xray yankee");

    expect(result.candidates.map(({ path, score, reasons }) => ({ path, score, reasons }))).toEqual([
      {
        path: "/c.md",
        score: 4,
        reasons: [
          { source: "reference", words: ["xray"], from: "/a.md" },
          { source: "reference", words: ["yankee"], from: "/d.md" },
        ],
      },
      { path: "/e.md", score: 4, reasons: [{ source: "reference", words: ["xray", "yankee"], from: "/c.md" }] },
      { path: "/a.md", score: 3, reasons: [{ source: "description", words: ["xray"], text: "Xray notes." }] },
      { path: "/b.md", score: 3, reasons: [{ source: "description", words: ["yankee"], text: "Yankee notes." }] },
      { path: "/d.md", score: 2, reasons: [{ source: "reference", words: ["yankee"], from: "/b.md" }] },
    ]);
  });

  test("follows directory references, accepts a directory path without its trailing slash and drops missing targets", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries:", "  - docs/", "  - policies/"),
      "docs/.contextrie": lines(
        "purpose: Deadline guides.",
        "references:",
        "  - path: /policies",
        "    why: Guides quote the policies.",
        "  - path: /missing.md",
        "entries: []",
      ),
      "policies/": "",
    });

    const result = await new Search(root).find("deadline");

    expect(result.candidates.map(({ path, reasons }) => ({ path, reasons }))).toEqual([
      { path: "/docs/", reasons: [{ source: "purpose", words: ["deadline"], text: "Deadline guides." }] },
      {
        path: "/policies/",
        reasons: [{ source: "reference", words: ["deadline"], from: "/docs/", why: "Guides quote the policies." }],
      },
    ]);
  });

  test("combines sources, scoring the distinct words of each source by its weight", async () => {
    const root = await supportRepo();

    const result = await new Search(root).find("refund money");

    // description "refund" 3 + term "money" 3 + content "refund" 1 = 7.
    expect(byPath(result.candidates, "/docs/support/refunds.md")).toMatchObject({
      score: 7,
      reasons: [
        { source: "description", words: ["refund"] },
        { source: "term", words: ["money"], text: "money back" },
        { source: "content", words: ["refund"], lines: 1 },
      ],
      passages: [{ line: 1, text: "# Refunds" }],
    });
    // The cited policy carries both words of the citing entry: reference 2 * 2 = 4.
    expect(result.candidates.map(({ path, score }) => [path, score])).toEqual([
      ["/docs/support/refunds.md", 7],
      ["/policies/refunds.md", 4],
      ["/docs/support/faq.md", 1],
    ]);
  });

  test("skips record values that do not fit the format", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: 5",
        "terms: [7, refund terms]",
        "references:",
        "  - /a.md",
        "  - path: a.md",
        "  - path: /a.md",
        "    why: 3",
        "entries: []",
      ),
      "a.md": "",
    });

    const result = await new Search(root).find("refund");

    expect(result.candidates.map(({ path, reasons }) => ({ path, reasons }))).toEqual([
      { path: "/", reasons: [{ source: "term", words: ["refund"], text: "refund terms" }] },
      { path: "/a.md", reasons: [{ source: "reference", words: ["refund"], from: "/" }] },
    ]);
  });

  test("orders ties by path in UTF-16 code unit order and gives identical results on every run", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries:", "  - b.md: Refund.", "  - Z.md: Refund.", "  - a.md: Refund."),
      "a.md": "",
      "b.md": "",
      "Z.md": "",
      "w.md": "refund\n",
      "y.md": "refund\n",
    });
    const search = new Search(root);

    const first = await search.find("refund");
    const second = await search.find("refund");

    expect(first.candidates.map(({ path }) => path)).toEqual(["/Z.md", "/a.md", "/b.md", "/w.md", "/y.md"]);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test("respects ignore for content, records, entries and reference targets", async () => {
    const root = await fixture({
      ".contextrie": lines(
        "purpose: Root.",
        "entries:",
        "  - notes.log: Refund notes.",
        "  - kept.md:",
        "      description: Refund guide.",
        "      references:",
        "        - path: /generated/refund.md",
        "  - generated/",
        "  - vendor/",
        "ignore:",
        '  - "*.log"',
        "  - generated",
        "  - vendor/.contextrie",
      ),
      "notes.log": "refund\n",
      "kept.md": "",
      "generated/.contextrie": lines("purpose: Refund output.", "entries: []"),
      "generated/refund.md": "refund\n",
      "vendor/.contextrie": lines(
        "purpose: Refund vendor code.",
        "references:",
        "  - path: /kept.md",
        "    why: Refund guide cited by an ignored record.",
        "entries:",
        "  - lib.md: Refund library.",
      ),
      "vendor/lib.md": "nothing\n",
      "vendor/readme.md": "refund\n",
    });

    const result = await new Search(root).find("refund");

    // The ignored nested record is not read, but the files of its directory are still searched.
    expect(result.candidates.map(({ path }) => path)).toEqual(["/kept.md", "/vendor/readme.md"]);
    expect(result.candidates[0]?.reasons).toEqual([{ source: "description", words: ["refund"], text: "Refund guide." }]);
  });

  test("skips binary files and reports them", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries: []"),
      "data.bin": new Uint8Array([0x72, 0x65, 0x66, 0x75, 0x6e, 0x64, 0x00]),
      "text.md": "refund\n",
    });

    const result = await new Search(root).find("refund");

    expect(result.candidates.map(({ path }) => path)).toEqual(["/text.md"]);
    expect(result.skipped).toEqual([{ path: "/data.bin", reason: "binary" }]);
  });

  test("applies the candidate limit and reports the total", async () => {
    const files: Record<string, string> = { ".contextrie": lines("purpose: Root.", "entries: []") };
    for (let index = 10; index < 35; index += 1) files[`f${index}.md`] = "refund\n";
    const root = await fixture(files);

    const defaults = await new Search(root).find("refund");
    const limited = await new Search(root).find("refund", { limit: 2, passages: 0 });

    expect(defaults.total).toBe(25);
    expect(defaults.candidates).toHaveLength(20);
    expect(defaults.candidates[0]?.passages).toEqual([{ line: 1, text: "refund" }]);
    expect(limited.total).toBe(25);
    expect(limited.candidates).toEqual([
      { path: "/f10.md", score: 1, reasons: [{ source: "content", words: ["refund"], lines: 1 }], passages: [] },
      { path: "/f11.md", score: 1, reasons: [{ source: "content", words: ["refund"], lines: 1 }], passages: [] },
    ]);
  });

  test("treats regular expression characters in the query literally and ignores repeated words", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries: []"),
      "a.md": lines("cost (USD) is $5", "cost USD"),
    });

    const result = await new Search(root).find("(usd) (USD) $5");

    expect(result.words).toEqual(["(usd)", "$5"]);
    expect(result.candidates[0]?.passages).toEqual([{ line: 1, text: "cost (USD) is $5" }]);
    expect(result.candidates[0]?.score).toBe(2);
  });

  test("matches words whose lowercase form changes, such as U+0130, in purposes, descriptions and content", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: İstanbul office.", "entries:", "  - iade.md: İade politikası."),
      "iade.md": lines("İade süresi 30 gün.", "i̇ade talebi"),
    });
    const iade = "İade".toLowerCase();
    const istanbul = "İSTANBUL".toLowerCase();

    const result = await new Search(root).find("İade İSTANBUL");

    expect(iade).toBe("i̇ade");
    expect(result.words).toEqual([iade, istanbul]);
    expect(result.candidates).toEqual([
      {
        path: "/iade.md",
        score: 4,
        reasons: [
          { source: "description", words: [iade], text: "İade politikası." },
          { source: "content", words: [iade], lines: 2 },
        ],
        passages: [
          { line: 1, text: "İade süresi 30 gün." },
          { line: 2, text: "i̇ade talebi" },
        ],
      },
      { path: "/", score: 3, reasons: [{ source: "purpose", words: [istanbul], text: "İstanbul office." }], passages: [] },
    ]);
  });

  test("returns no candidates when nothing matches and passes load diagnostics through", async () => {
    const root = await fixture({
      ".contextrie": lines("purpose: Root.", "entries:", "  - broken/"),
      "broken/.contextrie": "purpose: [unclosed\n",
    });

    const result = await new Search(root).find("nothing");

    expect(result.candidates).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.diagnostics).toMatchObject([{ kind: "syntax", record: "/broken/", path: "/broken/.contextrie" }]);
  });

  test("rejects a query without words and invalid limits", async () => {
    const search = new Search(await fixture({}));

    await expect(search.find(" \t\n")).rejects.toThrow(new RangeError("The query has no words"));
    await expect(search.find("x", { limit: -1 })).rejects.toThrow(new RangeError("limit must be a non-negative integer, got -1"));
    await expect(search.find("x", { passages: 1.5 })).rejects.toThrow(
      new RangeError("passages must be a non-negative integer, got 1.5"),
    );
  });

  test("the feature entry exports the grep API", () => {
    expect(typeof grep).toBe("function");
  });
});
