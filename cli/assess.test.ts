import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Fetch } from "judgy";
import { Contextrie } from "../src/index.ts";
import { run } from "./assess.ts";
import type { CliIO } from "./types.ts";

const cli = join(import.meta.dir, "index.ts");
const roots: string[] = [];
let savedKey: string | undefined;
let networkGuard: ReturnType<typeof spyOn> | undefined;

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-cli-assess-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
};

beforeEach(() => {
  savedKey = process.env.TYPESAFE_AI_API_KEY;
  process.env.TYPESAFE_AI_API_KEY = "test-key";
  // Every test injects its own fetch; reaching the global one would be a live call, so it fails instead.
  networkGuard = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in tests"));
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env.TYPESAFE_AI_API_KEY;
  else process.env.TYPESAFE_AI_API_KEY = savedKey;
  networkGuard?.mockRestore();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * A fake Jev endpoint: every bool question is answered under its wire key (`q0`, `q1`, …) as `{ type: "noul", noul }`.
 * `answer` maps the request's state to that probability, or to a whole Response.
 */
const fakeJev = (answer: (state: string) => number | Response) => {
  const states: string[] = [];
  const models: string[] = [];
  const fetch: Fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; state: string; questions: Record<string, unknown> };
    states.push(body.state);
    models.push(body.model);
    const result = answer(body.state);
    if (result instanceof Response) return result;
    const answers = Object.fromEntries(Object.keys(body.questions).map((key) => [key, { type: "noul", noul: result }]));
    return Response.json({ answers });
  };
  return { fetch, states, models };
};

