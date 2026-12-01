import { lstat, readFile, writeFile } from "node:fs/promises";
import { entryItems, resolveRepoPath } from "../loader/index.ts";
import type { Loader } from "../loader/index.ts";
import type { DirectoryPath, EntryItem } from "../loader/types.ts";
import type { DirectoryRecord, ReferencePath } from "../types.ts";
import type { MirrorOptions, MirrorResult } from "./types.ts";

const HEADING = "## Contextrie";
const NOTE =
  "<!-- Generated from this directory's .contextrie record by `contextrie mirror`. Edit the record, not this section. -->";

const isString = (value: unknown): value is string => typeof value === "string";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Collapse whitespace, including line breaks, so record text stays on its line and can never start a heading or fence. */
const inline = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A list item label: the name as code, then the detail when there is one. */
const label = (name: string, detail: unknown): string => {
  const text = isString(detail) ? inline(detail) : "";
  return text ? `\`${inline(name)}\`: ${text}` : `\`${inline(name)}\``;
};

const termText = (terms: unknown): string =>
  Array.isArray(terms) ? terms.filter(isString).map(inline).filter(Boolean).join(", ") : "";

const referenceLines = (references: unknown, indent: string): string[] =>
  Array.isArray(references)
    ? references.flatMap((reference: unknown): string[] => {
        if (typeof reference !== "object" || reference === null) return [];
        const { path, why } = reference as Record<string, unknown>;
        return isString(path) && path.startsWith("/") ? [`${indent}- ${label(path, why)}`] : [];
      })
    : [];

const entryLines = (entry: EntryItem): string[] => {
  const terms = termText(entry.terms);
  const references = referenceLines(entry.references, "    ");
  return [
    `- ${label(entry.kind === "directory" ? `${entry.name}/` : entry.name, entry.description)}`,
    ...(terms ? [`  - Terms: ${terms}`] : []),
    ...(references.length ? ["  - References:", ...references] : []),
  ];
};

/**
 * Render the `## Contextrie` section for one directory from its own record: purpose, terms, references, then entries.
 * Values that do not fit the record format are left out; Validate reports them. Lines end in `\n`.
 */
export const renderSection = (directory: DirectoryPath, record: DirectoryRecord): string => {
  const purpose = isString(record.purpose) ? inline(record.purpose) : "";
  const terms = termText(record.terms);
  const references = referenceLines(record.references, "");
  const entries = entryItems(directory, record).flatMap(entryLines);
  const blocks = [
    [HEADING],
    [NOTE],
    purpose ? [`Purpose: ${purpose}`] : [],
    terms ? [`Terms: ${terms}`] : [],
    references.length ? ["References:", ...references] : [],
    entries.length ? ["Entries:", ...entries] : [],
  ];
  return `${blocks
    .filter((lines) => lines.length)
    .map((lines) => lines.join("\n"))
    .join("\n\n")}\n`;
};

/**
 * Locate every `## Contextrie` section: from a level-2 ATX heading whose text is `Contextrie` to the next ATX heading
 * of level 1 or 2, or the end of the text. Lines inside fenced code blocks are never headings.
 */
const findSections = (text: string): { sections: { start: number; end: number }[]; unclosedFence: boolean } => {
  const sections: { start: number; end: number }[] = [];
  let fence = "";
  let open: number | undefined;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const start = offset;
    offset += raw.length + 1;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const [, marker = "", info = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence) {
      // A closing fence uses the opening character, is at least as long, and has nothing after it.
      if (marker.charAt(0) === fence.charAt(0) && marker.length >= fence.length && !info.trim()) fence = "";
      continue;
    }
    // A backtick fence's info string cannot contain a backtick.
    if (marker && !(marker.startsWith("`") && info.includes("`"))) {
      fence = marker;
      continue;
    }
    const heading = /^ {0,3}(#{1,2})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!heading) continue;
    if (open !== undefined) sections.push({ start: open, end: start });
    // The optional closing sequence of `#` characters is not part of the heading text.
    const title = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "");
    open = heading[1] === "##" && title === "Contextrie" ? start : undefined;
  }
  if (open !== undefined) sections.push({ start: open, end: text.length });
  return { sections, unclosedFence: fence !== "" };
};

