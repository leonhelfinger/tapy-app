import { describe, expect, it } from "vitest";
import {
  chooseTapyFileName,
  disambiguateTapyFileName,
  parseTapyFile,
  sanitizeTapyFileName,
  sanitizeTapyTitleForFilename,
  serializeTapyFile,
  TAPY_EXTENSION,
  TAPY_FORMAT_VERSION,
  TAPY_MAX_FILENAME_BASE_BYTES,
  TAPY_MAX_FILENAME_BASE_CHARS,
  type TapyNote,
} from "@/lib/notebook/tapy-format";

function makeNote(overrides: Partial<TapyNote> = {}): TapyNote {
  return {
    id: "sheet-1",
    title: "Budget: Q1 '26 “quoted”",
    folder: "folder-work",
    tags: ["tag-tax", "tag-urgent"],
    createdAt: 1000,
    updatedAt: 2000,
    pinned: true,
    trashed: false,
    formatVersion: TAPY_FORMAT_VERSION,
    locale: "en",
    unknownFrontmatter: {},
    body: "Rent = 1000\nCoffee = 5\n",
    ...overrides,
  };
}

function roundTrip(note: TapyNote) {
  const serialized = serializeTapyFile(note);
  expect(serialized.ok).toBe(true);
  if (!serialized.ok) throw new Error(serialized.error.message);
  const parsed = parseTapyFile(serialized.text);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return { text: serialized.text, ...parsed };
}