/** Run the command in-process against `cwd`, collecting its output. */
const assess = async (cwd: string, fetch: Fetch, ...args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = { stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await run(args, io, { cwd, fetch });
  return { stdout: out.join(""), stderr: err.join(""), code };
};

const repo = (extra: Record<string, string> = {}) =>
  fixture({
    ".contextrie": [
      "purpose: Demo.",
      "entries:",
      "  - guide.md:",
      "      description: Explains the refund deadline.",
      "      references:",
      "        - path: /policy.md",
      "          why: The deadline comes from the policy.",
      "  - policy.md: Company rules.",
      "  - help/",
      "",
    ].join("\n"),
    "help/.contextrie": "purpose: Help pages.\nreferences:\n  - path: /policy.md\nentries: []\n",
    "guide.md": "# Guide\nAsk for a refund within 30 days.\n",
    "policy.md": "Refunds within 14 days.\n",
    "faq.md": "See policy.md for details.\n",
    ...extra,
  });

const unused: Fetch = () => Promise.reject(new Error("fetch must not be called"));

describe("contextrie assess", () => {
  test("prints the passages needing an edit, grouped by path, with reasons and a summary, and exits 1", async () => {
    const root = await repo();
    const jev = fakeJev((state) => (state.includes("/faq.md") ? 0.1 : 0.876));

    const { stdout, stderr, code } = await assess(root, jev.fetch, "policy.md");

    expect(code).toBe(1);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      [
        "/guide.md",
        "  lines 1-2, for /policy.md: needs an edit (probability 0.88)",
        "    cites /policy.md: The deadline comes from the policy.",
        "    1: # Guide",
        "    2: Ask for a refund within 30 days.",
        "",
        "/help/",
        "  purpose, for /policy.md: needs an edit (probability 0.88)",
        "    cites /policy.md",
        "    Help pages.",
        "",
        "Judged 3 passages: 2 needing an edit.",
        "",
      ].join("\n"),
    );
  });

  test("exits 0 and prints only the summary when no passage needs an edit", async () => {
    const root = await repo();

    const { stdout, stderr, code } = await assess(root, fakeJev(() => 0.3).fetch, "/policy.md");

    expect({ stdout, stderr, code }).toEqual({ stdout: "Judged 3 passages: 0 needing an edit.\n", stderr: "", code: 0 });
  });

  test("exits 0 when nothing cites or mentions the changed paths", async () => {
    const root = await repo();

    const { stdout, stderr, code } = await assess(root, unused, "missing.md", "/other/");

    expect({ stdout, stderr, code }).toEqual({
      stdout: "No passages cite or mention /missing.md, /other/.\n",
      stderr: "",
      code: 0,
    });
  });

  test("shows failed judgments, which make it exit 1", async () => {
    const root = await repo();
    const jev = fakeJev((state) =>
      state.includes("/faq.md") ? Response.json({ detail: { message: "Invalid API key." } }, { status: 401 }) : 0.2,
    );

    const { stdout, code } = await assess(root, jev.fetch, "policy.md");

    expect(code).toBe(1);
    expect(stdout).toBe(
      [
        "/faq.md",
        "  line 1, for /policy.md: judgment failed: jev responded with HTTP 401: Invalid API key.",
        "    unlinked mention",
        "    1: See policy.md for details.",
        "",
        "Judged 3 passages: 0 needing an edit, 1 failed.",
        "",
      ].join("\n"),
    );
  });

  test("keeps multi-line record text, stray carriage returns and failure messages on one line in text output", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Demo.",
        "entries:",
        "  - guide.md:",
        "      description: Guide.",
        "      references:",
        "        - path: /policy.md",
        "          why: |",
        "            The deadline",
        "            1: comes from the policy.",
        "  - help/",
        "",
      ].join("\n"),
      "help/.contextrie": "purpose: |\n  Help pages\n  2: spoofed line\nreferences:\n  - path: /policy.md\nentries: []\n",
      "guide.md": "  Ask\rfor a refund.\n",
      "policy.md": "Policy.\n",
    });
    const jev = fakeJev((state) =>
      state.includes("/help/") ? Response.json({ detail: "Line one.\nLine two." }, { status: 500 }) : 0.9,
    );

    const { stdout, code } = await assess(root, jev.fetch, "policy.md");

    expect(code).toBe(1);
    expect(stdout).toBe(
      [
        "/guide.md",
        "  line 1, for /policy.md: needs an edit (probability 0.90)",
        "    cites /policy.md: The deadline 1: comes from the policy.",
        "    1: Ask for a refund.",
        "",
        "/help/",
        "  purpose, for /policy.md: judgment failed: jev responded with HTTP 500: Line one. Line two.",
        "    cites /policy.md",
        "    Help pages 2: spoofed line",
        "",
        "Judged 2 passages: 1 needing an edit, 1 failed.",
        "",
      ].join("\n"),
    );
    const json = await assess(root, jev.fetch, "policy.md", "--json");
    expect(JSON.parse(json.stdout).passages[0].text).toBe("  Ask\rfor a refund.");
  });

  test("lists a citing file without readable text by its description and a directory without a purpose, and exits 1", async () => {
    const root = await fixture({
      ".contextrie": [
        "purpose: Demo.",
        "entries:",
        "  - openapi.json:",
        "      description: Generated API spec.",
        "      references:",
        "        - path: /src/api/",
        "          why: Generated from the API handlers; regenerate after handler changes.",
        "  - tools/",
        "",
      ].join("\n"),
      "openapi.json": "x".repeat(1_048_577),
      "tools/.contextrie": "references:\n  - path: /src/\nentries: []\n",
      "src/api/users.ts": "export {};\n",
    });
    delete process.env.TYPESAFE_AI_API_KEY;

    const { stdout, stderr, code } = await assess(root, unused, "src/api/users.ts");

    expect(code).toBe(1);
    expect(stderr).toBe("contextrie assess: TYPESAFE_AI_API_KEY is not set, so the passages were not judged.\n");
    expect(stdout).toBe(
      [
        "/openapi.json",
        "  description, for /src/api/users.ts: not judged",
        "    cites /src/api/: Generated from the API handlers; regenerate after handler changes.",
        "    Generated API spec.",
        "",
        "/tools/",
        "  purpose, for /src/api/users.ts: not judged",
        "    cites /src/",
        "    (none recorded)",
        "",
        "Found 2 passages; none were judged.",
        "",
      ].join("\n"),
    );
  });

  test("passes --note and --model to Jev and accepts ./ paths and paths after --", async () => {
    const root = await repo({ "-odd.md": "Odd.\n" });
    const jev = fakeJev(() => 0.2);

    const { code } = await assess(root, jev.fetch, "--note", "Deadline is 14 days.", "--model", "jev-preview", "./policy.md", "--", "-odd.md");

    expect(code).toBe(0);
    expect(jev.models).toEqual(["jev-preview", "jev-preview", "jev-preview"]);
    expect(jev.states.every((state) => state.includes("\nWhat changed: Deadline is 14 days.\n"))).toBe(true);
  });

  test("--json prints the full result, identical to the API", async () => {
    const root = await repo();
    const jev = fakeJev((state) => (state.includes("/faq.md") ? 0.1 : 0.9));

    const { stdout, code } = await assess(root, jev.fetch, "policy.md", "--json");

    expect(code).toBe(1);
    const expected = await new Contextrie(root).assess(["/policy.md"], { fetch: jev.fetch });
    expect(stdout).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  test("exits 1 and reports load problems even when no passage needs an edit", async () => {
    const root = await repo({ "broken/.contextrie": "purpose: [unclosed\n" });

    const { stderr, code } = await assess(root, fakeJev(() => 0.1).fetch, "policy.md");

    expect(code).toBe(1);
    expect(stderr).toStartWith("contextrie assess: /broken/.contextrie: syntax: ");
  });

  test("without TYPESAFE_AI_API_KEY, lists the passages as not judged, says why on stderr and exits 1", async () => {
    const root = await repo();
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.TYPESAFE_AI_API_KEY;

    // A subprocess without the key runs the real dispatcher; it never reaches Jev.
    const child = Bun.spawn([process.execPath, cli, "assess", "policy.md"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(code).toBe(1);
    expect(stderr).toBe("contextrie assess: TYPESAFE_AI_API_KEY is not set, so the passages were not judged.\n");
    expect(stdout).toBe(
      [
        "/faq.md",
        "  line 1, for /policy.md: not judged",
        "    unlinked mention",
        "    1: See policy.md for details.",
        "",
        "/guide.md",
        "  lines 1-2, for /policy.md: not judged",
        "    cites /policy.md: The deadline comes from the policy.",
        "    1: # Guide",
        "    2: Ask for a refund within 30 days.",
        "",
        "/help/",
        "  purpose, for /policy.md: not judged",
        "    cites /policy.md",
        "    Help pages.",
        "",
        "Found 3 passages; none were judged.",
        "",
      ].join("\n"),
    );
  });

  test("without a key and without passages, exits 0 and does not complain", async () => {
    const root = await repo();
    delete process.env.TYPESAFE_AI_API_KEY;

    const { stdout, stderr, code } = await assess(root, unused, "missing.md");

    expect({ stdout, stderr, code }).toEqual({ stdout: "No passages cite or mention /missing.md.\n", stderr: "", code: 0 });
  });

  test("exits 2 on a usage error", async () => {
    const root = await repo();
    const cases: [string[], string][] = [
      [[], "missing path"],
      [["--json"], "missing path"],
      [["--"], "missing path"],
      [["policy.md", "--note"], "--note needs a value"],
      [["policy.md", "--model"], "--model needs a value"],
      [["policy.md", "--limit"], 'unknown option "--limit"'],
      [["policy.md", " "], "empty path"],
      [["../outside.md"], "Path escapes the repository root: /../outside.md"],
      [["policy.md", "--model", ""], "The model name is empty"],
    ];

    for (const [args, message] of cases) {
      const { stdout, stderr, code } = await assess(root, unused, ...args);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toStartWith(
        `contextrie assess: ${message}\n\nUsage: contextrie assess <path...> [--note <text>] [--model <name>] [--json]\n`,
      );
    }
    expect(networkGuard).not.toHaveBeenCalled();
  });

  test("--help prints usage and exits 0", async () => {
    const root = await repo();

    for (const flag of ["--help", "-h"]) {
      const { stdout, stderr, code } = await assess(root, unused, "policy.md", flag);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toStartWith("Usage: contextrie assess <path...> [--note <text>] [--model <name>] [--json]\n");
    }
  });
});
