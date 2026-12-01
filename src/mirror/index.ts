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

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** CommonMark HTML blocks that end at a marker, even across blank lines: raw text tags, comments, processing instructions, CDATA and declarations. */
const MARKED_HTML: [start: RegExp, end: RegExp][] = [
  [/^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![A-Za-z]/, />/],
];
/** A list item or block quote line. */
const CONTAINER_START = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)|>)/;
const INDENTED = /^(?: {4}| {0,3}\t)/;

/**
 * Locate every `## Contextrie` section: from a level-2 ATX heading whose text is `Contextrie` to the next ATX or setext
 * heading of level 1 or 2, or the end of the text. Lines inside fenced code and marked HTML blocks are never headings.
 * Throws instead of guessing when Markdown context decides whether a line is a heading that starts or ends a section.
 */
const findSections = (text: string): { start: number; end: number }[] => {
  const sections: { start: number; end: number }[] = [];
  let open: number | undefined;
  /** A fenced code block, or an HTML block that ends at a marker, with the indentation of its opening line. */
  let block: { fence?: string; end?: RegExp; indent: number } | undefined;
  /** Inside lines that follow an HTML line before the next blank line, where CommonMark may continue an HTML block. */
  let html = false;
  /**
   * The lines since the last blank line or block boundary. An underline makes a setext heading of a `plain` run,
   * a thematic break or lazy text after a list item or quote (`container`), and is undecidable after HTML or a table row.
   */
  let run: { start: number; kind: "plain" | "container" | "ambiguous" } | undefined;
  const close = (end: number) => {
    if (open !== undefined) sections.push({ start: open, end });
    open = undefined;
  };
  let offset = 0;
  for (const [index, raw] of text.split("\n").entries()) {
    const start = offset;
    offset += raw.length + 1;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const refuse = (reason: string) => new Error(`line ${index + 1}: ${reason}`);
    const atx = ATX_HEADING.exec(line);
    const level = atx?.[1]?.length ?? 0;
    // The optional closing sequence of `#` characters is not part of the heading text.
    const isStart = level === 2 && (atx?.[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "") === "Contextrie";
    const underline = SETEXT_UNDERLINE.test(line);

    if (block) {
      // An indented block may sit in a list item that a less indented line ends, so that line may be a heading.
      if ((open !== undefined || isStart) && (level === 1 || level === 2 || underline) && line.search(/\S/) < block.indent) {
        throw refuse("a heading here may or may not end the indented code fence or HTML block above it; unindent the block");
      }
      const [, marker = "", info = ""] = FENCE.exec(line) ?? [];
      // A closing fence uses the opening character, is at least as long, and has nothing after it.
      const closesFence =
        block.fence !== undefined && marker.charAt(0) === block.fence.charAt(0) && marker.length >= block.fence.length && !info.trim();
      if (closesFence || block.end?.test(line)) block = undefined;
      run = undefined;
      continue;
    }
    if (!line.trim()) {
      run = undefined;
      html = false;
      continue;
    }
    const [, marker = "", info = ""] = FENCE.exec(line) ?? [];
    // A backtick fence's info string cannot contain a backtick.
    if (marker && !(marker.startsWith("`") && info.includes("`"))) {
      block = { fence: marker, indent: line.search(/\S/) };
      run = undefined;
      continue;
    }
    const marked = MARKED_HTML.find(([opening]) => opening.test(line));
    if (marked) {
      if (!marked[1].test(line)) block = { end: marked[1], indent: line.search(/\S/) };
      run = undefined;
      continue;
    }
    if (atx) {
      if (level <= 2) {
        // After an HTML line this may be HTML rather than a heading; ending the section here anyway only keeps more text.
        close(start);
        if (isStart && html) throw refuse('"## Contextrie" follows HTML without a blank line, so it may be part of the HTML; add a blank line before it');
        if (isStart) open = start;
      }
      run = undefined;
      continue;
    }
    if (underline && run) {
      if (run.kind === "plain") close(run.start);
      else if (run.kind === "ambiguous" && open !== undefined) {
        throw refuse("this underline may or may not make a heading of the lines above it; add a blank line before them or use an ATX heading");
      }
      run = undefined;
      continue;
    }
    // Without a paragraph, `---` is a thematic break and an indented line is code, while `===` starts a paragraph.
    if (!run && (INDENTED.test(line) || (underline && line.trim().startsWith("-")))) continue;
    if (/^ {0,3}</.test(line)) html = true;
    const ambiguous = html || /^ {0,3}\|/.test(line);
    const container = CONTAINER_START.test(line);
    if (!run) run = { start, kind: ambiguous ? "ambiguous" : container ? "container" : "plain" };
    else if (run.kind === "plain" && (ambiguous || container)) run.kind = "ambiguous";
  }
  if (block?.fence !== undefined) throw new Error("the file ends inside an unclosed code fence; close it so the section can be found");
  if (block) throw new Error("the file ends inside an unclosed HTML block; close it so the section can be found");
  close(text.length);
  return sections;
};

/**
 * Return `text` with its `## Contextrie` section replaced by `section`, or with `section` appended after a blank line
 * when there is none. Text outside the section is kept byte for byte, and the section uses the file's line ending.
 * Throws when the section cannot be placed safely: several sections, an unclosed code fence or HTML block at the end,
 * or a line that Markdown context alone decides is or is not a heading next to the section.
 */
export const placeSection = (text: string, section: string): { text: string; found: boolean } => {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const sections = findSections(body);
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
