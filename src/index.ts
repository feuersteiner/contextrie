import { resolve } from "node:path";
import { Loader } from "./loader/index.ts";
import type { LoadResult } from "./loader/types.ts";
import { Validate } from "./validate/index.ts";
import type { ValidationResult } from "./validate/types.ts";
import { Search } from "./search/index.ts";
import type { FindOptions, FindResult } from "./search/types.ts";

/**
 * The repository librarian. Each feature is a command class in its own directory;
 * Contextrie holds one instance per feature and exposes its operations through thin delegating methods.
 */
export class Contextrie {
  readonly root: string;
  readonly loader: Loader;
  readonly validator: Validate;
  readonly search: Search;

  constructor(root: string) {
    this.root = resolve(root);
    this.loader = new Loader(this.root);
    this.validator = new Validate(this.loader);
    this.search = new Search(this.root);
  }

  /** Load and parse every `.contextrie` record under the root, honoring the root `ignore` setting. */
  load(): Promise<LoadResult> {
    return this.loader.load();
  }

  /** Load and validate every record: schema, duplicates, missing targets and reference cycles, plus load diagnostics. */
  validate(): Promise<ValidationResult> {
    return this.validator.validate();
  }

  /** Rank paths matching any query word by record text, references and file contents; see README "Find". */
  find(query: string, options?: FindOptions): Promise<FindResult> {
    return this.search.find(query, options);
  }
}
