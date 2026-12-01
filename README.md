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

Shared TypeScript types now represent this YAML format in `src/types.ts`, with type-only public exports through `types.ts`: `ReferencePath`, `Reference`, `FileMetadata`, `DirectoryPointer`, `FileEntry`, `Entry`, `Entries`, `DirectoryRecord`, `MirrorSetting`, and `RootRecord`. `RootRecord` adds optional mirror filename-to-boolean mappings and ignore pattern strings to `DirectoryRecord`, and the proposed `sources` mapping described in [Place](#place--awaiting-review).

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

### Find — awaiting review

`new Contextrie(root).find(query, options?)` loads the records and returns a `FindResult`: the `query`, its distinct lowercased `words`, the ranked `candidates`, the `total` number of candidates before the limit, and the `skipped` files, unreadable-file `errors` and load `diagnostics`. Each candidate has a repository-rooted `path` (directories end in `/`), a `score`, the `reasons` it matched and its content `passages` (`line` number and line `text`).

Query semantics:

- The query is split on whitespace into words; repeats are dropped, ignoring case.
- Each word matches case-insensitively as a literal substring, with no regular expressions, stemming or phrases: `refund` matches "Refunds", and `art` also matches "start".
- Words are lowercased only to drop repeats and to report them in `words`. Each word matches its spellings in the query as well as its lowercase form. Lowercasing can change a word: `İ` (U+0130) becomes `i` plus a combining dot. Such a word still matches identical text.
- A path is a candidate when any word matches any source. Matching more words, or more kinds of evidence, raises the score.

Sources, the `source` of each reason:

- `purpose`: a record's purpose makes its directory a candidate.
- `description`: an entry's description makes the entry's path a candidate.
- `term`: an entry's terms match for the entry, a record's top-level terms for its directory, with one reason per matching term.
- `reference`: references are followed from every path matched by purpose, description or term. Files cite through their entry and directories through their record's top-level `references`. Each target becomes a candidate with the citing path as `from`, the reference's `why`, and the words the citing path carries. A path carries the words of its own record matches plus every word carried by a path that cites it, so targets' own references are followed in turn. A path is followed again only when its words grow, and the words are finite, so cycles and self-references end. A path cited by several paths gets a reason from each. A reference without a trailing slash that names a directory resolves to that directory. Content matches do not start reference following.
- `content`: every line of every crawled file is searched. The reason holds the words found across all matching lines and the number of matching `lines`.

Scoring and order:

- For each source, the distinct query words its reasons matched are counted once and multiplied by its weight: `purpose`, `description` and `term` 3, `reference` 2, `content` 1. The score is the sum, so written record text outranks references, which outrank raw content, and repeated lines or several matching terms do not inflate it.
- Candidates are sorted by score, highest first, then by path in UTF-16 code unit order. Reasons are listed by source in the order above, then in the order found: records in crawl order, entries in record order, references by citing path in UTF-16 code unit order and then in record order. Nothing depends on randomness or filesystem order, so the same query on the same tree gives byte-identical results.

Limits:

- At most 20 candidates are returned (`limit`) and 3 passages per candidate (`passages`), the first matching lines in line order. Passages are whole lines without the line break and carry no context lines. Directories have none, nor do candidates whose content does not match. Both options must be non-negative integers.
- An empty query or an invalid option throws a `RangeError`.

Files:

- Only `LoadResult.files` and `directories` are searched, so `ignore` applies. `.contextrie` records are searched as records, not as content. Entries and reference targets that are ignored or missing are neither candidates nor followed; Validate reports missing targets. A nested `.contextrie` that matches `ignore` is not loaded, so its purpose, terms, entries and references are not searched, while its directory's files still are unless they are ignored too.- Content is skipped and listed in `skipped`, not as an error, for symbolic links and other non-regular files (`not-regular`; links are never followed), files over 1 MiB (`too-large`), and files with a NUL byte in their first 8000 bytes (`binary`, as git does). Text is decoded as UTF-8, with invalid bytes replaced. Lines are split on `\n`, with a trailing `\r` removed.
- Files that cannot be read are listed in `errors` with their path and message, and load diagnostics are passed through. The search still finishes, and the CLI exits 1.

Other features reuse `grep(root, files, pattern)` from `src/search/index.ts`, which is not a package export. It searches the given repository-rooted files and returns `{ matches, skipped, errors }`, where `matches` holds every matching line of each file, in the order the files were given. A string pattern matches literally and case-sensitively. A `RegExp` is tested on each line, ignoring its global and sticky flags. It skips and reports the same files as find.

The search types `Passage`, `FilePassages`, `SkipReason`, `SkippedFile`, `FileError`, `GrepResult`, `MatchSource`, `Reason`, `Candidate`, `FindOptions`, and `FindResult` are type-only exports from `types.ts`.

### Place — awaiting review

`new Contextrie(root).place(text, options?)` suggests where incoming text belongs, and `confirmPlacement(source, destination)` remembers a confirmed destination for a recurring source. Placement reuses [Find](#find--awaiting-review), is deterministic, and calls no model; agents choose among the suggestions.

Suggestions:

- The text is normalized to NFC and reduced to its searchable words: distinct runs of letters, combining marks, digits and zero-width joiners and non-joiners at least three code points long, without a short list of common English function words such as `the`, `and` and `with`. Combining marks keep Indic vowel signs and viramas, and decomposed accents, inside their words, and joiners keep conjuncts such as Sinhala `ශ්‍රී` whole. Counting code points keeps most Devanagari and Tamil words, while two-code-point words such as Hindi `को` are dropped with the short Latin ones. Find matches words as substrings, so the dropped words would match most record text. Scripts written without spaces, such as Chinese or Japanese, give one word per run, which rarely matches. Find does not normalize record text, so records in another normalization form than NFC do not match. Text without searchable words is not searched.
- The words go to find as one query, in their own spelling, and only its record-text reasons count. A directory is suggested when its record's purpose or terms matched. A file is suggested, with its parent as the `directory`, when its entry's description or terms matched: the text relates to that file, so it can be added there or placed beside it. Reference targets and content matches are not suggested, because they show where a topic is cited or mentioned rather than described. Like find, placement also matches a description or terms written on a directory key in the parent record (`templates/: Replies.`), which the record format does not allow and Validate reports.
- `score` gives one point per distinct word matched by each of purpose, description and term. Suggestions are sorted by score, highest first, then by path (the file, else the directory) in UTF-16 code unit order, so the same text on the same tree always gives the same list.
- Each suggestion has `directory`, an optional `file`, `remembered`, `score` and `reasons`: find's purpose, description and term reasons, plus `{ source: "remembered", id }` for a remembered destination.
- At most 5 suggestions are returned (`limit`, a non-negative integer), and `total` counts them before the limit. An empty source or an invalid limit throws a `RangeError`.
- The result echoes the `source` and the `words`, passes through find's unreadable-file `errors` and load `diagnostics`, and lists `problems` with the remembered destination.

Remembered destinations — **proposed, awaiting the user's decision**. The record format has no field for them, so placement proposes one root-only setting, `sources`, mapping a source id to a repository-rooted destination:

```yaml
sources:
  news@example.com: /docs/news/
  "slack: #support": /docs/support/refunds.md
```

- A source id is any non-empty string the caller chooses, such as an address, a channel or a feed URL. A destination is a crawled directory, stored with its trailing `/`, or a crawled file. Only the root record's `sources` is read.
- `place(text, { source })` lists the source's remembered destination first, marked `remembered: true`, whatever its score. When the destination also matched, its reasons and score are merged into that suggestion instead of listing it twice; otherwise its score is 0. It is suggested even for text without searchable words.
- An empty `sources:` placeholder, which YAML reads as null, means no remembered destinations. A remembered destination that cannot be used is left out and reported in `problems` with the path `/.contextrie`: `sources` is not a mapping, or the destination is not a string, not repository-rooted, missing or ignored.
- `confirmPlacement(source, destination)` checks the destination against the crawl. It must start with `/` and name a crawled directory or file, so missing and ignored paths, `.contextrie` records and paths outside the root throw a `RangeError`. A directory may be given without its trailing slash. It returns `{ source, destination, changed, diagnostics }`.
- Confirming changes or adds one line of the root record and keeps every other line verbatim. When the source already has an entry, only the value on that line changes; its key spelling, spacing and trailing comment stay. A new source gets one `id: destination` line right after the last entry of the `sources` block, indented like the entries, or indented two spaces right after the key line when the block has no entries yet. Entries are never sorted or rewritten. Without a `sources` setting, a `sources:` block with the entry is appended at the end of the record. The block starts at the `sources:` key line, quoted or not, and ends before the next line that starts in the first column and is neither blank nor a comment, so comments, commented-out entries and blank lines in it stay where they are. The added line ends like the line it follows, CRLF or LF, and a byte order mark and a missing final newline are kept. An empty `sources:` placeholder is filled like an empty mapping. Ids and paths that YAML would read differently, such as `yes`, `2024` or text containing `: `, are written as double-quoted JSON strings. Confirming a pair that is already stored writes nothing and returns `changed: false`.
- Confirming needs a block it can edit one line at a time: a value on the key line, such as a flow mapping (`sources: {a: /docs/}`) or `~`, is refused, and so is any entry that is not a single `id: destination` line at the entries' indentation, such as a value continued on the next line or a block scalar. It also refuses, writing nothing, when the root record is missing, does not load or is not writable, when `sources` does not map ids to strings, when the `sources` key cannot be found at the start of a line (as in a flow-style record), or when the text repeats a top-level key or a source id, which YAML parsers keep only the last of without an error. Before writing, the edited text is parsed again and scanned for repeated keys; if anything other than this source's destination would change, such as an alias to an anchor on the replaced value, or the text would not parse, confirming throws and writes nothing. Load problems elsewhere are returned as `diagnostics` and do not stop the confirmation.
- The new text is written to a temporary file beside the record, given the record's mode and renamed over it, so a failed write leaves the record intact. A root record that is a symbolic link is written through to its target, which stays linked. Two confirmations running at the same time can still overwrite each other's change.
- Open questions: the setting's name and shape (a mapping here; a sequence of single-key mappings would match `mirror`), and whether a file may be remembered or only a directory. Validate does not check `sources` yet; like `mirror` and `ignore`, it should accept the setting only in the root record and check its destinations.

The placement types `PlaceOptions`, `PlaceReason`, `Suggestion`, `PlaceProblem`, `PlaceResult`, and `ConfirmResult` are type-only exports from `types.ts`.

### Command line — awaiting review

```bash
bun cli/index.ts --help
```

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. Registered commands: `find` and `place`. `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

#### `contextrie find`

```bash
bun cli/index.ts find "refund deadline"
bun cli/index.ts find refund --json
```

`contextrie find <query> [--json]` runs [Find](#find--awaiting-review) on the repository rooted at the current directory. Several arguments are joined with spaces into one query, and `--` ends the options so that a query can start with `-`. Text output lists each candidate as `<path> (score N)`, followed by its indented reasons and passages, with a blank line between candidates. Each run of whitespace in record text and passages, line breaks included, is collapsed to one space. Multi-line YAML text therefore stays on its reason's line and cannot pass for another line; `--json` keeps the text unchanged. A final `Showing 20 of N candidates.` line appears when the limit cut the list. With no candidates, it prints `No candidates for "<query>".`. `--json` prints the whole `FindResult` as JSON indented by two spaces. Load diagnostics and unreadable files are reported on stderr as `contextrie find: <path>: …`.

For the `docs/support/.contextrie` example from issue #66, with `docs/support/refunds.md` starting with `# Refunds` and `policies/refunds.md` containing `Refunds are allowed within 30 days.`:

```text
$ contextrie find refund
/docs/support/refunds.md (score 4)
  description: Explains when a customer can request a refund.
  content: 1 matching line
    1: # Refunds

/policies/refunds.md (score 3)
  reference from /docs/support/refunds.md: The refund deadline quoted here comes from this policy.
  content: 1 matching line
    1: Refunds are allowed within 30 days.
```

Exit status: 0 when candidates are found and no problem is reported. 1 when there are no candidates, or when any load diagnostic (`unreadable`, `syntax`, `not-mapping` or `invalid-setting`) or unreadable file is reported; the results are still printed. 2 for a usage error: a missing or empty query, or an unknown option.

#### `contextrie place`

```bash
bun cli/index.ts place "A customer wants a refund after 60 days."
bun cli/index.ts place --file incoming.txt --source support@example.com
bun cli/index.ts place --confirm /docs/support/templates/ --source support@example.com
```

`contextrie place <text> [--source <id>] [--json]` runs [Place](#place--awaiting-review) on the repository rooted at the current directory. Several arguments are joined with spaces into one text, and `--` ends the options so that text can start with `-`. `--file <path>`, relative to the current directory, reads the text from a file instead. Text output lists each suggestion as `<file or directory> (score N)`, or `(remembered, score N)`, followed by its indented reasons, with a blank line between suggestions. A final `Showing 5 of N suggestions.` line appears when the limit cut the list. With no suggestions, it prints `No destination to suggest.`. `--json` prints the whole `PlaceResult` as JSON indented by two spaces. Problems with the remembered destination, load diagnostics and unreadable files are reported on stderr as `contextrie place: <path>: …`.

`contextrie place --confirm <destination> --source <id> [--json]` remembers the destination and prints `Remembered <destination> for source "<id>" in /.contextrie.`, or `<destination> is already remembered for source "<id>".` when nothing changed. `--json` prints the `ConfirmResult`. Load problems elsewhere are reported on stderr.

With a root record listing `docs/` and `policies/`, existing `docs/support/refunds.md`, `docs/support/templates/` and `policies/refunds.md`, and these records:

```yaml
# docs/support/.contextrie
purpose: Explains company policies to customers.
entries:
  - templates/
  - refunds.md:
      description: Explains when a customer can request a refund.
      terms: [reimbursement, money back]
      references:
        - path: /policies/refunds.md
          why: The refund deadline quoted here comes from this policy.
```

```yaml
# docs/support/templates/.contextrie
purpose: Reusable customer replies.
entries: []
```

```text
$ contextrie place "A customer wants a refund after 60 days."
/docs/support/refunds.md (score 2)
  description: Explains when a customer can request a refund.

/docs/support/ (score 1)
  purpose: Explains company policies to customers.

/docs/support/templates/ (score 1)
  purpose: Reusable customer replies.

$ contextrie place --confirm /docs/support/templates --source support@example.com
Remembered /docs/support/templates/ for source "support@example.com" in /.contextrie.

$ contextrie place "A customer wants a refund after 60 days." --source support@example.com
/docs/support/templates/ (remembered, score 1)
  remembered for source "support@example.com"
  purpose: Reusable customer replies.

/docs/support/refunds.md (score 2)
  description: Explains when a customer can request a refund.

/docs/support/ (score 1)
  purpose: Explains company policies to customers.
```

Exit status: 0 when a destination is suggested and every record, file and remembered destination could be used, or when a confirmation succeeds, even with load problems elsewhere. 1 when nothing is suggested, a record or file could not be read, the remembered destination cannot be used, the `--file` cannot be read, or the confirmation fails: an invalid destination, a root record that is missing or does not load, or an edit that cannot be made safely. Suggestions are still printed. 2 for a usage error: no text arguments, or only blank ones, without `--file`; text together with `--file`; `--confirm` without `--source` or with text; `--file`, `--source` or `--confirm` without a value or given twice; an empty `--source`; or an unknown option. Repeating `--json` changes nothing. An empty `--file` is not a usage error: it has no searchable words.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; no code calls it yet. `Contextrie` loads and parses records and applies the root `ignore` setting while crawling. Find is implemented, with the `contextrie find` command. Place is implemented, with the `contextrie place` command; the root `sources` setting it uses to remember destinations is proposed and awaits the user's decision. Validate, mirror, maintain and assess are not implemented. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
