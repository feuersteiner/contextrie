# contextrie

Repo librarian for agents: maintain descriptions of repository contents and find evidence. Agents supply judgment and suggest text.

## Specification

[Issue #66 — Contextree v2](https://github.com/feuersteiner/contextrie/issues/66) describes the new design. The name remains **contextrie**, and directory records use **`.contextrie`**, overriding the older spelling in the issue.

### Record format — awaiting review

The agreed design below is documented for review. Records are loaded and parsed (see [Loading records](#loading-records--awaiting-review)) and validated (see [Validation](#validation--awaiting-review)).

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

These types describe disk data, not normalized runtime records. Path and pointer types check only the leading `/` and trailing `/`, respectively. Mapping types cannot enforce a single key, immediate valid child names, or uniqueness. Validate enforces those rules, reference targets, and root-only settings.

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

### Validation — awaiting review

`new Contextrie(root).validate()` loads the records (see [Loading records](#loading-records--awaiting-review)) and checks them. It returns a `ValidationResult` with `records`, the keys of the checked records in crawl order, and `findings`. Validation passes when `findings` is empty.

Each finding has a `kind`, the `record` to edit (its directory key), the `path` it concerns and a `message`. The `path` is one of these:

- an entry
- the record's directory, for top-level fields and directory references
- the first path of a cycle
- the file or directory that a loader diagnostic names

Cycle findings also carry the full `cycle` as a list of paths. `ValidationFindingKind`, `ValidationFinding` and `ValidationResult` are type-only exports from `types.ts`. The command instance is `contextrie.validator`.

Finding kinds:

- Loader diagnostics (`unreadable`, `syntax`, `not-mapping`, `invalid-setting`) are included unchanged, so YAML errors and unusable root settings fail validation. `unreadable` also reports an entry or reference target inside a directory that could not be listed.
- `schema`: a record does not fit the format.
  - `purpose` is a required string, and `entries` is a required sequence. Optional `terms` is a sequence of strings. Optional `references` is a sequence of mappings, each with a required `path` and an optional string `why`.
  - An entry is either a bare directory pointer ending in `/` or a mapping with exactly one key. The key is an immediate child name: not empty, `.` or `..`, and with no `/` inside it. A file entry's value is either a description string or a mapping with a required string `description`, plus optional `terms` and `references` that follow the top-level rules.
  - A bare name without a trailing `/` is a finding, because a file needs a description. A directory key with metadata, such as `templates/: Replies.`, is also a finding. A directory is described only by its own record, so each path keeps one metadata location. Both kinds still count as children for the duplicate and target checks.
  - A reference `path` starts with `/` and must be canonical, with no empty, `.` or `..` segments, so equal targets are always equal strings. A trailing `/` names a directory.
  - Unknown keys in a record, in a file entry's mapping or in a reference are findings, so a typo such as `descripton` cannot pass silently.
  - `mirror` and `ignore` in any record other than the root are findings. In the root, each `mirror` item must map exactly one filename, with no `/` in it. The loader reports all other root-setting problems as `invalid-setting`.
- `duplicate-entry`: a later entry names the same child as an earlier entry in the same record. `name` and `name/` count as the same child.
- `duplicate-reference`: one entry, or one record's top level, cites the same path more than once.
- `missing-target`: an entry or a reference names a path that does not exist on disk, or a path of the wrong kind. A path ending in `/` must be a directory, and any other path must not be one.
  - Names must match case-exactly, even on case-insensitive filesystems.
  - Symbolic links count as files, as they do in the loader.
  - A target inside an ignored path passes when it exists.
- `cycle`: references form a loop, including a self-reference.
  - Graph nodes are entry paths. A file's references come from its entry, and a directory's references come from the top level of its own record.
  - Every self-reference is reported as its own cycle, such as `/a.md → /a.md`.
  - Each strongly connected component of two or more paths gets one cycle: the shortest cycle through the component's smallest path in UTF-16 code unit order, found by breadth-first search over sorted references. For example: `/docs/support/refunds.md → /policies/refunds.md → /docs/support/refunds.md`.
  - The output therefore stays linear in the size of the reference graph, however tangled it is. A component can hold more cycles than the one reported, so fixing that cycle may reveal another in the same component on the next run.
  - The finding's `record` is the one that declares the cycle's first reference. Malformed references are left out of the graph.

Findings come in a fixed order:

1. Loader diagnostics.
2. Each record, in crawl order. A record's findings are grouped by kind: `schema`, then `duplicate-entry`, `duplicate-reference` and `missing-target`. Within each group, record-level problems come first, then entries in entry order, and an entry's own problem comes before problems with its references. Record-level `schema` problems follow a fixed order rather than the file's key order: unknown and misplaced keys in key order, then `purpose`, `terms`, `references` and `mirror`.
3. Cycles, ordered by their first path, then by length, so a self-reference comes before its component's longer cycle.

Cycles are fatal. Every finding fails validation, and there are no warnings. Cycles add two rules: they are always checked and reported whatever else is wrong, and features that follow references cannot rely on the reference graph until every cycle is fixed.

Validate checks only the records the loader reads, so a `.contextrie` inside an ignored path, or one matching `ignore` itself, is not checked. Validate does not flag directories without a record or children without an entry. Those are left to Maintain.

```bash
contextrie validate [--] [root]
```

The command validates `root`, which defaults to the current directory. Put `--` before a root that starts with `-`. It prints each finding on one line as `<record file>: <kind> <path>: <message>`, then a summary such as `Checked 3 records: 2 findings, including 1 cycle.`

Exit codes:

- 0: no findings.
- 1: one or more findings. A cycle always counts.
- 2: a usage error, such as an unknown option or more than one root.

A root that cannot be read produces an `unreadable` finding and exits 1.

### Command line — awaiting review

```bash
bun cli/index.ts --help
```

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. Registered commands: `validate` (see [Validation](#validation--awaiting-review)). `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; no code calls it yet. `Contextrie` loads and parses records and applies the root `ignore` setting while crawling. `Contextrie` validates records, and `contextrie validate` reports the findings. Mirror, maintain, find, place and assess are not implemented. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
