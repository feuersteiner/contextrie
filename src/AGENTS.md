# Source guide

- `index.ts`: public runtime exports.
- `types.ts`: public type-only exports from `src/types.ts`.
- `src/types.ts`: dependency-free shared types for the documented record format.
- `src/index.ts`: the `Contextrie` main class, currently empty; not a barrel.
- `src/catalog/`: incoming placement, descriptions and record maintenance, and assessing change impacts.
- `src/search/`: smart-grep evidence through descriptions, terms, content, and recorded dependencies.
- `src/mirror/`: refresh generated `## Contextrie` sections while preserving handwritten text.
- `src/validate/`: check record shape, duplicates, missing targets, and cycles.
- `src/loader/`: read and parse inputs; the loading pipeline remains to be designed.

Each feature directory has an `index.ts` entry exporting its empty command class and owns its types in `types.ts`, which remains an empty placeholder module.
Dependencies and references are catalog data, not a separate feature. Mirror and ignore settings belong only in the root record; their runtime handling remains unimplemented.
Import another feature's runtime exports through its `index.ts` and its types through its `types.ts`, using explicit `.ts` extensions and `import type` for types.
Keep shared types in `src/types.ts` dependency-free; it must not import from feature directories.
Keep public re-exports in `index.ts` and `types.ts`; source modules never import from these public entry points or re-export another feature's names.
