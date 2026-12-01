import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Loader } from "../loader/index.ts";
import type { DirectoryRecord } from "../types.ts";
import { Mirror, placeSection, renderSection } from "./index.ts";

const NOTE =
  "<!-- Generated from this directory's .contextrie record by `contextrie mirror`. Edit the record, not this section. -->";

/** A minimal stand-in for a generated section in the placement tests. */
const SECTION = "## Contextrie\n\nGenerated.\n";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string | Uint8Array>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-mirror-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
};

const read = (root: string, path: string) => readFile(join(root, path), "utf8");

/** Snapshot every listed file's bytes, to prove that nothing was written. */
const snapshot = async (root: string, paths: string[]) =>
  Promise.all(paths.map(async (path) => [path, await readFile(join(root, path), "utf8")]));

const mirror = (root: string) => new Mirror(new Loader(root));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("renderSection", () => {
  test("renders the purpose, directory terms and references, then entries with their metadata", () => {
    const record: DirectoryRecord = {
      purpose: "Explains company policies to customers.",
      terms: ["support", "help desk"],
      references: [{ path: "/policies/", why: "Source policies." }, { path: "/README.md" }],
      entries: [
        "templates/",
        {
          "refunds.md": {
            description: "Explains when a customer can request a refund.",
            terms: ["reimbursement", "money back"],
            references: [
              { path: "/policies/refunds.md", why: "The refund deadline quoted here comes from this policy." },
              { path: "/policies/" },
            ],
          },
        },
        { "faq.md": "Common questions." },
      ],
    };

    expect(renderSection("/docs/support/", record)).toBe(
      [
        "## Contextrie",
        "",
        NOTE,
        "",
        "Purpose: Explains company policies to customers.",
        "",
        "Terms: support, help desk",
        "",
        "References:",
        "- `/policies/`: Source policies.",
        "- `/README.md`",
        "",
        "Entries:",
        "- `templates/`",
        "- `refunds.md`: Explains when a customer can request a refund.",
        "  - Terms: reimbursement, money back",
        "  - References:",
        "    - `/policies/refunds.md`: The refund deadline quoted here comes from this policy.",
        "    - `/policies/`",
        "- `faq.md`: Common questions.",
        "",
      ].join("\n"),
    );
  });

  test("collapses line breaks in record text so it cannot start a heading or a fence", () => {
    const record: DirectoryRecord = {
      purpose: "  First line.\n## Not a heading\n```\n",
      entries: [{ "notes.md": { description: "One\n\n## Two", terms: ["a\nb"] } }, { "templates/": "Reusable\nreplies." }],
    };

    expect(renderSection("/", record)).toBe(
      [
        "## Contextrie",
        "",
        NOTE,
        "",
        "Purpose: First line. ## Not a heading ```",
        "",
        "Entries:",
        "- `notes.md`: One ## Two",
        "  - Terms: a b",
        "- `templates/`: Reusable replies.",
        "",
      ].join("\n"),
    );
  });

  test("leaves out empty and malformed values, which Validate reports", () => {
    const record = {
      purpose: 42,
      terms: "not a list",
      references: [{ path: "relative.md" }, "nope", { path: "/ok.md", why: 7 }],
      entries: [{ "empty.md": { description: " " , terms: ["", 3], references: "nope" } }, 5],
    } as unknown as DirectoryRecord;

    expect(renderSection("/", record)).toBe(
      ["## Contextrie", "", NOTE, "", "References:", "- `/ok.md`", "", "Entries:", "- `empty.md`", ""].join("\n"),
    );
    expect(renderSection("/", { purpose: "", entries: [] })).toBe(`## Contextrie\n\n${NOTE}\n`);
  });
});

