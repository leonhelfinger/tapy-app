import { describe, expect, it } from "vitest";
import {
  addNotebookTombstone,
  appendSheetHistory,
  buildConflictFileName,
  emptyTombstoneFile,
  historyFilePath,
  listConflictCopies,
  NOTEBOOK_CONFLICTS_DIR,
  NOTEBOOK_HISTORY_LIMIT,
  NOTEBOOK_MANIFEST_KIND,
  NOTEBOOK_MANIFEST_PATH,
  NOTEBOOK_MANIFEST_VERSION,
  NOTEBOOK_TOMBSTONE_RETENTION_MS,
  NOTEBOOK_TOMBSTONES_PATH,
  NOTEBOOK_TRASH_DIR,
  parseConflictFileName,
  parseHistoryJsonl,
  parseNotebookManifest,
  parseNotebookTombstones,
  pruneExpiredNotebookTombstones,
  pruneHistoryEntries,
  readNotebookManifest,
  readNotebookTombstones,
  readSheetHistory,
  serializeHistoryJsonl,
  serializeNotebookManifest,
  serializeNotebookTombstones,
  writeConflictCopy,
  writeNotebookManifest,
  type NotebookHistoryEntry,
  type NotebookManifest,
} from "@/lib/notebook/notebook-manifest";
import { MemoryNotebookAdapter } from "@/lib/notebook/notebook-adapter";

function makeManifest(): NotebookManifest {
  return {
    kind: NOTEBOOK_MANIFEST_KIND,
    version: NOTEBOOK_MANIFEST_VERSION,
    name: "My Notebook",
    id: "notebook-1",
    folders: [
      {
        id: "folder-general",
        name: "Allgemein",
        isCollapsed: false,
        createdAt: 0,
      },
      { id: "folder-work", name: "Work", createdAt: 5 },
    ],
    tags: [{ id: "tag-tax", name: "Tax", color: "blue" }],
    createdAt: 100,
    updatedAt: 200,
  };
}

function historyEntry(index: number): NotebookHistoryEntry {
  return {
    id: `h${index}`,
    timestamp: 1000 + index,
    title: `Title ${index}`,
    content: `Line ${index}\nnext`,
    characterCount: 12,
    wordCount: 3,
    editedBy: "Tester",
  };
}

describe("Notebook Phase 0 — manifest and metadata", () => {
  it("round-trips the manifest and reads it through an adapter", async () => {
    const manifest = makeManifest();
    const raw = serializeNotebookManifest(manifest);
    const parsed = parseNotebookManifest(raw);
    expect(parsed).toEqual({ ok: true, manifest });

    const adapter = new MemoryNotebookAdapter();
    await writeNotebookManifest(adapter, manifest);
    expect(await adapter.exists(NOTEBOOK_MANIFEST_PATH)).toBe(true);
    const read = await readNotebookManifest(adapter);
    expect(read).toEqual({ ok: true, manifest });
  });

  it("reports structured manifest errors for corrupt or unsupported metadata", () => {
    expect(parseNotebookManifest("{nope")).toMatchObject({
      ok: false,
      error: { code: "invalid-json" },
    });
    expect(
      parseNotebookManifest(
        JSON.stringify({ ...makeManifest(), kind: "other" })
      )
    ).toMatchObject({
      ok: false,
      error: { code: "invalid-schema" },
    });
    expect(
      parseNotebookManifest(JSON.stringify({ ...makeManifest(), version: 2 }))
    ).toMatchObject({ ok: false, error: { code: "unsupported-version" } });
    expect(
      parseNotebookManifest(
        JSON.stringify({ ...makeManifest(), folders: [{ id: 1 }] })
      )
    ).toMatchObject({ ok: false, error: { code: "invalid-schema" } });
    expect(
      parseNotebookManifest(JSON.stringify({ ...makeManifest(), id: "../bad" }))
    ).toMatchObject({ ok: false, error: { code: "invalid-schema" } });
  });

  it("treats a missing manifest as a structured missing-manifest error", async () => {
    const adapter = new MemoryNotebookAdapter();
    expect(await readNotebookManifest(adapter)).toMatchObject({
      ok: false,
      error: { code: "missing-manifest" },
    });
  });

  it("adds and prunes 14-day tombstones keyed by sheet id", () => {
    const base = emptyTombstoneFile();
    const day = 24 * 60 * 60 * 1000;
    const deletedAt = 1_000_000;
    const withOne = addNotebookTombstone(base, "sheet-1", deletedAt);
    expect(withOne.tombstones["sheet-1"]).toEqual({
      id: "sheet-1",
      deletedAt,
      expiresAt: deletedAt + NOTEBOOK_TOMBSTONE_RETENTION_MS,
    });
    expect(NOTEBOOK_TOMBSTONE_RETENTION_MS).toBe(14 * day);

    const parsed = parseNotebookTombstones(
      serializeNotebookTombstones(withOne)
    );
    expect(parsed.ok).toBe(true);

    // Still present at 13d 23:59:59; pruned exactly at the 14-day boundary.
    const justBefore = pruneExpiredNotebookTombstones(
      withOne,
      deletedAt + NOTEBOOK_TOMBSTONE_RETENTION_MS - 1
    );
    expect(justBefore.removedIds).toEqual([]);
    expect(justBefore.file.tombstones["sheet-1"]).toBeDefined();

    const atBoundary = pruneExpiredNotebookTombstones(
      withOne,
      deletedAt + NOTEBOOK_TOMBSTONE_RETENTION_MS
    );
    expect(atBoundary.removedIds).toEqual(["sheet-1"]);
    expect(atBoundary.file.tombstones).toEqual({});
  });

  it("reads missing tombstones as an empty file and preserves records", async () => {
    const adapter = new MemoryNotebookAdapter();
    const missing = await readNotebookTombstones(adapter);
    expect(missing.ok).toBe(true);
    if (missing.ok) expect(missing.file.tombstones).toEqual({});

    const file = addNotebookTombstone(emptyTombstoneFile(), "a", 500);
    adapter.writeExternal(
      NOTEBOOK_TOMBSTONES_PATH,
      serializeNotebookTombstones(file)
    );
    const read = await readNotebookTombstones(adapter);
    expect(read.ok).toBe(true);
    if (read.ok)
      expect(read.file.tombstones.a.expiresAt).toBe(
        500 + NOTEBOOK_TOMBSTONE_RETENTION_MS
      );
  });
});

