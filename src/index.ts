import { resolve } from "node:path";
import { Maintainer } from "./catalog/index.ts";
import type { DescribeResult, MaintainOptions, MaintainResult } from "./catalog/types.ts";
import { Loader } from "./loader/index.ts";
import type { LoadResult } from "./loader/types.ts";

/**
 * The repository librarian. Each feature is a command class in its own directory;
 * Contextrie holds one instance per feature and exposes its operations through thin delegating methods.
 */
export class Contextrie {
  readonly root: string;
  readonly loader: Loader;
  readonly maintainer: Maintainer;

  constructor(root: string) {
    this.root = resolve(root);
    this.loader = new Loader(this.root);
    this.maintainer = new Maintainer(this.loader);
  }

  /** Load and parse every `.contextrie` record under the root, honoring the root `ignore` setting. */
  load(): Promise<LoadResult> {
    return this.loader.load();
  }

  /** Flag missing and stale descriptions after additions, edits, moves and deletions. */
  maintain(options?: MaintainOptions): Promise<MaintainResult> {
    return this.maintainer.maintain(options);
  }

  /** Write an agent-supplied description, and optional terms, to the record that owns `path`. */
  describe(path: string, description: string, terms?: string[]): Promise<DescribeResult> {
    return this.maintainer.describe(path, description, terms);
  }
}
