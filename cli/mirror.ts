import { Contextrie } from "../index.ts";
import type { MirrorChange } from "../types.ts";
import type { CliIO } from "./types.ts";

const USAGE = `Usage: contextrie mirror [--check] [--] [root]

Refresh the generated "## Contextrie" section in each enabled mirror file
from the .contextrie record of the file's directory. Use -- before a root
that starts with "-".

Arguments:
  root        Repository root (default: the current directory).

Options:
  --check     Report stale or missing sections without writing; exit 1 if any.
  -h, --help  Show this help.
`;

const describe = ({ path, record, reason }: MirrorChange, check: boolean): string => {
  const source = `${record}.contextrie`;
  if (check) return reason === "stale" ? `stale: ${path} differs from ${source}` : `missing: ${path} has no section`;
  return reason === "stale" ? `refreshed ${path} from ${source}` : `appended a section to ${path} from ${source}`;
};

/** `contextrie mirror [--check] [--] [root]`: exit 0 when every mirror is current, 1 on failures or stale mirrors in check mode, 2 on usage errors. */
export const run = async (args: string[], io: CliIO): Promise<number> => {
  let check = false;
  const roots: string[] = [];
  // Arguments after `--` are roots, never options.
  const end = args.indexOf("--");
  if (end !== -1) roots.push(...args.slice(end + 1));
  for (const arg of end === -1 ? args : args.slice(0, end)) {
    if (arg === "-h" || arg === "--help") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--check") check = true;
    else if (arg.startsWith("-")) {
      io.stderr(`contextrie mirror: unknown option "${arg}"\n\n${USAGE}`);
      return 2;
    } else roots.push(arg);
  }
  if (roots.length > 1) {
    io.stderr(`contextrie mirror: expected at most one root, got ${roots.length}\n\n${USAGE}`);
    return 2;
  }

  const result = await new Contextrie(roots[0] ?? ".").refreshMirrors({ check });
  for (const { path, kind, message } of result.diagnostics) io.stderr(`${path}: ${kind}: ${message}\n`);
  for (const { path, message } of result.failures) io.stderr(`${path}: ${message}\n`);
  for (const change of result.changes) io.stdout(`${describe(change, check)}\n`);
  const failed = result.failures.length ? `, ${result.failures.length} failed` : "";
  io.stdout(`${result.changes.length} ${check ? "stale" : "updated"}, ${result.current.length} current${failed}.\n`);
  return result.diagnostics.length || result.failures.length || (check && result.changes.length) ? 1 : 0;
};
