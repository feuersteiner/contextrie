import { resolve } from "node:path";
import { Assessor } from "./catalog/index.ts";
import type { AssessOptions, AssessResult } from "./catalog/types.ts";
import { Loader } from "./loader/index.ts";
import type { LoadResult } from "./loader/types.ts";
import { Search } from "./search/index.ts";
import type { FindOptions, FindResult } from "./search/types.ts";

/**
 * The repository librarian. Each feature is a command class in its own directory;
 * Contextrie holds one instance per feature and exposes its operations through thin delegating methods.
 */
export class Contextrie {
  readonly root: string;
  readonly loader: Loader;
  readonly search: Search;
  readonly assessor: Assessor;

  constructor(root: string) {
    this.root = resolve(root);
    this.loader = new Loader(this.root);
    this.search = new Search(this.root);
    this.assessor = new Assessor(this.root);
  }

  /** Load and parse every `.contextrie` record under the root, honoring the root `ignore` setting. */
  load(): Promise<LoadResult> {
    return this.loader.load();
  }

  /** Rank paths matching any query word by record text, references and file contents; see README "Find". */
  find(query: string, options?: FindOptions): Promise<FindResult> {
    return this.search.find(query, options);
  }

  /** Find passages that changed paths may make stale and have Jev judge each one; see README "Assess changes". */
  assess(paths: readonly string[], options?: AssessOptions): Promise<AssessResult> {
    return this.assessor.assess(paths, options);
  }
}
