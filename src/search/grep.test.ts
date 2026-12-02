import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { grep } from "./grep.ts";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string | Uint8Array>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-grep-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("grep", () => {
  test("returns every matching line with its 1-based number, in file order, for a literal case-sensitive string", async () => {
    const root = await fixture({
      "b.md": "refund policy\r\nRefund Policy\r\nno match\r\nrefund again\r\n",
      "a.md": "nothing here\n",
      "c.md": "x.refund",
    });

    const result = await grep(root, ["/b.md", "/a.md", "/c.md"], "refund");

    expect(result).toEqual({
      matches: [
        {
          path: "/b.md",
          passages: [
            { line: 1, text: "refund policy" },
            { line: 4, text: "refund again" },
          ],
        },
        { path: "/c.md", passages: [{ line: 1, text: "x.refund" }] },
      ],
      skipped: [],
      errors: [],
    });
  });

  test("a string pattern is literal, not a regular expression", async () => {
    const root = await fixture({ "a.md": "see /docs/a.md\nsee /docs/aXmd\n" });

    const result = await grep(root, ["/a.md"], "/docs/a.md");

    expect(result.matches).toEqual([{ path: "/a.md", passages: [{ line: 1, text: "see /docs/a.md" }] }]);
  });

  test("tests a RegExp on each line and ignores its global and sticky flags", async () => {
    const root = await fixture({ "a.md": "Refund\nrefund\nREFUND\nnone\n" });

    for (const pattern of [/refund/i, /refund/gi, /refund/iy]) {
      const result = await grep(root, ["/a.md"], pattern);
      expect(result.matches[0]?.passages.map(({ line }) => line)).toEqual([1, 2, 3]);
    }
  });

  test("a trailing line break does not add an empty last line", async () => {
    const root = await fixture({ "a.md": "one\n\nthree\n", "empty.md": "" });

    const result = await grep(root, ["/a.md", "/empty.md"], /^/);

    expect(result.matches).toEqual([
      {
        path: "/a.md",
        passages: [
          { line: 1, text: "one" },
          { line: 2, text: "" },
          { line: 3, text: "three" },
        ],
      },
    ]);
  });

  test("skips a file with a NUL byte in its first 8000 bytes as binary", async () => {
    const late = new Uint8Array(8002).fill(0x61);
    late[8000] = 0;
    const root = await fixture({
      "image.png": new Uint8Array([0x89, 0x50, 0x00, 0x72, 0x65, 0x66, 0x75, 0x6e, 0x64]),
      "late.txt": late,
    });

    const result = await grep(root, ["/image.png", "/late.txt"], "a");

    expect(result.skipped).toEqual([{ path: "/image.png", reason: "binary" }]);
    expect(result.matches.map(({ path }) => path)).toEqual(["/late.txt"]);
  });

  test("skips files larger than 1 MiB", async () => {
    const root = await fixture({
      "limit.txt": `${"a".repeat(1_048_575)}\n`,
      "over.txt": `${"a".repeat(1_048_576)}\n`,
    });

    const result = await grep(root, ["/limit.txt", "/over.txt"], "a");

    expect(result.skipped).toEqual([{ path: "/over.txt", reason: "too-large" }]);
    expect(result.matches.map(({ path }) => path)).toEqual(["/limit.txt"]);
  });

  test("never follows a symbolic link", async () => {
    const root = await fixture({ "real.md": "refund\n" });
    await symlink(join(root, "real.md"), join(root, "link.md"));

    const result = await grep(root, ["/link.md", "/real.md"], "refund");

    expect(result.skipped).toEqual([{ path: "/link.md", reason: "not-regular" }]);
    expect(result.matches.map(({ path }) => path)).toEqual(["/real.md"]);
  });

  test("reports files that cannot be read with their path and keeps searching", async () => {
    const root = await fixture({ "a.md": "refund\n" });

    const result = await grep(root, ["/missing.md", "/../outside.md", "/a.md"], "refund");

    expect(result.matches.map(({ path }) => path)).toEqual(["/a.md"]);
    expect(result.errors.map(({ path }) => path)).toEqual(["/missing.md", "/../outside.md"]);
    expect(result.errors[0]?.message).toContain("ENOENT");
    expect(result.errors[1]?.message).toBe("Path escapes the repository root: /../outside.md");
  });
});
