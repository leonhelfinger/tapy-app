import type {
  StoredWorkspaceState,
  TombstoneRecord,
} from "@/hooks/sheets/sheets-types";
import type { TapySettings } from "@/lib/settings-store";
import {
  DEFAULT_FOLDER_ID,
  SheetDocument,
  SheetFolder,
  SheetHistoryEntry,
  SheetTag,
} from "@/types/sheets";
import {
  createNotebookTombstone,
  NOTEBOOK_CONFLICTS_DIR,
  NOTEBOOK_HISTORY_DIR,
  NOTEBOOK_HISTORY_LIMIT,
  NOTEBOOK_MANIFEST_KIND,
  NOTEBOOK_MANIFEST_PATH,
  NOTEBOOK_MANIFEST_VERSION,
  NOTEBOOK_TOMBSTONE_RETENTION_MS,
  NOTEBOOK_TOMBSTONES_PATH,
  NOTEBOOK_TRASH_DIR,
  isValidNotebookHistoryEntry,
  NotebookHistoryEntry,
  NotebookManifest,
  NotebookTombstone,
  NotebookTombstoneFile,
  pruneHistoryEntries,
  serializeHistoryJsonl,
  serializeNotebookManifest,
  serializeNotebookTombstones,
} from "@/lib/notebook/notebook-manifest";
import {
  chooseTapyFileName,
  isValidNotebookSheetId,
  serializeTapyFile,
  TAPY_FORMAT_VERSION,
  TapyNote,
} from "@/lib/notebook/tapy-format";

/** Structurally compatible with `WorkspaceBackupV1` from workspace-backup.ts. */
export interface NotebookMigrationBackupSource {
  readonly kind?: string;
  readonly version?: number;
  readonly workspace: StoredWorkspaceState;
  readonly tombstones?: ReadonlyArray<TombstoneRecord>;
  readonly settings?: TapySettings;
}

export type NotebookMigrationSource =
  StoredWorkspaceState | NotebookMigrationBackupSource | string;

export interface NotebookMigrationOptions {
  /** Overrides the deterministic id derived from the workspace. */
  readonly notebookId?: string;
  /** Defaults to "Tapy Notebook". */
  readonly notebookName?: string;
  /** Migration timestamp for the manifest (defaults to Date.now()). */
  readonly now?: number;
  /** Only used when migrating a bare workspace state. */
  readonly tombstones?: ReadonlyArray<TombstoneRecord>;
  /** Only used when migrating a bare workspace state. */
  readonly settings?: TapySettings;
}

