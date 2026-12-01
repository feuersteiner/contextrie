import { YAML } from "bun";

/**
 * Targeted text edits of `.contextrie` records for agent-supplied descriptions.
 *
 * Each edit splices only the lines it changes: the replaced or appended entry, or the top-level
 * `purpose` and `terms` keys. Every other line, comments and blank lines included, is kept
 * byte-for-byte; line endings and a leading byte order mark follow the file. Comments inside a replaced
 * entry or key, including indented comments right after it, are dropped.
 * The edited text is parsed again and must equal the intended record, so an unsupported layout
 * throws instead of being written.
 */

type Mapping = Record<string, unknown>;

const isMapping = (value: unknown): value is Mapping =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** A line that is neither blank nor a comment. */
const isContent = (line: string): boolean => {
  const text = line.trim();
  return text !== "" && !text.startsWith("#");
};

const isDash = (text: string): boolean => text === "-" || text.startsWith("- ");

/**
 * A non-blank line indented deeper than `column` belongs to the value above it, even when it starts
 * with `#`: a block scalar keeps such a line as text.
 */
const isNestedUnder = (line: string, column: number): boolean => line.trim() !== "" && indentOf(line) > column;

const BYTE_ORDER_MARK = "\uFEFF";

/** Edit the text after a leading byte order mark, which the loader strips as well, and keep the mark. */
const keepingMark = (source: string, edit: (text: string) => string): string =>
  source.startsWith(BYTE_ORDER_MARK) ? `${BYTE_ORDER_MARK}${edit(source.slice(1))}` : edit(source);

/** True when `text` reads back as the same string without quotes. */
const isPlain = (text: string, flow: boolean): boolean =>
  text !== "" &&
  text.trim() === text &&
  !/[\n\r\t]/.test(text) &&
  !/^[-?:,[\]{}#&*!|>'"%@`]/.test(text) &&
  !text.includes(": ") &&
  !text.includes(" #") &&
  !text.endsWith(":") &&
  !(flow && /[,[\]{}]/.test(text)) &&
  YAML.parse(text) === text;

/** Render a scalar; strings that would not read back unchanged become JSON strings, which YAML accepts as double-quoted scalars. */
const scalar = (value: unknown, flow = false): string => {
  if (typeof value === "string") return isPlain(value, flow) ? value : JSON.stringify(value);
  return value === null || value === undefined ? "null" : String(value);
};

/** Render a value on its key's line when it is a scalar, an empty collection, or a sequence of scalars. */
const inline = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    if (value.some((item) => typeof item === "object" && item !== null)) return undefined;
    return `[${value.map((item) => scalar(item, true)).join(", ")}]`;
  }
  if (isMapping(value)) return Object.keys(value).length === 0 ? "{}" : undefined;
  return scalar(value);
};

/** Render `key: value` at `indent`; nested collections go below the key, two spaces deeper. */
const keyed = (key: string, value: unknown, indent: number): string[] => {
  const head = `${" ".repeat(indent)}${scalar(key)}:`;
  const flat = inline(value);
  return flat === undefined ? [head, ...nested(value, indent + 2)] : [`${head} ${flat}`];
};

const nested = (value: unknown, indent: number): string[] =>
  Array.isArray(value)
    ? value.flatMap((item) => sequenceItem(item, indent))
    : Object.entries(value as Mapping).flatMap(([key, item]) => keyed(key, item, indent));

/** Render one `- item` at `indent`; a nested collection starts on the dash line. */
const sequenceItem = (value: unknown, indent: number): string[] => {
  const flat = inline(value);
  if (flat !== undefined) return [`${" ".repeat(indent)}- ${flat}`];
  const [first = "", ...rest] = nested(value, indent + 2);
  return [`${" ".repeat(indent)}- ${first.trimStart()}`, ...rest];
};

interface Text {
  lines: string[];
  eol: string;
}

const split = (text: string): Text => {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { eol, lines: text.split(eol) };
};

/**
 * The lines of a top-level key, from its key line to its last indented line or column-0 sequence item.
 * Blank lines and column-0 comments after it stay outside the span.
 */
