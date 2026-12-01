import { expect, test } from "bun:test";
import * as contextrie from "./index.ts";

test("the package root exports the public runtime API", () => {
  expect(Object.keys(contextrie).sort()).toEqual(["Contextrie", "entryItems", "resolveRepoPath"]);
});
