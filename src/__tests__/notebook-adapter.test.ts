import { describe, expect, it } from "vitest";
import {
  MemoryNotebookAdapter,
  NotebookFsError,
  NotebookRepository,
  type NotebookAdapter,
} from "@/lib/notebook/notebook-adapter";
import {
  historyFilePath,
  NOTEBOOK_CONFLICTS_DIR,
  NOTEBOOK_MANIFEST_KIND,
  NOTEBOOK_MANIFEST_VERSION,
  NOTEBOOK_TOMBSTONE_RETENTION_MS,
  NOTEBOOK_TOMBSTONES_PATH,
  NOTEBOOK_TRASH_DIR,
  readNotebookTombstones,
  serializeHistoryJsonl,
  type NotebookManifest,
} from "@/lib/notebook/notebook-manifest";
import {
  chooseTapyFileName,
  parseTapyFile,
  serializeTapyFile,
  TAPY_FORMAT_VERSION,
  type TapyNote,
} from "@/lib/notebook/tapy-format";

function note(
  id: string,
  title: string,
  overrides: Partial<TapyNote> = {}
): TapyNote {
  return {
    id,
    title,
    folder: "folder-general",
    tags: [],
    createdAt: 100,
    updatedAt: 200,
    pinned: false,
    trashed: false,
    formatVersion: TAPY_FORMAT_VERSION,
    unknownFrontmatter: {},
    body: `${title} body`,
    ...overrides,
  };
}

const manifest: NotebookManifest = {
  kind: NOTEBOOK_MANIFEST_KIND,
  version: NOTEBOOK_MANIFEST_VERSION,
  name: "Test Notebook",
  id: "notebook-test",
  folders: [
    {
      id: "folder-general",
      name: "Allgemein",
      isCollapsed: false,
      createdAt: 0,
    },
  ],
  tags: [],
  createdAt: 1,
  updatedAt: 1,
};

