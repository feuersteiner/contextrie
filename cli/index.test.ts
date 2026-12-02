import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { commands, main } from "./index.ts";
import type { CliIO, CommandRegistration } from "./types.ts";

const cli = join(import.meta.dir, "index.ts");

/** Run the real CLI entry point in a subprocess. */
const runCli = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

/** Collect output written through the CLI's IO. */
const capture = (): CliIO & { out: string[]; err: string[] } => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
};

describe("contextrie CLI", () => {
  test("--help prints usage and exits 0", async () => {
    for (const flag of ["--help", "-h", "help"]) {
      const { stdout, stderr, code } = await runCli(flag);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("Usage: contextrie <command> [args]");
      for (const name of Object.keys(commands)) expect(stdout).toContain(`  ${name}  `);
      expect(stdout).toMatch(/^  find +Find evidence for a query in records and file contents\.$/m);
    }
    const empty = capture();
    expect(await main(["--help"], empty, {})).toBe(0);
    expect(empty.out.join("")).toContain("(none yet)");
  });

  test("no command prints usage to stderr and exits 2", async () => {
    const { stdout, stderr, code } = await runCli();
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("Usage: contextrie <command> [args]");
  });

  test("an unknown command exits 2", async () => {
    for (const name of ["nope", "toString", "--version"]) {
      const { stdout, stderr, code } = await runCli(name);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toBe(`contextrie: unknown command "${name}". Run \`contextrie --help\` for usage.\n`);
    }
  });

  test("dispatches a registered command with its arguments and returns its exit code", async () => {
    const calls: string[][] = [];
    const registry: Record<string, CommandRegistration> = {
      echo: {
        summary: "Echo the arguments.",
        load: async () => ({
          run: (args, io) => {
            calls.push(args);
            io.stdout(args.join(" "));
            return 1;
          },
        }),
      },
    };
    const io = capture();

    expect(await main(["echo", "a", "--flag"], io, registry)).toBe(1);
    expect(calls).toEqual([["a", "--flag"]]);
    expect(io.out).toEqual(["a --flag"]);

    const help = capture();
    expect(await main(["--help"], help, registry)).toBe(0);
    expect(help.out.join("")).toContain("  echo  Echo the arguments.");
  });
});
