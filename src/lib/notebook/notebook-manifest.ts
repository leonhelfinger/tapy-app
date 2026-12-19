import type { NotebookAdapter } from "@/lib/notebook/notebook-adapter";
import { isValidNotebookSheetId } from "@/lib/notebook/tapy-format";
import type { TapySettings } from "@/lib/settings-store";
import {
  isSheetTagColor,
  SheetFolder,
  SheetHistoryEntry,
  SheetTag,
} from "@/types/sheets";

export const NOTEBOOK_METADATA_DIR = ".tapy";
export const NOTEBOOK_MANIFEST_PATH = ".tapy/notebook.json";
export const NOTEBOOK_TOMBSTONES_PATH = ".tapy/tombstones.json";
export const NOTEBOOK_HISTORY_DIR = ".tapy/history";
export const NOTEBOOK_TRASH_DIR = ".tapy/trash";
export const NOTEBOOK_CONFLICTS_DIR = ".tapy/conflicts";

export const NOTEBOOK_MANIFEST_KIND = "tapy-notebook";
export const NOTEBOOK_MANIFEST_VERSION = 1 as const;
export const NOTEBOOK_HISTORY_LIMIT = 15;
export const NOTEBOOK_TOMBSTONE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export interface NotebookManifest {
  readonly kind: typeof NOTEBOOK_MANIFEST_KIND;
  readonly version: typeof NOTEBOOK_MANIFEST_VERSION;
  readonly name: string;
  readonly id: string;
  readonly folders: ReadonlyArray<SheetFolder>;
  /** Additive optional metadata: notebook tag definitions referenced by notes. */
  readonly tags?: ReadonlyArray<SheetTag>;
  readonly settings?: TapySettings;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NotebookMetadataError {
  readonly code: string;
  readonly message: string;
}

export type NotebookManifestParseResult =
  | { readonly ok: true; readonly manifest: NotebookManifest }
  | { readonly ok: false; readonly error: NotebookMetadataError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidFolder(candidate: unknown): candidate is SheetFolder {
  if (!isRecord(candidate)) return false;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    isFiniteTimestamp(candidate.createdAt) &&
    (candidate.isCollapsed === undefined ||
      typeof candidate.isCollapsed === "boolean")
  );
}

function isValidTag(candidate: unknown): candidate is SheetTag {
  if (!isRecord(candidate)) return false;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    candidate.name.trim().length > 0 &&
    isSheetTagColor(candidate.color)
  );
}

export function parseNotebookManifest(
  raw: string
): NotebookManifestParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      error: {
        code: "invalid-json",
        message: "notebook.json is not valid JSON",
      },
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json must be an object",
      },
    };
  }
  if (parsed.kind !== NOTEBOOK_MANIFEST_KIND) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json has an unexpected kind",
      },
    };
  }
  if (parsed.version !== NOTEBOOK_MANIFEST_VERSION) {
    return {
      ok: false,
      error: {
        code: "unsupported-version",
        message: `Unsupported notebook manifest version: ${String(parsed.version)}`,
      },
    };
  }
  if (typeof parsed.name !== "string") {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json name must be a string",
      },
    };
  }
  if (typeof parsed.id !== "string" || !isValidNotebookSheetId(parsed.id)) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json id must be path-safe",
      },
    };
  }
  if (!Array.isArray(parsed.folders) || !parsed.folders.every(isValidFolder)) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json folders are invalid",
      },
    };
  }
  if (
    parsed.tags !== undefined &&
    (!Array.isArray(parsed.tags) || !parsed.tags.every(isValidTag))
  ) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json tags are invalid",
      },
    };
  }
  if (parsed.settings !== undefined && !isRecord(parsed.settings)) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json settings must be an object",
      },
    };
  }
  if (
    !isFiniteTimestamp(parsed.createdAt) ||
    !isFiniteTimestamp(parsed.updatedAt)
  ) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "notebook.json timestamps are invalid",
      },
    };
  }
  return {
    ok: true,
    manifest: {
      kind: NOTEBOOK_MANIFEST_KIND,
      version: NOTEBOOK_MANIFEST_VERSION,
      name: parsed.name,
      id: parsed.id,
      folders: parsed.folders,
      ...(parsed.tags !== undefined ? { tags: parsed.tags } : {}),
      ...(parsed.settings !== undefined
        ? { settings: parsed.settings as unknown as TapySettings }
        : {}),
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    },
  };
}