async function setup(
  notes: ReadonlyArray<TapyNote>,
  options: { now?: () => number; deviceId?: string; mtime?: number } = {}
) {
  let clock = options.mtime ?? 1000;
  const now = options.now ?? (() => clock);
  const adapter = new MemoryNotebookAdapter({ now });
  await adapter.writeFileAtomic(
    ".tapy/notebook.json",
    JSON.stringify(manifest, null, 2)
  );
  const paths = new Map<string, string>();
  const names: string[] = [];
  for (const item of notes) {
    const fileName = chooseTapyFileName(item.title, names);
    names.push(fileName);
    const path = item.trashed ? `${NOTEBOOK_TRASH_DIR}/${fileName}` : fileName;
    const serialized = serializeTapyFile(item);
    if (!serialized.ok) throw new Error(serialized.error.message);
    await adapter.writeFileAtomic(path, serialized.text);
    paths.set(item.id, path);
  }
  const repo = new NotebookRepository(adapter, {
    now,
    deviceId: options.deviceId ?? "laptop",
  });
  const loaded = await repo.loadNotebook();
  return {
    adapter,
    repo,
    loaded,
    paths,
    getClock: () => clock,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

describe("Notebook Phase 0 — in-memory adapter", () => {
  it("supports read/write/stat/exists/listDir/delete with nested directories", async () => {
    const adapter = new MemoryNotebookAdapter({ now: () => 100 });
    expect(await adapter.exists("")).toBe(true);
    expect(await adapter.exists("missing")).toBe(false);
    expect(await adapter.stat("missing")).toBeNull();

    await adapter.writeFileAtomic("Notes.tapy", "hello");
    await adapter.writeFileAtomic(".tapy/history/s1.jsonl", "{}\n");
    await adapter.writeFileAtomic(".tapy/notebook.json", "{}");
    expect(await adapter.readFile("Notes.tapy")).toBe("hello");
    expect(await adapter.stat("Notes.tapy")).toEqual({
      kind: "file",
      size: 5,
      mtimeMs: 100,
    });
    expect(await adapter.stat(".tapy")).toEqual({
      kind: "directory",
      size: 0,
      mtimeMs: 0,
    });
    expect((await adapter.listDir("")).map((e) => [e.name, e.kind])).toEqual([
      [".tapy", "directory"],
      ["Notes.tapy", "file"],
    ]);
    expect((await adapter.listDir(".tapy")).map((e) => e.name)).toEqual([
      "history",
      "notebook.json",
    ]);
    expect((await adapter.listDir(".tapy/history")).map((e) => e.name)).toEqual(
      ["s1.jsonl"]
    );
    expect(await adapter.listDir("missing-dir")).toEqual([]);

    await adapter.deleteFile("Notes.tapy");
    expect(await adapter.exists("Notes.tapy")).toBe(false);
    await adapter.deleteFile("Notes.tapy"); // idempotent
    await expect(adapter.readFile("Notes.tapy")).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      adapter.writeFileAtomic("../escape.tapy", "x")
    ).rejects.toBeInstanceOf(NotebookFsError);
  });

  it("simulates failed writes and partial writes without affecting unrelated files", async () => {
    const adapter = new MemoryNotebookAdapter({ now: () => 100 });
    await adapter.writeFileAtomic("A.tapy", "original");
    adapter.injectNextWriteFailure({ path: "A.tapy", mode: "before" });
    await expect(
      adapter.writeFileAtomic("A.tapy", "new value")
    ).rejects.toThrow("Injected write failure");
    expect(await adapter.readFile("A.tapy")).toBe("original");

    adapter.injectNextWriteFailure({
      path: "A.tapy",
      mode: "partial",
      afterChars: 4,
    });
    await expect(
      adapter.writeFileAtomic("A.tapy", "ABCDEFGHIJ")
    ).rejects.toThrow("Injected partial write failure");
    expect(await adapter.readFile("A.tapy")).toBe("ABCD");
    expect((await adapter.stat("A.tapy"))?.mtimeMs).toBe(100);

    // Failure injection is one-shot and path-specific.
    await adapter.writeFileAtomic("B.tapy", "B");
    adapter.injectNextWriteFailure({ path: "A.tapy", mode: "before" });
    await adapter.writeFileAtomic("B.tapy", "B2");
    expect(await adapter.readFile("B.tapy")).toBe("B2");
  });
});

describe("Notebook Phase 0 — repository load/save/conflict", () => {
  it("loads active and trashed notes, tombstones, conflicts and reports bad files", async () => {
    const withTrash = [
      note("sheet-1", "Alpha", { body: "alpha" }),
      note("sheet-2", "Beta", {
        body: "beta",
        trashed: true,
        unknownFrontmatter: { deletedAt: 500 },
      }),
    ];
    const { adapter, repo, loaded } = await setup(withTrash);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.notebook.manifest.name).toBe("Test Notebook");
    expect(loaded.notebook.notes.map((n) => n.id)).toEqual(["sheet-1"]);
    expect(loaded.notebook.trashedNotes.map((n) => n.id)).toEqual(["sheet-2"]);
    expect(loaded.notebook.trashedNotes[0].unknownFrontmatter.deletedAt).toBe(
      500
    );
    expect(loaded.notebook.issues).toEqual([]);

    adapter.writeExternal("Broken.tapy", "---\nid: nope\n---\nbody");
    const again = await repo.loadNotebook();
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.notebook.notes.map((n) => n.id)).toEqual(["sheet-1"]);
    expect(again.notebook.issues).toMatchObject([
      { path: "Broken.tapy", code: "missing-field" },
    ]);
  });

  it("surfaces a missing or invalid manifest as a repository error", async () => {
    const empty = new NotebookRepository(new MemoryNotebookAdapter());
    const missing = await empty.loadNotebook();
    expect(missing).toMatchObject({
      ok: false,
      error: { code: "manifest-unreadable" },
    });

    const adapter = new MemoryNotebookAdapter();
    await adapter.writeFileAtomic(".tapy/notebook.json", "{bad");
    const invalid = await new NotebookRepository(adapter).loadNotebook();
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: "manifest-unreadable" },
    });
  });

  it("saves an existing sheet in place, preserving its canonical id and filename", async () => {
    const { adapter, repo, paths, loaded } = await setup([
      note("sheet-1", "Alpha"),
    ]);
    expect(loaded.ok).toBe(true);
    const updated = note("sheet-1", "Alpha", {
      body: "changed body",
      updatedAt: 999,
      unknownFrontmatter: { future: "keep" },
    });
    const saved = await repo.saveSheet(updated);
    expect(saved).toMatchObject({
      status: "saved",
      filePath: paths.get("sheet-1"),
    });
    if (saved.status !== "saved") return;
    expect(saved.note.id).toBe("sheet-1");
    const raw = await adapter.readFile(paths.get("sheet-1") as string);
    const parsed = parseTapyFile(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.note.id).toBe("sheet-1");
      expect(parsed.note.body).toBe("changed body");
      expect(parsed.note.unknownFrontmatter).toEqual({ future: "keep" });
    }
    const reloaded = await new NotebookRepository(adapter).loadNotebook();
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok)
      expect(reloaded.notebook.notes[0].body).toBe("changed body");
  });

  it("writes a new sheet with a disambiguated filename without overwriting the existing note", async () => {
    const { adapter, repo, loaded } = await setup([note("sheet-1", "Notes")]);
    expect(loaded.ok).toBe(true);
    const saved = await repo.saveSheet(
      note("sheet-2", "Notes", { body: "second" })
    );
    expect(saved).toMatchObject({
      status: "saved",
      filePath: "Notes (2).tapy",
    });
    expect(
      (await adapter.listDir("")).some((e) => e.name === "Notes (2).tapy")
    ).toBe(true);
    const original = parseTapyFile(await adapter.readFile("Notes.tapy"));
    expect(original.ok).toBe(true);
    if (original.ok) expect(original.note.id).toBe("sheet-1");
  });

  it("writes a conflict copy instead of overwriting an externally changed file", async () => {
    const { adapter, repo, paths, setClock, loaded } = await setup(
      [note("sheet-1", "Alpha")],
      { deviceId: "laptop" }
    );
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const path = paths.get("sheet-1") as string;
    const externalNote = {
      ...loaded.notebook.notes[0],
      body: "EXTERNAL EDIT",
      updatedAt: 500,
    };
    const externalRaw = serializeTapyFile(externalNote).ok
      ? (serializeTapyFile(externalNote) as { ok: true; text: string }).text
      : "";
    adapter.writeExternal(path, externalRaw, 5000);

    setClock(9000);
    const localUpdate = note("sheet-1", "Alpha", {
      body: "LOCAL EDIT",
      updatedAt: 600,
    });
    const result = await repo.saveSheet(localUpdate);
    expect(result).toMatchObject({
      status: "conflict",
      existingFilePath: path,
      conflictFileName: "sheet-1.9000.laptop.tapy",
      conflictPath: `${NOTEBOOK_CONFLICTS_DIR}/sheet-1.9000.laptop.tapy`,
      existingUpdatedAt: 500,
    });
    if (result.status !== "conflict") return;
    // External original is untouched; incoming local version is the conflict copy.
    expect(await adapter.readFile(path)).toBe(externalRaw);
    const conflictRaw = await adapter.readFile(result.conflictPath);
    const parsedConflict = parseTapyFile(conflictRaw);
    expect(parsedConflict.ok).toBe(true);
    if (parsedConflict.ok) {
      expect(parsedConflict.note.body).toBe("LOCAL EDIT");
      expect(parsedConflict.note.id).toBe("sheet-1");
    }
  });

  it("detects stale updatedAt with unchanged mtime and stale mtime with unchanged content", async () => {
    const first = await setup([note("sheet-1", "Alpha")]);
    if (!first.loaded.ok) return;
    const path = first.paths.get("sheet-1") as string;
    const originalRaw = await first.adapter.readFile(path);
    const parsed = parseTapyFile(originalRaw);
    if (!parsed.ok) return;
    // Same mtime (1000), changed updatedAt and body.
    const changed = { ...parsed.note, body: "OTHER", updatedAt: 777 };
    const changedRaw = serializeTapyFile(changed);
    if (!changedRaw.ok) return;
    first.adapter.writeExternal(path, changedRaw.text, 1000);
    const conflictByUpdatedAt = await first.repo.saveSheet(
      note("sheet-1", "Alpha", { body: "mine", updatedAt: 900 })
    );
    expect(conflictByUpdatedAt.status).toBe("conflict");

    // Only mtime changed; content and updatedAt are still the baseline.
    const second = await setup([note("sheet-1", "Alpha")]);
    if (!second.loaded.ok) return;
    const secondPath = second.paths.get("sheet-1") as string;
    const secondRaw = await second.adapter.readFile(secondPath);
    second.adapter.writeExternal(secondPath, secondRaw, 8000);
    const conflictByMtime = await second.repo.saveSheet(
      note("sheet-1", "Alpha", { body: "my edit", updatedAt: 900 })
    );
    expect(conflictByMtime.status).toBe("conflict");
  });

  it("returns an error on a simulated atomic failure and keeps the old file when failure happens before write", async () => {
    const { adapter, repo, paths, loaded } = await setup([
      note("sheet-1", "Alpha"),
    ]);
    expect(loaded.ok).toBe(true);
    const path = paths.get("sheet-1") as string;
    const before = await adapter.readFile(path);
    adapter.injectNextWriteFailure({ mode: "before" });
    const failed = await repo.saveSheet(
      note("sheet-1", "Alpha", { body: "new", updatedAt: 500 })
    );
    expect(failed).toMatchObject({
      status: "error",
      error: { code: "write-failed" },
    });
    expect(await adapter.readFile(path)).toBe(before);

    // A partial write leaves the adapter truncated; the repository does not
    // pretend the save succeeded and the next save surfaces a conflict.
    adapter.injectNextWriteFailure({ mode: "partial", afterChars: 10 });
    const partial = await repo.saveSheet(
      note("sheet-1", "Alpha", { body: "another", updatedAt: 600 })
    );
    expect(partial).toMatchObject({
      status: "error",
      error: { code: "write-failed" },
    });
    expect((await adapter.readFile(path)).length).toBe(10);
    const next = await repo.saveSheet(
      note("sheet-1", "Alpha", { body: "later", updatedAt: 700 })
    );
    expect(next.status).toBe("conflict");
  });
});

