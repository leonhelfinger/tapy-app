/**
 * `.tapy` file format — a YAML frontmatter block followed by the plain-text
 * body. Frontmatter is deliberately limited to a strict, dependency-free YAML
 * subset: block mappings, block string lists, quoted/plain scalars and
 * JSON-compatible flow values. Unknown keys are retained as data.
 */

export const TAPY_FORMAT_VERSION = 1 as const;
export const TAPY_EXTENSION = ".tapy";
export const TAPY_MAX_FILENAME_BASE_CHARS = 120;
export const TAPY_MAX_FILENAME_BASE_BYTES = 200;

export type TapyLineEnding = "\n" | "\r\n";

export interface TapyNote {
  readonly id: string;
  readonly title: string;
  readonly folder: string;
  readonly tags: ReadonlyArray<string>;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly pinned: boolean;
  readonly trashed: boolean;
  readonly formatVersion: typeof TAPY_FORMAT_VERSION;
  readonly locale?: string;
  /** Unknown or future frontmatter keys, preserved verbatim as data. */
  readonly unknownFrontmatter: Readonly<Record<string, unknown>>;
  /** LF-normalized plain-text body. */
  readonly body: string;
}

export type TapyFormatErrorCode =
  | "missing-frontmatter"
  | "unterminated-frontmatter"
  | "invalid-yaml"
  | "duplicate-key"
  | "missing-field"
  | "invalid-field"
  | "unsupported-format-version"
  | "invalid-note";

export interface TapyFormatError {
  readonly code: TapyFormatErrorCode;
  readonly message: string;
  readonly field?: string;
  readonly line?: number;
}

export type TapyParseResult =
  | {
      readonly ok: true;
      readonly note: TapyNote;
      readonly lineEnding: TapyLineEnding;
      readonly hadBom: boolean;
    }
  | { readonly ok: false; readonly error: TapyFormatError };

export type TapySerializeResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: TapyFormatError };

export interface TapySerializeOptions {
  readonly lineEnding?: TapyLineEnding;
  readonly bom?: boolean;
}

const KNOWN_FRONTMATTER_KEYS = new Set([
  "id",
  "title",
  "folder",
  "tags",
  "createdAt",
  "updatedAt",
  "pinned",
  "trashed",
  "formatVersion",
  "locale",
]);

const UNSAFE_UNKNOWN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const FRONTMATTER_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;

interface YamlLine {
  readonly text: string;
  readonly number: number;
}

class YamlSyntaxError extends Error {
  readonly line: number;
  readonly code: TapyFormatErrorCode;
  constructor(
    message: string,
    line: number,
    code: TapyFormatErrorCode = "invalid-yaml"
  ) {
    super(message);
    this.name = "YamlSyntaxError";
    this.line = line;
    this.code = code;
  }
}

function fail(
  code: TapyFormatErrorCode,
  message: string,
  extra: { field?: string; line?: number } = {}
): TapyFormatError {
  return { code, message, ...extra };
}

function countIndent(line: string): number {
  let indent = 0;
  while (indent < line.length && line[indent] === " ") indent++;
  if (line[indent] === "\t") {
    throw new Error("Tabs are not allowed for YAML indentation");
  }
  return indent;
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith("#");
}

function stripInlineComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inDouble) {
      if (escape) {
        escape = false;
      } else if (char === "\\") {
        escape = true;
      } else if (char === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (char === "'") inSingle = false;
      continue;
    }
    if (char === '"') inDouble = true;
    else if (char === "'") inSingle = true;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth = Math.max(0, depth - 1);
    else if (
      char === "#" &&
      depth === 0 &&
      (index === 0 || /\s/.test(text[index - 1] ?? ""))
    ) {
      return text.slice(0, index).trimEnd();
    }
  }
  return text.trim();
}

function parseQuotedKey(
  text: string,
  lineNumber: number
): { key: string; rest: string } | null {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return null;
  if (quote === '"') {
    let escaped = false;
    for (let index = 1; index < text.length; index++) {
      const char = text[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') {
        const raw = text.slice(0, index + 1);
        let key: unknown;
        try {
          key = JSON.parse(raw);
        } catch {
          throw new YamlSyntaxError("Invalid double-quoted key", lineNumber);
        }
        if (typeof key !== "string") {
          throw new YamlSyntaxError(
            "Frontmatter key must be a string",
            lineNumber
          );
        }
        return { key, rest: text.slice(index + 1) };
      }
    }
    throw new YamlSyntaxError("Unterminated double-quoted key", lineNumber);
  }

  let value = "";
  for (let index = 1; index < text.length; index++) {
    const char = text[index];
    if (char === "'") {
      if (text[index + 1] === "'") {
        value += "'";
        index++;
        continue;
      }
      return { key: value, rest: text.slice(index + 1) };
    }
    value += char;
  }
  throw new YamlSyntaxError("Unterminated single-quoted key", lineNumber);
}

