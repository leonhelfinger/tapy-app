import { describe, expect, it } from "vitest";
import {
  deriveNotebookId,
  migrateWorkspaceToNotebook,
} from "@/lib/notebook/notebook-migration";
import {
  MemoryNotebookAdapter,
  NotebookRepository,
} from "@/lib/notebook/notebook-adapter";
import {
  NOTEBOOK_HISTORY_LIMIT,
  NOTEBOOK_MANIFEST_PATH,
  NOTEBOOK_TOMBSTONE_RETENTION_MS,
  NOTEBOOK_TOMBSTONES_PATH,
  NOTEBOOK_TRASH_DIR,
  parseNotebookManifest,
  readNotebookTombstones,
} from "@/lib/notebook/notebook-manifest";
import {
  parseTapyFile,
  TAPY_FORMAT_VERSION,
  type TapyNote,
} from "@/lib/notebook/tapy-format";
import {
  createWorkspaceBackup,
  serializeWorkspaceBackup,
} from "@/lib/workspace-backup";
import { mergeStoredSettings } from "@/lib/settings-store";
import type { StoredWorkspaceState } from "@/hooks/sheets/sheets-types";
import type { SheetDocument, SheetHistoryEntry } from "@/types/sheets";

const NOW = 1_800_000_000_000;

function historyEntry(index: number, title = "Budget"): SheetHistoryEntry {
  return {
    id: `h${index}`,
    timestamp: NOW - 10_000 + index * 100,
    title,
    content: `version ${index}`,
    characterCount: `version ${index}`.length,
    wordCount: 2,
    ...(index % 2 === 0 ? { editedBy: "Tester" } : {}),
  };
}

function makeHistory(count: number, title = "Budget"): SheetHistoryEntry[] {
  // Existing Tapy history is newest-first; migration must write oldest-first.
  return Array.from({ length: count }, (_, index) =>
    historyEntry(count - index, title)
  );
}

function makeWorkspace(): StoredWorkspaceState {
  const sheets: SheetDocument[] = [
    {
      id: "alpha",
      title: "Budget: Q1 🧮",
      content: "Rent = 1000\nCoffee = 5\n",
      updatedAt: NOW - 100,
      folderId: "folder-work",
      tagIds: ["tag-tax"],
      isFavorite: true,
      isLocked: true,
      history: makeHistory(17),
    },
    {
      id: "beta",
      title: "Budget: Q1 🧮",
      content: "Second sheet with same title",
      updatedAt: NOW - 200,
      folderId: "folder-work",
    },
    {
      id: "trash-1",
      title: "Old plan",
      content: "Trashed body\n---\nstill body",
      updatedAt: NOW - 300,
      folderId: "folder-personal",
      tagIds: ["tag-personal"],
      deletedAt: NOW - 350,
      isOfflineAvailable: true,
      userId: "user-1",
      history: makeHistory(2, "Old plan"),
    },
    {
      id: "empty",
      title: "Empty note",
      content: "",
      updatedAt: NOW - 400,
      folderId: "folder-missing",
    },
  ];
  return {
    sheets,
    folders: [
      {
        id: "folder-general",
        name: "Allgemein",
        isCollapsed: false,
        createdAt: 0,
      },
      { id: "folder-work", name: "Work", createdAt: 5 },
      {
        id: "folder-personal",
        name: "Personal",
        isCollapsed: true,
        createdAt: 7,
      },
    ],
    tags: [
      { id: "tag-tax", name: "Tax", color: "blue" },
      { id: "tag-personal", name: "Personal", color: "green" },
    ],
    activeSheetId: "alpha",
    viewMode: "list",
    openTabSheetIds: ["alpha", "beta"],
    revision: 12,
  };
}

async function adapterFromMigration(files: Readonly<Record<string, string>>) {
  const adapter = new MemoryNotebookAdapter({ now: () => NOW });
  for (const [path, content] of Object.entries(files)) {
    await adapter.writeFileAtomic(path, content);
  }
  return adapter;
}

