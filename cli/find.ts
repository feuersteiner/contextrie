import { Contextrie } from "../src/index.ts";
import type { Reason } from "../src/search/types.ts";
import type { CliIO } from "./types.ts";

const USAGE = [
  "Usage: contextrie find <query> [--json]",
  "",
  "Find evidence for <query> in the repository rooted at the current directory: record purposes,",
  "entry descriptions and terms, references from matched entries, and file contents.",
  "Words are matched case-insensitively as substrings; a path matching any word is a candidate.",
  "Several arguments are joined into one query; put `--` before a query that starts with `-`.",
  "",
  "Options:",
  "  --json      Print the full result as JSON.",
  "  -h, --help  Show this help.",
  "",
  "Exit status: 0 when candidates are found, 1 when none are found or a record or file",
  "could not be read, 2 on a usage error.",
  "",
].join("\n");

const reasonLine = (reason: Reason): string => {
  switch (reason.source) {
    case "reference":
      return reason.why === undefined ? `reference from ${reason.from}` : `reference from ${reason.from}: ${reason.why}`;
    case "content":
      return `content: ${reason.lines} matching ${reason.lines === 1 ? "line" : "lines"}`;
    default:
      return `${reason.source}: ${reason.text}`;
  }
};

export const run = async (args: string[], io: CliIO): Promise<number> => {
  const words: string[] = [];
  let json = false;
  for (const [index, arg] of args.entries()) {
    if (arg === "--") {
      words.push(...args.slice(index + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) {
      io.stderr(`contextrie find: unknown option "${arg}"\n\n${USAGE}`);
      return 2;
    } else words.push(arg);
  }
  const query = words.join(" ");
  if (query.trim() === "") {
    io.stderr(`contextrie find: missing query\n\n${USAGE}`);
    return 2;
  }

  const result = await new Contextrie(process.cwd()).find(query);

  if (json) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  else if (result.candidates.length === 0) io.stdout(`No candidates for "${query}".\n`);
  else {
    const blocks = result.candidates.map(({ path, score, reasons, passages }) =>
      [
        `${path} (score ${score})`,
        ...reasons.map((reason) => `  ${reasonLine(reason)}`),
        ...passages.map(({ line, text }) => `    ${line}: ${text}`),
      ].join("\n"),
    );
    const truncated = result.total > result.candidates.length;
    const footer = truncated ? `\nShowing ${result.candidates.length} of ${result.total} candidates.\n` : "";
    io.stdout(`${blocks.join("\n\n")}\n${footer}`);
  }

  for (const { path, kind, message } of result.diagnostics) io.stderr(`contextrie find: ${path}: ${kind}: ${message}\n`);
  for (const { path, message } of result.errors) io.stderr(`contextrie find: ${path}: ${message}\n`);
  const failed = result.diagnostics.length > 0 || result.errors.length > 0;
  return result.candidates.length > 0 && !failed ? 0 : 1;
};