function splitKeyValue(
  line: string,
  lineNumber: number
): { key: string; valueText: string } {
  const text = line.trimStart();
  const quoted = parseQuotedKey(text, lineNumber);
  if (quoted !== null) {
    const afterKey = quoted.rest.trimStart();
    if (!afterKey.startsWith(":")) {
      throw new YamlSyntaxError("Expected ':' after quoted key", lineNumber);
    }
    return {
      key: quoted.key,
      valueText: afterKey.slice(1).trimStart(),
    };
  }
  const colonIndex = text.indexOf(":");
  if (colonIndex <= 0) {
    throw new YamlSyntaxError("Expected a 'key: value' entry", lineNumber);
  }
  const key = text.slice(0, colonIndex).trim();
  if (key.length === 0) {
    throw new YamlSyntaxError("Frontmatter key must not be empty", lineNumber);
  }
  return { key, valueText: text.slice(colonIndex + 1).trimStart() };
}

function parseSingleQuotedScalar(token: string, lineNumber: number): string {
  if (token.length < 2 || token[0] !== "'" || token[token.length - 1] !== "'") {
    throw new YamlSyntaxError("Invalid single-quoted scalar", lineNumber);
  }
  const inner = token.slice(1, -1);
  let result = "";
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (char === "'") {
      if (inner[index + 1] === "'") {
        result += "'";
        index++;
        continue;
      }
      throw new YamlSyntaxError("Unescaped single quote in scalar", lineNumber);
    }
    result += char;
  }
  return result;
}

function parseInlineValue(rawText: string, lineNumber: number): unknown {
  const token = stripInlineComment(rawText).trim();
  if (token.length === 0) return null;
  if (token.startsWith('"')) {
    let value: unknown;
    try {
      value = JSON.parse(token);
    } catch {
      throw new YamlSyntaxError("Invalid double-quoted scalar", lineNumber);
    }
    if (typeof value !== "string") {
      throw new YamlSyntaxError("Expected a string scalar", lineNumber);
    }
    return value;
  }
  if (token.startsWith("'")) {
    return parseSingleQuotedScalar(token, lineNumber);
  }
  if (token.startsWith("[") || token.startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(token);
    } catch {
      throw new YamlSyntaxError(
        "Flow values must be JSON-compatible YAML",
        lineNumber
      );
    }
    if (!isJsonSafe(value)) {
      throw new YamlSyntaxError(
        "Flow value is not JSON-safe or is nested too deeply",
        lineNumber
      );
    }
    return value;
  }
  if (token === "|" || token === ">" || token === "|-" || token === ">-") {
    throw new YamlSyntaxError(
      "YAML block scalars are not supported",
      lineNumber
    );
  }
  if (token === "true" || token === "True" || token === "TRUE") return true;
  if (token === "false" || token === "False" || token === "FALSE") return false;
  if (
    token === "null" ||
    token === "Null" ||
    token === "NULL" ||
    token === "~"
  ) {
    return null;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) {
    const value = Number(token);
    if (Number.isFinite(value)) return value;
  }
  return token;
}

interface ParseCursor {
  index: number;
}

function nextMeaningfulLine(
  lines: ReadonlyArray<YamlLine>,
  cursor: ParseCursor
): YamlLine | null {
  let index = cursor.index;
  while (index < lines.length && isBlankOrComment(lines[index].text)) {
    index++;
  }
  return index < lines.length ? lines[index] : null;
}

function parseBlock(
  lines: ReadonlyArray<YamlLine>,
  cursor: ParseCursor,
  indent: number
): unknown {
  const next = nextMeaningfulLine(lines, cursor);
  if (!next) return null;
  const nextIndent = countIndent(next.text);
  if (nextIndent !== indent) {
    throw new YamlSyntaxError("Unexpected indentation", next.number);
  }
  const content = next.text.slice(indent);
  if (/^-(?:\s|$)/.test(content)) {
    return parseSequence(lines, cursor, indent);
  }
  return parseMapping(lines, cursor, indent);
}

