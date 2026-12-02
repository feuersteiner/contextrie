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