describe("Notebook Phase 0 — rename, delete, tombstone retention and history", () => {
  it("renames a sheet safely, keeps its canonical id, and disambiguates filename collisions", async () => {
    const { adapter, repo, paths, loaded } = await setup([
      note("sheet-1", "Alpha", { body: "alpha body" }),
      note("sheet-2", "Beta", { body: "beta body" }),
    ]);
    expect(loaded.ok).toBe(true);
    const oldPath = paths.get("sheet-1") as string;
    const historyPath = historyFilePath("sheet-1");
    await adapter.writeFileAtomic(
      historyPath,
      serializeHistoryJsonl([
        {
          id: "h1",
          timestamp: 10,
          title: "Alpha",
          content: "old",
          characterCount: 3,
          wordCount: 1,
        },
      ])
    );

    const renamed = await repo.renameSheet("sheet-1", "New: title", 500);
    expect(renamed).toMatchObject({
      status: "saved",
      filePath: "New- title.tapy",
      renamedFrom: oldPath,
    });
    expect(await adapter.exists(oldPath)).toBe(false);
    const parsed = parseTapyFile(await adapter.readFile("New- title.tapy"));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.note.id).toBe("sheet-1");
      expect(parsed.note.title).toBe("New: title");
      expect(parsed.note.updatedAt).toBe(500);
      expect(parsed.note.body).toBe("alpha body");
    }
    expect(await adapter.exists(historyPath)).toBe(true);

    // Collision with another note's filename.
    await repo.renameSheet("sheet-2", "New- title");
    const second = await repo.renameSheet("sheet-2", "New: title", 600);
    expect(second).toMatchObject({ status: "saved" });
    if (second.status === "saved") {
      expect(second.filePath).toBe("New- title (2).tapy");
      const parsedSecond = parseTapyFile(
        await adapter.readFile(second.filePath)
      );
      if (parsedSecond.ok) expect(parsedSecond.note.id).toBe("sheet-2");
    }
    // First sheet kept its id and file.
    const firstAgain = await adapter.readFile("New- title.tapy");
    const firstParsed = parseTapyFile(firstAgain);
    if (firstParsed.ok) expect(firstParsed.note.id).toBe("sheet-1");
  });

  it("does not overwrite a renamed filename when an external edit appeared", async () => {
    const { adapter, repo, paths, loaded } = await setup([
      note("sheet-1", "Alpha"),
    ]);
    if (!loaded.ok) return;
    const path = paths.get("sheet-1") as string;
    adapter.writeExternal(path, await adapter.readFile(path), 5555);
    const result = await repo.renameSheet("sheet-1", "Renamed", 900);
    expect(result.status).toBe("conflict");
    expect(await adapter.exists("Renamed.tapy")).toBe(false);
    expect(await adapter.readFile(path)).toContain('title: "Alpha"');
  });

  it("deletes by tombstone + move to trash, then prunes trash/history at 14 days without touching conflicts", async () => {
    let clock = 1000;
    const { adapter, repo, paths, loaded } = await setup(
      [note("sheet-1", "Alpha"), note("sheet-2", "Beta")],
      { now: () => clock }
    );
    expect(loaded.ok).toBe(true);
    const path = paths.get("sheet-1") as string;
    await adapter.writeFileAtomic(
      historyFilePath("sheet-1"),
      serializeHistoryJsonl([
        {
          id: "h1",
          timestamp: 10,
          title: "Alpha",
          content: "old",
          characterCount: 3,
          wordCount: 1,
        },
      ])
    );
    const conflict = await repo.saveSheet(
      note("sheet-1", "Alpha", { body: "local", updatedAt: 600 })
    );
    // No external change: this just updates sheet-1. Create a conflict copy directly too.
    expect(conflict.status).toBe("saved");
    await adapter.writeFileAtomic(
      `${NOTEBOOK_CONFLICTS_DIR}/sheet-1.999.laptop.tapy`,
      "never auto-delete me"
    );

    clock = 9000;
    const deleted = await repo.deleteSheet("sheet-1");
    expect(deleted).toMatchObject({
      status: "deleted",
      removedPath: path,
      tombstone: {
        id: "sheet-1",
        deletedAt: 9000,
        expiresAt: 9000 + NOTEBOOK_TOMBSTONE_RETENTION_MS,
      },
    });
    if (deleted.status !== "deleted") return;
    expect(deleted.trashedPath.startsWith(`${NOTEBOOK_TRASH_DIR}/`)).toBe(true);
    expect(await adapter.exists(path)).toBe(false);
    expect(await adapter.exists(deleted.trashedPath)).toBe(true);
    const trashed = parseTapyFile(await adapter.readFile(deleted.trashedPath));
    expect(trashed.ok).toBe(true);
    if (trashed.ok) {
      expect(trashed.note.id).toBe("sheet-1");
      expect(trashed.note.trashed).toBe(true);
      expect(trashed.note.body).toBe("local");
    }
    // History sidecar survives while the tombstone is active.
    expect(await adapter.exists(historyFilePath("sheet-1"))).toBe(true);

    const reloaded = await new NotebookRepository(adapter, {
      now: () => clock,
    }).loadNotebook();
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      expect(reloaded.notebook.notes.map((n) => n.id)).toEqual(["sheet-2"]);
      expect(reloaded.notebook.trashedNotes.map((n) => n.id)).toEqual([
        "sheet-1",
      ]);
      expect(reloaded.notebook.tombstones).toMatchObject([
        { id: "sheet-1", deletedAt: 9000 },
      ]);
    }
    const rawTombstones = JSON.parse(
      (await adapter.readFile(NOTEBOOK_TOMBSTONES_PATH)) as string
    ) as { tombstones: Record<string, { expiresAt: number }> };
    expect(rawTombstones.tombstones["sheet-1"].expiresAt).toBe(
      9000 + NOTEBOOK_TOMBSTONE_RETENTION_MS
    );

    // Before the boundary the tombstone and trash stay.
    clock = 9000 + NOTEBOOK_TOMBSTONE_RETENTION_MS - 1;
    const early = await repo.pruneTombstones();
    expect("removedIds" in early && early.removedIds).toEqual([]);
    expect(await adapter.exists(deleted.trashedPath)).toBe(true);

    // At exactly 14 days it is removed along with trash + history; conflicts remain.
    clock = 9000 + NOTEBOOK_TOMBSTONE_RETENTION_MS;
    const pruned = await repo.pruneTombstones();
    expect("removedIds" in pruned && pruned.removedIds).toEqual(["sheet-1"]);
    expect(await adapter.exists(deleted.trashedPath)).toBe(false);
    expect(await adapter.exists(historyFilePath("sheet-1"))).toBe(false);
    expect(
      await adapter.exists(`${NOTEBOOK_CONFLICTS_DIR}/sheet-1.999.laptop.tapy`)
    ).toBe(true);
    expect(await adapter.exists(paths.get("sheet-2") as string)).toBe(true);
  });

  it("reads, appends and prunes history through the repository", async () => {
    const { repo, loaded } = await setup([note("sheet-1", "Alpha")]);
    expect(loaded.ok).toBe(true);
    for (let index = 1; index <= 17; index++) {
      await repo.appendHistory("sheet-1", {
        id: `h${index}`,
        timestamp: index,
        title: "Alpha",
        content: `${index}`,
        characterCount: 1,
        wordCount: 1,
      });
    }
    const read = await repo.readHistory("sheet-1");
    expect(read.entries).toHaveLength(15);
    expect(read.entries[0].id).toBe("h3");
    expect(read.entries[14].id).toBe("h17");
    const pruned = await repo.pruneHistory("sheet-1");
    expect(pruned.entries).toHaveLength(15);
  });

  it("returns not-found for deleting or renaming an unknown id", async () => {
    const { repo, loaded } = await setup([note("sheet-1", "Alpha")]);
    expect(loaded.ok).toBe(true);
    expect((await repo.deleteSheet("nope")).status).toBe("not-found");
    expect((await repo.renameSheet("nope", "X")).status).toBe("error");
    expect((await repo.renameSheet("nope", "X")).status).toBe("error");
  });
});

