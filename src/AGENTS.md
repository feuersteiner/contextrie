# Source guide

- `index.ts`: public runtime exports.
- `types.ts`: public type-only exports from `src/types.ts` and feature `types.ts` modules.
- `src/types.ts`: dependency-free shared types for the documented record format.
- `src/index.ts`: the `Contextrie` main class; not a barrel.
- `src/catalog/`: incoming placement, descriptions and record maintenance, and assessing change impacts.
- `src/search/`: smart-grep evidence through descriptions, terms, content, and recorded dependencies.
- `src/mirror/`: the `Mirror` command refreshes the generated `## Contextrie` section of each enabled, existing mirror file from its directory's record, keeping text outside the section byte for byte; it also exports the pure `renderSection` and `placeSection` functions.
- `src/validate/`: the `Validate` command takes the `Loader`, checks record shape, duplicates, missing targets, and reference cycles, and includes the loader's diagnostics.
- `src/loader/`: the `Loader` command crawls from the repository root, parses `.contextrie` records with `Bun.YAML`, reads root settings, applies `ignore`, and reports diagnostics; it also exports the `entryItems`, `resolveRepoPath` and `ignoreMatcher` helpers.

Each feature directory has an `index.ts` entry exporting its command class and owns its types in `types.ts`. The loader, validate and mirror are implemented; the other command classes and type modules are empty placeholders.
`Contextrie` takes the repository root and holds one command instance per feature: construct it as a readonly field in the constructor, passing the root or the `Loader`, and expose each operation through a thin delegating method. When the field name would clash with the method, name the field for the role (`validator` for `validate()`). Features that crawl use `LoadResult.directories` and `LoadResult.files` so they respect `ignore`, and test any other path, such as a directory's `.contextrie`, with `ignoreMatcher(settings.ignore)`.
Dependencies and references are catalog data, not a separate feature. Mirror and ignore settings belong only in the root record; the loader reads both and applies `ignore`, and the mirror refreshes enabled mirror files for loaded records only.
Import another feature's runtime exports through its `index.ts` and its types through its `types.ts`, using explicit `.ts` extensions and `import type` for types.
Keep shared types in `src/types.ts` dependency-free; it must not import from feature directories.
Keep public re-exports in `index.ts` and `types.ts`; source modules never import from these public entry points or re-export another feature's names.
Test each module in a sibling `*.test.ts` file.
