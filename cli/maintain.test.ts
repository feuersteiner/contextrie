import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "./index.ts";
import { run } from "./maintain.ts";
import type { CliIO } from "./types.ts";

const roots: string[] = [];

/** Git for fixtures, isolated from the user's configuration and hooks. */
const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout;
};

const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-cli-maintain-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
};

/** Run `contextrie maintain` in process and collect its output. */
const maintain = async (...args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = { stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await run(args, io);
  return { code, stdout: out.join(""), stderr: err.join("") };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("contextrie maintain", () => {
  test("exits 0 when there are no findings", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries:\n  - a.md: A.\n", "a.md": "" });

    expect(await maintain("--root", root, "--no-git")).toEqual({ code: 0, stdout: "No findings.\n", stderr: "" });
  });

  test("prints findings with the record to edit and exits 1", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries:\n  - gone.md: Gone.\n", "new.md": "", "docs/x.md": "" });

    expect(await maintain("--root", root, "--no-git")).toEqual({
      code: 1,
      stdout: [
        "/docs/.contextrie: missing-record /docs/: no .contextrie record describes this directory",
        "/.contextrie: added /docs/: no entry points to this directory",
        "/.contextrie: deleted /gone.md: the entry names a file that is not on disk; remove or update it",
        "/.contextrie: added /new.md: no entry describes this file",
        "4 findings, 0 diagnostics.",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  test("prints diagnostics to stderr and exits 1 outside a git repository", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n" });

    const { code, stdout, stderr } = await maintain("--root", root);

    expect(code).toBe(1);
    expect(stdout).toBe("0 findings, 1 diagnostic.\n");
    expect(stderr).toMatch(/^contextrie maintain: git \/: .*is not inside a git work tree.*; moves and edits were not checked\n$/);
  });

  test("--json prints the result", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n", "a.md": "" });

    const { code, stdout } = await maintain("--json", "--no-git", "--root", root);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      findings: [{ kind: "added", path: "/a.md", record: "/", message: "no entry describes this file" }],
      diagnostics: [],
    });
  });

  test("exits 1 with the error when the check fails", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n" });
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "fixture");
    // Remove the base tree object: the commit still resolves, but diffing against it fails.
    const tree = (await git(root, "rev-parse", "HEAD^{tree}")).trim();
    await rm(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    const { code, stdout, stderr } = await maintain("--root", root);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toStartWith("contextrie maintain: git diff failed in ");
  });

  test("exits 2 for usage errors", async () => {
    const cases = [
      ["--bogus"],
      ["--since"],
      ["extra"],
      ["--description", "Text."],
      ["--since", "HEAD~1", "--no-git"],
      ["describe"],
      ["describe", "/a.md"],
      ["describe", "/a.md", "--description", "  "],
      ["describe", "a.md", "--description", "A."],
      ["describe", "/a.md", "/b.md", "--description", "A."],
      ["describe", "/a.md", "--description", "A.", "--json"],
    ];
    for (const args of cases) {
      const { code, stdout, stderr } = await maintain(...args);
      expect({ args, code, stdout }).toEqual({ args, code: 2, stdout: "" });
      expect(stderr).toEndWith("Run `contextrie maintain --help` for usage.\n");
    }
  });

  test("--help prints usage and exits 0", async () => {
    const { code, stdout, stderr } = await maintain("--help");

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("contextrie maintain describe <path> --description <text> [--terms <a,b>] [--root <dir>]");
  });

  test("is registered with the dispatcher", async () => {
    const out: string[] = [];
    const code = await main(["maintain", "--help"], { stdout: (text) => out.push(text), stderr: () => {} });

    expect(code).toBe(0);
    expect(out.join("")).toContain("Usage:\n  contextrie maintain");
  });
});

describe("contextrie maintain with an unreadable root", () => {
  test("reports only the load problem, not a git failure", async () => {
    const root = join(await fixture({}), "missing");

    const { code, stdout, stderr } = await maintain("--root", root);

    expect(code).toBe(1);
    expect(stdout).toBe("0 findings, 1 diagnostic.\n");
    expect(stderr).toStartWith("contextrie maintain: unreadable /: ");
    expect(stderr).not.toContain("moves and edits were not checked");
  });
});

describe("contextrie maintain describe", () => {
  test("refuses a directory whose parent record failed to load and writes nothing", async () => {
    const root = await fixture({ ".contextrie": "purpose: [unclosed\n", "docs/guide.md": "" });

    const { code, stdout, stderr } = await maintain("describe", "/docs/", "--description", "Guides.", "--root", root);

    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
    expect(stderr).toStartWith(
      "contextrie maintain describe: /.contextrie cannot be edited until this load problem is fixed: ",
    );
    expect(await Bun.file(join(root, "docs/.contextrie")).exists()).toBe(false);
  });

  test("writes the description and terms, then reports no change on a repeat", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\n# Keep me.\nentries:\n  - a.md: A.\n", "a.md": "", "b.md": "" });

    expect(await maintain("describe", "/b.md", "--description", "Adds B.", "--terms", "one, two,", "--root", root)).toEqual({
      code: 0,
      stdout: "Wrote /.contextrie\n",
      stderr: "",
    });
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe(
      "purpose: Root.\n# Keep me.\nentries:\n  - a.md: A.\n  - b.md:\n      description: Adds B.\n      terms: [one, two]\n",
    );
    expect(await maintain("describe", "/b.md", "--description", "Adds B.", "--root", root)).toEqual({
      code: 0,
      stdout: "No change: /b.md already has this description.\n",
      stderr: "",
    });
    expect(await maintain("describe", "/b.md", "--description", "Adds B.", "--terms", "", "--root", root)).toMatchObject({ code: 0 });
    expect(await readFile(join(root, ".contextrie"), "utf8")).toBe("purpose: Root.\n# Keep me.\nentries:\n  - a.md: A.\n  - b.md: Adds B.\n");
    expect(await maintain("--root", root, "--no-git")).toMatchObject({ code: 0 });
  });

  test("exits 1 when the path cannot be described", async () => {
    const root = await fixture({ ".contextrie": "purpose: Root.\nentries: []\n" });

    expect(await maintain("describe", "/missing.md", "--description", "X.", "--root", root)).toEqual({
      code: 1,
      stdout: "",
      stderr: "contextrie maintain describe: /missing.md is not a crawled file: it does not exist or is ignored\n",
    });
  });
});