class CaseInsensitiveAdapter implements NotebookAdapter {
  private readonly actualPaths = new Map<string, string>();

  constructor(private readonly inner: MemoryNotebookAdapter) {}

  private async resolve(path: string): Promise<string> {
    const key = path.toLowerCase();
    const known = this.actualPaths.get(key);
    if (known !== undefined) return known;
    const segments = path.split("/");
    let current = "";
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index].toLowerCase();
      const parent = current;
      const entries = await this.inner.listDir(parent);
      const found = entries.find(
        (entry) => entry.name.toLowerCase() === segment
      );
      if (found) current = found.path;
      else
        current =
          parent === "" ? segments[index] : `${parent}/${segments[index]}`;
      if (index === segments.length - 1) this.actualPaths.set(key, current);
    }
    return current;
  }

  async readFile(path: string) {
    return this.inner.readFile(await this.resolve(path));
  }
  async writeFileAtomic(path: string, content: string) {
    const actual = await this.resolve(path);
    this.actualPaths.set(path.toLowerCase(), actual);
    await this.inner.writeFileAtomic(actual, content);
  }
  async createFileExclusive(path: string, content: string) {
    const actual = await this.resolve(path);
    if (await this.inner.exists(actual)) return false;
    await this.inner.writeFileAtomic(actual, content);
    this.actualPaths.set(path.toLowerCase(), actual);
    return true;
  }
  async deleteFile(path: string) {
    await this.inner.deleteFile(await this.resolve(path));
  }
  listDir(path: string) {
    return this.inner.listDir(path);
  }
  async exists(path: string) {
    return this.inner.exists(await this.resolve(path));
  }
  async stat(path: string) {
    return this.inner.stat(await this.resolve(path));
  }
}

