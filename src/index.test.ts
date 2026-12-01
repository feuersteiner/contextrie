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