describe("Notebook Phase 1 — workspace → Notebook migration", () => {
  it("builds the complete manifest, note tree, history sidecars and tombstones", () => {
    const workspace = makeWorkspace();
    const settings = mergeStoredSettings({ language: "en", decimalPlaces: 3 });
    const tombstones = [
      { id: "gone-1", deletedAt: NOW - 1000 },
      { id: "gone-old", deletedAt: NOW - 100_000 },
    ];
    const result = migrateWorkspaceToNotebook(workspace, {
      notebookName: "My migrated notebook",
      now: NOW,
      settings,
      tombstones,
    });

    expect(result.manifest).toMatchObject({
      kind: "tapy-notebook",
      version: 1,
      name: "My migrated notebook",
      createdAt: NOW,
      updatedAt: NOW,
      settings,
    });
    expect(result.manifest.id).toBe(deriveNotebookId(workspace));
    expect(result.manifest.folders.map((folder) => folder.id)).toEqual([
      "folder-general",
      "folder-work",
      "folder-personal",
      "folder-missing",
    ]);
    expect(result.manifest.tags).toEqual(workspace.tags);

    expect(Object.keys(result.files)).toEqual(
      expect.arrayContaining([
        NOTEBOOK_MANIFEST_PATH,
        NOTEBOOK_TOMBSTONES_PATH,
        ".tapy/history/alpha.jsonl",
        ".tapy/history/trash-1.jsonl",
      ])
    );
    expect(result.files[".tapy/history/beta.jsonl"]).toBeUndefined();
    expect(result.files[".tapy/history/empty.jsonl"]).toBeUndefined();

    // Filenames mirror sanitized titles; collisions get a stable suffix.
    expect(result.sheetPaths.alpha).toBe("Budget- Q1 🧮.tapy");
    expect(result.sheetPaths.beta).toBe("Budget- Q1 🧮 (2).tapy");
    expect(result.sheetPaths.trash).toBeUndefined();
    expect(result.sheetPaths["trash-1"]).toBe(
      `${NOTEBOOK_TRASH_DIR}/Old plan.tapy`
    );
    expect(result.sheetPaths.empty).toBe("Empty note.tapy");

    const alpha = parseTapyFile(result.files[result.sheetPaths.alpha]);
    expect(alpha.ok).toBe(true);
    if (!alpha.ok) return;
    expect(alpha.note).toMatchObject({
      id: "alpha",
      title: "Budget: Q1 🧮",
      folder: "folder-work",
      tags: ["tag-tax"],
      updatedAt: NOW - 100,
      pinned: true,
      trashed: false,
      formatVersion: TAPY_FORMAT_VERSION,
      body: "Rent = 1000\nCoffee = 5\n",
      unknownFrontmatter: { isLocked: true },
    });

    const trash = parseTapyFile(result.files[result.sheetPaths["trash-1"]]);
    expect(trash.ok).toBe(true);
    if (!trash.ok) return;
    expect(trash.note).toMatchObject({
      id: "trash-1",
      trashed: true,
      folder: "folder-personal",
      tags: ["tag-personal"],
      pinned: false,
      body: "Trashed body\n---\nstill body",
      unknownFrontmatter: {
        deletedAt: NOW - 350,
        isOfflineAvailable: true,
        userId: "user-1",
      },
    });

    const manifest = parseNotebookManifest(
      result.files[NOTEBOOK_MANIFEST_PATH]
    );
    expect(manifest.ok).toBe(true);
    if (manifest.ok) expect(manifest.manifest).toEqual(result.manifest);

    const tombstoneLines = result.files[NOTEBOOK_TOMBSTONES_PATH];
    expect(JSON.parse(tombstoneLines)).toMatchObject({
      kind: "tapy-tombstones",
      version: 1,
      tombstones: {
        "gone-1": {
          id: "gone-1",
          deletedAt: NOW - 1000,
          expiresAt: NOW - 1000 + NOTEBOOK_TOMBSTONE_RETENTION_MS,
        },
      },
    });

    // 17 history entries → chronological file with only the newest 15.
    const historyLines = result.files[".tapy/history/alpha.jsonl"]
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SheetHistoryEntry);
    expect(historyLines).toHaveLength(NOTEBOOK_HISTORY_LIMIT);
    expect(historyLines[0].id).toBe("h3");
    expect(historyLines[14].id).toBe("h17");
  });

  it("accepts a real tapy-workspace-backup v1 payload", () => {
    const workspace = makeWorkspace();
    const settings = mergeStoredSettings({ language: "es" });
    const backup = createWorkspaceBackup({
      workspace,
      tombstones: [{ id: "gone-1", deletedAt: NOW - 1000 }],
      settings,
      exportedAt: new Date(NOW).toISOString(),
    });
    expect(JSON.parse(serializeWorkspaceBackup(backup)).kind).toBe(
      "tapy-workspace-backup"
    );
    const result = migrateWorkspaceToNotebook(backup, { now: NOW });
    expect(result.manifest.settings?.language).toBe("es");
    expect(result.manifest.name).toBe("Tapy Notebook");
    expect(result.files[".tapy/history/alpha.jsonl"]).toBeDefined();
    expect(result.files[NOTEBOOK_TOMBSTONES_PATH]).toContain("gone-1");
    expect(result.sheetPaths.alpha).toBe("Budget- Q1 🧮.tapy");

    // The serialized backup payload is accepted as well.
    const fromString = migrateWorkspaceToNotebook(
      serializeWorkspaceBackup(backup),
      { now: NOW }
    );
    expect(fromString.manifest.id).toBe(result.manifest.id);
    expect(fromString.files).toEqual(result.files);
  });

  it("round-trips through MemoryAdapter + NotebookRepository without losing folders, tags, trash, tombstones or ids", async () => {
    const workspace = makeWorkspace();
    const settings = mergeStoredSettings({ language: "en", decimalPlaces: 3 });
    const tombstones = [{ id: "gone-1", deletedAt: NOW - 1000 }];
    const migration = migrateWorkspaceToNotebook(workspace, {
      now: NOW,
      settings,
      tombstones,
    });
    const adapter = await adapterFromMigration(migration.files);
    const repository = new NotebookRepository(adapter, { now: () => NOW });
    const loaded = await repository.loadNotebook();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.notebook.issues).toEqual([]);
    expect(loaded.notebook.manifest.name).toBe("Tapy Notebook");
    expect(loaded.notebook.manifest.id).toBe(migration.manifest.id);
    expect(loaded.notebook.manifest.folders).toEqual(
      migration.manifest.folders
    );
    expect(loaded.notebook.manifest.tags).toEqual(workspace.tags);
    expect(loaded.notebook.manifest.settings?.language).toBe("en");
    expect(loaded.notebook.manifest.settings?.decimalPlaces).toBe(3);

    const activeById = Object.fromEntries(
      loaded.notebook.notes.map((note) => [note.id, note])
    ) as Record<string, TapyNote>;
    expect(Object.keys(activeById).sort()).toEqual(["alpha", "beta", "empty"]);
    expect(activeById.alpha.id).toBe("alpha");
    expect(activeById.alpha.body).toBe("Rent = 1000\nCoffee = 5\n");
    expect(activeById.alpha.pinned).toBe(true);
    expect(activeById.alpha.folder).toBe("folder-work");
    expect(activeById.alpha.tags).toEqual(["tag-tax"]);
    expect(activeById.alpha.updatedAt).toBe(NOW - 100);
    expect(activeById.beta.updatedAt).toBe(NOW - 200);
    expect(activeById.empty.body).toBe("");
    expect(activeById.empty.folder).toBe("folder-missing");

    expect(loaded.notebook.trashedNotes).toHaveLength(1);
    expect(loaded.notebook.trashedNotes[0]).toMatchObject({
      id: "trash-1",
      title: "Old plan",
      trashed: true,
      folder: "folder-personal",
      tags: ["tag-personal"],
      unknownFrontmatter: { deletedAt: NOW - 350 },
    });

    const tombstoneFile = await readNotebookTombstones(adapter);
    expect(tombstoneFile.ok).toBe(true);
    if (tombstoneFile.ok) {
      expect(tombstoneFile.file.tombstones["gone-1"]).toEqual({
        id: "gone-1",
        deletedAt: NOW - 1000,
        expiresAt: NOW - 1000 + NOTEBOOK_TOMBSTONE_RETENTION_MS,
      });
    }
    expect(loaded.notebook.tombstones).toHaveLength(1);

    const history = await repository.readHistory("alpha");
    expect(history.entries).toHaveLength(15);
    expect(history.entries[0].id).toBe("h3");
    expect(history.entries[14].id).toBe("h17");
    expect(history.entries.map((e) => e.timestamp)).toEqual(
      [...history.entries].map((e) => e.timestamp).sort((a, b) => a - b)
    );
    const trashHistory = await repository.readHistory("trash-1");
    expect(trashHistory.entries.map((e) => e.id)).toEqual(["h1", "h2"]);
    expect((await repository.readHistory("beta")).entries).toEqual([]);

    // Re-saving a migrated note keeps its canonical id and content.
    const saved = await repository.saveSheet({
      ...activeById.beta,
      body: "edited after migration",
      updatedAt: NOW + 10,
    });
    expect(saved).toMatchObject({
      status: "saved",
      filePath: migration.sheetPaths.beta,
    });
    if (saved.status === "saved") expect(saved.note.id).toBe("beta");
  });

  it("produces a deterministic notebook id and an otherwise empty migration tree", () => {
    const empty: StoredWorkspaceState = {
      sheets: [],
      folders: [],
      activeSheetId: null,
      viewMode: "list",
      openTabSheetIds: [],
      tags: [],
      revision: 0,
    };
    const a = migrateWorkspaceToNotebook(empty, { now: NOW });
    const b = migrateWorkspaceToNotebook(empty, { now: NOW });
    expect(a.manifest.id).toBe(b.manifest.id);
    expect(a.manifest.id).toMatch(/^notebook-[0-9a-f]{8}$/);
    expect(Object.keys(a.files).sort()).toEqual([
      NOTEBOOK_MANIFEST_PATH,
      NOTEBOOK_TOMBSTONES_PATH,
    ]);
    expect(a.manifest.folders).toEqual([]);
    expect(a.sheetPaths).toEqual({});

    const withId = migrateWorkspaceToNotebook(empty, {
      now: NOW,
      notebookId: "custom-id",
      notebookName: "Custom",
    });
    expect(withId.manifest.id).toBe("custom-id");
    expect(withId.manifest.name).toBe("Custom");
    expect(deriveNotebookId(makeWorkspace())).not.toBe(withId.manifest.id);
  });

  it("preserves an existing trash note's deletedAt while keeping it out of active notes", async () => {
    const workspace = makeWorkspace();
    const migration = migrateWorkspaceToNotebook(workspace, { now: NOW });
    const adapter = await adapterFromMigration(migration.files);
    const loaded = await new NotebookRepository(adapter).loadNotebook();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.notebook.notes.some((n) => n.id === "trash-1")).toBe(false);
    expect(loaded.notebook.trashedNotes.map((n) => n.id)).toEqual(["trash-1"]);
    expect(loaded.notebook.trashedNotes[0].unknownFrontmatter.deletedAt).toBe(
      NOW - 350
    );
  });
});