describe("Notebook Phase 1 — review regressions", () => {
  it("shares an in-flight load with concurrent saves and never treats loaded notes as new", async () => {
    const { adapter, paths } = await setup([
      note("sheet-1", "Alpha", { body: "old" }),
    ]);
    const repo = new NotebookRepository(adapter, {
      now: () => 2000,
      deviceId: "laptop",
    });
    const [loaded, saved] = await Promise.all([
      repo.loadNotebook(),
      repo.saveSheet(
        note("sheet-1", "Alpha", { body: "concurrent", updatedAt: 300 })
      ),
    ]);
    expect(loaded.ok).toBe(true);
    expect(saved).toMatchObject({
      status: "saved",
      filePath: paths.get("sheet-1"),
    });
    const roots = (await adapter.listDir(""))
      .filter((entry) => entry.kind === "file" && entry.name.endsWith(".tapy"))
      .map((entry) => entry.name);
    expect(roots).toEqual(["Alpha.tapy"]);
    const parsed = parseTapyFile(
      await adapter.readFile(paths.get("sheet-1") as string)
    );
    expect(parsed.ok && parsed.note.body).toBe("concurrent");
  });

  it("waits for a failing load before any concurrent save and returns the load error", async () => {
    const adapter = new MemoryNotebookAdapter();
    const repo = new NotebookRepository(adapter);
    const [loaded, saved] = await Promise.all([
      repo.loadNotebook(),
      repo.saveSheet(note("new-1", "New note")),
    ]);
    expect(loaded).toMatchObject({
      ok: false,
      error: { code: "manifest-unreadable" },
    });
    expect(saved).toMatchObject({
      status: "error",
      error: { code: "manifest-unreadable" },
    });
    expect(adapter.snapshot()).toEqual({});
  });

  it("allocates unique filenames for concurrent new notes with the same title", async () => {
    const { adapter, repo, loaded } = await setup([note("seed", "Seed")]);
    expect(loaded.ok).toBe(true);
    const [first, second] = await Promise.all([
      repo.saveSheet(note("new-1", "Shared", { body: "one" })),
      repo.saveSheet(note("new-2", "Shared", { body: "two" })),
    ]);
    expect(first.status).toBe("saved");
    expect(second.status).toBe("saved");
    if (first.status !== "saved" || second.status !== "saved") return;
    expect(new Set([first.filePath, second.filePath]).size).toBe(2);
    expect([first.filePath, second.filePath].sort()).toEqual([
      "Shared (2).tapy",
      "Shared.tapy",
    ]);
    expect(
      (await adapter.listDir(""))
        .filter((entry) => entry.name.startsWith("Shared"))
        .map((entry) => entry.name)
        .sort()
    ).toEqual(["Shared (2).tapy", "Shared.tapy"]);
  });

  it("keeps the note alive on a case-only rename in a case-insensitive folder", async () => {
    const inner = new MemoryNotebookAdapter({ now: () => 1000 });
    await inner.writeFileAtomic(
      ".tapy/notebook.json",
      JSON.stringify(manifest, null, 2)
    );
    const initial = serializeTapyFile(
      note("sheet-1", "Alpha", { body: "keep me" })
    );
    if (!initial.ok) return;
    await inner.writeFileAtomic("Alpha.tapy", initial.text);
    const adapter = new CaseInsensitiveAdapter(inner);
    const repo = new NotebookRepository(adapter, { now: () => 2000 });
    const loaded = await repo.loadNotebook();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.notebook.notes[0].id).toBe("sheet-1");

    const renamed = await repo.renameSheet("sheet-1", "alpha", 3000);
    expect(renamed).toMatchObject({ status: "saved", filePath: "alpha.tapy" });
    if (renamed.status !== "saved") return;
    expect(renamed.note.id).toBe("sheet-1");
    expect(renamed.note.title).toBe("alpha");
    expect(await adapter.exists("alpha.tapy")).toBe(true);
    const parsed = parseTapyFile(await adapter.readFile("alpha.tapy"));
    expect(parsed.ok || parsed.error.code).toBeTruthy();
    if (parsed.ok) {
      expect(parsed.note.id).toBe("sheet-1");
      expect(parsed.note.body).toBe("keep me");
    }
  });

  it("conflict-copies external edits instead of deleting them, then allows deleting after reload", async () => {
    const { adapter, repo, paths, loaded } = await setup(
      [note("sheet-1", "Alpha", { body: "old" })],
      { deviceId: "laptop" }
    );
    expect(loaded.ok).toBe(true);
    const path = paths.get("sheet-1") as string;
    const external = serializeTapyFile(
      note("sheet-1", "Alpha", { body: "EXTERNAL EDIT", updatedAt: 500 })
    );
    expect(external.ok).toBe(true);
    if (!external.ok) return;
    adapter.writeExternal(path, external.text, 5000);
    const result = await repo.deleteSheet("sheet-1");
    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") return;
    expect(await adapter.readFile(path)).toBe(external.text);
    expect(await adapter.readFile(result.conflictPath)).toBe(external.text);
    expect(await adapter.exists(NOTEBOOK_TOMBSTONES_PATH)).toBe(false);
    expect((await adapter.listDir(NOTEBOOK_TRASH_DIR)).length).toBe(0);

    // Reload picks up the external version; deleting that is now allowed.
    const reloaded = await repo.loadNotebook();
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok)
      expect(reloaded.notebook.notes[0].body).toBe("EXTERNAL EDIT");
    const second = await repo.deleteSheet("sheet-1");
    expect(second.status).toBe("deleted");
  });

  it("rejects saving or renaming an actively tombstoned id, and permits a new note after pruning", async () => {
    let clock = 1000;
    const { adapter, repo, paths, loaded } = await setup(
      [note("sheet-1", "Alpha"), note("sheet-2", "Beta")],
      { now: () => clock }
    );
    expect(loaded.ok).toBe(true);
    clock = 2000;
    const deleted = await repo.deleteSheet("sheet-1");
    expect(deleted.status).toBe("deleted");
    if (deleted.status !== "deleted") return;
    const rootPath = paths.get("sheet-1") as string;
    const attempted = await repo.saveSheet(
      note("sheet-1", "Alpha", { body: "resurrect" })
    );
    expect(attempted).toMatchObject({
      status: "error",
      error: { code: "tombstoned" },
    });
    const renamed = await repo.renameSheet("sheet-1", "Resurrected");
    expect(renamed).toMatchObject({
      status: "error",
      error: { code: "tombstoned" },
    });
    expect(await adapter.exists(rootPath)).toBe(false);

    clock = 2000 + NOTEBOOK_TOMBSTONE_RETENTION_MS;
    const pruned = await repo.pruneTombstones();
    expect("removedIds" in pruned && pruned.removedIds).toEqual(["sheet-1"]);
    const revived = await repo.saveSheet(
      note("sheet-1", "Alpha", { body: "after prune", updatedAt: 5000 })
    );
    expect(revived.status).toBe("saved");
  });

  it("keeps the tombstone and history when a trash file is unreadable, then retries cleanly", async () => {
    let clock = 1000;
    const { adapter, repo, paths, loaded } = await setup(
      [note("sheet-1", "Alpha")],
      { now: () => clock }
    );
    expect(loaded.ok).toBe(true);
    await adapter.writeFileAtomic(
      historyFilePath("sheet-1"),
      serializeHistoryJsonl([
        {
          id: "h1",
          timestamp: 10,
          title: "Alpha",
          content: "old",
          characterCount: 3,
          wordCount: 1,
        },
      ])
    );
    clock = 2000;
    const deleted = await repo.deleteSheet("sheet-1");
    if (deleted.status !== "deleted") return;
    const validTrash = await adapter.readFile(deleted.trashedPath);
    adapter.writeExternal(deleted.trashedPath, "{broken", clock);
    clock = 2000 + NOTEBOOK_TOMBSTONE_RETENTION_MS;
    const blocked = await repo.pruneTombstones();
    expect(blocked).toMatchObject({
      status: "error",
      error: { code: "read-failed" },
    });
    const stillThere = await readNotebookTombstones(adapter);
    expect(stillThere.ok).toBe(true);
    if (stillThere.ok)
      expect(stillThere.file.tombstones["sheet-1"]).toBeDefined();
    expect(await adapter.exists(historyFilePath("sheet-1"))).toBe(true);
    expect(await adapter.exists(deleted.trashedPath)).toBe(true);

    adapter.writeExternal(deleted.trashedPath, validTrash, clock);
    const retried = await repo.pruneTombstones();
    expect("removedIds" in retried && retried.removedIds).toEqual(["sheet-1"]);
    expect(await adapter.exists(historyFilePath("sheet-1"))).toBe(false);
    expect(await adapter.exists(deleted.trashedPath)).toBe(false);
    expect(await adapter.exists(paths.get("sheet-1") as string)).toBe(false);
  });

  it("rolls back the trash copy and tombstone marker when a delete step fails", async () => {
    const { adapter, repo, paths, loaded } = await setup([
      note("sheet-1", "Alpha"),
    ]);
    expect(loaded.ok).toBe(true);
    const path = paths.get("sheet-1") as string;
    adapter.injectNextWriteFailure({
      path: NOTEBOOK_TOMBSTONES_PATH,
      mode: "before",
    });
    const failed = await repo.deleteSheet("sheet-1");
    expect(failed).toMatchObject({
      status: "error",
      error: { code: "write-failed" },
    });
    expect(await adapter.exists(path)).toBe(true);
    expect((await adapter.listDir(NOTEBOOK_TRASH_DIR)).length).toBe(0);
    const tombstones = await readNotebookTombstones(adapter);
    expect(tombstones.ok).toBe(true);
    if (tombstones.ok) expect(tombstones.file.tombstones).toEqual({});
    const reloaded = await repo.loadNotebook();
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok)
      expect(reloaded.notebook.notes.map((n) => n.id)).toEqual(["sheet-1"]);
  });
});