export function serializeNotebookManifest(manifest: NotebookManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export async function readNotebookManifest(
  adapter: NotebookAdapter
): Promise<NotebookManifestParseResult> {
  if (!(await adapter.exists(NOTEBOOK_MANIFEST_PATH))) {
    return {
      ok: false,
      error: {
        code: "missing-manifest",
        message: "Missing .tapy/notebook.json",
      },
    };
  }
  try {
    return parseNotebookManifest(
      await adapter.readFile(NOTEBOOK_MANIFEST_PATH)
    );
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "read-error",
        message:
          error instanceof Error
            ? error.message
            : "Unable to read notebook.json",
      },
    };
  }
}

export async function writeNotebookManifest(
  adapter: NotebookAdapter,
  manifest: NotebookManifest
): Promise<void> {
  await adapter.writeFileAtomic(
    NOTEBOOK_MANIFEST_PATH,
    serializeNotebookManifest(manifest)
  );
}

/* --------------------------------------------------------------------------
 * Tombstones
 * ------------------------------------------------------------------------ */

export interface NotebookTombstone {
  readonly id: string;
  readonly deletedAt: number;
  readonly expiresAt: number;
}

export interface NotebookTombstoneFile {
  readonly kind: "tapy-tombstones";
  readonly version: 1;
  readonly tombstones: Readonly<Record<string, NotebookTombstone>>;
}

export type NotebookTombstonesParseResult =
  | { readonly ok: true; readonly file: NotebookTombstoneFile }
  | { readonly ok: false; readonly error: NotebookMetadataError };

export function createNotebookTombstone(
  id: string,
  deletedAt: number,
  retentionMs: number = NOTEBOOK_TOMBSTONE_RETENTION_MS
): NotebookTombstone {
  return { id, deletedAt, expiresAt: deletedAt + retentionMs };
}

export function emptyTombstoneFile(): NotebookTombstoneFile {
  return { kind: "tapy-tombstones", version: 1, tombstones: {} };
}

export function addNotebookTombstone(
  file: NotebookTombstoneFile,
  id: string,
  deletedAt: number,
  retentionMs: number = NOTEBOOK_TOMBSTONE_RETENTION_MS
): NotebookTombstoneFile {
  return {
    ...file,
    tombstones: {
      ...file.tombstones,
      [id]: createNotebookTombstone(id, deletedAt, retentionMs),
    },
  };
}

export function pruneExpiredNotebookTombstones(
  file: NotebookTombstoneFile,
  now: number
): {
  readonly file: NotebookTombstoneFile;
  readonly removedIds: ReadonlyArray<string>;
} {
  const removedIds: string[] = [];
  const tombstones: Record<string, NotebookTombstone> = {};
  for (const [id, tombstone] of Object.entries(file.tombstones)) {
    if (tombstone.expiresAt <= now) removedIds.push(id);
    else tombstones[id] = tombstone;
  }
  return {
    file: { ...file, tombstones },
    removedIds: removedIds.sort(),
  };
}

export function parseNotebookTombstones(
  raw: string
): NotebookTombstonesParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      error: {
        code: "invalid-json",
        message: "tombstones.json is not valid JSON",
      },
    };
  }
  if (
    !isRecord(parsed) ||
    parsed.kind !== "tapy-tombstones" ||
    parsed.version !== 1 ||
    !isRecord(parsed.tombstones)
  ) {
    return {
      ok: false,
      error: {
        code: "invalid-schema",
        message: "tombstones.json has an invalid schema",
      },
    };
  }
  const tombstones: Record<string, NotebookTombstone> = {};
  for (const [key, value] of Object.entries(parsed.tombstones)) {
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      value.id !== key ||
      !isValidNotebookSheetId(value.id) ||
      !isFiniteTimestamp(value.deletedAt) ||
      !isFiniteTimestamp(value.expiresAt) ||
      value.expiresAt < value.deletedAt
    ) {
      return {
        ok: false,
        error: { code: "invalid-schema", message: `Invalid tombstone: ${key}` },
      };
    }
    tombstones[key] = {
      id: value.id,
      deletedAt: value.deletedAt,
      expiresAt: value.expiresAt,
    };
  }
  return {
    ok: true,
    file: { kind: "tapy-tombstones", version: 1, tombstones },
  };
}

export function serializeNotebookTombstones(
  file: NotebookTombstoneFile
): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