describe("placeSection", () => {
  test("replaces only the section and keeps the text before and after it byte for byte", () => {
    const before = "# Guide\n\nHandwritten intro.  \n\n";
    const after = "## Next\n\nHandwritten tail.\n\n# Appendix\n";
    const stale = "## Contextrie\n\nOld text.\n\n### Old subsection\n\nMore old text.\n\n\n";

    expect(placeSection(`${before}${stale}${after}`, SECTION)).toEqual({
      text: `${before}${SECTION}\n${after}`,
      found: true,
    });
    // A level-1 heading also ends the section.
    expect(placeSection(`${stale}# Appendix\n`, SECTION).text).toBe(`${SECTION}\n# Appendix\n`);
  });

  test("a section at the end of the file runs to the end", () => {
    expect(placeSection("Intro\n\n## Contextrie\nold without newline", SECTION)).toEqual({
      text: `Intro\n\n${SECTION}`,
      found: true,
    });
  });

  test("recognizes only a level-2 heading whose text is Contextrie", () => {
    for (const heading of ["## Contextrie", "##   Contextrie  ", "## Contextrie ##", "   ## Contextrie"]) {
      expect(placeSection(`${heading}\nold\n`, SECTION)).toEqual({ text: SECTION, found: true });
    }
    for (const heading of ["# Contextrie", "### Contextrie", "## Contextrie notes", "##Contextrie", "    ## Contextrie"]) {
      expect(placeSection(`${heading}\n`, SECTION)).toEqual({ text: `${heading}\n\n${SECTION}`, found: false });
    }
  });

  test("ignores headings inside fenced code blocks", () => {
    const fencedBefore = [
      "```md",
      "## Contextrie",
      "```",
      "~~~",
      "## Contextrie",
      "~~~",
      "````",
      "```",
      "## Contextrie",
      "````",
      "",
    ].join("\n");
    expect(placeSection(fencedBefore, SECTION)).toEqual({ text: `${fencedBefore}\n${SECTION}`, found: false });

    // A heading inside a fence within the section does not end it; the next real heading does.
    const stale = ["## Contextrie", "", "~~~", "## Fake", "```", "~~~", ""].join("\n");
    expect(placeSection(`${stale}## Real\nkept\n`, SECTION).text).toBe(`${SECTION}\n## Real\nkept\n`);

    // A backtick line whose info string contains a backtick does not open a fence.
    expect(placeSection("``` a`b\n## Contextrie\nold\n", SECTION).text).toBe(`\`\`\` a\`b\n${SECTION}`);

    // A fence line followed by text does not close the fence.
    const unclosedByText = "```\n``` not a closing fence\n## Contextrie\n```\n";
    expect(placeSection(unclosedByText, SECTION)).toEqual({ text: `${unclosedByText}\n${SECTION}`, found: false });
  });

  test("a level-1 or level-2 setext heading ends the section", () => {
    const before = "# Project\n\n";
    const after = "Installation\n------------\n\nRun it.\n\nLicense\n=======\nMIT, handwritten.\n";
    const refreshed = placeSection(`${before}## Contextrie\n\nOld.\n\n${after}`, SECTION).text;
    expect(refreshed).toBe(`${before}${SECTION}\n${after}`);
    expect(placeSection(refreshed, SECTION).text).toBe(refreshed);

    // A setext heading starts at the first line of its paragraph, even with no blank line before it.
    expect(placeSection("## Contextrie\nOld title\ncontinued\n===\nkept\n", SECTION).text).toBe(
      `${SECTION}\nOld title\ncontinued\n===\nkept\n`,
    );
  });

  test("thematic breaks, indented code and lone `===` or `--` lines are not headings", () => {
    const stale = [
      "## Contextrie",
      "",
      "---",
      "* * *",
      "Text",
      "- - -",
      "___",
      "",
      "    indented code",
      "---",
      "",
      "===",
      "",
      "",
    ].join("\n");
    expect(placeSection(`${stale}## Next\nkept\n`, SECTION).text).toBe(`${SECTION}\n## Next\nkept\n`);

    // A thematic break ends the lines above it, so a paragraph after it can still be a setext heading.
    expect(placeSection("## Contextrie\n\nold\n\n* * *\nAppendix\n--------\nHandwritten appendix.\n", SECTION).text).toBe(
      `${SECTION}\nAppendix\n--------\nHandwritten appendix.\n`,
    );
    // `--` is paragraph text, not a thematic break, so an underline below it makes a heading.
    expect(placeSection("## Contextrie\n\nold\n\n--\nAppendix\n--------\nkept\n", SECTION).text).toBe(
      `${SECTION}\n--\nAppendix\n--------\nkept\n`,
    );
    expect(placeSection("## Contextrie\n\nold\n\n--\n===\nkept\n", SECTION).text).toBe(`${SECTION}\n--\n===\nkept\n`);
  });

  test("follows CommonMark line endings, blank lines and heading text", () => {
    // A no-break space is not blank, so it does not separate a paragraph from its underline.
    expect(placeSection("## Contextrie\n\nold\n\nAppendix\n\u00a0\n--------\nkept\n", SECTION).text).toBe(
      `${SECTION}\nAppendix\n\u00a0\n--------\nkept\n`,
    );
    // A line separator inside a heading is part of its text.
    expect(placeSection("## Contextrie\n\nold\n\n## Hand\u2028written\nkept\n", SECTION).text).toBe(
      `${SECTION}\n## Hand\u2028written\nkept\n`,
    );
    // A lone carriage return ends a line.
    expect(placeSection("## Contextrie\n\nold\n\nAppendix\r--------\rkept\n", SECTION).text).toBe(
      `${SECTION}\nAppendix\r--------\rkept\n`,
    );
    // A line separator in a fence's info string still opens the fence.
    const fenced = "```js\u2028x\n## Contextrie\n```\n";
    expect(placeSection(fenced, SECTION)).toEqual({ text: `${fenced}\n${SECTION}`, found: false });
  });

  test("ignores headings inside HTML blocks that end at a marker", () => {
    for (const html of [
      "<!--\n## Contextrie\nDisabled.\n-->\nHandwritten rule: never push.\n",
      "<pre>\n\n## Contextrie\n</pre>\n",
      "<?php\n## Contextrie\n?>\n",
      "<![CDATA[\n## Contextrie\n]]>\n",
      "<!DOCTYPE\n## Contextrie\n>\n",
    ]) {
      expect(placeSection(html, SECTION)).toEqual({ text: `${html}\n${SECTION}`, found: false });
    }
    // A comment closed on its own line hides nothing after it.
    expect(placeSection("<!-- note -->\n## Contextrie\nold\n", SECTION).text).toBe(`<!-- note -->\n${SECTION}`);
    // A heading inside a comment within the section does not end it.
    expect(placeSection("## Contextrie\n<!--\n## Fake\n-->\nold\n## Real\nkept\n", SECTION).text).toBe(
      `${SECTION}\n## Real\nkept\n`,
    );
  });

  test("refuses instead of guessing whether a line is a heading", () => {
    // An unclosed comment may hide the heading and everything after it.
    expect(() => placeSection("<!--\n## Contextrie\n", SECTION)).toThrow("the file ends inside an unclosed HTML block");
    // CommonMark may continue an HTML block through the heading line, even several lines after the HTML.
    expect(() => placeSection("<div>\n## Contextrie\n</div>\n", SECTION)).toThrow('line 2: "## Contextrie" follows HTML');
    expect(() => placeSection("<div>\ntext\n## Contextrie\n", SECTION)).toThrow('line 3: "## Contextrie" follows HTML');
    // After a list item, a quote, a table row, HTML, or text followed by a list item, an underline may or may not make a heading.
    for (const lines of [
      "- item",
      "> quote",
      "-\nAppendix",
      "*\nAppendix",
      "1.\nAppendix",
      ">\nAppendix",
      "- # h\nAppendix",
      "- <!-- c -->\nAppendix",
      "<b>Install</b> now",
      "| a |",
      "Text\n2. not a list",
    ]) {
      expect(() => placeSection(`## Contextrie\n\nold\n\n${lines}\n---\nkept\n`, SECTION)).toThrow(
        "this underline follows a list item, quote, table row or HTML line, so it may or may not make a heading",
      );
    }
    // Away from a section the same lines are left alone.
    const elsewhere = "<b>x</b> y\n---\n\n- item\n---\n";
    expect(placeSection(elsewhere, SECTION)).toEqual({ text: `${elsewhere}\n${SECTION}`, found: false });
  });

  test("refuses when an indented block may end at a less indented line", () => {
    // A fence opened in a list item ends with the item in CommonMark, but would run on at the top level.
    const listFence = [
      "## Contextrie",
      "",
      "old",
      "",
      "- Example:",
      "  ```",
      "  code",
      "",
      "Text after.",
      "",
      "```",
      "plain code",
      "```",
      "",
      "## Handwritten",
      "",
      "Prose.",
      "",
    ].join("\n");
    expect(() => placeSection(listFence, SECTION)).toThrow(
      "line 9: this line is less indented than the code fence or HTML block opened on line 6",
    );
    // The same holds for a less indented closing fence or comment end, a heading, and a `## Contextrie` with no section open.
    for (const text of [
      "## Contextrie\n\n- item\n  ```\n  code\n```\n",
      "## Contextrie\n\n- item\n  <!--\n-->\n\n## Handwritten\n",
      "## Contextrie\n\n- item\n  ```\n## Next\n  ```\n",
      "- item\n  ```\n## Contextrie\n  ```\n",
      "- x\n  ```\n  code\n\n```\n## Contextrie\n```\n",
    ]) {
      expect(() => placeSection(text, SECTION)).toThrow("is less indented than the code fence or HTML block opened on line");
    }
    // A consistently indented block is fine.
    const indented = "- item\n  ```\n  ## Contextrie\n\n  ```\n";
    expect(placeSection(indented, SECTION)).toEqual({ text: `${indented}\n${SECTION}`, found: false });
  });

  test("refuses when a block that directly follows HTML spans a blank line", () => {
    const divFence = "## Contextrie\n\nold\n\n<div>\n```\n</div>\n\n## Handwritten\n\nProse.\n\n```\nx\n```\n";
    expect(() => placeSection(divFence, SECTION)).toThrow(
      "line 8: the code fence or HTML block opened on line 6 directly follows HTML, so this blank line may or may not end it",
    );
    expect(() => placeSection("<div>\n<!--\n\n## Contextrie\n-->\n", SECTION)).toThrow("opened on line 2 directly follows HTML");
    // Closed before any blank line, both readings agree.
    const closed = "<details><summary>Example</summary>\n```\n## Contextrie\n```\n</details>\n";
    expect(placeSection(closed, SECTION)).toEqual({ text: `${closed}\n${SECTION}`, found: false });
  });

  test("counts a tab as indentation up to the next multiple of four columns", () => {
    // Tab-indented content reaches column 4, past a list fence opened at column 2.
    const tabbed = "- x\n  ```\n\tcode\n  ```\n";
    expect(placeSection(tabbed, SECTION)).toEqual({ text: `${tabbed}\n${SECTION}`, found: false });
    // A tab-indented line after a blank line is code, and spaces then a tab reach column 4 too, so `---` below is a thematic break.
    for (const code of ["\tfoo", "  \t# x"]) {
      expect(placeSection(`## Contextrie\n\nold\n\n${code}\n---\n\n## Next\nkept\n`, SECTION).text).toBe(`${SECTION}\n## Next\nkept\n`);
    }
    // A line holding only a tab is blank, so the underline after it has no paragraph to make a heading of.
    expect(placeSection("## Contextrie\n\nold\n\nstill old\n\t\n--------\n\n## Next\nkept\n", SECTION).text).toBe(
      `${SECTION}\n## Next\nkept\n`,
    );
  });

  test("a closing fence may be followed only by spaces and tabs", () => {
    // A trailing no-break space keeps the fence open, so the heading below is still code.
    const nbsp = "```\n```\u00a0\n## Contextrie\n```\n";
    expect(placeSection(nbsp, SECTION)).toEqual({ text: `${nbsp}\n${SECTION}`, found: false });
  });

  test("uses a lone carriage return as the line ending when the file does", () => {
    const once = placeSection("# T\rpara\r", SECTION).text;
    expect(once).toBe("# T\rpara\r\r## Contextrie\r\rGenerated.\r");
    const twice = placeSection(once, SECTION).text;
    expect(twice).toBe(once);
    expect(placeSection(twice, SECTION).text).toBe(once);
  });

  test("refuses a heading inside a code fence that opens on a list item's marker line", () => {
    const sample = "# T\n\n- ```md\n  ## Contextrie\n  ```\n  then run:\n  ```bash\n  contextrie mirror\n  ```\n\n## Usage\nkeep\n";
    expect(() => placeSection(sample, SECTION)).toThrow(
      "line 4: this line sits in the code fence that opens on the list item marker on line 3",
    );
    for (const text of [
      "1. ~~~\n   ## Contextrie\n   ~~~\n",
      "## Contextrie\n\nold\n\n- ```md\n  ## Usage\n  ```\n\n## Next\nkept\n",
      "## Contextrie\n\nold\n\n- ```\n  text\n  ---\n  ```\n",
    ]) {
      expect(() => placeSection(text, SECTION)).toThrow("sits in the code fence that opens on the list item marker");
    }
    // Other content is fine, and the fence closes at its closing line or when a less indented line ends the item.
    for (const before of ["- ```md\n  # code\n  ```\n\n", "- ```\n  code\n\n"]) {
      expect(placeSection(`${before}## Contextrie\nold\n`, SECTION)).toEqual({ text: `${before}${SECTION}`, found: true });
    }
  });

  test("refuses to place a section when the file ends inside an unclosed fence", () => {
    expect(() => placeSection("```\n## Contextrie\n", SECTION)).toThrow("unclosed code fence");
    expect(() => placeSection("## Contextrie\n\n```\n## Next\n", SECTION)).toThrow("unclosed code fence");
  });

  test("refuses to choose between several sections", () => {
    expect(() => placeSection("## Contextrie\na\n## Contextrie\nb\n", SECTION)).toThrow('found 2 "## Contextrie" sections');
  });

  test("appends a missing section after a blank line", () => {
    expect(placeSection("", SECTION).text).toBe(SECTION);
    expect(placeSection("Text", SECTION).text).toBe(`Text\n\n${SECTION}`);
    expect(placeSection("Text\n", SECTION).text).toBe(`Text\n\n${SECTION}`);
    expect(placeSection("Text\n\n", SECTION).text).toBe(`Text\n\n${SECTION}`);
  });

  test("keeps CRLF line endings and a byte order mark", () => {
    const crlf = "\uFEFF## Contextrie\r\nold\r\n## Next\r\n";
    const refreshed = placeSection(crlf, SECTION).text;
    expect(refreshed).toBe("\uFEFF## Contextrie\r\n\r\nGenerated.\r\n\r\n## Next\r\n");
    expect(placeSection(refreshed, SECTION).text).toBe(refreshed);
    expect(placeSection("Text\r\n", SECTION).text).toBe("Text\r\n\r\n## Contextrie\r\n\r\nGenerated.\r\n");
  });

  test("placing the same section twice changes nothing", () => {
    for (const text of ["", "Intro", "Intro\n## Contextrie\nold\n## Next\n", "## Contextrie\n"]) {
      const once = placeSection(text, SECTION).text;
      expect(placeSection(once, SECTION)).toEqual({ text: once, found: true });
    }
  });
});

