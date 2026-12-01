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

### Mirror sections — awaiting review

`new Contextrie(root).refreshMirrors()` and `contextrie mirror` keep a generated `## Contextrie` section in each enabled mirror file in sync with the `.contextrie` record of the file's directory.

```bash
contextrie mirror [--check] [--] [root]
```

`root` defaults to the current directory. Arguments after `--` are roots, as with `validate`, so `--` comes before a root that starts with `-`. Without `--check`, the command rewrites out-of-date sections, prints one line per changed file and a summary such as `0 updated, 3 current.`, and exits 0. With `--check` it writes nothing, prints each stale or missing section, and exits 1 if there is one. Both modes exit 1 when a file fails or loading reports diagnostics, which are printed to stderr. Usage errors exit 2. `refreshMirrors({ check: true })` is the API form of `--check`.

Targets:

- For every loaded record and every filename set to `true` in the root `mirror` setting, the target is the file with that name in the record's directory. `AGENTS.md: true` refreshes `/AGENTS.md` from `/.contextrie` and `/src/AGENTS.md` from `/src/.contextrie`. A filename set to `false` is never touched. When a filename is listed more than once, its last value wins. A filename containing `/` is reported as a failure, because it would reach into a subdirectory. Elsewhere mirror is lenient where [Validation](#validation--awaiting-review) is strict: every key of a multi-key mirror item is used, and an empty, `.` or `..` filename never names a listed file, so it is skipped. Validate reports all of these.
- **Decision for review:** only existing files are refreshed. A missing mirror file is never created, so a directory opts in by having the file. Directories without a loaded record are skipped, including a directory whose `.contextrie` matches `ignore`.
- **Decision for review:** a file without a section gets one appended at its end, after a blank line.
- `ignore` applies through the loader: mirror files the loader does not list, such as files in ignored directories or files matching an `ignore` pattern, are never read or written.

Section bounds and preservation:

- The section starts at a level-2 ATX heading whose text is exactly `Contextrie` (`## Contextrie`, optionally with a closing `##`). It runs to the next heading of level 1 or 2, or to the end of the file. That heading may be an ATX heading or a setext heading (a paragraph underlined with `=` or `-`). A setext heading starts at the first line of its paragraph. A setext `Contextrie` heading never starts a section.
- The scan follows CommonMark at the top level. A heading may be indented up to three spaces, and lines indented four columns or more are not headings. A tab advances to the next multiple of four columns. A code fence that opens right after a list item's marker (`` - ```md ``) belongs to that item, and a less indented non-blank line ends the item and the fence. Lines inside backtick or tilde fenced code blocks are never headings. Neither are lines inside HTML blocks that end at a marker, even across blank lines: comments (`<!--` to `-->`), `<pre>`, `<script>`, `<style>` and `<textarea>` up to their closing tag, `<?` to `?>`, `<![CDATA[` to `]]>`, and `<!X` declarations up to `>`. Lines end at LF, CRLF or a lone CR. A blank line contains only spaces and tabs, so a line holding a no-break space is not blank. A line of three or more `-`, `*` or `_` characters, optionally separated by spaces or tabs, is a thematic break that ends the paragraph above it. The exception is `---` and longer runs of `-` without spaces, which underline a paragraph directly above them into a setext heading. A `-` or `--` line is not a thematic break.
- Everything outside the section is kept byte for byte. Everything inside it, including manual edits, is replaced. A blank line separates the section from the heading after it. The section, and any line endings added before an appended section, use the file's first line ending: LF, CRLF or a lone CR. A UTF-8 byte order mark is kept.
- Refreshing is idempotent: a file that already matches is not written and is reported as current.
- Mirror refuses rather than guesses. The file is left untouched and reported as a failure, with a line number where one applies, when:
  - it has more than one `## Contextrie` section;
  - it ends inside an unclosed code fence or HTML block;
  - `## Contextrie` follows an HTML line with no blank line in between, even several lines later, so an HTML block may continue through it;
  - inside the section, an underline follows lines, back to the last blank line or block, that include a list item or block quote line (an empty one, or one holding a heading or HTML, included), a table row (`|`), an HTML line, or text followed by any of these, where the context or the Markdown flavor decides whether it makes a heading;
  - anywhere in the file, a code fence or HTML block opened with indentation, which may belong to a list item, is followed by a less indented non-blank line before it closes, closing lines included;
  - anywhere in the file, a code fence or HTML block that follows an HTML line with no blank line in between contains a blank line, because the HTML block may end there instead;
  - a code fence that opens on a list item's marker line contains `## Contextrie`, or, while the section is open, a level-1 or level-2 heading or an underline, because context decides whether that line opens a list item and so a fence;
  - it is not valid UTF-8 or not a regular file (symbolic links are not followed);
  - it cannot be read or written.

  The other files are still refreshed.
- Text after an HTML line, up to the next blank line, may be part of an HTML block. A level-1 or level-2 ATX heading there still ends the section. That never removes more text than CommonMark would include in the section. The two "anywhere in the file" refusals also apply outside the section, because a block that stays open too long or closes too early shifts every later fence and could expose a `## Contextrie` line that sits inside code.

The section is generated only from the directory's own record. For `/docs/support/` in the issue's example:

```markdown
## Contextrie

<!-- Generated from this directory's .contextrie record by `contextrie mirror`. Edit the record, not this section. -->

Purpose: Explains company policies to customers.

Entries:
- `templates/`: Reusable customer replies.
- `refunds.md`: Explains when a customer can request a refund.
  - Terms: reimbursement, money back
  - References:
    - `/policies/refunds.md`: The refund deadline quoted here comes from this policy.
```

Exactly what is rendered, in this order:

- `Purpose:` with the record's `purpose` when it is a non-empty string.
- `Terms:` with the directory's own string `terms`, then `References:` with its own references. **Decision for review:** the issue lists only "purpose, then entries"; directory-level terms and references are rendered too because they belong to the same local record.
- `Entries:` with every item that `entryItems` returns, in record order: the name as code (a directory with a trailing `/`), its description when there is one, then `Terms:` and `References:` as sub-items.
- A reference shows its `path` as code, followed by its `why` when that is a string.

Rendering follows the loader's lenient `entryItems` normalization. Some violations still render, and Validate reports them: a bare entry name without a trailing `/`, shown as a file without a description; metadata written on a directory entry in the parent record, such as `templates/: Reusable customer replies.` in the issue's example, and every key of a multi-key entry. These are left out: empty strings, non-string purposes, descriptions, terms and `why` values, references whose `path` is not a string starting with `/`, and entries that are neither strings nor mappings. Whitespace in record text, including line breaks, collapses to single spaces, so the text stays on its line and cannot start a heading, a code fence or an HTML block. The child's own record feeds the child's mirror, not the parent's.

`MirrorResult` lists `changes` (each with `path`, `record` and `reason`, which is `stale` or `missing`), `current` paths, `failures` (`path`, `record` and `message`) and the load `diagnostics`. `MirrorOptions`, `MirrorChange`, `MirrorFailure` and `MirrorResult` are type-only exports from `types.ts`.

### Command line — awaiting review

```bash
bun cli/index.ts --help
```

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. Registered commands: `validate` (see [Validation](#validation--awaiting-review)) and `mirror` (see [Mirror sections](#mirror-sections--awaiting-review)). `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; no code calls it yet. `Contextrie` loads and parses records and applies the root `ignore` setting while crawling. `Contextrie` validates records, and `contextrie validate` reports the findings. It also refreshes mirror sections, and `contextrie mirror` writes or checks them. Maintain, find, place and assess are not implemented. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
