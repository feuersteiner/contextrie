import { YAML } from "bun";
import { describe, expect, test } from "bun:test";
import { addPointer, describeDirectory, describeFile } from "./describe.ts";

const lines = (...text: string[]) => `${text.join("\n")}\n`;

/** The parsed entries of record text. */
const entriesOf = (text: string): unknown[] => (YAML.parse(text) as { entries: unknown[] }).entries;

describe("describeFile", () => {
  test("appends a new entry after the last one and keeps every other line byte-for-byte", () => {
    const source = lines(
      "# Source record, maintained by hand.",
      "purpose: Implementation.   # trailing comment",
      "terms: [catalog,search]",
      "entries:",
      "  # Files first.",
      "  - index.ts:",
      "      description: Main class.",
      "      references:",
      "        - path: /README.md",
      "          why: Documents it.",
      "",
      "  - catalog/",
      "  # Trailing note about entries.",
      "",
      "mirror:   # not applied outside the root",
      "  - AGENTS.md: true",
    );

    const output = describeFile(source, "new.ts", "Adds a thing.");

    expect(output).toBe(
      lines(
        "# Source record, maintained by hand.",
        "purpose: Implementation.   # trailing comment",
        "terms: [catalog,search]",
        "entries:",
        "  # Files first.",
        "  - index.ts:",
        "      description: Main class.",
        "      references:",
        "        - path: /README.md",
        "          why: Documents it.",
        "",
        "  - catalog/",
        "  - new.ts: Adds a thing.",
        "  # Trailing note about entries.",
        "",
        "mirror:   # not applied outside the root",
        "  - AGENTS.md: true",
      ),
    );
  });

  test("replaces an existing string entry in place", () => {
    const source = lines("purpose: Docs.", "entries:", "  - a.md: Old.", "  - b.md: Keep.", "extra: kept");

    expect(describeFile(source, "a.md", "New.")).toBe(
      lines("purpose: Docs.", "entries:", "  - a.md: New.", "  - b.md: Keep.", "extra: kept"),
    );
  });

  test("updates an object entry, keeping references and existing terms unless new terms are given", () => {
    const source = lines(
      "purpose: Docs.",
      "entries:",
      "  - refunds.md:",
      "      terms: [money back]",
      "      description: Old.",
      "      references:",
      "        - path: /policies/refunds.md",
      "          why: The deadline comes from here.",
      "  - faq.md: Questions.",
    );

    const kept = describeFile(source, "refunds.md", "When a refund applies.");
    expect(kept).toBe(
      lines(
        "purpose: Docs.",
        "entries:",
        "  - refunds.md:",
        "      description: When a refund applies.",
        "      terms: [money back]",
        "      references:",
        "        - path: /policies/refunds.md",
        "          why: The deadline comes from here.",
        "  - faq.md: Questions.",
      ),
    );

    const replaced = describeFile(source, "refunds.md", "When a refund applies.", ["reimbursement", "money back"]);
    expect(entriesOf(replaced)[0]).toEqual({
      "refunds.md": {
        description: "When a refund applies.",
        terms: ["reimbursement", "money back"],
        references: [{ path: "/policies/refunds.md", why: "The deadline comes from here." }],
      },
    });

    const removed = describeFile(source, "refunds.md", "When a refund applies.", []);
    expect(entriesOf(removed)[0]).toEqual({
      "refunds.md": {
        description: "When a refund applies.",
        references: [{ path: "/policies/refunds.md", why: "The deadline comes from here." }],
      },
    });
  });

  test("writes terms in object form and collapses an entry with only a description to a string", () => {
    const source = lines("purpose: Docs.", "entries:", "  - a.md:", "      description: Old.", "      terms: [x]");

    expect(describeFile(source, "a.md", "New.", ["first", "second term"])).toBe(
      lines("purpose: Docs.", "entries:", "  - a.md:", "      description: New.", "      terms: [first, second term]"),
    );
    expect(describeFile(source, "a.md", "New.", [])).toBe(lines("purpose: Docs.", "entries:", "  - a.md: New."));
  });

  test("turns an empty or null entries value into a block sequence, keeping a trailing comment", () => {
    expect(describeFile(lines("purpose: Docs.", "entries: []  # none yet"), "a.md", "A.")).toBe(
      lines("purpose: Docs.", "entries: # none yet", "  - a.md: A."),
    );
    expect(describeFile(lines("purpose: Docs.", "entries:", "other: 1"), "a.md", "A.")).toBe(
      lines("purpose: Docs.", "entries:", "  - a.md: A.", "other: 1"),
    );
  });

  test("adds an entries key when the record has none", () => {
    expect(describeFile("purpose: Docs.", "a.md", "A.")).toBe("purpose: Docs.\nentries:\n  - a.md: A.");
    expect(describeFile(lines("purpose: Docs.", "# end"), "a.md", "A.")).toBe(
      lines("purpose: Docs.", "# end", "entries:", "  - a.md: A."),
    );
  });

  test("follows the existing item indentation, including items at column 0", () => {
    expect(describeFile(lines("purpose: Docs.", "entries:", "- a.md: A.", "# between", "- b.md: B."), "c.md", "C.")).toBe(
      lines("purpose: Docs.", "entries:", "- a.md: A.", "# between", "- b.md: B.", "- c.md: C."),
    );
    expect(describeFile(lines("purpose: Docs.", "entries:", "    - a.md: A."), "a.md", "New.", ["t"])).toBe(
      lines("purpose: Docs.", "entries:", "    - a.md:", "        description: New.", "        terms: [t]"),
    );
  });

  test("quotes descriptions, names and terms that would not read back as the same string", () => {
    const source = lines("purpose: Docs.", "entries: []");
    const cases = [
      "Refunds: when they apply.",
      "Uses # as a marker.",
      "- starts with a dash",
      "true",
      "42",
      "  padded  ",
      'Says "hi".',
      "Line one\nline two",
      "ends with a colon:",
    ];
    for (const description of cases) {
      const output = describeFile(source, "#notes: a.md", description, ["a, b", "[x]", "plain"]);
      expect(entriesOf(output)).toEqual([
        { "#notes: a.md": { description, terms: ["a, b", "[x]", "plain"] } },
      ]);
    }
    expect(describeFile(source, "a.md", "Explains A, B and C.")).toBe(
      lines("purpose: Docs.", "entries:", "  - a.md: Explains A, B and C."),
    );
  });

  test("replaces an entry whose block scalar has lines starting with #", () => {
    const source = lines(
      "purpose: Docs.",
      "entries:",
      "  - a.md:",
      "      description: |",
      "        Text.",
      "        # Part of the description, not a comment.",
      "  # A comment between entries stays.",
      "  - b.md: B.",
    );

    expect(describeFile(source, "a.md", "New.")).toBe(
      lines("purpose: Docs.", "entries:", "  - a.md: New.", "  # A comment between entries stays.", "  - b.md: B."),
    );
  });

  test("keeps a leading byte order mark and finds the first key after it", () => {
    expect(describeFile("﻿entries: []\npurpose: Docs.\n", "a.md", "A.")).toBe(
      "﻿entries:\n  - a.md: A.\npurpose: Docs.\n",
    );
    expect(addPointer("﻿entries:\n  - a.md: A.\n", "src")).toBe("﻿entries:\n  - a.md: A.\n  - src/\n");
  });

  test("keeps CRLF line endings", () => {
    const source = "purpose: Docs.\r\nentries:\r\n  - a.md: A.\r\n";

    expect(describeFile(source, "b.md", "B.")).toBe("purpose: Docs.\r\nentries:\r\n  - a.md: A.\r\n  - b.md: B.\r\n");
  });

  test("refuses layouts it cannot edit safely", () => {
    expect(() => describeFile(lines("purpose: Docs.", "entries: [a.md, b/]"), "c.md", "C.")).toThrow(
      "cannot edit this record safely: entries is written in flow style; edit it by hand",
    );
    expect(() => describeFile(lines("purpose: Docs.", "entries:", "  [a.md, b/]"), "c.md", "C.")).toThrow(
      "cannot edit this record safely: entries is not a block sequence; edit it by hand",
    );
    expect(() => describeFile(lines("purpose: Docs.", "entries:", "  - a.md: A.", "  - a.md: Again."), "a.md", "New.")).toThrow(
      '"a.md" is listed more than once',
    );
    expect(() => describeFile(lines("purpose: Docs.", "entries:", "  - a.md: A.", "    b.md: B."), "a.md", "New.")).toThrow(
      '"a.md" shares an entry mapping with other names',
    );
    expect(() => describeFile(lines('"entries": []', "purpose: Docs."), "a.md", "A.")).toThrow(
      "the entries key is not written as `entries:`",
    );
    expect(() => describeFile(lines("purpose: Docs.", "entries: a.md"), "a.md", "A.")).toThrow(
      "cannot edit this record safely: entries is not a sequence",
    );
    expect(() => describeFile("- not a mapping\n", "a.md", "A.")).toThrow("the top level is not a mapping");
  });
});

