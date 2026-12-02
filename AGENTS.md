# Repository guide

Contextrie is a repository librarian for agents: maintain descriptions of repository contents and find evidence. Agents supply judgment and suggest text. Read [README.md](README.md) and [issue #66](https://github.com/feuersteiner/contextrie/issues/66) for the design; the current name is `contextrie` and directory records use `.contextrie`.

## Layout

- `index.ts`: public runtime exports.
- `types.ts`: public type-only exports from `src/types.ts` and feature `types.ts` modules.
- `src/types.ts`: dependency-free shared record types.
- `src/index.ts`: the `Contextrie` main class; it takes a repository root and delegates to feature command classes.
- `src/catalog/`: ingestion and placement, descriptions and record maintenance, and change assessment; `assess.ts` holds the `Assessor` command, which collects passages citing or mentioning changed paths and has Jev judge them through judgy.
- `src/search/`: the `Search` command ranks evidence for a query through purposes, descriptions, terms, references, and file contents; `grep` returns matching lines as passages for other features.
- `src/mirror/`: refresh generated sections while preserving handwritten text.
- `src/validate/`: the `Validate` command checks schema, duplicates, missing targets, and reference cycles, and includes the loader's diagnostics.
- `src/loader/`: crawl the repository, parse `.contextrie` records and root settings, report load diagnostics, and normalize entries.
- `cli/index.ts`: the `contextrie <command> [args]` dispatcher and its command registry.
- `cli/validate.ts`: the `contextrie validate [--] [root]` command.
- `cli/find.ts`: the `contextrie find <query> [--json]` command.
- `cli/assess.ts`: the `contextrie assess <path...> [--note <text>] [--model <name>] [--json]` command.
- `cli/types.ts`: CLI command and IO types.
- `**/*.test.ts`: `bun test` files, colocated with the module they cover.

Feature directories other than `src/loader/`, `src/validate/`, `src/search/` and the assessment part of `src/catalog/` still contain empty command classes and type modules. Read [src/AGENTS.md](src/AGENTS.md) before changing source internals. Mirror and ignore settings belong only in the root record; the loader reads both and applies `ignore` while crawling, and mirror writing remains unimplemented.

Add a CLI command as `cli/<command>.ts` exporting `run(args, io)`, which returns the exit code, and register it with one line in the `commands` object in `cli/index.ts`. Exit 0 on success, 1 on failure and 2 on a usage error.

## Development

Use Bun and TypeScript. Install dependencies with `bun install`. Run `bun test` for the tests, `bun run typecheck` (`tsc --noEmit`) for type checking, and `git diff --check` before committing. Put tests in a `*.test.ts` file beside the module they cover; build fixtures in temporary directories, and never call the network. Assess is the only code that calls a model (Jev through judgy); its tests inject a fake `fetch` and never make a live call.

Keep changes scoped to the requested work and keep README indexes aligned with the repository layout. Persist agreed design decisions in README.md or relevant scoped documentation as part of the changes, and present them for user review before committing. Commit and push only with explicit authorization.
