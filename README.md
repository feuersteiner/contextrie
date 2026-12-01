# contextrie

Repo librarian for agents: maintain descriptions of repository contents and find evidence. Agents supply judgment and suggest text.

## Specification

[Issue #66 — Contextree v2](https://github.com/feuersteiner/contextrie/issues/66) describes the new design. The name remains **contextrie**, and directory records use **`.contextrie`**, overriding the older spelling in the issue.

### Record format — awaiting review

The agreed design below is documented for review. Records are loaded and parsed (see [Loading records](#loading-records--awaiting-review)); validation is not implemented yet.

Each directory owns its metadata in a `.contextrie` record: `purpose` describes the directory, with optional `terms` and `references`. Each path has one authoritative metadata location.

`entries` covers immediate children. File metadata belongs in the containing directory's record, as either a plain description string or an object with `description`, optional `terms`, and optional `references`. Directory entries are bare relative child names ending in `/`; they point to the child's `.contextrie` without duplicating its metadata.

A reference has a repository-rooted file or directory `path` and optional `why`. Directory references belong at the record's top level; file references belong inside the file entry. References are catalog data, not a separate command.

Example repository-root `.contextrie`:

```yaml
purpose: Repository librarian for agents.
entries:
  - README.md: Project overview and development instructions.
  - src/
mirror:
  - AGENTS.md: true
  - README.md: true
ignore:
  - "*/**/*.mjs"
```

`mirror` and `ignore` settings belong only in the root record.

Example `/src/.contextrie`:

```yaml
purpose: Implementation scaffold for repository librarian operations.
terms: [catalog, search]
references:
  - path: /README.md
    why: Describes the planned behavior and current implementation status.
entries:
  - index.ts:
      description: Contextrie main class.
      terms: [api, entrypoint]
      references:
        - path: /README.md
          why: Documents the main class and runtime entry point.
  - catalog/
```

Shared TypeScript types now represent this YAML format in `src/types.ts`, with type-only public exports through `types.ts`: `ReferencePath`, `Reference`, `FileMetadata`, `DirectoryPointer`, `FileEntry`, `Entry`, `Entries`, `DirectoryRecord`, `MirrorSetting`, and `RootRecord`. `RootRecord` adds optional mirror filename-to-boolean mappings and ignore pattern strings to `DirectoryRecord`.

These types describe disk data, not normalized runtime records. Path and pointer types check only the leading `/` and trailing `/`, respectively. Mapping types cannot enforce a single key, immediate valid child names, or uniqueness. Validate will enforce those rules, reference targets, and root-only settings; validation remains unimplemented.

### Loading records — awaiting review

`new Contextrie(root).load()` crawls the repository from `root` and returns a `LoadResult`:

- `records`: every parsed `.contextrie`, keyed by its repository-rooted directory path (`/`, `/src/`), in crawl order. Values use the disk types above, narrowed only to "the top level is a mapping"; Validate checks the rest.
- `settings`: `mirror` and `ignore`, read only from the root record. The same keys in a nested record are not applied.
- `directories` and `files`: every crawled directory, with or without a record, and every crawled file except `.contextrie` records. Features that crawl use these listings so they respect `ignore`, and test any other path with `ignoreMatcher(settings.ignore)`.
- `diagnostics`: problems found while loading, each with a `kind`, the `record` key, the failing `path` and a `message`. One bad file never stops the crawl or throws.

Crawling:

- The crawl walks the filesystem, not entry pointers, so a record loads even when no parent entry points to it. Directories without a record are still crawled and listed.
- Order is depth-first with children sorted by name in UTF-16 code unit order, so results are identical on every run.
- `.git`, as a directory or a file, is always skipped; nothing else is skipped by default, so add `node_modules` or build output to `ignore`.
- The crawl never enters a symbolic link: a link is listed under `files` whatever it points to. A `.contextrie` that is a symbolic link is still read through the link.
- `ignore` patterns use [`Bun.Glob`](https://bun.sh/docs/api/glob) syntax and match the whole path relative to the repository root, without its leading slash. `*.log` matches top-level logs only, while `**/*.log` matches at any depth. Leading slashes in a pattern are dropped first, so `/dist` equals `dist`. Directories are also matched with a trailing slash, so `dist`, `dist/` and `dist/**` all skip `dist/` and everything under it. Ignored directories are not entered, so records inside them are not loaded.
- A nested `.contextrie` that matches `ignore`, as with `**/.contextrie` or `vendor/**/*`, is not read. Its directory is still crawled and listed in `directories` unless the directory itself is ignored, so it looks like a directory without a record; features that flag missing records test `<directory>.contextrie` with `ignoreMatcher` first. The root record is always read, because `ignore` comes from it.
- Negation is unsupported: a pattern that starts with `!` once its leading slashes are dropped, such as `!keep` or `/!keep`, is reported as `invalid-setting` and not applied. Escape a literal leading `!` as `\!`.

Parsing:

- A UTF-8 byte order mark at the start of a record is removed before parsing.
- Bun's YAML parser accepts duplicate mapping keys silently and keeps the last value, so a duplicated `purpose` or `ignore` key is neither reported nor merged.
- Syntax diagnostics carry Bun's message, such as `YAML Parse error: Unexpected token`. Bun reports no line or column for YAML errors.

Diagnostic kinds:

- `unreadable`: a `.contextrie` file, or a directory, could not be read; `path` names the file or the directory.
- `syntax`: the YAML does not parse.
- `not-mapping`: the top level is not a mapping, including an empty file or several YAML documents. The record is skipped. Bun returns several documents as a sequence, so both cases report `found a sequence or several YAML documents`.
- `invalid-setting`: a root `mirror` or `ignore` value the loader cannot use: a value that is not a sequence, a pattern that is not a string or is negated, or a mirror item that is not a filename-to-boolean mapping. It is left out of `settings`.

Helpers exported from the package root:

- `entryItems(path, record)` returns a record's entries in order as items with `name` (no trailing slash), `kind` (`file` or `directory`), repository-rooted `path`, `description`, `terms` and `references`. A key ending in `/` is a directory. `EntryItem` is a union on `kind`: a directory item's `path` is a `DirectoryPath` ending in `/`, so after checking `item.kind === "directory"`, its own metadata is `records.get(item.path)`.
  - Normalization is lenient. These format violations still produce items, and Validate reports them: a bare string without a trailing `/`, or a key whose value is neither a string nor a mapping, becomes an item with no description, every key of a multi-key mapping becomes an item, and a directory key such as `tools/: …` keeps the metadata written in the parent.
  - These are dropped: entries that are neither strings nor mappings, non-string descriptions and terms, a non-string `why`, and references without a string `path` starting with `/`.
- `resolveRepoPath(root, path)` converts a repository-rooted path to an absolute filesystem path and throws a `RangeError` when the path does not start with `/` or escapes the root.

For other features, `src/loader/index.ts` also exports `ignoreMatcher(patterns)`. It returns the loader's ignore test for repository-rooted paths, where a directory path such as `/dist/` matches with or without its trailing slash, and it throws a `RangeError` for a negated pattern. It is not exported from the package root.

The loader types `DirectoryPath`, `RootSettings`, `LoadDiagnosticKind`, `LoadDiagnostic`, `LoadResult`, and `EntryItem` are type-only exports from `types.ts`.

Export convention change, awaiting review: the package root now re-exports feature names as well. Root `index.ts` re-exports the loader's `entryItems` and `resolveRepoPath` beside `Contextrie`. Root `types.ts` re-exports the loader types from `src/loader/types.ts`, so it no longer re-exports only `src/types.ts`. Later features follow the same convention for their public names.

### Command line — awaiting review

```bash
bun cli/index.ts --help
```

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. No commands are registered yet. `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; no code calls it yet. `Contextrie` loads and parses records and applies the root `ignore` setting while crawling. Validate, mirror, maintain, find, place and assess are not implemented, and the CLI dispatcher has no commands yet. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
