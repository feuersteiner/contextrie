import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Contextrie } from "../src/index.ts";

const cli = join(import.meta.dir, "index.ts");
const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-cli-place-"));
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

/** Run `contextrie place` in a subprocess whose working directory is the repository root. */
const place = async (cwd: string, ...args: string[]) => {
  const child = Bun.spawn([process.execPath, cli, "place", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

const ROOT = ["purpose: Demo repository.", "entries:", "  - guide.md: Explains the refund deadline.", "  - policies/", ""].join(
  "\n",
);

const repo = (root = ROOT) =>
  fixture({
    ".contextrie": root,
    "guide.md": "# Guide\n",
    "policies/.contextrie": "purpose: Company rules on refunds.\nentries: []\n",
    "policies/rules.md": "Rules.\n",
  });

describe("contextrie place", () => {
  test("prints ranked suggestions with their reasons and exits 0", async () => {
    const root = await repo();

    const { stdout, stderr, code } = await place(root, "Refund", "deadline: 30 days");

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      [
        "/guide.md (score 2)",
        "  description: Explains the refund deadline.",
        "",
        "/policies/ (score 1)",
        "  purpose: Company rules on refunds.",
        "",
      ].join("\n"),
    );
  });

  test("reads the text from --file and accepts text after --", async () => {
    const root = await repo();
    await writeFile(join(root, "incoming.txt"), "A question about a refund deadline.\n");

    const fromFile = await place(root, "--file", "incoming.txt");
    const dashed = await place(root, "--", "--deadline");

    expect(fromFile.code).toBe(0);
    expect(fromFile.stdout).toStartWith("/guide.md (score 2)\n");
    expect(dashed.code).toBe(0);
    expect(dashed.stdout).toBe("/guide.md (score 1)\n  description: Explains the refund deadline.\n");
  });

  test("exits 1 when the --file cannot be read", async () => {
    const root = await repo();

    const { stdout, stderr, code } = await place(root, "--file", "missing.txt");

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toStartWith("contextrie place: missing.txt: ENOENT");
  });

  test("--json prints the full result, identical to the API", async () => {
    const root = await repo();

    const { stdout, code } = await place(root, "refund", "--json");
    // A repeated flag changes nothing; only options that take a value may not repeat.
    const repeated = await place(root, "--json", "refund", "--json");

    expect(code).toBe(0);
    expect(stdout).toBe(`${JSON.stringify(await new Contextrie(root).place("refund"), null, 2)}\n`);
    expect(repeated).toEqual({ stdout, stderr: "", code: 0 });
  });

  test("reports when suggestions were cut by the limit", async () => {
    const entries = ["purpose: Root.", "entries:"];
    const files: Record<string, string> = {};
    for (let index = 1; index <= 6; index += 1) {
      entries.push(`  - f${index}.md: Refund note.`);
      files[`f${index}.md`] = "";
    }
    const root = await fixture({ ...files, ".contextrie": `${entries.join("\n")}\n` });

    const { stdout, code } = await place(root, "refund");

    expect(code).toBe(0);
    expect(stdout).toEndWith("\n\nShowing 5 of 6 suggestions.\n");
  });

  test("exits 1 when nothing is suggested", async () => {
    const root = await repo();

    const text = await place(root, "unrelated words");
    const json = await place(root, "the", "--json");

    expect(text).toEqual({ stdout: "No destination to suggest.\n", stderr: "", code: 1 });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ words: [], suggestions: [], total: 0 });
  });

  test("--confirm remembers a destination that later suggestions for the source show first", async () => {
    const root = await repo();

    const confirmed = await place(root, "--confirm", "/policies/rules.md", "--source", "newsletter");
    const again = await place(root, "--source", "newsletter", "--confirm", "/policies/rules.md");
    const suggested = await place(root, "refund", "--source", "newsletter");

    expect(confirmed).toEqual({
      stdout: 'Remembered /policies/rules.md for source "newsletter" in /.contextrie.\n',
      stderr: "",
      code: 0,
    });
    expect(again).toEqual({
      stdout: '/policies/rules.md is already remembered for source "newsletter".\n',
      stderr: "",
      code: 0,
    });
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe(`${ROOT}sources:\n  newsletter: /policies/rules.md\n`);
    expect(suggested.code).toBe(0);
    expect(suggested.stdout).toStartWith(
      '/policies/rules.md (remembered, score 0)\n  remembered for source "newsletter"\n\n/guide.md (score 1)\n',
    );
  });

  test("--confirm --json prints the confirmation", async () => {
    const root = await repo();

    const { stdout, code } = await place(root, "--confirm", "/policies", "--source", "newsletter", "--json");

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      source: "newsletter",
      destination: "/policies/",
      changed: true,
      diagnostics: [],
    });
  });

  test("--confirm exits 1 for an invalid destination or a missing root record and changes nothing", async () => {
    const root = await repo();
    const empty = await fixture({ "notes.md": "" });

    const rooted = await place(root, "--confirm", "policies/", "--source", "newsletter");
    const missing = await place(root, "--confirm", "/gone/", "--source", "newsletter");
    const unrecorded = await place(empty, "--confirm", "/notes.md", "--source", "newsletter");

    expect(rooted).toEqual({
      stdout: "",
      stderr: 'contextrie place: Destination "policies/" is not repository-rooted: it must start with /\n',
      code: 1,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe(
      "contextrie place: Destination /gone/ is not a crawled directory or file: it is missing or ignored\n",
    );
    expect(unrecorded.code).toBe(1);
    expect(unrecorded.stderr).toBe(
      "contextrie place: Cannot remember the destination: there is no root record /.contextrie\n",
    );
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe(ROOT);
  });

  test("--confirm reports load problems elsewhere but still exits 0", async () => {
    const root = await fixture({ ".contextrie": ROOT, "guide.md": "", "policies/.contextrie": "purpose: [unclosed\n" });

    const { stdout, stderr, code } = await place(root, "--confirm", "/policies/", "--source", "newsletter");

    expect(code).toBe(0);
    expect(stdout).toBe('Remembered /policies/ for source "newsletter" in /.contextrie.\n');
    expect(stderr).toStartWith("contextrie place: /policies/.contextrie: syntax: ");
  });

  test("exits 1 and reports a remembered destination that cannot be used", async () => {
    const root = await repo(`${ROOT}sources:\n  newsletter: /gone/\n`);

    const { stdout, stderr, code } = await place(root, "refund", "--source", "newsletter");

    expect(code).toBe(1);
    expect(stdout).toStartWith("/guide.md (score 1)\n");
    expect(stderr).toBe(
      'contextrie place: /.contextrie: sources["newsletter"]: Destination /gone/ is not a crawled directory or file: it is missing or ignored\n',
    );
  });

  test("exits 1 and reports load problems even when destinations are suggested", async () => {
    const root = await fixture({ ".contextrie": ROOT, "guide.md": "", "broken/.contextrie": "purpose: [unclosed\n" });

    const { stdout, stderr, code } = await place(root, "refund");

    expect(code).toBe(1);
    expect(stdout).toStartWith("/guide.md (score 1)\n");
    expect(stderr).toStartWith("contextrie place: /broken/.contextrie: syntax: ");
  });

  test("exits 2 on a usage error", async () => {
    const root = await repo();
    const cases: [string[], string][] = [
      [[], "missing text"],
      [["  "], "missing text"],
      [["--source", "newsletter"], "missing text"],
      [["--"], "missing text"],
      [["refund", "--file", "incoming.txt"], "give the text as arguments or with --file, not both"],
      [["--confirm", "/policies/"], "--confirm needs --source"],
      [["refund", "--confirm", "/policies/", "--source", "s"], "--confirm takes no text or --file"],
      [["--file", "incoming.txt", "--confirm", "/policies/", "--source", "s"], "--confirm takes no text or --file"],
      [["refund", "--source"], "--source needs a value"],
      [["--file"], "--file needs a value"],
      [["--confirm"], "--confirm needs a value"],
      [["refund", "--source", ""], "--source needs a non-empty id"],
      [["refund", "--source", "a", "--source", "b"], "--source given twice"],
      [["--file", "a.txt", "--file", "b.txt"], "--file given twice"],
      [["--confirm", "/policies/", "--confirm", "/", "--source", "s"], "--confirm given twice"],
      [["refund", "--limit"], 'unknown option "--limit"'],
    ];

    for (const [args, message] of cases) {
      const { stdout, stderr, code } = await place(root, ...args);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toStartWith(`contextrie place: ${message}\n\nUsage: contextrie place <text>`);
    }
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe(ROOT);
  });

  test("--help prints usage and exits 0", async () => {
    const root = await repo();

    for (const flag of ["--help", "-h"]) {
      const { stdout, stderr, code } = await place(root, flag);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toStartWith("Usage: contextrie place <text> [--source <id>] [--json]\n");
    }
  });
});
