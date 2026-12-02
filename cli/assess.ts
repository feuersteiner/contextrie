import type { AssessOptions, AssessPassage, AssessResult } from "../src/catalog/types.ts";
import { Contextrie } from "../src/index.ts";
import type { CliIO } from "./types.ts";

const USAGE = [
  "Usage: contextrie assess <path...> [--note <text>] [--model <name>] [--json]",
  "",
  "Find passages that changed paths may make stale in the repository rooted at the current directory:",
  "files and directories whose references cite a changed path or an ancestor directory of it, and lines",
  "that mention a changed path or its name without a reference. When TYPESAFE_AI_API_KEY is set, Jev judges",
  "whether each passage needs an edit. Paths are relative to the repository root; a leading / is optional.",
  "Put `--` before a path that starts with `-`.",
  "",
  "Options:",
  "  --note <text>   Describe what changed; sent to Jev with every passage.",
  "  --model <name>  The Jev model. Default: jev-latest.",
  "  --json          Print the full result as JSON, with record text, passages and messages unchanged.",
  "  -h, --help      Show this help.",
  "",
  "Text output collapses each run of whitespace, line breaks included, in record text, passage lines and",
  "failure messages to one space, so every reason and passage line stays on its own line.",
  "",
  "Exit status: 0 when no passage needs an edit, 1 when a passage needs an edit, was not judged or failed",
  "to be judged, or a record or file could not be read, 2 on a usage error.",
  "",
].join("\n");

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Keep record text, passage lines and messages on one output line, so they cannot pass for other lines. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Lines of a file; or for a record passage, a directory's purpose or the description of a file without readable text. */
const location = ({ path, line, end }: AssessPassage): string => {
  if (line === undefined) return path.endsWith("/") ? "purpose" : "description";
  return line === end ? `line ${line}` : `lines ${line}-${end}`;
};

/** The verdict of a shown passage; passages judged not to need an edit are not shown. */
const verdict = ({ judgment }: AssessPassage): string => {
  switch (judgment.status) {
    case "judged":
      return `needs an edit (probability ${judgment.probability.toFixed(2)})`;
    case "failed":
      return `judgment failed: ${oneLine(judgment.message)}`;
    case "unjudged":
      return "not judged";
  }
};

const passageLines = (passage: AssessPassage): string[] => {
  const { changed, line, text, reason } = passage;
  return [
    `  ${location(passage)}, for ${changed}: ${verdict(passage)}`,
    ...(reason.kind === "mention"
      ? ["    unlinked mention"]
      : reason.references.map(({ path, why }) =>
          why === undefined ? `    cites ${path}` : `    cites ${path}: ${oneLine(why)}`,
        )),
    ...(line === undefined
      ? [`    ${oneLine(text) || "(none recorded)"}`]
      : text.split("\n").map((part, index) => `    ${line + index}: ${oneLine(part)}`)),
  ];
};

/** Passages that need an edit, failed or were not judged, grouped by path, then a summary line. */
const report = ({ changed, judged, passages }: AssessResult): string => {
  if (!passages.length) return `No passages cite or mention ${changed.join(", ")}.\n`;
  const shown = passages.filter(({ judgment }) => judgment.status !== "judged" || judgment.needsEdit);
  const blocks: string[][] = [];
  shown.forEach((passage, index) => {
    if (passage.path !== shown[index - 1]?.path) blocks.push([passage.path]);
    blocks.at(-1)?.push(...passageLines(passage));
  });
  const needing = shown.filter(({ judgment }) => judgment.status === "judged").length;
  const failed = shown.filter(({ judgment }) => judgment.status === "failed").length;
  const summary = judged
    ? `Judged ${plural(passages.length, "passage")}: ${needing} needing an edit${failed ? `, ${failed} failed` : ""}.`
    : `Found ${plural(passages.length, "passage")}; none were judged.`;
  return [...blocks.map((lines) => lines.join("\n")), summary].join("\n\n") + "\n";
};

/**
 * Run `contextrie assess`. `overrides` serves tests: the repository root instead of the current directory,
 * and the `fetch` judgy sends Jev requests with.
 */
export const run = async (
  args: string[],
  io: CliIO,
  overrides: { cwd?: string; fetch?: AssessOptions["fetch"] } = {},
): Promise<number> => {
  const usageError = (message: string) => {
    io.stderr(`contextrie assess: ${message}\n\n${USAGE}`);
    return 2;
  };
  const paths: string[] = [];
  const options: AssessOptions = { fetch: overrides.fetch };
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      paths.push(...args.slice(index + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--json") json = true;
    else if (arg === "--note" || arg === "--model") {
      const value = args[index + 1];
      if (value === undefined) return usageError(`${arg} needs a value`);
      if (arg === "--note") options.note = value;
      else options.model = value;
      index += 1;
    } else if (arg.startsWith("-")) return usageError(`unknown option "${arg}"`);
    else paths.push(arg);
  }
  if (!paths.length) return usageError("missing path");
  if (paths.some((path) => path.trim() === "")) return usageError("empty path");

  let result: AssessResult;
  try {
    const rooted = paths.map((path) => (path.startsWith("/") ? path : `/${path}`));
    result = await new Contextrie(overrides.cwd ?? process.cwd()).assess(rooted, options);
  } catch (error) {
    if (error instanceof RangeError) return usageError(error.message);
    throw error;
  }

  io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : report(result));
  if (!result.judged && result.passages.length) io.stderr(`contextrie assess: ${result.message}\n`);
  for (const { path, kind, message } of result.diagnostics) io.stderr(`contextrie assess: ${path}: ${kind}: ${message}\n`);
  for (const { path, message } of result.errors) io.stderr(`contextrie assess: ${path}: ${message}\n`);
  const open = result.passages.some(({ judgment }) => judgment.status !== "judged" || judgment.needsEdit);
  return open || result.diagnostics.length > 0 || result.errors.length > 0 ? 1 : 0;
};
