import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Contextrie } from "../src/index.ts";

const cli = join(import.meta.dir, "index.ts");
const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-cli-find-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Run `contextrie find` in a subprocess whose working directory is the repository root. */
const find = async (cwd: string, ...args: string[]) => {
  const child = Bun.spawn([process.execPath, cli, "find", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

const repo = () =>
  fixture({
    ".contextrie": [
      "purpose: Demo repository.",
      "entries:",
      "  - guide.md:",
      "      description: Explains the refund deadline.",
      "      references:",
      "        - path: /policy.md",
      "          why: The deadline comes from the policy.",
      "  - policy.md: Company rules.",
      "",
    ].join("\n"),
    "guide.md": "# Guide\nAsk for a refund within 30 days.\n",
    "policy.md": "Rules.\n",
  });

describe("contextrie find", () => {
  test("prints ranked candidates with reasons and passages and exits 0", async () => {
    const root = await repo();

    const { stdout, stderr, code } = await find(root, "refund");

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      [
        "/guide.md (score 4)",
        "  description: Explains the refund deadline.",
        "  content: 1 matching line",
        "    2: Ask for a refund within 30 days.",
        "",
        "/policy.md (score 2)",
        "  reference from /guide.md: The deadline comes from the policy.",
        "",
      ].join("\n"),
    );
  });

  test("joins several arguments into one query and accepts a query after --", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n", "a.md": "--flag and refund\n" });

    const joined = await find(root, "missing", "refund");
    const dashed = await find(root, "--", "--flag");

    expect(joined.code).toBe(0);
    expect(joined.stdout).toStartWith("/a.md (score 1)\n");
    expect(dashed.code).toBe(0);
    expect(dashed.stdout).toBe("/a.md (score 1)\n  content: 1 matching line\n    1: --flag and refund\n");
  });

  test("--json prints the full result, identical on every run and to the API", async () => {
    const root = await repo();

    const first = await find(root, "refund", "--json");
    const second = await find(root, "--json", "refund");

    expect(first.code).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(first.stdout).toBe(`${JSON.stringify(await new Contextrie(root).find("refund"), null, 2)}\n`);
  });

  test("reports when candidates were cut by the limit", async () => {
    const files: Record<string, string> = { ".contextrie": "purpose: Root.\nentries: []\n" };
    for (let index = 10; index < 31; index += 1) files[`f${index}.md`] = "refund\n";
    const root = await fixture(files);

    const { stdout, code } = await find(root, "refund");

    expect(code).toBe(0);
    expect(stdout).toEndWith("\n\nShowing 20 of 21 candidates.\n");
  });

  test("exits 1 when nothing matches", async () => {
    const root = await repo();

    const text = await find(root, "nonexistent");
    const json = await find(root, "nonexistent", "--json");

    expect(text).toEqual({ stdout: 'No candidates for "nonexistent".\n', stderr: "", code: 1 });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ candidates: [], total: 0 });
  });

  test("exits 1 and reports load problems even when candidates are found", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries: []\n",
      "broken/.contextrie": "purpose: [unclosed\n",
      "a.md": "refund\n",
    });

    const { stdout, stderr, code } = await find(root, "refund");

    expect(code).toBe(1);
    expect(stdout).toStartWith("/a.md (score 1)\n");
    expect(stderr).toStartWith("contextrie find: /broken/.contextrie: syntax: ");
  });

  test("exits 1 for any load diagnostic, such as an invalid root setting", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\nignore: dist\n", "a.md": "refund\n" });

    const { stdout, stderr, code } = await find(root, "refund");

    expect(code).toBe(1);
    expect(stdout).toStartWith("/a.md (score 1)\n");
    expect(stderr).toBe("contextrie find: /.contextrie: invalid-setting: ignore must be a sequence, found \"dist\"; ignoring it\n");
  });

  test("keeps multi-line record text and passages on one line in text output and unchanged in JSON", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries:",
        "  - a.md:",
        "      description: |",
        "        Refund rules.",
        "        /fake.md (score 99)",
        "      references:",
        "        - path: /b.md",
        "          why: |-",
        "            Refund deadline.",
        "              /fake.md (score 98)",
        "",
      ].join("\n"),
      "a.md": "",
      "b.md": "\tindented\rrefund   here\n",
    });

    const text = await find(root, "refund");
    const json = JSON.parse((await find(root, "refund", "--json")).stdout);

    expect(text.code).toBe(0);
    expect(text.stdout).toBe(
      [
        "/a.md (score 3)",
        "  description: Refund rules. /fake.md (score 99)",
        "",
        "/b.md (score 3)",
        "  reference from /a.md: Refund deadline. /fake.md (score 98)",
        "  content: 1 matching line",
        "    1: indented refund here",
        "",
      ].join("\n"),
    );
    expect(json.candidates[0].reasons[0].text).toBe("Refund rules.\n/fake.md (score 99)\n");
    expect(json.candidates[1].reasons[0].why).toBe("Refund deadline.\n  /fake.md (score 98)");
    expect(json.candidates[1].passages[0].text).toBe("\tindented\rrefund   here");
  });

  // Root can read any file, so the permission fixture only works for other users.
  test.skipIf(process.getuid?.() === 0)("exits 1 and reports files that cannot be read", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n", "a.md": "refund\n", "locked.md": "refund\n" });
    await chmod(join(root, "locked.md"), 0o000);

    const text = await find(root, "refund");
    const json = await find(root, "refund", "--json");

    expect(text.code).toBe(1);
    expect(text.stdout).toStartWith("/a.md (score 1)\n");
    expect(text.stderr).toStartWith("contextrie find: /locked.md: EACCES");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout).errors).toMatchObject([{ path: "/locked.md" }]);
  });

  test("exits 2 on a missing or empty query and on an unknown option", async () => {
    const root = await repo();

    for (const args of [[], ["  "], ["--json"], ["--"]]) {
      const { stdout, stderr, code } = await find(root, ...args);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toStartWith("contextrie find: missing query\n\nUsage: contextrie find <query> [--json]");
    }
    const unknown = await find(root, "refund", "--limit");
    expect(unknown.code).toBe(2);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toStartWith('contextrie find: unknown option "--limit"\n');
  });

  test("--help prints usage and exits 0", async () => {
    const root = await repo();

    for (const flag of ["--help", "-h"]) {
      const { stdout, stderr, code } = await find(root, flag);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toStartWith("Usage: contextrie find <query> [--json]\n");
    }
  });
});
