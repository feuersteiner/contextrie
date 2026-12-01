import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "./index.ts";
import type { CliIO } from "./types.ts";
import { run } from "./validate.ts";

const roots: string[] = [];

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-cli-validate-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  }
  return root;
};

/** Collect output written through the CLI's IO. */
const capture = (): CliIO & { out: () => string; err: () => string } => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
};

const selfReference = {
  ".contextrie": "purpose: Root.\nentries:\n  - a.md:\n      description: A.\n      references: [{path: /a.md}]\n",
  "a.md": "",
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("contextrie validate", () => {
  test("exits 0 and prints a summary when there are no findings", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Root.\nentries:\n  - README.md: Overview.\n  - src/\n",
      "README.md": "",
      "src/.contextrie": "purpose: Source.\nentries: []\n",
    });
    const io = capture();

    expect(await run([root], io)).toBe(0);
    expect(io.out()).toBe("Checked 2 records: no findings.\n");
    expect(io.err()).toBe("");
  });

  test("prints one line per finding with its record file and exits 1", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Root.",
        "entries:",
        "  - gone.md: Missing.",
        "  - a.md:",
        "      description: A.",
        "      references: [{path: /b.md}]",
        "  - b.md:",
        "      description: B.",
        "      references: [{path: /a.md}]",
      ].join("\n"),
      "a.md": "",
      "b.md": "",
      "bad/.contextrie": "purpose: [unclosed\n",
    });
    const io = capture();

    expect(await run([root], io)).toBe(1);
    const output = io.out().split("\n");
    expect(output[0]).toStartWith("/bad/.contextrie: syntax /bad/.contextrie: ");
    expect(output.slice(1)).toEqual([
      "/.contextrie: missing-target /gone.md: entry /gone.md does not exist",
      "/.contextrie: cycle /a.md: circular reference: /a.md → /b.md → /a.md",
      "Checked 1 record: 3 findings, including 1 cycle.",
      "",
    ]);
    expect(io.err()).toBe("");
  });

  test("exits 1 when a cycle is the only finding", async () => {
    const root = await fixture(selfReference);
    const io = capture();

    expect(await run([root], io)).toBe(1);
    expect(io.out()).toBe(
      "/.contextrie: cycle /a.md: circular reference: /a.md → /a.md\nChecked 1 record: 1 finding, including 1 cycle.\n",
    );
  });

  test("reports a root that cannot be read as a finding", async () => {
    const root = join(await fixture({}), "missing");
    const io = capture();

    expect(await run([root], io)).toBe(1);
    expect(io.out()).toStartWith("/.contextrie: unreadable /: ");
    expect(io.out()).toEndWith("Checked 0 records: 1 finding.\n");
  });

  test("prints usage and exits 0 for --help", async () => {
    for (const args of [["--help"], ["-h"], ["somewhere", "--help"]]) {
      const io = capture();
      expect(await run(args, io)).toBe(0);
      expect(io.out()).toStartWith("Usage: contextrie validate [root]\n");
      expect(io.err()).toBe("");
    }
  });

  test("exits 2 on an unknown option or more than one root", async () => {
    const cases: [string[], string][] = [
      [["--json"], 'contextrie validate: unknown option "--json"'],
      [["-x", "."], 'contextrie validate: unknown option "-x"'],
      [["a", "b"], "contextrie validate: expected at most one root, found 2"],
    ];
    for (const [args, message] of cases) {
      const io = capture();
      expect(await run(args, io)).toBe(2);
      expect(io.out()).toBe("");
      expect(io.err()).toStartWith(`${message}\n\nUsage: contextrie validate [root]\n`);
    }
  });

  test("is registered with the dispatcher", async () => {
    const root = await fixture(selfReference);
    const io = capture();

    expect(await main(["validate", root], io)).toBe(1);
    expect(io.out()).toContain("circular reference: /a.md → /a.md");
  });

  test("validates the current directory by default and sets the process exit code", async () => {
    const clean = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n" });
    const cyclic = await fixture(selfReference);
    const exitCode = async (cwd: string) =>
      Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "validate"], { cwd, stdout: "ignore", stderr: "ignore" })
        .exited;

    expect(await exitCode(clean)).toBe(0);
    expect(await exitCode(cyclic)).toBe(1);
  });
});
