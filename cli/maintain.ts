import { parseArgs } from "node:util";
import { Contextrie } from "../index.ts";
import type { MaintainResult } from "../types.ts";
import type { CliIO } from "./types.ts";

const USAGE = `Usage:
  contextrie maintain [--root <dir>] [--since <ref>] [--no-git] [--json]
  contextrie maintain describe <path> --description <text> [--terms <a,b>] [--root <dir>]

Flag missing or stale descriptions after additions, edits, moves and deletions,
or write an agent-supplied description to the record that owns <path>.
<path> is repository-rooted: /src/index.ts for a file, /src/ for a directory.

Options:
  --root <dir>          Repository root (default: the current directory).
  --since <ref>         Base ref for moves and edits, compared with the working tree (default: HEAD).
  --no-git              Skip moves and edits; cannot be combined with --since.
  --json                Print the findings and diagnostics as JSON.
  --description <text>  The description to write (describe).
  --terms <a,b>         Comma-separated terms to write (describe); they replace existing terms, "" removes them.
  -h, --help            Show this help.

Exit codes: 0 no findings, 1 findings, diagnostics or a failed write, 2 usage error.
`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const usageError = (io: CliIO, message: string): number => {
  io.stderr(`contextrie maintain: ${message}\nRun \`contextrie maintain --help\` for usage.\n`);
  return 2;
};

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

const report = (result: MaintainResult, io: CliIO): void => {
  for (const { kind, path, record, message } of result.findings) {
    io.stdout(`${record}.contextrie: ${kind} ${path}: ${message}\n`);
  }
  for (const { kind, path, message } of result.diagnostics) io.stderr(`contextrie maintain: ${kind} ${path}: ${message}\n`);
  const { findings, diagnostics } = result;
  io.stdout(
    findings.length + diagnostics.length === 0
      ? "No findings.\n"
      : `${count(findings.length, "finding")}, ${count(diagnostics.length, "diagnostic")}.\n`,
  );
};

/** `contextrie maintain`: flag missing or stale descriptions, or write one with `describe`. */
export const run = async (args: string[], io: CliIO): Promise<number> => {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        root: { type: "string" },
        since: { type: "string" },
        "no-git": { type: "boolean" },
        json: { type: "boolean" },
        description: { type: "string" },
        terms: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return usageError(io, messageOf(error));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  const contextrie = new Contextrie(values.root ?? process.cwd());
  const [subcommand, path, ...extra] = positionals;

  if (subcommand === "describe") {
    if (path === undefined) return usageError(io, "describe needs a <path>");
    if (extra[0] !== undefined) return usageError(io, `unexpected argument "${extra[0]}"`);
    if (values.since !== undefined || values["no-git"] || values.json) {
      return usageError(io, "--since, --no-git and --json do not apply to describe");
    }
    if (!path.startsWith("/")) return usageError(io, `<path> must be repository-rooted and start with "/": ${path}`);
    if (values.description === undefined || values.description.trim() === "") {
      return usageError(io, "describe needs a non-empty --description <text>");
    }
    const terms = values.terms?.split(",").map((term) => term.trim()).filter((term) => term !== "");
    try {
      const { written } = await contextrie.describe(path, values.description, terms);
      io.stdout(written.length === 0 ? `No change: ${path} already has this description.\n` : written.map((file) => `Wrote ${file}\n`).join(""));
      return 0;
    } catch (error) {
      io.stderr(`contextrie maintain describe: ${messageOf(error)}\n`);
      return 1;
    }
  }

  if (subcommand !== undefined) return usageError(io, `unexpected argument "${subcommand}"`);
  if (values.description !== undefined || values.terms !== undefined) {
    return usageError(io, "--description and --terms apply only to describe");
  }
  if (values.since !== undefined && values["no-git"]) return usageError(io, "--since needs git, so it cannot be combined with --no-git");
  let result: MaintainResult;
  try {
    result = await contextrie.maintain({ since: values.since, git: !values["no-git"] });
  } catch (error) {
    io.stderr(`contextrie maintain: ${messageOf(error)}\n`);
    return 1;
  }
  if (values.json) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  else report(result, io);
  return result.findings.length + result.diagnostics.length === 0 ? 0 : 1;
};
