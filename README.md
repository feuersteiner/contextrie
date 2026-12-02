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

- Only `LoadResult.files` and `directories` are searched, so `ignore` applies. `.contextrie` records are searched as records, not as content. Entries and reference targets that are ignored or missing are neither candidates nor followed; Validate reports missing targets. A nested `.contextrie` that matches `ignore` is not loaded, so its purpose, terms, entries and references are not searched, while its directory's files still are unless they are ignored too.
- Content is skipped and listed in `skipped`, not as an error, for symbolic links and other non-regular files (`not-regular`; links are never followed), files over 1 MiB (`too-large`), and files with a NUL byte in their first 8000 bytes (`binary`, as git does). Text is decoded as UTF-8, with invalid bytes replaced. Lines are split on `\n`, with a trailing `\r` removed.
- Files that cannot be read are listed in `errors` with their path and message, and load diagnostics are passed through. The search still finishes, and the CLI exits 1.

Other features reuse `grep(root, files, pattern)` from `src/search/index.ts`, which is not a package export. It searches the given repository-rooted files and returns `{ matches, skipped, errors }`, where `matches` holds every matching line of each file, in the order the files were given. A string pattern matches literally and case-sensitively. A `RegExp` is tested on each line, ignoring its global and sticky flags. It skips and reports the same files as find.

The search types `Passage`, `FilePassages`, `SkipReason`, `SkippedFile`, `FileError`, `GrepResult`, `MatchSource`, `Reason`, `Candidate`, `FindOptions`, and `FindResult` are type-only exports from `types.ts`.

### Assess changes — awaiting review