function parseSequence(
  lines: ReadonlyArray<YamlLine>,
  cursor: ParseCursor,
  indent: number
): unknown[] {
  const result: unknown[] = [];
  while (cursor.index < lines.length) {
    const line = lines[cursor.index];
    if (isBlankOrComment(line.text)) {
      cursor.index++;
      continue;
    }
    const lineIndent = countIndent(line.text);
    if (lineIndent < indent) break;
    if (lineIndent > indent) {
      throw new YamlSyntaxError(
        "Unexpected indentation in sequence",
        line.number
      );
    }
    const content = line.text.slice(indent);
    if (!/^-(?:\s|$)/.test(content)) break;
    const rest = content.slice(1).trimStart();
    cursor.index++;
    if (stripInlineComment(rest).trim().length === 0) {
      const nested = nextMeaningfulLine(lines, cursor);
      if (nested && countIndent(nested.text) > indent) {
        result.push(parseBlock(lines, cursor, countIndent(nested.text)));
      } else {
        result.push(null);
      }
      continue;
    }
    // Block sequences of mappings: `- key: value` (and following keys).
    if (
      !rest.startsWith('"') &&
      !rest.startsWith("'") &&
      !rest.startsWith("[") &&
      !rest.startsWith("{") &&
      /^[^\s:#][^:#]*:(?:\s|$)/.test(rest)
    ) {
      const itemIndent = indent + 2;
      const itemLines: YamlLine[] = [
        { text: " ".repeat(itemIndent) + rest, number: line.number },
        ...lines.slice(cursor.index),
      ];
      const itemCursor: ParseCursor = { index: 0 };
      const value = parseMapping(itemLines, itemCursor, itemIndent);
      cursor.index += itemCursor.index - 1;
      result.push(value);
      continue;
    }
    result.push(parseInlineValue(rest, line.number));
  }
  return result;
}

function parseMapping(
  lines: ReadonlyArray<YamlLine>,
  cursor: ParseCursor,
  indent: number
): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  while (cursor.index < lines.length) {
    const line = lines[cursor.index];
    if (isBlankOrComment(line.text)) {
      cursor.index++;
      continue;
    }
    const lineIndent = countIndent(line.text);
    if (lineIndent < indent) break;
    if (lineIndent > indent) {
      throw new YamlSyntaxError(
        "Unexpected indentation in mapping",
        line.number
      );
    }
    const { key, valueText } = splitKeyValue(line.text, line.number);
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      throw new YamlSyntaxError(
        `Duplicate frontmatter key: ${key}`,
        line.number,
        "duplicate-key"
      );
    }
    cursor.index++;
    const cleaned = stripInlineComment(valueText).trim();
    if (cleaned.length === 0) {
      const nested = nextMeaningfulLine(lines, cursor);
      if (nested && countIndent(nested.text) > indent) {
        result[key] = parseBlock(lines, cursor, countIndent(nested.text));
      } else {
        result[key] = null;
      }
      continue;
    }
    result[key] = parseInlineValue(valueText, line.number);
    const next = nextMeaningfulLine(lines, cursor);
    if (next && countIndent(next.text) > indent) {
      throw new YamlSyntaxError(
        "Nested block after an inline scalar",
        next.number
      );
    }
  }
  // Convert the null-prototype map to a regular object safely.
  const plain: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    Object.defineProperty(plain, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return plain;
}

const PORTABLE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const PORTABLE_RESERVED_IDS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * IDs are embedded verbatim in sidecar/conflict filenames
 * (`.tapy/history/<id>.jsonl`), so they must be portable across macOS,
 * iCloud and Windows: lowercase ASCII token, bounded to 128 characters,
 * no reserved device names. UUIDs satisfy this.
 */