describe("Mirror.refresh", () => {
  const nested = {
    ".contextrie": [
      "purpose: Root.",
      "entries:",
      "  - src/",
      "  - lib/",
      "mirror:",
      "  - AGENTS.md: true",
      "  - README.md: false",
    ].join("\n"),
    "AGENTS.md": "# Root agents\n\nHandwritten.\n",
    "README.md": "# Readme\n\n## Contextrie\n\nStale but disabled.\n",
    "src/.contextrie": "purpose: Source.\nentries:\n  - index.ts: Main class.\n  - catalog/\n",
    "src/AGENTS.md": "# Source agents\n\n## Contextrie\n\nStale.\n\n## Rules\n\nKeep me.\n",
    "src/index.ts": "",
    "src/catalog/.contextrie": "purpose: Catalog.\nentries: []\n",
    "src/catalog/AGENTS.md": "## Contextrie\n",
    "lib/AGENTS.md": "No record here.\n",
  };

  test("refreshes each recorded directory's enabled mirror file from its own record", async () => {
    const root = await fixture(nested);

    const result = await mirror(root).refresh();

    expect(result).toEqual({
      changes: [
        { path: "/AGENTS.md", record: "/", reason: "missing" },
        { path: "/src/AGENTS.md", record: "/src/", reason: "stale" },
        { path: "/src/catalog/AGENTS.md", record: "/src/catalog/", reason: "stale" },
      ],
      current: [],
      failures: [],
      diagnostics: [],
    });
    expect(await read(root, "AGENTS.md")).toBe(
      `# Root agents\n\nHandwritten.\n\n## Contextrie\n\n${NOTE}\n\nPurpose: Root.\n\nEntries:\n- \`src/\`\n- \`lib/\`\n`,
    );
    expect(await read(root, "src/AGENTS.md")).toBe(
      `# Source agents\n\n## Contextrie\n\n${NOTE}\n\nPurpose: Source.\n\nEntries:\n- \`index.ts\`: Main class.\n- \`catalog/\`\n\n## Rules\n\nKeep me.\n`,
    );
    expect(await read(root, "src/catalog/AGENTS.md")).toBe(`## Contextrie\n\n${NOTE}\n\nPurpose: Catalog.\n`);
    // A disabled mirror and a directory without a record are left alone.
    expect(await read(root, "README.md")).toBe(nested["README.md"]);
    expect(await read(root, "lib/AGENTS.md")).toBe(nested["lib/AGENTS.md"]);
  });

  test("a second refresh changes nothing and reports every file as current", async () => {
    const root = await fixture(nested);
    await mirror(root).refresh();
    const paths = ["AGENTS.md", "src/AGENTS.md", "src/catalog/AGENTS.md"];
    const before = await snapshot(root, paths);

    const result = await mirror(root).refresh();

    expect(result.changes).toEqual([]);
    expect(result.current).toEqual(["/AGENTS.md", "/src/AGENTS.md", "/src/catalog/AGENTS.md"]);
    expect(await snapshot(root, paths)).toEqual(before);
  });

  test("check mode reports stale and missing sections without writing", async () => {
    const root = await fixture(nested);
    const paths = Object.keys(nested);
    const before = await snapshot(root, paths);

    const result = await mirror(root).refresh({ check: true });

    expect(result.changes).toEqual([
      { path: "/AGENTS.md", record: "/", reason: "missing" },
      { path: "/src/AGENTS.md", record: "/src/", reason: "stale" },
      { path: "/src/catalog/AGENTS.md", record: "/src/catalog/", reason: "stale" },
    ]);
    expect(await snapshot(root, paths)).toEqual(before);

    await mirror(root).refresh();
    expect(await mirror(root).refresh({ check: true })).toMatchObject({ changes: [], failures: [] });
  });

  test("never creates a missing mirror file", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\nmirror:\n  - AGENTS.md: true\n" });

    expect(await mirror(root).refresh()).toEqual({ changes: [], current: [], failures: [], diagnostics: [] });
    expect(await Bun.file(join(root, "AGENTS.md")).exists()).toBe(false);
  });

  test("leaves ignored directories, ignored records and ignored mirror files untouched", async () => {
    const files = {
      ".contextrie": [
        "purpose: Root.",
        "entries: []",
        "mirror:",
        "  - AGENTS.md: true",
        "ignore:",
        '  - "generated/**"',
        '  - "docs/AGENTS.md"',
        '  - "notes/.contextrie"',
      ].join("\n"),
      "generated/.contextrie": "purpose: Generated.\nentries: []\n",
      "generated/AGENTS.md": "## Contextrie\n\nStale.\n",
      "docs/.contextrie": "purpose: Docs.\nentries: []\n",
      "docs/AGENTS.md": "## Contextrie\n\nStale.\n",
      // The record is ignored, so its directory is listed without a record and gets no section.
      "notes/.contextrie": "purpose: Notes.\nentries: []\n",
      "notes/AGENTS.md": "## Contextrie\n\nStale.\n",
    };
    const root = await fixture(files);

    const result = await mirror(root).refresh();

    expect(result).toEqual({ changes: [], current: [], failures: [], diagnostics: [] });
    expect(await read(root, "generated/AGENTS.md")).toBe(files["generated/AGENTS.md"]);
    expect(await read(root, "docs/AGENTS.md")).toBe(files["docs/AGENTS.md"]);
    expect(await read(root, "notes/AGENTS.md")).toBe(files["notes/AGENTS.md"]);
  });

  test("uses the last value when a mirror filename is listed more than once", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\nmirror:\n  - AGENTS.md: true\n  - AGENTS.md: false\n  - README.md: false\n  - README.md: true\n",
      "AGENTS.md": "agents\n",
      "README.md": "readme\n",
    });

    const result = await mirror(root).refresh();

    expect(result.changes).toEqual([{ path: "/README.md", record: "/", reason: "missing" }]);
    expect(await read(root, "AGENTS.md")).toBe("agents\n");
  });

  test("reports each failing path, leaves it untouched, and still refreshes the rest", async () => {
    const invalid = new Uint8Array([0x23, 0x20, 0xff, 0x0a]);
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries: []",
        "mirror:",
        "  - AGENTS.md: true",
        "  - nested/AGENTS.md: true",
      ].join("\n"),
      "AGENTS.md": "Fine.\n",
      "twice/.contextrie": "purpose: Twice.\nentries: []\n",
      "twice/AGENTS.md": "## Contextrie\na\n## Contextrie\nb\n",
      "fenced/.contextrie": "purpose: Fenced.\nentries: []\n",
      "fenced/AGENTS.md": "```\nunclosed\n",
      "commented/.contextrie": "purpose: Commented.\nentries: []\n",
      "commented/AGENTS.md": "<!--\n## Contextrie\nDisabled.\n",
      "binary/.contextrie": "purpose: Binary.\nentries: []\n",
      "binary/AGENTS.md": invalid,
      "locked/.contextrie": "purpose: Locked.\nentries: []\n",
      "locked/AGENTS.md": "Locked.\n",
      "linked/.contextrie": "purpose: Linked.\nentries: []\n",
      "target.md": "Link target.\n",
    });
    await symlink(join(root, "target.md"), join(root, "linked", "AGENTS.md"));
    await chmod(join(root, "locked", "AGENTS.md"), 0o444);

    const result = await mirror(root).refresh();

    expect(result.changes).toEqual([{ path: "/AGENTS.md", record: "/", reason: "missing" }]);
    expect(result.failures.map(({ path, record }) => [path, record])).toEqual([
      ["/.contextrie", "/"],
      ["/binary/AGENTS.md", "/binary/"],
      ["/commented/AGENTS.md", "/commented/"],
      ["/fenced/AGENTS.md", "/fenced/"],
      ["/linked/AGENTS.md", "/linked/"],
      ["/locked/AGENTS.md", "/locked/"],
      ["/twice/AGENTS.md", "/twice/"],
    ]);
    const messages = result.failures.map(({ message }) => message);
    expect(messages[0]).toBe('mirror filename "nested/AGENTS.md" must not contain "/"');
    expect(messages[1]).toContain("not valid UTF-8");
    expect(messages[2]).toContain("unclosed HTML block");
    expect(messages[3]).toContain("unclosed code fence");
    expect(messages[4]).toContain("not a regular file");
    expect(messages[5]).toStartWith("could not write:");
    expect(messages[6]).toContain('found 2 "## Contextrie" sections');
    expect(await read(root, "commented/AGENTS.md")).toBe("<!--\n## Contextrie\nDisabled.\n");
    expect(new Uint8Array(await readFile(join(root, "binary", "AGENTS.md")))).toEqual(invalid);
    expect(await read(root, "locked/AGENTS.md")).toBe("Locked.\n");
    expect(await read(root, "target.md")).toBe("Link target.\n");
  });

  test("passes load diagnostics through and refreshes the records that loaded", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\nmirror:\n  - AGENTS.md: true\n",
      "AGENTS.md": "",
      "broken/.contextrie": "purpose: [unclosed\n",
      "broken/AGENTS.md": "## Contextrie\n\nStale.\n",
    });

    const result = await mirror(root).refresh();

    expect(result.diagnostics.map(({ kind, path }) => [kind, path])).toEqual([["syntax", "/broken/.contextrie"]]);
    expect(result.changes).toEqual([{ path: "/AGENTS.md", record: "/", reason: "missing" }]);
    expect(await read(root, "broken/AGENTS.md")).toBe("## Contextrie\n\nStale.\n");
  });
});
