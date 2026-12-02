#!/usr/bin/env bun
import type { CliIO, CommandRegistration } from "./types.ts";

/**
 * Registered commands. Each command lives in its own file under `cli/` exporting `run(args, io)`
 * and is registered with one line, for example:
 *   validate: { summary: "Check records for errors.", load: () => import("./validate.ts") },
 */
export const commands: Record<string, CommandRegistration> = {
  validate: { summary: "Check records for errors and reference cycles.", load: () => import("./validate.ts") },
  find: { summary: "Find evidence for a query in records and file contents.", load: () => import("./find.ts") },
  assess: { summary: "Find and judge passages that changed paths may make stale.", load: () => import("./assess.ts") },
};

const usage = (registry: Record<string, CommandRegistration>): string => {
  const entries = Object.entries(registry).sort(([a], [b]) => a.localeCompare(b));
  const width = Math.max(0, ...entries.map(([name]) => name.length));
  const list = entries.length
    ? entries.map(([name, { summary }]) => `  ${name.padEnd(width)}  ${summary}`).join("\n")
    : "  (none yet)";
  return [
    "Usage: contextrie <command> [args]",
    "",
    "Repository librarian for agents.",
    "",
    "Commands:",
    list,
    "",
    "Options:",
    "  -h, --help  Show this help.",
    "",
    "Run `contextrie <command> --help` for a command's usage.",
    "",
  ].join("\n");
};

/** Dispatch `contextrie <command> [args]` and return the exit code: 0 success, 1 failure, 2 usage error. */
export const main = async (
  argv: string[],
  io: CliIO,
  registry: Record<string, CommandRegistration> = commands,
): Promise<number> => {
  const [name, ...args] = argv;
  if (name === undefined) {
    io.stderr(usage(registry));
    return 2;
  }
  if (name === "-h" || name === "--help" || name === "help") {
    io.stdout(usage(registry));
    return 0;
  }
  const command = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (!command) {
    io.stderr(`contextrie: unknown command "${name}". Run \`contextrie --help\` for usage.\n`);
    return 2;
  }
  const { run } = await command.load();
  return run(args, io);
};

if (import.meta.main) {
  process.exitCode = await main(Bun.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