describe("addPointer", () => {
  test("appends a directory pointer once", () => {
    const source = lines("purpose: Root.", "entries:", "  - README.md: Overview.");
    const output = addPointer(source, "src");

    expect(output).toBe(lines("purpose: Root.", "entries:", "  - README.md: Overview.", "  - src/"));
    expect(addPointer(output, "src")).toBe(output);
  });
});

describe("describeDirectory", () => {
  test("creates a record with a purpose, optional terms and empty entries", () => {
    expect(describeDirectory(undefined, "Support docs.")).toBe(lines("purpose: Support docs.", "entries: []"));
    expect(describeDirectory(undefined, "Support: docs.", ["help", "faq"])).toBe(
      lines('purpose: "Support: docs."', "terms: [help, faq]", "entries: []"),
    );
  });

  test("replaces the purpose and terms and keeps the rest of the record", () => {
    const source = lines(
      "# Docs record.",
      "purpose: >",
      "  Old folded",
      "  purpose.",
      "",
      "# Terms below.",
      "terms:",
      "  - old",
      "entries:",
      "  - a.md: A.",
    );

    expect(describeDirectory(source, "New purpose.", ["new"])).toBe(
      lines("# Docs record.", "purpose: New purpose.", "", "# Terms below.", "terms: [new]", "entries:", "  - a.md: A."),
    );
    expect(describeDirectory(source, "New purpose.")).toBe(
      lines("# Docs record.", "purpose: New purpose.", "", "# Terms below.", "terms:", "  - old", "entries:", "  - a.md: A."),
    );
    expect(describeDirectory(source, "New purpose.", [])).toBe(
      lines("# Docs record.", "purpose: New purpose.", "", "# Terms below.", "entries:", "  - a.md: A."),
    );
  });

  test("replaces a block scalar purpose including its lines that start with #", () => {
    expect(describeDirectory(lines("purpose: |", "  Text.", "  # not a comment", "", "# Real comment.", "entries: []"), "New.")).toBe(
      lines("purpose: New.", "", "# Real comment.", "entries: []"),
    );
  });

  test("keeps a leading byte order mark and replaces the purpose after it", () => {
    expect(describeDirectory("﻿purpose: P.\nentries: []\n", "New.", ["t"])).toBe(
      "﻿purpose: New.\nterms: [t]\nentries: []\n",
    );
  });

  test("inserts a missing purpose before the first key and missing terms after the purpose", () => {
    expect(describeDirectory(lines("# Header.", "entries: []"), "Docs.", ["x"])).toBe(
      lines("# Header.", "purpose: Docs.", "terms: [x]", "entries: []"),
    );
  });

  test("refuses an edit that does not read back as intended, such as a duplicated key", () => {
    expect(() => describeDirectory(lines("purpose: First.", "purpose: Second.", "entries: []"), "New.")).toThrow(
      "cannot edit this record safely: the edit did not read back as intended; edit it by hand",
    );
    expect(() => describeDirectory(lines('"purpose": Quoted.', "entries: []"), "New.")).toThrow(
      "the purpose key is not written as `purpose:`",
    );
  });

  test("returns the same text when nothing changes", () => {
    const source = lines("purpose: Docs.", "entries: []");

    expect(describeDirectory(source, "Docs.")).toBe(source);
  });
});