export interface NotebookMigrationResult {
  readonly manifest: NotebookManifest;
  /** Complete relative file tree; keys are POSIX notebook-relative paths. */
  readonly files: Readonly<Record<string, string>>;
  /** Canonical sheet id -> its .tapy path (active or trashed). */
  readonly sheetPaths: Readonly<Record<string, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBackupSource(
  source: unknown
): source is NotebookMigrationBackupSource {
  if (!isRecord(source) || !isRecord(source.workspace) || "sheets" in source) {
    return false;
  }
  if ("kind" in source || "version" in source) {
    if (source.kind !== "tapy-workspace-backup" || source.version !== 1) {
      throw new Error(
        `Unsupported backup source: ${String(source.kind)} v${String(source.version)}`
      );
    }
  }
  return true;
}

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function deriveNotebookId(workspace: StoredWorkspaceState): string {
  const seed = JSON.stringify({
    ids: workspace.sheets.map((sheet) => sheet.id).sort(),
    folders: workspace.folders.map((folder) => folder.id).sort(),
    tags: (workspace.tags ?? []).map((tag) => tag.id).sort(),
    revision: workspace.revision ?? 0,
    active: workspace.activeSheetId ?? null,
  });
  return `notebook-${hashText(seed)}`;
}

function migrateSheetToNote(sheet: SheetDocument): TapyNote {
  const history = sheet.history ?? [];
  const historyTimestamps = history
    .map((entry) => entry.timestamp)
    .filter((timestamp) => Number.isFinite(timestamp));
  const createdAt =
    historyTimestamps.length > 0
      ? Math.min(...historyTimestamps)
      : sheet.updatedAt;
  const pinned = sheet.isFavorite === true;
  const trashed = typeof sheet.deletedAt === "number";
  const unknownFrontmatter: Record<string, unknown> = {};
  if (typeof sheet.deletedAt === "number") {
    unknownFrontmatter.deletedAt = sheet.deletedAt;
  }
  if (sheet.isLocked !== undefined)
    unknownFrontmatter.isLocked = sheet.isLocked;
  if (sheet.isOfflineAvailable !== undefined) {
    unknownFrontmatter.isOfflineAvailable = sheet.isOfflineAvailable;
  }
  if (sheet.userId !== undefined) unknownFrontmatter.userId = sheet.userId;
  return {
    id: sheet.id,
    title: sheet.title,
    folder: sheet.folderId ?? DEFAULT_FOLDER_ID,
    tags: [...(sheet.tagIds ?? [])],
    createdAt,
    updatedAt: sheet.updatedAt,
    pinned,
    trashed,
    formatVersion: TAPY_FORMAT_VERSION,
    unknownFrontmatter,
    body: sheet.content ?? "",
  };
}

function chronologicalHistory(
  history: ReadonlyArray<SheetHistoryEntry>
): NotebookHistoryEntry[] {
  return history
    .filter(isValidNotebookHistoryEntry)
    .sort((left, right) => left.timestamp - right.timestamp);
}

/**
 * Pure migration: converts an existing localStorage workspace (or a
 * `tapy-workspace-backup` v1 payload, which is structurally accepted) into
 * the complete Notebook file tree. No filesystem/network/DOM access.
 */
export function migrateWorkspaceToNotebook(
  source: NotebookMigrationSource,
  options: NotebookMigrationOptions = {}
): NotebookMigrationResult {
  let input: unknown = source;
  if (typeof source === "string") {
    try {
      input = JSON.parse(source);
    } catch {
      throw new Error("Migration source is not valid JSON");
    }
  }
  if (!isRecord(input)) {
    throw new Error("Migration source must be an object or JSON string");
  }
  const backup = isBackupSource(input) ? input : null;
  const workspace: StoredWorkspaceState = backup
    ? backup.workspace
    : (input as unknown as StoredWorkspaceState);
  if (!Array.isArray(workspace.sheets) || !Array.isArray(workspace.folders)) {
    throw new Error("Migration source must contain sheets and folders arrays");
  }
  const now = options.now ?? Date.now();
  const tombstonesInput = backup
    ? (backup.tombstones ?? [])
    : (options.tombstones ?? []);
  const settings = backup ? backup.settings : options.settings;

  const copiedFolders: SheetFolder[] = workspace.folders.map((folder) => ({
    ...folder,
  }));
  const folderIds = new Set(copiedFolders.map((folder) => folder.id));
  if (
    workspace.sheets.some((sheet) => sheet.folderId === undefined) &&
    !folderIds.has(DEFAULT_FOLDER_ID)
  ) {
    copiedFolders.push({
      id: DEFAULT_FOLDER_ID,
      name: "Allgemein",
      isCollapsed: false,
      createdAt: now,
    });
    folderIds.add(DEFAULT_FOLDER_ID);
  }
  for (const sheet of workspace.sheets) {
    if (sheet.folderId !== undefined && !folderIds.has(sheet.folderId)) {
      copiedFolders.push({
        id: sheet.folderId,
        name: sheet.folderId,
        isCollapsed: false,
        createdAt: now,
      });
      folderIds.add(sheet.folderId);
    }
  }
  const tags: SheetTag[] = [...(workspace.tags ?? [])].map((tag) => ({
    ...tag,
  }));

  const manifest: NotebookManifest = {
    kind: NOTEBOOK_MANIFEST_KIND,
    version: NOTEBOOK_MANIFEST_VERSION,
    name: options.notebookName ?? "Tapy Notebook",
    id: options.notebookId ?? deriveNotebookId(workspace),
    folders: copiedFolders,
    tags,
    ...(settings !== undefined ? { settings } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const tombstoneMap: Record<string, NotebookTombstone> = {};
  for (const record of tombstonesInput) {
    if (
      !isRecord(record) ||
      typeof record.id !== "string" ||
      !isValidNotebookSheetId(record.id) ||
      typeof record.deletedAt !== "number" ||
      !Number.isFinite(record.deletedAt)
    ) {
      throw new Error("Migration source contains an invalid tombstone");
    }
    tombstoneMap[record.id] = createNotebookTombstone(
      record.id,
      record.deletedAt,
      NOTEBOOK_TOMBSTONE_RETENTION_MS
    );
  }
  const tombstoneFile: NotebookTombstoneFile = {
    kind: "tapy-tombstones",
    version: 1,
    tombstones: tombstoneMap,
  };

  const files: Record<string, string> = {
    [NOTEBOOK_MANIFEST_PATH]: serializeNotebookManifest(manifest),
    [NOTEBOOK_TOMBSTONES_PATH]: serializeNotebookTombstones(tombstoneFile),
  };
  const sheetPaths: Record<string, string> = {};
  const activeFileNames: string[] = [];
  const trashFileNames: string[] = [];

  // Reserve names first so every serialized path is final before writing.
  const planned: Array<{
    sheet: SheetDocument;
    note: TapyNote;
    path: string;
    history: NotebookHistoryEntry[];
  }> = [];
  const seenSheetIds = new Set<string>();
  for (const sheet of workspace.sheets) {
    if (!isValidNotebookSheetId(sheet.id)) {
      throw new Error(
        `Migration source contains an invalid sheet id: ${sheet.id}`
      );
    }
    if (seenSheetIds.has(sheet.id)) {
      throw new Error(
        `Migration source contains a duplicate sheet id: ${sheet.id}`
      );
    }
    seenSheetIds.add(sheet.id);
    const note = migrateSheetToNote(sheet);
    const isTrashed = note.trashed;
    const existingNames = isTrashed ? trashFileNames : activeFileNames;
    const fileName = chooseTapyFileName(note.title, existingNames);
    existingNames.push(fileName);
    const path = isTrashed ? `${NOTEBOOK_TRASH_DIR}/${fileName}` : fileName;
    const history = pruneHistoryEntries(
      chronologicalHistory(sheet.history ?? []),
      NOTEBOOK_HISTORY_LIMIT
    );
    planned.push({ sheet, note, path, history });
    sheetPaths[note.id] = path;
  }

  for (const item of planned) {
    if (item.history.length > 0) {
      files[`${NOTEBOOK_HISTORY_DIR}/${item.note.id}.jsonl`] =
        serializeHistoryJsonl(item.history);
    }
    const serialized = serializeTapyFile(item.note);
    if (!serialized.ok) {
      throw new Error(
        `Unable to serialize migrated sheet ${item.sheet.id}: ${serialized.error.message}`
      );
    }
    files[item.path] = serialized.text;
  }

  return { manifest, files, sheetPaths };
}

/** Explicitly documented file-layout constants used by the migration. */
export const NOTEBOOK_LAYOUT = {
  manifest: NOTEBOOK_MANIFEST_PATH,
  tombstones: NOTEBOOK_TOMBSTONES_PATH,
  historyDir: NOTEBOOK_HISTORY_DIR,
  trashDir: NOTEBOOK_TRASH_DIR,
  conflictsDir: NOTEBOOK_CONFLICTS_DIR,
} as const;
