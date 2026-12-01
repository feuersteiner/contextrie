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

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. Registered commands: `maintain` (see [Maintain](#maintain--awaiting-review)). `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

### Maintain — awaiting review

`new Contextrie(root).maintain(options)` flags missing or stale descriptions after additions, edits, moves and deletions. It returns `{ findings, diagnostics, base? }`. Maintain is deterministic and never writes a description on its own: agents supply repairs through `describe`.

Each finding has a `kind`, the `path` concerned, the `record` key to edit or create (the directory holding the `.contextrie`), and a short `message`. `moved` findings add `from`. The kinds are:

- `missing-record`: a crawled directory has no `.contextrie`, including the root and empty directories. A directory whose record failed to load is reported through its load diagnostic instead, and a directory whose `.contextrie` path is excluded by `ignore` is not flagged, since the loader never reads that record.
- `added`: an immediate child was crawled (it is on disk and not ignored), but no entry in its directory's record names it. A directory child matches a `name/` entry and a file matches a `name` entry.
- `deleted`: an entry names a child that is not on disk, or a name that is not a plain child name. An entry whose child is on disk with the entry's kind but was not crawled, because `ignore` excludes it or it is `.git` or a `.contextrie`, is skipped. An entry for an ignored path that is gone is still reported. Duplicate entries for one path give one finding. An entry whose target cannot be inspected, for example a name too long for the filesystem, gives an `inaccessible` diagnostic instead.
- `moved`: a deletion and an addition paired into one finding. Git's rename detection (`git diff -M`) pairs first. Identical content pairs next: the deleted path's blob at the base equals the added file's `git hash-object`. A content pair needs exactly one deletion and one addition sharing the blob, so duplicated content stays unpaired, and only regular files pair by content. Empty files never pair, neither by content nor through git, whose rename detection would pair any deleted empty file with any added one. When content pairing runs, an added file that cannot be read, or whose path contains a line break, gives an `inaccessible` diagnostic and is left out. A directory pairs through its `.contextrie`. `path` is the new path, `record` the destination record, and `from` the old path.
- `edited`: git reports a described file as modified, while its entry is unchanged in the same range. The entry is unchanged when it equals, as normalized by `entryItems`, the same entry in the record at the base. Reformatting an entry therefore does not count as a change, and an entry or record that did not exist at the base counts as changed. A file counts as modified only when its blob id differs from the base, so a mode-only change such as `chmod +x` is not an edit. Where git leaves the working-tree id unknown, the file is hashed; a symbolic link is not hashed and counts as changed, and a file that cannot be read for that comparison gets an `inaccessible` diagnostic and counts as changed. A described file whose path contains a line break gets an `inaccessible` diagnostic and is not checked for edits.

Git comparison:

- Moves and edits compare the working tree against a base commit: `since` (CLI `--since <ref>`), default `HEAD`. Staged and unstaged changes to tracked files count. Untracked files take part only through content pairing.
- Git runs through `Bun.spawn` with argument arrays, in the root, and never takes optional locks. The root may be a subdirectory of the repository; changes outside it are not considered.
- When git cannot run, the root is outside a work tree, or the base names no commit, a `git` diagnostic says that moves and edits were not checked. Additions and deletions are still reported, unpaired. `git: false` (CLI `--no-git`) skips the git-based kinds without a diagnostic.
- A record that does not parse at the base gives a `git` diagnostic, and edits under it are not checked. A leading byte order mark is dropped first, as the loader does. A git failure after the base resolves throws.
- When the root itself cannot be listed, its load diagnostic is reported and git is not run.
- Known limitation: filenames are compared byte for byte. On macOS, a file whose name is stored decomposed (NFD) while git reports it precomposed (`core.precomposeunicode`) can miss edits and content moves.

Results:

- Findings are sorted by path in UTF-16 code unit order, then by kind: `missing-record`, `added`, `deleted`, `moved`, `edited`.
- `diagnostics` lists the load diagnostics, then the diagnostics found while checking: `inaccessible` for a path that could not be inspected or read, and `git`. Any diagnostic means the check is incomplete, but the other findings are still returned.
- `base` is the full commit id that was compared. It is present only when the git-based kinds ran.
- Paths excluded by `ignore` are skipped through the loader's `directories` and `files` listings, and ignored nested records through `ignoreMatcher(settings.ignore)`.

Repairs come from agents. `new Contextrie(root).describe(path, description, terms?)` writes an agent-supplied description and returns `{ written }`, the record files created or changed:

- For a file (`/src/index.ts`), the entry in the containing record is updated, or appended at the end of `entries`. The containing record must exist, so describe a new directory first. Other entry fields, such as `references`, are kept. An entry with only a description is written as `- name: description`. Otherwise it is written as a mapping with `description`, then `terms`, then the other fields.
- For a directory (`/src/` or `/src`), the description becomes its own record's `purpose` and the terms its record-level `terms`. A missing record is created with `entries: []`. When the parent has a record without a pointer to the directory, `name/` is appended to it. A parent record that failed to load, cannot be edited safely, or cannot be written refuses the whole call. A parent without a record, or whose record is excluded by `ignore`, gets no pointer.
- `terms` replaces existing terms, an empty list removes them, and omitting it keeps them.
- The path must be crawled: on disk and not ignored. The description must not be empty. Records that failed to load are refused, and so are nested records excluded by `ignore`; the root record is always read, so `ignore` never excludes it. Repeating a call with the same text writes nothing.
- Every edit is computed, and every target checked for write access, before any file is written, and a new record is created before an existing one changes. A refused edit or an unwritable record therefore writes nothing. An I/O failure during the writes themselves, such as a full disk, can still leave the first file written and the second not.
- No repair removes entries. Agents delete stale entries, including the old half of a move, by editing the record.

Edits are targeted text splices, not re-serialization (`Bun.YAML.stringify` drops comments and reformats the file):

- Every line outside the replaced or appended entry, or the replaced or inserted `purpose` or `terms` key, survives byte-for-byte, with two exceptions: appending to an empty `entries: []`, `entries: ~` or `entries: null` rewrites that line to `entries:`, keeping a trailing comment, and a record without `entries` gets an `entries:` line at its end. Kept lines include comments, blank lines, LF or CRLF line endings, and a leading byte order mark.
- A replaced top-level key spans its key line and every indented line up to the next column-0 line that is neither a comment nor a `- ` item. A replaced entry spans its dash line and every following line indented deeper than the dash, up to the next item. Comments within those spans are dropped. Indented lines starting with `#` inside a block scalar therefore belong to the scalar and are replaced with it.
- New entries follow the indentation of the existing items, defaulting to two spaces. Terms are written in flow style (`[a, b]`), and values that would not read back unchanged are written as double-quoted strings.
- The edited text is parsed again and must equal the intended record, or nothing is written. Layouts that cannot be edited safely are refused with an error naming the record. These include flow-style `entries` with items, quoted or duplicated keys, duplicate entries, and one entry mapping shared by several names.
- Mirror sections are not refreshed after a write yet. Mirror lives on a sibling branch, and connecting it to describe waits until the stack is merged.

```bash
contextrie maintain [--root <dir>] [--since <ref>] [--no-git] [--json]
contextrie maintain describe <path> --description <text> [--terms <a,b>] [--root <dir>]
```

`contextrie maintain` prints one line per finding, as `<record file>: <kind> <path>: <message>`, followed by a summary line. Diagnostics go to stderr. It exits 0 when there are no findings or diagnostics, 1 when there are any, and 2 on a usage error, including `--since` combined with `--no-git`. `--json` prints the result object instead. `describe` prints `Wrote <record file>` for each write, or `No change: <path> already has this description.`, and exits 1 when the path cannot be described. Its usage errors exit 2, including a missing path, a path that does not start with `/`, an empty `--description`, and `--since`, `--no-git` or `--json`. `--terms` splits on commas, and `--terms ""` removes terms. `--root` defaults to the current directory.

The maintain types `MaintainFindingKind`, `MaintainFinding`, `GitDiagnostic`, `PathDiagnostic`, `MaintainDiagnostic`, `MaintainOptions`, `MaintainResult`, and `DescribeResult` are type-only exports from `types.ts`.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; no code calls it yet. `Contextrie` loads and parses records and applies the root `ignore` setting while crawling. Maintain flags missing and stale descriptions and writes agent-supplied ones, and the CLI has the `maintain` command. Validate, mirror, find, place and assess are not implemented. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