export function isValidNotebookSheetId(id: string): boolean {
  return PORTABLE_ID_PATTERN.test(id) && !PORTABLE_RESERVED_IDS.test(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validateRecord(
  record: Record<string, unknown>
):
  | { ok: true; note: Omit<TapyNote, "body"> }
  | { ok: false; error: TapyFormatError } {
  const required = [
    "id",
    "title",
    "folder",
    "tags",
    "createdAt",
    "updatedAt",
    "pinned",
    "trashed",
    "formatVersion",
  ] as const;
  for (const field of required) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) {
      return {
        ok: false,
        error: fail("missing-field", `Missing required field: ${field}`, {
          field,
        }),
      };
    }
  }
  const {
    id,
    title,
    folder,
    tags,
    createdAt,
    updatedAt,
    pinned,
    trashed,
    formatVersion,
  } = record;
  if (typeof id !== "string" || !isValidNotebookSheetId(id)) {
    return {
      ok: false,
      error: fail("invalid-field", "id must be a non-empty path-safe string", {
        field: "id",
      }),
    };
  }
  if (typeof title !== "string") {
    return {
      ok: false,
      error: fail("invalid-field", "title must be a string", {
        field: "title",
      }),
    };
  }
  if (typeof folder !== "string") {
    return {
      ok: false,
      error: fail("invalid-field", "folder must be a string", {
        field: "folder",
      }),
    };
  }
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    return {
      ok: false,
      error: fail("invalid-field", "tags must be an array of strings", {
        field: "tags",
      }),
    };
  }
  if (!isFiniteTimestamp(createdAt)) {
    return {
      ok: false,
      error: fail(
        "invalid-field",
        "createdAt must be a non-negative finite number",
        { field: "createdAt" }
      ),
    };
  }
  if (!isFiniteTimestamp(updatedAt)) {
    return {
      ok: false,
      error: fail(
        "invalid-field",
        "updatedAt must be a non-negative finite number",
        { field: "updatedAt" }
      ),
    };
  }
  if (typeof pinned !== "boolean") {
    return {
      ok: false,
      error: fail("invalid-field", "pinned must be a boolean", {
        field: "pinned",
      }),
    };
  }
  if (typeof trashed !== "boolean") {
    return {
      ok: false,
      error: fail("invalid-field", "trashed must be a boolean", {
        field: "trashed",
      }),
    };
  }
  if (formatVersion !== TAPY_FORMAT_VERSION) {
    return {
      ok: false,
      error: fail(
        "unsupported-format-version",
        `Unsupported formatVersion: ${String(formatVersion)}`,
        { field: "formatVersion" }
      ),
    };
  }
  let locale: string | undefined;
  if (Object.prototype.hasOwnProperty.call(record, "locale")) {
    if (
      typeof record.locale !== "string" ||
      record.locale.trim().length === 0
    ) {
      return {
        ok: false,
        error: fail("invalid-field", "locale must be a non-empty string", {
          field: "locale",
        }),
      };
    }
    locale = record.locale;
  }
  const unknownFrontmatter: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (KNOWN_FRONTMATTER_KEYS.has(key)) continue;
    if (UNSAFE_UNKNOWN_KEYS.has(key)) {
      return {
        ok: false,
        error: fail("invalid-field", `Unsafe frontmatter key: ${key}`, {
          field: key,
        }),
      };
    }
    if (!isJsonSafe(value)) {
      return {
        ok: false,
        error: fail(
          "invalid-field",
          `Unknown frontmatter value is not JSON-safe: ${key}`,
          { field: key }
        ),
      };
    }
    Object.defineProperty(unknownFrontmatter, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const noteBase = {
    id,
    title,
    folder,
    tags: [...tags],
    createdAt,
    updatedAt,
    pinned,
    trashed,
    formatVersion: TAPY_FORMAT_VERSION,
    unknownFrontmatter,
    ...(locale !== undefined ? { locale } : {}),
  };
  return { ok: true, note: noteBase };
}

