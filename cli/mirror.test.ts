import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./mirror.ts";
import type { CliIO } from "./types.ts";

const roots: string[] = [];

const fixture = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-cli-mirror-"));
  roots.push(root);
  await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries: []\nmirror:\n  - AGENTS.md: true\n");
  await writeFile(join(root, "AGENTS.md"), "# Agents\n");
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", ".contextrie"), "purpose: Source.\nentries: []\n");
  await writeFile(join(root, "src", "AGENTS.md"), "## Contextrie\n\nStale.\n");
  return root;
};

/** Collect output written through the CLI's IO. */
const capture = (): CliIO & { out: string[]; err: string[] } => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("contextrie mirror", () => {
  test("--help prints usage and exits 0", async () => {
    for (const flag of ["--help", "-h"]) {
      const io = capture();
      expect(await run([flag], io)).toBe(0);
      expect(io.out.join("")).toStartWith("Usage: contextrie mirror [--check] [--] [root]");
      expect(io.err).toEqual([]);
    }
  });

  test("usage errors exit 2", async () => {
    const unknown = capture();
    expect(await run(["--force"], unknown)).toBe(2);
    expect(unknown.err.join("")).toStartWith('contextrie mirror: unknown option "--force"');

    const extra = capture();
    expect(await run(["a", "b"], extra)).toBe(2);
    expect(extra.err.join("")).toStartWith("contextrie mirror: expected at most one root, got 2");

    const split = capture();
    expect(await run(["a", "--", "b"], split)).toBe(2);
    expect(split.err.join("")).toStartWith("contextrie mirror: expected at most one root, got 2");
  });

  test("arguments after -- are roots, like validate", async () => {
    const root = await fixture();
    const io = capture();
    expect(await run(["--check", "--", root], io)).toBe(1);
    expect(io.out.at(-1)).toBe("2 stale, 0 current.\n");

    // A root that starts with "-" works after --.
    const parent = await mkdtemp(join(tmpdir(), "contextrie-cli-mirror-"));
    roots.push(parent);
    await mkdir(join(parent, "-repo"));
    await writeFile(join(parent, "-repo", ".contextrie"), "purpose: Root.\nentries: []\nmirror:\n  - AGENTS.md: true\n");
    await writeFile(join(parent, "-repo", "AGENTS.md"), "# Agents\n");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "mirror", "--", "-repo"], {
      cwd: parent,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ stdout, stderr, code }).toEqual({
      stdout: "appended a section to /AGENTS.md from /.contextrie\n1 updated, 0 current.\n",
      stderr: "",
      code: 0,
    });
  });

  test("--check reports stale and missing sections, exits 1 and writes nothing", async () => {
    const root = await fixture();
    const io = capture();

    expect(await run(["--check", root], io)).toBe(1);

    expect(io.out).toEqual([
      "missing: /AGENTS.md has no section\n",
      "stale: /src/AGENTS.md differs from /src/.contextrie\n",
      "2 stale, 0 current.\n",
    ]);
    expect(io.err).toEqual([]);
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe("# Agents\n");
    expect(await readFile(join(root, "src", "AGENTS.md"), "utf8")).toBe("## Contextrie\n\nStale.\n");
  });

  test("refreshes, then reports nothing changed, and --check exits 0", async () => {
    const root = await fixture();

    const first = capture();
    expect(await run([root], first)).toBe(0);
    expect(first.out).toEqual([
      "appended a section to /AGENTS.md from /.contextrie\n",
      "refreshed /src/AGENTS.md from /src/.contextrie\n",
      "2 updated, 0 current.\n",
    ]);

    const second = capture();
    expect(await run([root], second)).toBe(0);
    expect(second.out).toEqual(["0 updated, 2 current.\n"]);

    const check = capture();
    expect(await run([root, "--check"], check)).toBe(0);
    expect(check.out).toEqual(["0 stale, 2 current.\n"]);
  });

  test("failures and load diagnostics go to stderr and exit 1", async () => {
    const root = await fixture();
    await chmod(join(root, "src", "AGENTS.md"), 0o444);
    await mkdir(join(root, "broken"));
    await writeFile(join(root, "broken", ".contextrie"), "- not a mapping\n");
    const io = capture();

    expect(await run([root], io)).toBe(1);

    expect(io.err).toHaveLength(2);
    expect(io.err[0]).toStartWith("/broken/.contextrie: not-mapping: ");
    expect(io.err[1]).toStartWith("/src/AGENTS.md: could not write: ");
    expect(io.out).toEqual(["appended a section to /AGENTS.md from /.contextrie\n", "1 updated, 0 current, 1 failed.\n"]);
  });

  test("is registered with the CLI dispatcher and defaults to the current directory", async () => {
    const root = await fixture();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "mirror", "--check"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

    expect(code).toBe(1);
    expect(stdout).toEndWith("2 stale, 0 current.\n");
  });
});