export async function readNotebookTombstones(
  adapter: NotebookAdapter
): Promise<NotebookTombstonesParseResult> {
  if (!(await adapter.exists(NOTEBOOK_TOMBSTONES_PATH))) {
    return { ok: true, file: emptyTombstoneFile() };
  }
  try {
    return parseNotebookTombstones(
      await adapter.readFile(NOTEBOOK_TOMBSTONES_PATH)
    );
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "read-error",
        message:
          error instanceof Error
            ? error.message
            : "Unable to read tombstones.json",
      },
    };
  }
}

export async function writeNotebookTombstones(
  adapter: NotebookAdapter,
  file: NotebookTombstoneFile
): Promise<void> {
  await adapter.writeFileAtomic(
    NOTEBOOK_TOMBSTONES_PATH,
    serializeNotebookTombstones(file)
  );
}

/* --------------------------------------------------------------------------
 * History sidecars (.tapy/history/<id>.jsonl)
 * ------------------------------------------------------------------------ */

export type NotebookHistoryEntry = SheetHistoryEntry;

export interface HistoryReadResult {
  /** Chronological order: oldest first, newest last (file order). */
  readonly entries: ReadonlyArray<NotebookHistoryEntry>;
  readonly skippedLines: number;
}

export interface HistoryAppendResult extends HistoryReadResult {
  readonly prunedCount: number;
}

export function historyFilePath(sheetId: string): string {
  if (!isValidNotebookSheetId(sheetId)) {
    throw new Error(`Invalid sheet id for history path: ${sheetId}`);
  }
  return `${NOTEBOOK_HISTORY_DIR}/${sheetId}.jsonl`;
}

export function isValidNotebookHistoryEntry(
  candidate: unknown
): candidate is NotebookHistoryEntry {
  if (!isRecord(candidate)) return false;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.timestamp === "number" &&
    Number.isFinite(candidate.timestamp) &&
    typeof candidate.title === "string" &&
    typeof candidate.content === "string" &&
    typeof candidate.characterCount === "number" &&
    Number.isFinite(candidate.characterCount) &&
    typeof candidate.wordCount === "number" &&
    Number.isFinite(candidate.wordCount) &&
    (candidate.editedBy === undefined || typeof candidate.editedBy === "string")
  );
}

export function parseHistoryJsonl(raw: string): HistoryReadResult {
  const entries: NotebookHistoryEntry[] = [];
  let skippedLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidNotebookHistoryEntry(parsed)) {
        entries.push(parsed);
      } else {
        skippedLines++;
      }
    } catch {
      skippedLines++;
    }
  }
  return { entries, skippedLines };
}

export function serializeHistoryJsonl(
  entries: ReadonlyArray<NotebookHistoryEntry>
): string {
  if (entries.length === 0) return "";
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

export function pruneHistoryEntries<T>(
  entries: ReadonlyArray<T>,
  limit: number = NOTEBOOK_HISTORY_LIMIT
): T[] {
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.trunc(limit))
    : NOTEBOOK_HISTORY_LIMIT;
  return entries.length <= safeLimit ? [...entries] : entries.slice(-safeLimit);
}

async function readOptionalText(
  adapter: NotebookAdapter,
  path: string
): Promise<string> {
  if (!(await adapter.exists(path))) return "";
  return adapter.readFile(path);
}

export async function readSheetHistory(
  adapter: NotebookAdapter,
  sheetId: string
): Promise<HistoryReadResult> {
  const raw = await readOptionalText(adapter, historyFilePath(sheetId));
  return parseHistoryJsonl(raw);
}

export interface AppendHistoryOptions {
  readonly limit?: number;
}

export async function appendSheetHistory(
  adapter: NotebookAdapter,
  sheetId: string,
  entry: NotebookHistoryEntry,
  options: AppendHistoryOptions = {}
): Promise<HistoryAppendResult> {
  if (!isValidNotebookHistoryEntry(entry)) {
    throw new Error("Invalid history entry");
  }
  const path = historyFilePath(sheetId);
  const existing = await readSheetHistory(adapter, sheetId);
  const limit = options.limit ?? NOTEBOOK_HISTORY_LIMIT;
  const combined = [...existing.entries, entry];
  const entries = pruneHistoryEntries(combined, limit);
  const prunedCount = combined.length - entries.length;
  await adapter.writeFileAtomic(path, serializeHistoryJsonl(entries));
  return { entries, skippedLines: existing.skippedLines, prunedCount };
}