export function parseTapyFile(text: string): TapyParseResult {
  if (typeof text !== "string") {
    return {
      ok: false,
      error: fail("invalid-note", "tapy input must be a string"),
    };
  }
  let source = text;
  let hadBom = false;
  if (source.startsWith("\uFEFF")) {
    hadBom = true;
    source = source.slice(1);
  }
  const openerMatch = /^---[ \t]*(\r\n|\n)/.exec(source);
  if (!openerMatch) {
    return {
      ok: false,
      error: fail(
        "missing-frontmatter",
        "A .tapy file must start with a '---' frontmatter line"
      ),
    };
  }
  const lineEnding: TapyLineEnding = openerMatch[1] === "\r\n" ? "\r\n" : "\n";
  const afterOpener = source.slice(openerMatch[0].length);
  const closeMatch = /(^|\r?\n)---[ \t]*(?=\r?\n|$)/.exec(afterOpener);
  if (!closeMatch) {
    return {
      ok: false,
      error: fail(
        "unterminated-frontmatter",
        "The frontmatter closing '---' line is missing"
      ),
    };
  }
  const closeLineStart = closeMatch.index + closeMatch[1].length;
  const frontmatterRaw = afterOpener.slice(0, closeLineStart);
  const closeEnd = closeMatch.index + closeMatch[0].length;
  let bodyStart = closeEnd;
  if (afterOpener.startsWith("\r\n", bodyStart)) bodyStart += 2;
  else if (afterOpener.startsWith("\n", bodyStart)) bodyStart += 1;
  const body = afterOpener
    .slice(bodyStart)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");

  const lines: YamlLine[] = frontmatterRaw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((lineText, index) => ({ text: lineText, number: index + 2 }));

  let record: Record<string, unknown>;
  try {
    const cursor: ParseCursor = { index: 0 };
    const first = nextMeaningfulLine(lines, cursor);
    if (!first) {
      return {
        ok: false,
        error: fail("invalid-yaml", "Frontmatter is empty"),
      };
    }
    if (countIndent(first.text) !== 0) {
      throw new YamlSyntaxError(
        "Top-level frontmatter must not be indented",
        first.number
      );
    }
    record = parseMapping(lines, cursor, 0);
    const stray = nextMeaningfulLine(lines, cursor);
    if (stray) {
      throw new YamlSyntaxError("Unexpected frontmatter content", stray.number);
    }
  } catch (error) {
    if (error instanceof YamlSyntaxError) {
      return {
        ok: false,
        error: fail(error.code, error.message, { line: error.line }),
      };
    }
    return {
      ok: false,
      error: fail(
        "invalid-yaml",
        error instanceof Error ? error.message : "Invalid YAML frontmatter"
      ),
    };
  }

  const validated = validateRecord(record);
  if (!validated.ok) return validated;
  return {
    ok: true,
    note: { ...validated.note, body },
    lineEnding,
    hadBom,
  };
}

function isJsonSafe(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.every((item) => isJsonSafe(item, depth + 1));
  }
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Object.entries(value).every(
      ([key, item]) => key !== "__proto__" && isJsonSafe(item, depth + 1)
    );
  }
  return false;
}

function quoteKey(key: string): string {
  return FRONTMATTER_KEY.test(key) && !UNSAFE_UNKNOWN_KEYS.has(key)
    ? key
    : JSON.stringify(key);
}

export function serializeTapyFile(
  note: TapyNote,
  options: TapySerializeOptions = {}
): TapySerializeResult {
  if (!isRecord(note)) {
    return {
      ok: false,
      error: fail("invalid-note", "A note object is required"),
    };
  }
  const record: Record<string, unknown> = {
    id: note.id,
    title: note.title,
    folder: note.folder,
    tags: note.tags,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    pinned: note.pinned,
    trashed: note.trashed,
    formatVersion: note.formatVersion,
    ...(note.locale !== undefined ? { locale: note.locale } : {}),
  };
  if (note.unknownFrontmatter !== undefined) {
    if (!isRecord(note.unknownFrontmatter)) {
      return {
        ok: false,
        error: fail("invalid-field", "unknownFrontmatter must be an object", {
          field: "unknownFrontmatter",
        }),
      };
    }
    for (const [key, value] of Object.entries(note.unknownFrontmatter)) {
      if (KNOWN_FRONTMATTER_KEYS.has(key) || UNSAFE_UNKNOWN_KEYS.has(key)) {
        return {
          ok: false,
          error: fail(
            "invalid-field",
            `Reserved or unsafe frontmatter key: ${key}`,
            { field: key }
          ),
        };
      }
      if (!isJsonSafe(value)) {
        return {
          ok: false,
          error: fail(
            "invalid-field",
            `Unknown frontmatter value is not JSON-safe: ${key}`,
            { field: key }
          ),
        };
      }
      record[key] = value;
    }
  }
  if (typeof note.body !== "string") {
    return {
      ok: false,
      error: fail("invalid-field", "body must be a string", { field: "body" }),
    };
  }
  const validationRecord = {
    id: record.id,
    title: record.title,
    folder: record.folder,
    tags: record.tags,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    pinned: record.pinned,
    trashed: record.trashed,
    formatVersion: record.formatVersion,
    ...(record.locale !== undefined ? { locale: record.locale } : {}),
  };
  const validated = validateRecord(validationRecord);
  if (!validated.ok) return validated;

  const eol: TapyLineEnding = options.lineEnding === "\r\n" ? "\r\n" : "\n";
  const fmLines: string[] = [];
  fmLines.push(`id: ${JSON.stringify(note.id)}`);
  fmLines.push(`title: ${JSON.stringify(note.title)}`);
  fmLines.push(`folder: ${JSON.stringify(note.folder)}`);
  if (note.tags.length === 0) {
    fmLines.push(`tags: []`);
  } else {
    fmLines.push(`tags:`);
    for (const tag of note.tags) {
      fmLines.push(`  - ${JSON.stringify(tag)}`);
    }
  }
  fmLines.push(`createdAt: ${JSON.stringify(note.createdAt)}`);
  fmLines.push(`updatedAt: ${JSON.stringify(note.updatedAt)}`);
  fmLines.push(`pinned: ${note.pinned ? "true" : "false"}`);
  fmLines.push(`trashed: ${note.trashed ? "true" : "false"}`);
  fmLines.push(`formatVersion: 1`);
  if (note.locale !== undefined && note.locale !== null) {
    fmLines.push(`locale: ${JSON.stringify(note.locale)}`);
  }
  for (const [key, value] of Object.entries(note.unknownFrontmatter ?? {})) {
    fmLines.push(`${quoteKey(key)}: ${JSON.stringify(value)}`);
  }
  const frontmatter = fmLines.join(eol);
  const normalizedBody = note.body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const body = normalizedBody.replace(/\n/g, eol);
  const text =
    (options.bom ? "\uFEFF" : "") +
    `---${eol}${frontmatter}${eol}---${eol}${body}`;
  return { ok: true, text };
}

