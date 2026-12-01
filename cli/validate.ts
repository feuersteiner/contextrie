import { Contextrie } from "../index.ts";
import type { CliIO } from "./types.ts";

const USAGE = `Usage: contextrie validate [--] [root]

Check every .contextrie record under root (default: the current directory) for load errors,
schema errors, duplicate entries and references, missing targets and reference cycles.
Prints one line per finding, then a summary. Use -- before a root that starts with "-".

Exit codes: 0 no findings, 1 one or more findings, 2 usage error.
`;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** `contextrie validate [--] [root]`: print every finding as `<record file>: <kind> <path>: <message>`. */
export const run = async (args: string[], io: CliIO): Promise<number> => {
  // Arguments after `--` are roots, never options.
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  if (options.includes("-h") || options.includes("--help")) {
    io.stdout(USAGE);
    return 0;
  }
  const option = options.find((arg) => arg.startsWith("-"));
  const roots = end === -1 ? options : [...options, ...args.slice(end + 1)];
  if (option !== undefined || roots.length > 1) {
    const problem = option !== undefined ? `unknown option "${option}"` : `expected at most one root, found ${roots.length}`;
    io.stderr(`contextrie validate: ${problem}\n\n${USAGE}`);
    return 2;
  }

  const { records, findings } = await new Contextrie(roots[0] ?? ".").validate();
  for (const { record, kind, path, message } of findings) io.stdout(`${record}.contextrie: ${kind} ${path}: ${message}\n`);
  const cycles = findings.filter(({ kind }) => kind === "cycle").length;
  const summary =
    findings.length === 0
      ? "no findings"
      : `${count(findings.length, "finding")}${cycles ? `, including ${count(cycles, "cycle")}` : ""}`;
  io.stdout(`Checked ${count(records.length, "record")}: ${summary}.\n`);
  return findings.length === 0 ? 0 : 1;
};
