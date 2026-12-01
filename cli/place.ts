import { readFile } from "node:fs/promises";
import type { ConfirmResult, PlaceReason } from "../src/catalog/types.ts";
import { Contextrie } from "../src/index.ts";
import type { CliIO } from "./types.ts";

const USAGE = [
  "Usage: contextrie place <text> [--source <id>] [--json]",
  "       contextrie place --file <path> [--source <id>] [--json]",
  "       contextrie place --confirm <destination> --source <id> [--json]",
  "",
  "Suggest where incoming text belongs in the repository rooted at the current directory: directories",
  "whose purpose or terms, and files whose entry description or terms, mention the text's words.",
  "With --source, the destination remembered for that source comes first.",
  "Several arguments are joined into one text; put `--` before text that starts with `-`.",
  "",
  "--confirm remembers <destination>, a repository-rooted directory or file, for the source",
  "in the root .contextrie `sources` setting.",
  "",
  "Options:",
  "  --file <path>            Read the text from a file.",
  "  --source <id>            The recurring source the text comes from.",
  "  --confirm <destination>  Remember the destination for --source.",
  "  --json                   Print the full result as JSON.",
  "  -h, --help               Show this help.",
  "",
  "Exit status: 0 on success, 1 when nothing is suggested or something failed, 2 on a usage error.",
  "",
].join("\n");

const reasonLine = (reason: PlaceReason): string =>
  reason.source === "remembered" ? `remembered for source ${JSON.stringify(reason.id)}` : `${reason.source}: ${reason.text}`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const run = async (args: string[], io: CliIO): Promise<number> => {
  const usageError = (message: string) => {
    io.stderr(`contextrie place: ${message}\n\n${USAGE}`);
    return 2;
  };
  const words: string[] = [];
  let file: string | undefined;
  let source: string | undefined;
  let confirm: string | undefined;
  let json = false;
  const rest = [...args];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === "--") {
      words.push(...rest.splice(0));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--json") json = true;
    else if (arg === "--file" || arg === "--source" || arg === "--confirm") {
      const value = rest.shift();
      if (value === undefined) return usageError(`${arg} needs a value`);
      if ((arg === "--file" ? file : arg === "--source" ? source : confirm) !== undefined) {
        return usageError(`${arg} given twice`);
      }
      if (arg === "--file") file = value;
      else if (arg === "--source") source = value;
      else confirm = value;
    } else if (arg.startsWith("-")) return usageError(`unknown option "${arg}"`);
    else words.push(arg);
  }
  if (source === "") return usageError("--source needs a non-empty id");
  const contextrie = new Contextrie(process.cwd());

  if (confirm !== undefined) {
    if (words.length || file !== undefined) return usageError("--confirm takes no text or --file");
    if (source === undefined) return usageError("--confirm needs --source");
    let result: ConfirmResult;
    try {
      result = await contextrie.confirmPlacement(source, confirm);
    } catch (error) {
      io.stderr(`contextrie place: ${messageOf(error)}\n`);
      return 1;
    }
    if (json) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.changed) io.stdout(`Remembered ${result.destination} for source ${JSON.stringify(source)} in /.contextrie.\n`);
    else io.stdout(`${result.destination} is already remembered for source ${JSON.stringify(source)}.\n`);
    for (const { path, kind, message } of result.diagnostics) io.stderr(`contextrie place: ${path}: ${kind}: ${message}\n`);
    return 0;
  }

  if (words.length && file !== undefined) return usageError("give the text as arguments or with --file, not both");
  let text = words.join(" ");
  if (file !== undefined) {
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      io.stderr(`contextrie place: ${file}: ${messageOf(error)}\n`);
      return 1;
    }
  } else if (text.trim() === "") return usageError("missing text");

  const result = await contextrie.place(text, { source });

  if (json) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  else if (result.suggestions.length === 0) io.stdout("No destination to suggest.\n");
  else {
    const blocks = result.suggestions.map(({ directory, file: target, remembered, score, reasons }) =>
      [
        `${target ?? directory} (${remembered ? "remembered, " : ""}score ${score})`,
        ...reasons.map((reason) => `  ${reasonLine(reason)}`),
      ].join("\n"),
    );
    const truncated = result.total > result.suggestions.length;
    const footer = truncated ? `\nShowing ${result.suggestions.length} of ${result.total} suggestions.\n` : "";
    io.stdout(`${blocks.join("\n\n")}\n${footer}`);
  }

  for (const { path, message } of result.problems) io.stderr(`contextrie place: ${path}: ${message}\n`);
  for (const { path, kind, message } of result.diagnostics) io.stderr(`contextrie place: ${path}: ${kind}: ${message}\n`);
  for (const { path, message } of result.errors) io.stderr(`contextrie place: ${path}: ${message}\n`);
  const failed = result.problems.length > 0 || result.diagnostics.length > 0 || result.errors.length > 0;
  return result.suggestions.length > 0 && !failed ? 0 : 1;
};