const topLevelSpan = (lines: string[], key: string): { start: number; end: number } | undefined => {
  const start = lines.findIndex((line) => line === `${key}:` || line.startsWith(`${key}: `) || line.startsWith(`${key}:\t`));
  if (start < 0) return undefined;
  let end = start;
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (!isNestedUnder(line, 0)) {
      if (!isContent(line)) continue;
      if (!isDash(line)) break;
    }
    end = index;
  }
  return { start, end };
};

const unsupported = (detail: string): Error =>
  new Error(`cannot edit this record safely: ${detail}; edit it by hand`);

const parseRecord = (text: string): Mapping => {
  const data: unknown = YAML.parse(text);
  if (!isMapping(data)) throw unsupported("the top level is not a mapping");
  return data;
};

/** Parse the edited text and require that it equals the intended record. */
const verified = (text: Text, expected: Mapping): string => {
  const output = text.lines.join(text.eol);
  if (!Bun.deepEquals(YAML.parse(output), expected)) throw unsupported("the edit did not read back as intended");
  return output;
};

/** The key an entry is listed under: a bare string, or the key of a single-key mapping. */
const entryKey = (entry: unknown, key: string): string | undefined => {
  if (typeof entry === "string") return entry;
  if (!isMapping(entry)) return undefined;
  const keys = Object.keys(entry);
  if (keys.length > 1 && keys.includes(key)) throw unsupported(`"${key}" shares an entry mapping with other names`);
  return keys.length === 1 ? keys[0] : undefined;
};

interface Item {
  start: number;
  end: number;
}

/** Split the block sequence under `entries:` into items and check that they parse to `entries`. */
const sequenceItems = (lines: string[], span: { start: number; end: number }, entries: unknown[]): { items: Item[]; indent?: number } => {
  const items: Item[] = [];
  let indent: number | undefined;
  for (let index = span.start + 1; index <= span.end; index++) {
    const line = lines[index] ?? "";
    // A comment at or left of the item column belongs to no item; deeper lines belong to the item above.
    if (!isContent(line) && (indent === undefined || !isNestedUnder(line, indent))) continue;
    const at = indentOf(line);
    indent ??= at;
    if (at === indent && isDash(line.slice(at))) {
      items.push({ start: index, end: index });
    } else if (at <= indent) {
      throw unsupported("entries is not a block sequence");
    }
    const last = items[items.length - 1];
    if (last) last.end = index;
  }
  const parsed = items.map(({ start, end }) => {
    const text = lines
      .slice(start, end + 1)
      .map((line) => (isContent(line) || isNestedUnder(line, indent ?? 0) ? line.slice(indent) : ""))
      .join("\n");
    const value: unknown = YAML.parse(text);
    return Array.isArray(value) && value.length === 1 ? value[0] : Symbol("unparsed");
  });
  if (!Bun.deepEquals(parsed, entries)) throw unsupported("entries is not a block sequence");
  return { items, indent };
};

/**
 * Set the entry listed under `key`, replacing an existing entry or appending a new one.
 * `next` receives the existing entry (`undefined` when there is none) and returns the new entry,
 * or `undefined` to leave the record unchanged.
 */
