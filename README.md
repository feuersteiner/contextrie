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

### Mirror sections — awaiting review

`new Contextrie(root).refreshMirrors()` and `contextrie mirror` keep a generated `## Contextrie` section in each enabled mirror file in sync with the `.contextrie` record of the file's directory.

```bash
contextrie mirror [--check] [root]
```

`root` defaults to the current directory. Without `--check`, the command rewrites out-of-date sections, prints one line per changed file and a summary such as `0 updated, 3 current.`, and exits 0. With `--check` it writes nothing, prints each stale or missing section, and exits 1 if there is one. Both modes exit 1 when a file fails or loading reports diagnostics, which are printed to stderr. Usage errors exit 2. `refreshMirrors({ check: true })` is the API form of `--check`.

Targets:

- For every loaded record and every filename set to `true` in the root `mirror` setting, the target is the file with that name in the record's directory. `AGENTS.md: true` refreshes `/AGENTS.md` from `/.contextrie` and `/src/AGENTS.md` from `/src/.contextrie`. A filename set to `false` is never touched. When a filename is listed more than once, its last value wins. A filename containing `/` is reported as a failure.
- **Decision for review:** only existing files are refreshed. A missing mirror file is never created, so a directory opts in by having the file. Directories without a loaded record are skipped, including a directory whose `.contextrie` matches `ignore`.
- **Decision for review:** a file without a section gets one appended at its end, after a blank line.
- `ignore` applies through the loader: mirror files the loader does not list, such as files in ignored directories or files matching an `ignore` pattern, are never read or written.

Section bounds and preservation:

- The section starts at a level-2 ATX heading whose text is exactly `Contextrie` (`## Contextrie`, optionally with a closing `##`). It runs to the next heading of level 1 or 2, or to the end of the file. That heading may be an ATX heading or a setext heading (a paragraph underlined with `=` or `-`). A setext heading starts at the first line of its paragraph. A setext `Contextrie` heading never starts a section.
- The scan follows CommonMark at the top level. A heading may be indented up to three spaces, and lines indented four spaces or more are not headings. Lines inside backtick or tilde fenced code blocks are never headings. Neither are lines inside HTML blocks that end at a marker, even across blank lines: comments (`<!--` to `-->`), `<pre>`, `<script>`, `<style>` and `<textarea>` up to their closing tag, `<?` to `?>`, `<![CDATA[` to `]]>`, and `<!X` declarations up to `>`. A `---` with no paragraph above it is a thematic break. An underline below lines that begin with a list item or block quote is a thematic break or lazy text. Neither ends the section.
- Everything outside the section is kept byte for byte. Everything inside it, including manual edits, is replaced. A blank line separates the section from the heading after it. The section uses the file's line ending (CRLF when the first line ends in CRLF), and a UTF-8 byte order mark is kept.
- Refreshing is idempotent: a file that already matches is not written and is reported as current.
- Mirror refuses rather than guesses. The file is left untouched and reported as a failure, with a line number where one applies, when:
  - it has more than one `## Contextrie` section;
  - it ends inside an unclosed code fence or HTML block;
  - `## Contextrie` directly follows an HTML line, so an HTML block may continue through it;
  - inside the section, an underline follows HTML, a table row (`|`), or text followed by a list item, where the flavor or the context decides whether it makes a heading;
  - a code fence or HTML block opened with indentation, which may belong to a list item, contains a less indented heading or underline inside the section, or a less indented `## Contextrie`;
  - it is not valid UTF-8 or not a regular file (symbolic links are not followed);
  - it cannot be read or written.

  The other files are still refreshed.
- Text after an HTML line, up to the next blank line, may be part of an HTML block. A level-1 or level-2 ATX heading there still ends the section. That never removes more text than CommonMark would include in the section.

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

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. Registered commands: `mirror` (see [Mirror sections](#mirror-sections--awaiting-review)). `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; no code calls it yet. `Contextrie` loads and parses records, applies the root `ignore` setting while crawling, and refreshes mirror sections. Validate, maintain, find, place and assess are not implemented, and `mirror` is the only CLI command. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