describe("Notebook Phase 0 — .tapy format", () => {
  it("round-trips every known field, unknown frontmatter and body", () => {
    const note = makeNote({
      title: "Budget: Q1 '26 “quoted” — € 💰",
      unknownFrontmatter: {
        futureFlag: true,
        futureNumber: 42.5,
        futureList: ["a", 2, false],
        futureObject: { nested: "yes", depth: 2 },
        futureNull: null,
        "future:key": "colon key",
      },
      body: "---\nnot: frontmatter\n---\nEmoji 🧮 body with trailing newline\n",
    });
    const { note: parsed, lineEnding, hadBom } = roundTrip(note);
    expect(parsed).toEqual(note);
    expect(lineEnding).toBe("\n");
    expect(hadBom).toBe(false);
  });

  it("keeps empty bodies, leading blank lines and trailing newlines exact", () => {
    for (const body of [
      "",
      "\n",
      "\n\nFirst line\n\n",
      "no trailing newline",
    ]) {
      const { note, text } = roundTrip(makeNote({ body }));
      expect(note.body).toBe(body);
      // Serializer writes the closing delimiter newline even for empty bodies.
      expect(text.endsWith("---\n")).toBe(body.length === 0);
    }
  });

  it("preserves CRLF and BOM on round-trip while exposing a clean LF body", () => {
    const note = makeNote({ body: "line 1\nline 2\n" });
    const serialized = serializeTapyFile(note, {
      lineEnding: "\r\n",
      bom: true,
    });
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    expect(serialized.text.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(serialized.text).not.toMatch(/(?<!\r)\n/);
    const parsed = parseTapyFile(serialized.text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.hadBom).toBe(true);
    expect(parsed.lineEnding).toBe("\r\n");
    expect(parsed.note.body).toBe("line 1\nline 2\n");
    expect(parsed.note).toEqual(note);
  });

  it("parses hand-written YAML with single-quoted values, block lists and nested future blocks", () => {
    const raw = [
      "---",
      "id: 'sheet-2'",
      "title: 'It''s a note: okay'",
      'folder: "folder-personal"',
      "tags:",
      "  - alpha",
      '  - "two: tags"',
      "createdAt: 10",
      "updatedAt: 20",
      "pinned: false",
      "trashed: true",
      "formatVersion: 1",
      "futureBlock:",
      "  - one",
      "  - 2",
      "futureNested:",
      '  alpha: "a"',
      "  beta: 3",
      'futureFlow: {"x": [1, 2, 3]}',
      "futureItems:",
      "  - name: first",
      "    enabled: true",
      "  - name: second",
      "    nested:",
      "      value: 7",
      "---",
      "Body stays",
    ].join("\n");
    const parsed = parseTapyFile(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.note.title).toBe("It's a note: okay");
    expect(parsed.note.tags).toEqual(["alpha", "two: tags"]);
    expect(parsed.note.trashed).toBe(true);
    expect(parsed.note.body).toBe("Body stays");
    expect(parsed.note.unknownFrontmatter.futureBlock).toEqual(["one", 2]);
    expect(parsed.note.unknownFrontmatter.futureNested).toEqual({
      alpha: "a",
      beta: 3,
    });
    expect(parsed.note.unknownFrontmatter.futureFlow).toEqual({ x: [1, 2, 3] });
    expect(parsed.note.unknownFrontmatter.futureItems).toEqual([
      { name: "first", enabled: true },
      { name: "second", nested: { value: 7 } },
    ]);

    const serialized = serializeTapyFile(parsed.note);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    const again = parseTapyFile(serialized.text);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.note).toEqual(parsed.note);
  });

  it("supports an unknown frontmatter key called body without colliding with the note body", () => {
    const note = makeNote({
      unknownFrontmatter: { body: "frontmatter value", other: "x" },
      body: "real document body",
    });
    const { note: parsed } = roundTrip(note);
    expect(parsed.body).toBe("real document body");
    expect(parsed.unknownFrontmatter.body).toBe("frontmatter value");
  });

  it("does not treat a --- line inside the body as another delimiter", () => {
    const { note } = roundTrip(makeNote({ body: "before\n---\nafter\n---\n" }));
    expect(note.body).toBe("before\n---\nafter\n---\n");
  });

  it("round-trips a file without a trailing newline after the closing delimiter", () => {
    const raw =
      '---\nid: "a"\ntitle: "A"\nfolder: "f"\ntags: []\ncreatedAt: 1\nupdatedAt: 2\npinned: false\ntrashed: false\nformatVersion: 1\n---';
    const parsed = parseTapyFile(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.note.body).toBe("");
  });

  it("returns structured errors for malformed files without throwing", () => {
    const cases: Array<[string, string]> = [
      ["no frontmatter", "just a body"],
      ["unterminated", "---\nid: x\nbody"],
      ["empty frontmatter", "---\n---\nbody"],
      ["duplicate key", '---\nid: "a"\nid: "b"\n---\nbody'],
      ["bad indentation", "---\n  id: x\n---\nbody"],
      ["tab indentation", "---\n\tid: x\n---\nbody"],
    ];
    for (const [label, raw] of cases) {
      const result = parseTapyFile(raw);
      expect(result.ok, label).toBe(false);
      if (result.ok) continue;
      expect([
        "missing-frontmatter",
        "unterminated-frontmatter",
        "invalid-yaml",
        "duplicate-key",
      ]).toContain(result.error.code);
      expect(result.error.message.length).toBeGreaterThan(0);
    }
  });

  it("returns field-specific errors for missing/invalid schema values and unsupported versions", () => {
    const base = serializeTapyFile(makeNote());
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    const lines = base.text.split("\n");
    const withoutId = lines
      .filter((line) => !line.startsWith("id: "))
      .join("\n");
    const missing = parseTapyFile(withoutId);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("missing-field");
      expect(missing.error.field).toBe("id");
    }

    const badVersion = base.text.replace(
      "formatVersion: 1",
      "formatVersion: 2"
    );
    const unsupported = parseTapyFile(badVersion);
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(unsupported.error.code).toBe("unsupported-format-version");
      expect(unsupported.error.field).toBe("formatVersion");
    }

    const badTitle = base.text.replace(/^title: .*$/m, "title: 123");
    const invalid = parseTapyFile(badTitle);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe("invalid-field");
      expect(invalid.error.field).toBe("title");
    }

    for (const badIdValue of [
      '"../escape"',
      '"a/b"',
      '"a:b"',
      '"CON"',
      '"UPPER"',
      '"with space"',
      '"' + "a".repeat(129) + '"',
    ]) {
      const badId = base.text.replace(/^id: .*$/m, `id: ${badIdValue}`);
      const unsafe = parseTapyFile(badId);
      expect(unsafe.ok, badIdValue).toBe(false);
      if (!unsafe.ok) expect(unsafe.error.code).toBe("invalid-field");
    }
  });

  it("serialize rejects invalid notes and non-JSON-safe unknown values", () => {
    expect(
      serializeTapyFile(
        makeNote({
          formatVersion: 2 as unknown as typeof TAPY_FORMAT_VERSION,
        })
      ).ok
    ).toBe(false);
    expect(
      serializeTapyFile(makeNote({ unknownFrontmatter: { late: Number.NaN } }))
        .ok
    ).toBe(false);
    expect(
      serializeTapyFile(makeNote({ unknownFrontmatter: { id: "collision" } }))
        .ok
    ).toBe(false);
    expect(
      serializeTapyFile(makeNote({ unknownFrontmatter: { fn: () => 1 } })).ok
    ).toBe(false);
  });
});

