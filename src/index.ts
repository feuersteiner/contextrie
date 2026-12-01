import { resolve } from "node:path";
import { Placement } from "./catalog/index.ts";
import type { ConfirmResult, PlaceOptions, PlaceResult } from "./catalog/types.ts";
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
  readonly placement: Placement;

  constructor(root: string) {
    this.root = resolve(root);
    this.loader = new Loader(this.root);
    this.search = new Search(this.root);
    this.placement = new Placement(this.root);
  }

  /** Load and parse every `.contextrie` record under the root, honoring the root `ignore` setting. */
  load(): Promise<LoadResult> {
    return this.loader.load();
  }

  /** Rank paths matching any query word by record text, references and file contents; see README "Find". */
  find(query: string, options?: FindOptions): Promise<FindResult> {
    return this.search.find(query, options);
  }

  /** Suggest destinations for incoming text, the source's remembered destination first; see README "Place". */
  place(text: string, options?: PlaceOptions): Promise<PlaceResult> {
    return this.placement.suggest(text, options);
  }

  /** Remember a destination for a recurring source in the root `sources` setting; see README "Place". */
  confirmPlacement(source: string, destination: string): Promise<ConfirmResult> {
    return this.placement.confirm(source, destination);
  }
}
