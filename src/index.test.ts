import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Contextrie } from "./index.ts";

let root = "";

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test("Contextrie resolves its root and loads records through the loader", async () => {
  root = await mkdtemp(join(tmpdir(), "contextrie-main-"));
  await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries:\n  - src/\n");
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", ".contextrie"), "purpose: Source.\nentries: []\n");

  const contextrie = new Contextrie(relative(process.cwd(), root));

  expect(contextrie.root).toBe(root);
  expect(contextrie.loader.root).toBe(root);
  const result = await contextrie.load();
  expect(result.diagnostics).toEqual([]);
  expect([...result.records.keys()]).toEqual(["/", "/src/"]);
});

test("Contextrie validates records through the validator, which shares its loader", async () => {
  root = await mkdtemp(join(tmpdir(), "contextrie-main-"));
  await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries:\n  - gone.md: Missing.\n");

  const contextrie = new Contextrie(root);

  expect(contextrie.validator.loader).toBe(contextrie.loader);
  expect(await contextrie.validate()).toEqual({
    records: ["/"],
    findings: [{ kind: "missing-target", record: "/", path: "/gone.md", message: "entry /gone.md does not exist" }],
  });
});

test("Contextrie finds evidence through its search command", async () => {
  root = await mkdtemp(join(tmpdir(), "contextrie-main-"));
  await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries:\n  - notes.md: Refund notes.\n");
  await writeFile(join(root, "notes.md"), "refund\n");

  const contextrie = new Contextrie(root);

  expect(contextrie.search.loader.root).toBe(root);
  const result = await contextrie.find("refund", { passages: 0 });
  expect(result.candidates).toEqual([
    {
      path: "/notes.md",
      score: 4,
      reasons: [
        { source: "description", words: ["refund"], text: "Refund notes." },
        { source: "content", words: ["refund"], lines: 1 },
      ],
      passages: [],
    },
  ]);
});

test("Contextrie assesses changes through its assessor", async () => {
  root = await mkdtemp(join(tmpdir(), "contextrie-main-"));
  await writeFile(
    join(root, ".contextrie"),
    "purpose: Root.\nentries:\n  - notes.md:\n      description: Notes.\n      references:\n        - path: /policy.md\n",
  );
  await writeFile(join(root, "notes.md"), "Notes.\n");
  await writeFile(join(root, "policy.md"), "Policy.\n");
  const savedKey = process.env.TYPESAFE_AI_API_KEY;
  delete process.env.TYPESAFE_AI_API_KEY;

  try {
    const contextrie = new Contextrie(root);

    expect(contextrie.assessor.loader.root).toBe(root);
    const result = await contextrie.assess(["/policy.md"], {
      fetch: () => Promise.reject(new Error("fetch must not be called")),
    });
    expect(result.judged).toBe(false);
    expect(result.passages.map(({ path, judgment }) => [path, judgment])).toEqual([["/notes.md", { status: "unjudged" }]]);
  } finally {
    if (savedKey !== undefined) process.env.TYPESAFE_AI_API_KEY = savedKey;
  }
});
