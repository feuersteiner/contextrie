import { lstat, readFile } from "node:fs/promises";
import { resolveRepoPath } from "../loader/index.ts";
import type { ReferencePath } from "../types.ts";
import type { GrepResult, Passage } from "./types.ts";

/** Files larger than 1 MiB are skipped as `too-large`. */
const MAX_FILE_BYTES = 1_048_576;
/** Like git, treat a file as binary when a NUL byte appears in its first 8000 bytes. */
const BINARY_SNIFF_BYTES = 8000;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Match a string literally, or test a RegExp without its stateful global and sticky flags. */
const lineMatcher = (pattern: string | RegExp): ((line: string) => boolean) => {
  if (typeof pattern === "string") return (line) => line.includes(pattern);
  const regex = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  return (line) => regex.test(line);
};

/**
 * Search the given repository-rooted files line by line and return every matching line.
 * A string pattern matches literally and case-sensitively; a RegExp is tested against each line,
 * ignoring its global and sticky flags. Lines are split on `\n` with a trailing `\r` removed.
 * Symbolic links and other non-regular files, files over 1 MiB and binary files are skipped;
 * files that cannot be read are reported in `errors`.
 */
export const grep = async (
  root: string,
  files: readonly ReferencePath[],
  pattern: string | RegExp,
): Promise<GrepResult> => {
  const matches = lineMatcher(pattern);
  const result: GrepResult = { matches: [], skipped: [], errors: [] };

  for (const path of files) {
    let bytes: Uint8Array;
    try {
      const absolute = resolveRepoPath(root, path);
      const stats = await lstat(absolute);
      if (!stats.isFile()) {
        result.skipped.push({ path, reason: "not-regular" });
        continue;
      }
      if (stats.size > MAX_FILE_BYTES) {
        result.skipped.push({ path, reason: "too-large" });
        continue;
      }
      bytes = await readFile(absolute);
    } catch (error) {
      result.errors.push({ path, message: messageOf(error) });
      continue;
    }
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      result.skipped.push({ path, reason: "binary" });
      continue;
    }

    const lines = new TextDecoder().decode(bytes).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const passages: Passage[] = [];
    lines.forEach((raw, index) => {
      const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (matches(text)) passages.push({ line: index + 1, text });
    });
    if (passages.length) result.matches.push({ path, passages });
  }
  return result;
};