/* --------------------------------------------------------------------------
 * Filename helpers
 * ------------------------------------------------------------------------ */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function truncateToLimits(value: string): string {
  const chars = Array.from(value);
  let result = "";
  for (const char of chars) {
    const next = result + char;
    if (
      Array.from(next).length > TAPY_MAX_FILENAME_BASE_CHARS ||
      utf8ByteLength(next) > TAPY_MAX_FILENAME_BASE_BYTES
    ) {
      break;
    }
    result = next;
  }
  return result;
}

/**
 * Sanitizes a sheet title into a portable filename base (without `.tapy`):
 * NFC, no path separators/Windows-forbidden characters, no trailing dots or
 * spaces, no reserved device names, leading dots avoided, bounded in chars
 * and UTF-8 bytes so `.tapy` and collision suffixes still fit.
 */
export function sanitizeTapyTitleForFilename(title: string): string {
  let base = title
    .normalize("NFC")
    .replace(WINDOWS_FORBIDDEN, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (base.startsWith(".")) {
    base = `_${base.replace(/^\.+/, "")}`;
  }
  if (base.length === 0) base = "Untitled";
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  base = truncateToLimits(base).replace(/[. ]+$/g, "");
  if (base.length === 0) base = "Untitled";
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  return base;
}

export function sanitizeTapyFileName(title: string): string {
  return `${sanitizeTapyTitleForFilename(title)}${TAPY_EXTENSION}`;
}

function splitTapyExtension(fileName: string): {
  base: string;
  extension: string;
} {
  return fileName.toLowerCase().endsWith(TAPY_EXTENSION)
    ? {
        base: fileName.slice(0, -TAPY_EXTENSION.length),
        extension: fileName.slice(-TAPY_EXTENSION.length),
      }
    : { base: fileName, extension: "" };
}

/**
 * Returns a collision-free name. Comparison is case-insensitive and NFC-aware
 * because macOS/iCloud and Windows folders commonly are.
 */
export function disambiguateTapyFileName(
  fileName: string,
  existingFileNames: Iterable<string>
): string {
  const taken = new Set(
    Array.from(existingFileNames, (name) => name.normalize("NFC").toLowerCase())
  );
  const initial = fileName.normalize("NFC");
  if (!taken.has(initial.toLowerCase())) return initial;
  const { base, extension } = splitTapyExtension(initial);
  for (let counter = 2; counter < 100000; counter++) {
    const suffix = ` (${counter})`;
    let stem = base;
    while (
      Array.from(stem + suffix).length > TAPY_MAX_FILENAME_BASE_CHARS ||
      utf8ByteLength(stem + suffix) > TAPY_MAX_FILENAME_BASE_BYTES
    ) {
      const chars = Array.from(stem);
      chars.pop();
      stem = chars.join("");
    }
    const candidate = `${stem.replace(/[. ]+$/g, "")}${suffix}${extension}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  throw new Error("Unable to disambiguate filename");
}

export function chooseTapyFileName(
  title: string,
  existingFileNames: Iterable<string>
): string {
  return disambiguateTapyFileName(
    sanitizeTapyFileName(title),
    existingFileNames
  );
}

/** Natural-language alias for callers that think in filenames rather than titles. */
export const sanitizeFilename = sanitizeTapyFileName;
export const disambiguateFilename = disambiguateTapyFileName;