describe("Notebook Phase 0 — history sidecars", () => {
  it("tolerates corrupt JSONL and invalid entries without dropping valid ones", () => {
    const raw = [
      JSON.stringify(historyEntry(1)),
      "{corrupt json",
      JSON.stringify({ id: "bad", timestamp: 5 }),
      "",
      JSON.stringify(historyEntry(2)),
    ].join("\n");
    const result = parseHistoryJsonl(raw);
    expect(result.entries.map((entry) => entry.id)).toEqual(["h1", "h2"]);
    expect(result.skippedLines).toBe(2);
    expect(
      parseHistoryJsonl(serializeHistoryJsonl(result.entries)).entries
    ).toEqual(result.entries);
  });

  it("appends, reads and keeps only the latest 15 entries", async () => {
    const adapter = new MemoryNotebookAdapter();
    for (let index = 1; index <= 20; index++) {
      await appendSheetHistory(adapter, "sheet-1", historyEntry(index));
    }
    const result = await readSheetHistory(adapter, "sheet-1");
    expect(result.entries).toHaveLength(NOTEBOOK_HISTORY_LIMIT);
    expect(result.entries.map((entry) => entry.id)).toEqual(
      Array.from({ length: 15 }, (_, offset) => `h${offset + 6}`)
    );
    expect(result.skippedLines).toBe(0);
    expect(await adapter.exists(historyFilePath("sheet-1"))).toBe(true);

    const pruned = pruneHistoryEntries([1, 2, 3, 4], 2);
    expect(pruned).toEqual([3, 4]);
    expect(historyFilePath("sheet-1")).toBe(".tapy/history/sheet-1.jsonl");
  });

  it("keeps valid entries when appending over a corrupt line", async () => {
    const adapter = new MemoryNotebookAdapter();
    const path = historyFilePath("sheet-1");
    adapter.writeExternal(
      path,
      `${JSON.stringify(historyEntry(1))}\nnot-json\n${JSON.stringify(historyEntry(2))}\n`
    );
    const appended = await appendSheetHistory(
      adapter,
      "sheet-1",
      historyEntry(3)
    );
    expect(appended.entries.map((entry) => entry.id)).toEqual([
      "h1",
      "h2",
      "h3",
    ]);
    expect(appended.skippedLines).toBe(1);
    expect(appended.prunedCount).toBe(0);
    const read = await readSheetHistory(adapter, "sheet-1");
    expect(read.entries.map((entry) => entry.id)).toEqual(["h1", "h2", "h3"]);
  });

  it("returns an empty history for a missing sidecar", async () => {
    const adapter = new MemoryNotebookAdapter();
    expect(await readSheetHistory(adapter, "no-history")).toEqual({
      entries: [],
      skippedLines: 0,
    });
  });
});