/**
 * Return `text` with its `## Contextrie` section replaced by `section`, or with `section` appended after a blank line
 * when there is none. Text outside the section is kept byte for byte, and the section uses the file's line ending.
 * Throws when the section cannot be placed safely: several sections, or the text ends inside an unclosed code fence.
 */
export const placeSection = (text: string, section: string): { text: string; found: boolean } => {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const { sections, unclosedFence } = findSections(body);
  if (unclosedFence) throw new Error("the file ends inside an unclosed code fence; close it so the section can be found");
  if (sections.length > 1) throw new Error(`found ${sections.length} "${HEADING}" sections; keep only one`);
  const eol = /^[^\n]*\r\n/.test(body) ? "\r\n" : "\n";
  const generated = section.replaceAll("\n", eol);
  const [bounds] = sections;
  if (!bounds) {
    const gap = body === "" || /(?:\r?\n){2}$/.test(body) ? "" : /\r?\n$/.test(body) ? eol : eol + eol;
    return { text: `${bom}${body}${gap}${generated}`, found: false };
  }
  // Keep a blank line before the heading that ends the section.
  const separator = bounds.end < body.length ? eol : "";
  return {
    text: `${bom}${body.slice(0, bounds.start)}${generated}${separator}${body.slice(bounds.end)}`,
    found: true,
  };
};

/** Refreshes the generated `## Contextrie` section of each enabled mirror file from its directory's record. */
export class Mirror {
  readonly loader: Loader;

  constructor(loader: Loader) {
    this.loader = loader;
  }

  /**
   * Refresh every enabled mirror file that exists and is not ignored, or with `check` only report the out-of-date ones.
   * Failures are collected per path and never stop the other files.
   */
  async refresh({ check = false }: MirrorOptions = {}): Promise<MirrorResult> {
    const loaded = await this.loader.load();
    const result: MirrorResult = { changes: [], current: [], failures: [], diagnostics: loaded.diagnostics };

    // Later mappings for the same filename win.
    const enabled = new Map<string, boolean>();
    for (const setting of loaded.settings.mirror) {
      for (const [name, on] of Object.entries(setting)) enabled.set(name, on);
    }
    const names: string[] = [];
    for (const [name, on] of enabled) {
      if (!on) continue;
      if (name.includes("/")) {
        result.failures.push({ path: "/.contextrie", record: "/", message: `mirror filename "${name}" must not contain "/"` });
      } else {
        names.push(name);
      }
    }

    // The loader lists only files it crawled, so missing files and ignored paths are never touched.
    const files = new Set<string>(loaded.files);
    for (const [directory, record] of loaded.records) {
      const section = renderSection(directory, record);
      for (const name of names) {
        const path: ReferencePath = `${directory}${name}`;
        if (files.has(path)) await this.#refreshFile(path, directory, section, check, result);
      }
    }
    return result;
  }

  async #refreshFile(
    path: ReferencePath,
    record: DirectoryPath,
    section: string,
    check: boolean,
    result: MirrorResult,
  ): Promise<void> {
    const absolute = resolveRepoPath(this.loader.root, path);
    let text: string;
    let placed: { text: string; found: boolean };
    try {
      if (!(await lstat(absolute)).isFile()) throw new Error("not a regular file; symbolic links are not followed");
      const bytes = await readFile(absolute);
      text = bytes.toString("utf8");
      // Writing back must reproduce the untouched bytes exactly, which fails for invalid UTF-8.
      if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("not valid UTF-8, so its text cannot be preserved");
      placed = placeSection(text, section);
    } catch (error) {
      result.failures.push({ path, record, message: messageOf(error) });
      return;
    }
    if (placed.text === text) {
      result.current.push(path);
      return;
    }
    if (!check) {
      try {
        await writeFile(absolute, placed.text);
      } catch (error) {
        result.failures.push({ path, record, message: `could not write: ${messageOf(error)}` });
        return;
      }
    }
    result.changes.push({ path, record, reason: placed.found ? "stale" : "missing" });
  }
}