describe("Notebook Phase 1 — migration validation", () => {
  it("rejects duplicate sheet ids instead of silently losing one note", () => {
    const workspace = makeWorkspace();
    const duplicate: StoredWorkspaceState = {
      ...workspace,
      sheets: [
        { ...workspace.sheets[0] },
        { ...workspace.sheets[1], id: workspace.sheets[0].id },
      ],
    };
    expect(() => migrateWorkspaceToNotebook(duplicate, { now: NOW })).toThrow(
      /duplicate sheet id/i
    );
  });

  it("rejects invalid sheet ids and non-portable tombstone ids", () => {
    const workspace = makeWorkspace();
    const badSheet: StoredWorkspaceState = {
      ...workspace,
      sheets: [{ ...workspace.sheets[0], id: "Bad:Id" }],
    };
    expect(() => migrateWorkspaceToNotebook(badSheet, { now: NOW })).toThrow(
      /invalid sheet id/i
    );
    expect(() =>
      migrateWorkspaceToNotebook(workspace, {
        now: NOW,
        tombstones: [{ id: "a/b", deletedAt: 5 }],
      })
    ).toThrow(/invalid tombstone/i);
  });

  it("adds the default folder when a migrated sheet omits folderId", () => {
    const workspace: StoredWorkspaceState = {
      sheets: [
        {
          id: "plain",
          title: "Plain",
          content: "1 + 1",
          updatedAt: 10,
        },
      ],
      folders: [],
      activeSheetId: "plain",
      viewMode: "list",
      openTabSheetIds: ["plain"],
      tags: [],
      revision: 1,
    };
    const result = migrateWorkspaceToNotebook(workspace, { now: NOW });
    const note = parseTapyFile(result.files[result.sheetPaths.plain]);
    expect(note.ok).toBe(true);
    if (note.ok) expect(note.note.folder).toBe("folder-general");
    expect(result.manifest.folders.map((folder) => folder.id)).toEqual([
      "folder-general",
    ]);
  });

  it("rejects an unsupported backup version", () => {
    const backup = createWorkspaceBackup({
      workspace: makeWorkspace(),
      tombstones: [],
      settings: mergeStoredSettings({ language: "en" }),
    });
    expect(() =>
      migrateWorkspaceToNotebook(
        { ...backup, version: 99 as unknown as typeof backup.version },
        { now: NOW }
      )
    ).toThrow(/unsupported backup/i);
  });
});