describe("Notebook Phase 0 — conflict copies", () => {
  it("writes unique conflict copies without overwriting existing files", async () => {
    let clock = 1_700_000_000_000;
    const adapter = new MemoryNotebookAdapter({ now: () => clock });
    const first = await writeConflictCopy(adapter, {
      sheetId: "sheet-1",
      content: "LOCAL FROM DEVICE ONE",
      deviceId: "My Laptop/2",
      now: clock,
    });
    expect(first.fileName).toBe("sheet-1.1700000000000.My-Laptop-2.tapy");
    expect(first.path).toBe(`${NOTEBOOK_CONFLICTS_DIR}/${first.fileName}`);

    // Same timestamp + device: must not overwrite the first copy.
    const second = await writeConflictCopy(adapter, {
      sheetId: "sheet-1",
      content: "LOCAL FROM DEVICE TWO",
      deviceId: "My Laptop/2",
      now: clock,
    });
    expect(second.path).not.toBe(first.path);
    expect(second.fileName).toBe("sheet-1.1700000000000.My-Laptop-2-2.tapy");
    expect(await adapter.readFile(first.path)).toBe("LOCAL FROM DEVICE ONE");
    expect(await adapter.readFile(second.path)).toBe("LOCAL FROM DEVICE TWO");

    clock += 5000;
    const third = await writeConflictCopy(adapter, {
      sheetId: "sheet-1",
      content: "NEWER",
      deviceId: "phone",
      now: clock,
    });
    const listed = await listConflictCopies(adapter);
    expect(listed.map((copy) => copy.path)).toEqual([
      second.path,
      first.path,
      third.path,
    ]);
    expect(listed.map((copy) => copy.sheetId)).toEqual([
      "sheet-1",
      "sheet-1",
      "sheet-1",
    ]);
  });

  it("parses conflict filenames and ignores unrelated files", () => {
    const name = buildConflictFileName("sheet-1", 1234, "dev");
    expect(name).toBe("sheet-1.1234.dev.tapy");
    expect(parseConflictFileName(name)).toEqual({
      path: `${NOTEBOOK_CONFLICTS_DIR}/${name}`,
      fileName: name,
      sheetId: "sheet-1",
      timestamp: 1234,
      deviceId: "dev",
    });
    expect(parseConflictFileName("readme.txt")).toBeNull();
    expect(parseConflictFileName("sheet-1.tapy")).toBeNull();
    expect(parseConflictFileName("sheet-1.nope.dev.tapy")).toBeNull();
  });

  it("does not touch the original sheet file when writing a conflict", async () => {
    const adapter = new MemoryNotebookAdapter();
    adapter.writeExternal("Notes.tapy", "ORIGINAL EXTERNAL VERSION");
    await writeConflictCopy(adapter, {
      sheetId: "sheet-1",
      content: "LOCAL VERSION",
      deviceId: "dev",
      now: 42,
    });
    expect(await adapter.readFile("Notes.tapy")).toBe(
      "ORIGINAL EXTERNAL VERSION"
    );
    expect(await adapter.exists(`${NOTEBOOK_TRASH_DIR}/nothing`)).toBe(false);
  });
});

describe("Notebook Phase 1 — concurrent conflict copies", () => {
  it("allocates distinct paths for simultaneous same-timestamp writers", async () => {
    const adapter = new MemoryNotebookAdapter({ now: () => 100 });
    const [first, second] = await Promise.all([
      writeConflictCopy(adapter, {
        sheetId: "sheet-1",
        content: "FIRST",
        deviceId: "dev",
        now: 777,
      }),
      writeConflictCopy(adapter, {
        sheetId: "sheet-1",
        content: "SECOND",
        deviceId: "dev",
        now: 777,
      }),
    ]);
    expect(first.path).not.toBe(second.path);
    expect([first.fileName, second.fileName].sort()).toEqual([
      "sheet-1.777.dev-2.tapy",
      "sheet-1.777.dev.tapy",
    ]);
    expect(await adapter.readFile(first.path)).toBe("FIRST");
    expect(await adapter.readFile(second.path)).toBe("SECOND");
  });
});
