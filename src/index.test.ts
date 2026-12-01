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

test("Contextrie places text and remembers destinations through its placement command", async () => {
  root = await mkdtemp(join(tmpdir(), "contextrie-main-"));
  await writeFile(join(root, ".contextrie"), "purpose: Root.\nentries:\n  - notes.md: Refund notes.\n");
  await writeFile(join(root, "notes.md"), "refund\n");

  const contextrie = new Contextrie(root);

  expect(contextrie.placement.search.loader.root).toBe(root);
  expect(await contextrie.confirmPlacement("newsletter", "/")).toEqual({
    source: "newsletter",
    destination: "/",
    changed: true,
    diagnostics: [],
  });
  const result = await contextrie.place("refund", { source: "newsletter" });
  expect(result.suggestions).toEqual([
    { directory: "/", remembered: true, score: 0, reasons: [{ source: "remembered", id: "newsletter" }] },
    {
      directory: "/",
      file: "/notes.md",
      remembered: false,
      score: 1,
      reasons: [{ source: "description", words: ["refund"], text: "Refund notes." }],
    },
  ]);
});