describe("Notebook Phase 0 — portable filenames", () => {
  it("sanitizes Windows/macOS/iCloud-forbidden characters and trims trailing dots/spaces", () => {
    const base = sanitizeTapyTitleForFilename(
      '  Q1: "Plan" / <2026> | ? * \\  ...   '
    );
    expect(base).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/);
    expect(base.endsWith(".") || base.endsWith(" ")).toBe(false);
    expect(base).toContain("Q1");
    expect(base).toContain("Plan");
    expect(sanitizeTapyFileName("Notes")).toBe(`Notes${TAPY_EXTENSION}`);
  });

  it("protects Windows reserved names and leading-dot hidden names", () => {
    for (const name of [
      "CON",
      "con",
      "CON.txt",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "LPT9",
    ]) {
      const base = sanitizeTapyTitleForFilename(name);
      expect(base.toLowerCase()).not.toMatch(
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/
      );
    }
    expect(sanitizeTapyTitleForFilename(".hidden")).toBe("_hidden");
    expect(sanitizeTapyTitleForFilename("...")).toBe("Untitled");
    expect(sanitizeTapyTitleForFilename("")).toBe("Untitled");
    expect(sanitizeTapyTitleForFilename("   ")).toBe("Untitled");
  });

  it("keeps Unicode/emoji titles and caps title length in characters and UTF-8 bytes", () => {
    const title = "🧮 Budget – 预算 – Résumé";
    expect(sanitizeTapyTitleForFilename(title)).toBe(title.normalize("NFC"));
    const longEmoji = "🧮".repeat(100);
    const base = sanitizeTapyTitleForFilename(longEmoji);
    expect(Array.from(base).length).toBeLessThanOrEqual(
      TAPY_MAX_FILENAME_BASE_CHARS
    );
    expect(new TextEncoder().encode(base).length).toBeLessThanOrEqual(
      TAPY_MAX_FILENAME_BASE_BYTES
    );
    expect(base.length).toBeGreaterThan(0);
  });

  it("disambiguates collisions case-insensitively and stays within length limits", () => {
    expect(chooseTapyFileName("Notes", ["Notes.tapy"])).toBe("Notes (2).tapy");
    expect(chooseTapyFileName("Notes", ["notes.TAPY", "Notes (2).tapy"])).toBe(
      "Notes (3).tapy"
    );
    expect(chooseTapyFileName("Notes", ["Other.tapy"])).toBe("Notes.tapy");

    const longTitle = "🧮".repeat(100);
    const first = sanitizeTapyFileName(longTitle);
    const second = disambiguateTapyFileName(first, [first]);
    expect(second).not.toBe(first);
    expect(second.endsWith(".tapy")).toBe(true);
    expect(Array.from(second.slice(0, -5)).length).toBeLessThanOrEqual(
      TAPY_MAX_FILENAME_BASE_CHARS
    );
    expect(new TextEncoder().encode(second).length).toBeLessThanOrEqual(
      TAPY_MAX_FILENAME_BASE_BYTES + 5
    );
  });
});

describe("Notebook Phase 1 — parse/serialize round-trip safety", () => {
  it("rejects unsafe or too-deep future values and locale null at parse time", () => {
    const base = serializeTapyFile(makeNote());
    if (!base.ok) return;
    for (const unsafe of [
      '{"__proto__": 1}',
      '{"nested": {"__proto__": 1}}',
      "[" + "[".repeat(40) + "1" + "]".repeat(40) + "]",
    ]) {
      const raw = base.text.replace(/^---\n/, `---\nfuture: ${unsafe}\n`);
      expect(parseTapyFile(raw).ok).toBe(false);
    }
    expect(
      parseTapyFile(base.text.replace(/^locale: .*$/m, "locale: null")).ok
    ).toBe(false);
  });
});