`new Contextrie(root).assess(paths, options?)` finds the passages that changed paths may make stale, then asks Jev through [judgy](https://www.npmjs.com/package/judgy) whether each one needs an edit. It returns an `AssessResult` with these fields:

- `changed`: the normalized changed paths.
- `judged`: whether the passages were judged, with a `message` when they were not.
- `model`: the Jev model.
- `passages`: one entry per candidate passage and changed path, with its judgment.
- `files`: the paths needing an edit.
- `skipped`, `errors` and `diagnostics`: skipped files, unreadable files and load problems.

Changed paths:

- Paths are repository-rooted, and they may name deleted files. `.` and `..` segments are resolved, and duplicates are dropped.
- A `RangeError` is thrown for an empty list, a path without a leading `/`, a path that escapes the root, or an empty model name.
- A path is a directory when it ends in `/` or names a crawled directory. End a deleted directory's path with `/`.
- `/` is the repository root. Only references to `/` cite it, and it has no mentions.

Each passage carries the `changed` path it was found for and a `reason`. There are two kinds of reason.

`reference`: the passage's entry cites the changed path.

- An entry cites the changed path when one of its references names that path or one of its ancestor directories, with or without a trailing slash. For example, `/policies/refunds.md`, `/policies/`, `/policies` and `/` all cite `/policies/refunds.md`. A reference to a file inside a changed directory does not cite the directory.
- Files cite through their entry. Directories cite through the top-level `references` of their record.
- The reason carries the `record` that holds the citation and the citing `references`, in record order. When an entry cites the path more than once, every citing reference is listed. For a file, the reason also carries the entry's `description`.
- A citing file is split into passages of at most 40 lines, so Jev sees the whole file.
- Some citing entries have one record passage instead, without line numbers:
  - A citing directory's passage is its record's `purpose`.
  - A citing file without readable text has its entry's `description` as its passage. A file has no readable text when it is empty, unreadable, or skipped as in Find (binary, over 1 MiB, or not a regular file). The file still appears in `skipped` or `errors`, and Jev is told that its content is not available as text.
  - When no purpose or description is recorded, the passage text is empty. Jev still judges the passage on the citing references and their `why`, and is told that nothing is recorded. The CLI shows `(none recorded)`.
- So every citing entry is judged, or listed as unjudged. Only these entries are left out: the entry for the changed path itself, and entries whose files are ignored or missing.

`mention`: a line mentions the changed path's name, but its file's own entry has no reference to it.

- A reference on the file's directory record does not count. That directory is a separate `reference` passage, so the line is still reported as an unlinked mention.

- A changed file is mentioned when a line contains its name as a whole path segment. For example, `refunds.md` matches `See refunds.md.` and `/policies/refunds.md`, but not `old-refunds.md`, `refunds.mdx` or `refunds.md.bak`.
- A changed directory is mentioned by its name followed by `/`, such as `policies/`. The root has no name, so it has no mentions.
- Matching is literal and case-sensitive. Each matching line is one passage.
- The changed file itself is not searched. Files whose entry cites the changed path are not searched either, because their own passages already cover them.

Judgment:

- Each distinct passage goes to Jev as one context in one request. A passage is distinct by its path and lines.
- The request asks one focused bool question for each changed path the passage relates to. The question id is the changed path: `question(changed).ask(...).bool({ true, false })`. Questions in one judgy run are independent, and each one sees only the context.
  - Question: `Given that <changed> changed, does this passage need an edit?`
  - `true`: `The passage relies on <changed>, and the change may have made it wrong, outdated or broken.`
  - `false`: `The passage is still accurate after the change, or it does not rely on <changed>.`
- The context holds these lines:
  - for each related changed path, the path itself, then either the citing references with their `why` (for a reference), or a line saying the file mentions the path's name, which may refer to the changed path, without a reference (for a mention);
  - the caller's `note` about what changed, when given;
  - the entry's description, for a block of a citing file;
  - the passage and its location. For a record passage, this is the purpose, or the description of a file whose content is not available as text.
- No diff or excerpt of the changed file is sent. Describe the change in `note` for better judgments.
- `judgment` takes one of three forms:
  - `judged`, with `needsEdit` and `probability`. `probability` is how likely the passage needs an edit. `needsEdit` is true from 0.5, as judgy decides.
  - `failed`, with a `message`, when the request or its answer failed. judgy returns failures as values. A failed request fails every question it carried, and a malformed answer fails only its own question. Each failure is reported on its passage and changed path, and the other passages are still judged.
  - `unjudged`, when no key is set.
- Cost: there is one request per distinct passage, not per passage and changed path. Requests are sent one at a time, in output order.
  - For example, take a 2000-line file citing `/src/`, assessed for 20 changed files under `/src/`. That is 50 requests with 20 questions each, not 1000 requests.
  - The number of passages has no limit, so a widely mentioned name, or a large citing file, still leads to many requests.

Configuration:

- The API key comes only from the `TYPESAFE_AI_API_KEY` environment variable. It goes to judgy and is never logged, returned or written to disk.
- Surrounding whitespace is trimmed from the key. When the key is unset, empty or only whitespace, nothing is sent. Every passage is `unjudged`, `judged` is false, `files` is empty, and `message` says that the key is not set.
- `model` picks the Jev model. It defaults to `jev-latest`.
- `note` describes the change. A blank note counts as none.
- `fetch` replaces the `fetch` that judgy sends requests with, for tests or proxies. Tests always inject a fake.

Order and files:

- Passages are sorted by path in UTF-16 code unit order, then by first line, then by last line, then by changed path. A record passage comes before any line. The entries for one passage are therefore next to each other, and requests follow this order. The same input on the same tree always gives the same passages and the same request order.
- `files` lists the paths that have at least one passage judged to need an edit.
- Only `LoadResult.files` are searched, so `ignore` applies. Skipped and unreadable files are reported as in Find, and load diagnostics are passed through.
- A nested `.contextrie` that matches `ignore` is not loaded, so its references cite nothing. Its directory's other files are still searched for mentions unless they are ignored too.

The catalog types `AssessOptions`, `AssessReason`, `AssessJudgment`, `AssessPassage`, and `AssessResult` are type-only exports from `types.ts`.

### Command line — awaiting review

```bash
bun cli/index.ts --help
```

The CLI runs as `contextrie <command> [args]` and is installed as the package's `contextrie` bin. Registered commands: `validate` (see [Validation](#validation--awaiting-review)), `find` (see [Find](#find--awaiting-review)) and `assess` (see [Assess changes](#assess-changes--awaiting-review)). `-h`, `--help` and `help` print usage and exit 0. Running it without a command prints usage to stderr and exits 2, and an unknown command exits 2. Commands exit 0 on success and 1 on failure, and `contextrie <command> --help` is passed to the command.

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

#### `contextrie assess`

```bash
bun cli/index.ts assess policies/refunds.md --note "The refund deadline is now 14 days."
bun cli/index.ts assess /policies/ --json
```

`contextrie assess <path...> [--note <text>] [--model <name>] [--json]` runs [Assess changes](#assess-changes--awaiting-review) on the repository rooted at the current directory.

- Paths are relative to the repository root, and the leading `/` is optional, so `git diff --name-only` output can be passed as is. `--` ends the options.
- `--note` and `--model` set the options with the same names. When an option is repeated, its last value wins.
- Jev is called only when `TYPESAFE_AI_API_KEY` is set.

Text output lists each path that has passages needing an edit, failed passages or unjudged passages. Each passage shows:

- its location, its changed path and its verdict. The location is a line range, or `purpose` or `description` for a record passage;
- its reasons;
- its lines, or its purpose or description, shown as `(none recorded)` when empty.

A summary line follows. Its count is of entries, one per passage and changed path, not of requests. Passages judged not to need an edit appear only in the summary count and in `--json`. With no passages, it prints `No passages cite or mention <paths>.`. As in `contextrie find`, text output collapses each run of whitespace in `why` text, purposes, passage lines and failure messages to one space, line breaks and stray carriage returns included, so multi-line text cannot pass for another line. `--json` prints the whole `AssessResult` as JSON indented by two spaces, with that text unchanged.

When passages exist but no key is set, stderr gets `contextrie assess: TYPESAFE_AI_API_KEY is not set, so the passages were not judged.`. Load diagnostics and unreadable files are reported on stderr as `contextrie assess: <path>: …`.

This example uses the `docs/support/.contextrie` record from issue #66. `docs/support/refunds.md` holds `# Refunds` and `Customers can request a refund within 30 days.`, and `help.md` holds `# Help` and `The deadline is set in policies/refunds.md.`. With no key set, the output is:

```text
$ contextrie assess policies/refunds.md
/docs/support/refunds.md
  lines 1-2, for /policies/refunds.md: not judged
    cites /policies/refunds.md: The refund deadline quoted here comes from this policy.
    1: # Refunds
    2: Customers can request a refund within 30 days.

/help.md
  line 2, for /policies/refunds.md: not judged
    unlinked mention
    2: The deadline is set in policies/refunds.md.

Found 2 passages; none were judged.
```

With a key, each verdict reads `needs an edit (probability 0.91)` or `judgment failed: <message>`, using the probability Jev returns. The summary then reads `Judged 2 passages: 1 needing an edit.`, with `, N failed` added when judgments failed.

Exit status:

- 0 when no passage needs an edit: there are no passages, or Jev judged that none needs an edit, and every record and file was read.
- 1 when a passage needs an edit, a judgment failed, passages were not judged because no key is set, or a record or file could not be read.
- 2 for a usage error: no path, an empty path, a path that escapes the root, an option without a value, an empty model, or an unknown option.

## Status

Version 1.0.0 is developed on the `v2` branch. [judgy](https://www.npmjs.com/package/judgy) (Jev provider) is the decision-model dependency for focused yes/no judgments; only Assess changes calls it. `Contextrie` loads and parses records and applies the root `ignore` setting while crawling. `Contextrie` validates records, and `contextrie validate` reports the findings. Find is implemented, with the `contextrie find` command. Assess changes is implemented, with the `contextrie assess` command; it judges passages with Jev when `TYPESAFE_AI_API_KEY` is set. Mirror, maintain and place are not implemented. The five module directories are agreed: catalog, search, mirror, validate, and loader.

## Development

Requires Bun. Install dependencies, run the tests and type-check:

```bash
bun install
bun test
bun run typecheck
```

Tests are colocated `*.test.ts` files that build fixtures in temporary directories. Assess tests inject a fake `fetch` shaped like Jev's responses and stub the global `fetch` to fail, so no test reaches the network or calls Jev.

Runtime exports live in `index.ts`, public types in `types.ts`, implementation in `src/`, and the CLI in `cli/`.