export async function pruneSheetHistory(
  adapter: NotebookAdapter,
  sheetId: string,
  limit: number = NOTEBOOK_HISTORY_LIMIT
): Promise<HistoryReadResult & { readonly prunedCount: number }> {
  const path = historyFilePath(sheetId);
  const existing = await readSheetHistory(adapter, sheetId);
  const entries = pruneHistoryEntries(existing.entries, limit);
  const prunedCount = existing.entries.length - entries.length;
  if (prunedCount > 0 || existing.skippedLines > 0) {
    await adapter.writeFileAtomic(path, serializeHistoryJsonl(entries));
  }
  return { ...existing, entries, prunedCount };
}

/* --------------------------------------------------------------------------
 * Conflict copies (.tapy/conflicts/<id>.<timestamp>.<device>.tapy)
 * ------------------------------------------------------------------------ */

export interface ConflictCopyInfo {
  readonly path: string;
  readonly fileName: string;
  readonly sheetId: string;
  readonly timestamp: number;
  readonly deviceId: string;
}

function sanitizeDeviceId(deviceId: string): string {
  const cleaned = deviceId
    .normalize("NFC")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : "device";
}

export function buildConflictFileName(
  sheetId: string,
  timestamp: number,
  deviceId: string
): string {
  if (!isValidNotebookSheetId(sheetId)) {
    throw new Error(`Invalid sheet id for conflict copy: ${sheetId}`);
  }
  return `${sheetId}.${Math.trunc(timestamp)}.${sanitizeDeviceId(deviceId)}.tapy`;
}

export function parseConflictFileName(
  fileName: string
): ConflictCopyInfo | null {
  if (!fileName.toLowerCase().endsWith(".tapy")) return null;
  const stem = fileName.slice(0, -".tapy".length);
  const parts = stem.split(".");
  if (parts.length < 3) return null;
  const timestampText = parts[parts.length - 2];
  const deviceId = parts[parts.length - 1];
  const sheetId = parts.slice(0, -2).join(".");
  if (!/^\d+$/.test(timestampText) || !isValidNotebookSheetId(sheetId))
    return null;
  return {
    path: `${NOTEBOOK_CONFLICTS_DIR}/${fileName}`,
    fileName,
    sheetId,
    timestamp: Number(timestampText),
    deviceId,
  };
}

export interface WriteConflictCopyOptions {
  readonly sheetId: string;
  readonly content: string;
  readonly deviceId: string;
  readonly now?: number;
}

/**
 * Writes a new conflict copy without overwriting any existing file. If the
 * exact timestamp/device name is already taken, a `-2`, `-3`, ... suffix is
 * appended to the device part before `.tapy`.
 */
export async function writeConflictCopy(
  adapter: NotebookAdapter,
  options: WriteConflictCopyOptions
): Promise<ConflictCopyInfo> {
  const timestamp =
    options.now !== undefined ? Math.trunc(options.now) : Date.now();
  const device = sanitizeDeviceId(options.deviceId);
  for (let counter = 1; counter < 100000; counter++) {
    const fileName = buildConflictFileName(
      options.sheetId,
      timestamp,
      counter === 1 ? device : `${device}-${counter}`
    );
    const path = `${NOTEBOOK_CONFLICTS_DIR}/${fileName}`;
    const exclusive = adapter.createFileExclusive;
    if (typeof exclusive === "function") {
      const created = await exclusive.call(adapter, path, options.content);
      if (!created) continue;
    } else {
      if (await adapter.exists(path)) continue;
      await adapter.writeFileAtomic(path, options.content);
    }
    return {
      path,
      fileName,
      sheetId: options.sheetId,
      timestamp,
      deviceId: counter === 1 ? device : `${device}-${counter}`,
    };
  }
  throw new Error("Unable to allocate a unique conflict copy path");
}

export async function listConflictCopies(
  adapter: NotebookAdapter
): Promise<ReadonlyArray<ConflictCopyInfo>> {
  const entries = await adapter.listDir(NOTEBOOK_CONFLICTS_DIR);
  return entries
    .filter((entry) => entry.kind === "file")
    .map((entry) => parseConflictFileName(entry.name))
    .filter((info): info is ConflictCopyInfo => info !== null)
    .sort((left, right) =>
      left.timestamp === right.timestamp
        ? left.fileName.localeCompare(right.fileName)
        : left.timestamp - right.timestamp
    );
}
