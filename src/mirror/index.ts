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

/** CommonMark line endings are LF, CRLF and a lone CR. */
const LINE = /([^\r\n]*)(?:\r\n|\r|\n|$)/g;
/** CommonMark blank lines contain only spaces and tabs. */
const BLANK = /^[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/s;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/s;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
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
/** A list item whose first line opens a code fence right after its marker. */
const LIST_FENCE = /^( {0,3})([-+*]|\d{1,9}[.)])[ \t]+(`{3,}|~{3,})(.*)$/s;
const INDENTED = /^(?: {4}| {0,3}\t)/;

/** The column of a line's first character other than a space or tab; a tab advances to the next multiple of four. */
const indentation = (line: string): number => {
  let column = 0;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column;
};

/**
 * Locate every `## Contextrie` section: from a level-2 ATX heading whose text is `Contextrie` to the next ATX or setext
 * heading of level 1 or 2, or the end of the text. Lines inside fenced code and marked HTML blocks are never headings.
 * Throws instead of guessing when Markdown context decides whether a line is a heading that starts or ends a section,
 * or whether a block is still open, which decides that for the lines after it.
 */
const findSections = (text: string): { start: number; end: number }[] => {
  const sections: { start: number; end: number }[] = [];
  let open: number | undefined;
  /**
   * A fenced code block, or an HTML block that ends at a marker: its opening line, indentation, whether HTML preceded it,
   * and whether it opened on a list item's marker line, so that a less indented line ends the item and the block.
   */
  let block: { fence?: string; end?: RegExp; line: number; indent: number; afterHtml: boolean; item?: boolean } | undefined;
  /** Inside lines that follow an HTML line before the next blank line, where CommonMark may continue an HTML block. */
  let html = false;
  /**
   * The lines since the last blank line or block boundary. An underline makes a setext heading of a `plain` run;
   * after a list item, quote, table row or HTML line, context and Markdown flavor decide.
   */
  let run: { start: number; plain: boolean } | undefined;
  const close = (end: number) => {
    if (open !== undefined) sections.push({ start: open, end });
    open = undefined;
  };
  let number = 0;
  for (const match of text.matchAll(LINE)) {
    // The pattern matches once more, empty, at the end of the text.
    if (match[0] === "") continue;
    const start = match.index;
    const line = match[1] ?? "";
    number += 1;
    const refuse = (reason: string) => new Error(`line ${number}: ${reason}`);
    const blank = BLANK.test(line);
    const atx = ATX_HEADING.exec(line);
    const level = (atx?.[1] ?? "").length;
    // The optional closing sequence of `#` characters is not part of the heading text.
    const isStart = level === 2 && (atx?.[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "") === "Contextrie";

    // A less indented line ends a list item, and the fence that opened on its marker line.
    if (block?.item && !blank && indentation(line) < block.indent) block = undefined;
    if (block) {
      // Whether the marker line opened a list item, and so a fence, can depend on context, so its content must not matter.
      if (block.item && (isStart || (open !== undefined && (level === 1 || level === 2 || SETEXT_UNDERLINE.test(line))))) {
        throw refuse(
          `this line sits in the code fence that opens on the list item marker on line ${block.line}, and may or may not be a heading; move the fence below the marker line`,
        );
      }
      // An indented block may sit in a list item, which a less indented line ends; at the top level it continues.
      if (!blank && indentation(line) < block.indent) {
        throw refuse(
          `this line is less indented than the code fence or HTML block opened on line ${block.line}, so it may or may not end that block; indent them consistently`,
        );
      }
      // After an HTML line the block may be part of an HTML block, which a blank line ends.
      if (blank && block.afterHtml) {
        throw refuse(
          `the code fence or HTML block opened on line ${block.line} directly follows HTML, so this blank line may or may not end it; add a blank line before line ${block.line}`,
        );
      }
      const [, marker = "", info = ""] = FENCE.exec(line) ?? [];
      // A closing fence uses the opening character, is at least as long, and has nothing after it.
      const closesFence =
        block.fence !== undefined && marker.charAt(0) === block.fence.charAt(0) && marker.length >= block.fence.length && BLANK.test(info);
      if (closesFence || block.end?.test(line)) block = undefined;
      run = undefined;
      continue;
    }
    if (blank) {
      run = undefined;
      html = false;
      continue;
    }
    const [, marker = "", info = ""] = FENCE.exec(line) ?? [];
    // A backtick fence's info string cannot contain a backtick.
    if (marker && !(marker.startsWith("`") && info.includes("`"))) {
      block = { fence: marker, line: number, indent: indentation(line), afterHtml: html };
      run = undefined;
      continue;
    }
    const [, listIndent = "", listMarker = "", listFence = "", listInfo = ""] = LIST_FENCE.exec(line) ?? [];
    if (listFence && !(listFence.startsWith("`") && listInfo.includes("`"))) {
      // Item content starts at least one column after the marker.
      block = { fence: listFence, line: number, indent: indentation(listIndent) + listMarker.length + 1, afterHtml: html, item: true };
      run = undefined;
      continue;
    }
    const marked = MARKED_HTML.find(([opening]) => opening.test(line));
    if (marked) {
      if (!marked[1].test(line)) block = { end: marked[1], line: number, indent: indentation(line), afterHtml: html };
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
    if (SETEXT_UNDERLINE.test(line) && run) {
      if (run.plain) close(run.start);
      else if (open !== undefined) {
        throw refuse(
          "this underline follows a list item, quote, table row or HTML line, so it may or may not make a heading; add a blank line before the heading text or use an ATX heading",
        );
      }
      run = undefined;
      continue;
    }
    // A thematic break ends a paragraph; `-` and `--` are not thematic breaks.
    if (THEMATIC_BREAK.test(line)) {
      run = undefined;
      continue;
    }
    // Without a paragraph to continue, an indented line is code.
    if (!run && INDENTED.test(line)) continue;
    if (/^ {0,3}</.test(line)) html = true;
    const plain = !html && !CONTAINER_START.test(line) && !/^ {0,3}\|/.test(line);
    if (!run) run = { start, plain };
    else if (!plain) run.plain = false;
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
  // The file's first line ending: LF, CRLF or a lone CR.
  const eol = /\r\n|\r|\n/.exec(body)?.[0] ?? "\n";
  const generated = section.replaceAll("\n", eol);
  const [bounds] = sections;
  if (!bounds) {
    const ending = /(?:\r\n|\r|\n)$/;
    // Add line endings until the text ends in a blank line.
    const gap = body === "" ? "" : !ending.test(body) ? eol + eol : ending.test(body.replace(ending, "")) ? "" : eol;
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