const setEntry = (source: string, key: string, next: (existing: unknown) => unknown): string => {
  const record = parseRecord(source);
  const entries: unknown = record.entries ?? [];
  if (!Array.isArray(entries)) throw unsupported("entries is not a sequence");
  const matches = entries.flatMap((entry, index) => (entryKey(entry, key) === key ? [index] : []));
  if (matches.length > 1) throw unsupported(`"${key}" is listed more than once`);
  const [index] = matches;
  const entry = next(index === undefined ? undefined : entries[index]);
  if (entry === undefined) return source;
  const expected = {
    ...record,
    entries: index === undefined ? [...entries, entry] : entries.map((item, at) => (at === index ? entry : item)),
  };

  const text = split(source);
  const { lines } = text;
  const span = topLevelSpan(lines, "entries");
  if (!span) {
    if (record.entries !== undefined) throw unsupported("the entries key is not written as `entries:`");
    // Append at the end, before the empty last line that a trailing newline leaves.
    const at = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
    lines.splice(at, 0, "entries:", ...sequenceItem(entry, 2));
    return verified(text, expected);
  }
  const rest = (lines[span.start] ?? "").slice("entries:".length).trim();
  const comment = rest.match(/^(?:\[\s*\]|~|null)?\s*(#.*)?$/);
  if (!comment) throw unsupported("entries is written in flow style");
  if (rest !== "" && !rest.startsWith("#")) {
    // An empty `entries: []` or null value becomes a block sequence; a trailing comment stays on the key line.
    lines[span.start] = comment[1] ? `entries: ${comment[1]}` : "entries:";
  }
  const { items, indent = 2 } = sequenceItems(lines, span, entries);
  const item = index === undefined ? undefined : items[index];
  if (item) {
    lines.splice(item.start, item.end - item.start + 1, ...sequenceItem(entry, indent));
  } else {
    const after = items[items.length - 1]?.end ?? span.start;
    lines.splice(after + 1, 0, ...sequenceItem(entry, indent));
  }
  return verified(text, expected);
};

/** Apply `terms` to metadata: `undefined` keeps the existing terms and an empty list removes them. */
const withTerms = (metadata: Mapping, terms: string[] | undefined): Mapping => {
  if (terms === undefined) return metadata;
  const { terms: _replaced, ...rest } = metadata;
  return terms.length === 0 ? rest : { ...rest, terms };
};

/**
 * Write a file entry's description, and its terms when given, into the record text.
 * Other fields of an existing entry, such as references, are kept. An entry with only a
 * description is written as `- name: description`.
 */
export const describeFile = (source: string, name: string, description: string, terms?: string[]): string =>
  keepingMark(source, (text) =>
    setEntry(text, name, (existing) => {
      const current = isMapping(existing) && isMapping(existing[name]) ? existing[name] : {};
      const { description: _replaced, terms: kept, ...others } = withTerms(current, terms);
      const value = { description, ...(kept === undefined ? {} : { terms: kept }), ...others };
      return { [name]: Object.keys(value).length === 1 ? description : value };
    }),
  );

/** Add a `name/` pointer to the record text unless the directory is already listed. */
export const addPointer = (source: string, name: string): string =>
  keepingMark(source, (text) => setEntry(text, `${name}/`, (existing) => (existing === undefined ? `${name}/` : undefined)));

/** Replace a top-level key's lines, or insert them at `at` when the key is missing. */
const setTopLevel = (text: Text, record: Mapping, key: string, rendered: string[], at: () => number): void => {
  const span = topLevelSpan(text.lines, key);
  if (span) text.lines.splice(span.start, span.end - span.start + 1, ...rendered);
  else if (record[key] !== undefined) throw unsupported(`the ${key} key is not written as \`${key}:\``);
  else text.lines.splice(at(), 0, ...rendered);
};

/**
 * Write a directory's description as its record's `purpose`, and its terms when given.
 * Without existing text, a new record is created with an empty `entries` list.
 */
export const describeDirectory = (source: string | undefined, description: string, terms?: string[]): string => {
  if (source === undefined) {
    return `${nested({ ...withTerms({ purpose: description }, terms), entries: [] }, 0).join("\n")}\n`;
  }
  return keepingMark(source, (body) => {
    const record = parseRecord(body);
    const expected = withTerms({ ...record, purpose: description }, terms);
    const text = split(body);
    const firstKey = () => {
      const index = text.lines.findIndex((line) => isContent(line) && indentOf(line) === 0 && !line.startsWith("---"));
      return index < 0 ? text.lines.length : index;
    };
    setTopLevel(text, record, "purpose", keyed("purpose", description, 0), firstKey);
    if (terms !== undefined) {
      const afterPurpose = () => (topLevelSpan(text.lines, "purpose")?.end ?? -1) + 1;
      setTopLevel(text, record, "terms", terms.length === 0 ? [] : keyed("terms", terms, 0), afterPurpose);
    }
    return verified(text, expected);
  });
};
