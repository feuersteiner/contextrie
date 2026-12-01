# Source guide

- `index.ts`: public runtime exports.
- `types.ts`: public type-only exports from `src/types.ts` and feature `types.ts` modules.
- `src/types.ts`: dependency-free shared types for the documented record format.
- `src/index.ts`: the `Contextrie` main class; not a barrel.
- `src/catalog/`: incoming placement, descriptions and record maintenance, and assessing change impacts. Each part lives in its own module with its own command class, exported through `index.ts`: `place.ts` holds `Placement`, which ranks destinations from `Search` record-text reasons and changes or adds a single line of the root record's `sources` block, writing through a temporary file and refusing when the edit would change anything else or repeat a key.
- `src/search/`: the `Search` command ranks paths for a query through record purposes, descriptions, terms, followed references, and file contents (`index.ts`); `grep.ts` holds `grep`, the line search that returns passages and skips non-regular, large, and binary files. Other features import `grep` through `src/search/index.ts`.
- `src/mirror/`: refresh generated `## Contextrie` sections while preserving handwritten text.
- `src/validate/`: check record shape, duplicates, missing targets, and cycles.
- `src/loader/`: the `Loader` command crawls from the repository root, parses `.contextrie` records with `Bun.YAML`, reads root settings, applies `ignore`, and reports diagnostics; it also exports the `entryItems`, `resolveRepoPath` and `ignoreMatcher` helpers.

Each feature directory has an `index.ts` entry exporting its command class and owns its types in `types.ts`. The loader, search and catalog placement are implemented; the other command classes, including `Catalog`, and type modules are empty placeholders.
`Contextrie` takes the repository root and holds one command instance per feature: construct it as a readonly field in the constructor, passing the root or the `Loader`, and expose each operation through a thin delegating method. Features that crawl use `LoadResult.directories` and `LoadResult.files` so they respect `ignore`, and test any other path, such as a directory's `.contextrie`, with `ignoreMatcher(settings.ignore)`.
Dependencies and references are catalog data, not a separate feature. Mirror and ignore settings belong only in the root record; the loader reads both and applies `ignore`, and mirror writing remains unimplemented. The proposed root-only `sources` setting is read and written by placement, not the loader.
Import another feature's runtime exports through its `index.ts` and its types through its `types.ts`, using explicit `.ts` extensions and `import type` for types.
Keep shared types in `src/types.ts` dependency-free; it must not import from feature directories.
Keep public re-exports in `index.ts` and `types.ts`; source modules never import from these public entry points or re-export another feature's names.
Test each module in a sibling `*.test.ts` file.
