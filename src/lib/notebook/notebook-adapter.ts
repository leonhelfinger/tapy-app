import {
  chooseTapyFileName,
  parseTapyFile,
  serializeTapyFile,
  TAPY_EXTENSION,
  TapyLineEnding,
  TapyNote,
} from "@/lib/notebook/tapy-format";
import {
  addNotebookTombstone,
  appendSheetHistory,
  buildConflictFileName,
  ConflictCopyInfo,
  historyFilePath,
  listConflictCopies,
  NOTEBOOK_HISTORY_LIMIT,
  NOTEBOOK_METADATA_DIR,
  NOTEBOOK_TOMBSTONE_RETENTION_MS,
  NOTEBOOK_TOMBSTONES_PATH,
  NOTEBOOK_TRASH_DIR,
  NotebookHistoryEntry,
  NotebookManifest,
  NotebookTombstone,
  pruneExpiredNotebookTombstones,
  pruneSheetHistory,
  readNotebookManifest,
  readNotebookTombstones,
  readSheetHistory,
  writeConflictCopy,
  writeNotebookTombstones,
} from "@/lib/notebook/notebook-manifest";

/* --------------------------------------------------------------------------
 * Adapter contract
 * ------------------------------------------------------------------------ */

export interface NotebookFileStat {
  readonly kind: "file" | "directory";
  readonly size: number;
  readonly mtimeMs: number;
}

export interface NotebookDirEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory";
}

/**
 * Minimal async filesystem-like contract. Paths are POSIX-style and
 * notebook-root-relative (root = ""). Future Tauri, File System Access and
 * IndexedDB adapters implement exactly this shape.
 */
export interface NotebookAdapter {
  readFile(path: string): Promise<string>;
  writeFileAtomic(path: string, content: string): Promise<void>;
  /**
   * Optional atomic create-if-absent. Adapters that can provide it should;
   * it prevents concurrent conflict/new-file writers picking the same name.
   */
  createFileExclusive?(path: string, content: string): Promise<boolean>;
  deleteFile(path: string): Promise<void>;
  listDir(path: string): Promise<ReadonlyArray<NotebookDirEntry>>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<NotebookFileStat | null>;
}

export class NotebookFsError extends Error {
  readonly code: "not-found" | "not-directory" | "invalid-path";
  readonly path: string;

  constructor(code: NotebookFsError["code"], path: string, message?: string) {
    super(message ?? `${code}: ${path}`);
    this.name = "NotebookFsError";
    this.code = code;
    this.path = path;
  }
}

export function normalizeNotebookPath(path: string): string {
  if (typeof path !== "string") {
    throw new NotebookFsError(
      "invalid-path",
      String(path),
      "Path must be a string"
    );
  }
  const slashed = path.replace(/\\/g, "/");
  if (slashed === "" || slashed === "." || slashed === "/") return "";
  const withoutLeading = slashed.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = withoutLeading.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new NotebookFsError(
        "invalid-path",
        path,
        `Invalid path segment in ${path}`
      );
    }
  }
  return segments.join("/");
}

function parentSegments(path: string): string[] {
  if (path === "") return [];
  const segments = path.split("/");
  const parents: string[] = [];
  for (let index = 1; index < segments.length; index++) {
    parents.push(segments.slice(0, index).join("/"));
  }
  return parents;
}

function utf8Size(value: string): number {
  return new TextEncoder().encode(value).length;
}

/* --------------------------------------------------------------------------
 * In-memory adapter
 * ------------------------------------------------------------------------ */

export interface MemoryWriteFailure {
  /** Only fail writes to this normalized path; omit to fail the next write. */
  readonly path?: string;
  /** `before` leaves the old file untouched; `partial` truncates the new content. */
  readonly mode: "before" | "partial";
  readonly afterChars?: number;
}

export interface MemoryAdapterOptions {
  readonly now?: () => number;
  readonly initialFiles?: Readonly<Record<string, string>>;
  readonly initialMtimes?: Readonly<Record<string, number>>;
}

interface MemoryFile {
  readonly content: string;
  readonly mtimeMs: number;
}

/**
 * Deterministic in-memory filesystem for tests and pure repository use.
 * `injectNextWriteFailure` simulates failed/partial writes; `writeExternal`
 * simulates another client changing a file without updating the repository's
 * baseline (for conflict tests).
 */
export class MemoryNotebookAdapter implements NotebookAdapter {
  private readonly files = new Map<string, MemoryFile>();
  private now: () => number;
  private nextFailure: MemoryWriteFailure | null = null;

  constructor(options: MemoryAdapterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    for (const [path, content] of Object.entries(options.initialFiles ?? {})) {
      const normalized = normalizeNotebookPath(path);
      const mtimeMs = options.initialMtimes?.[path] ?? this.now();
      this.files.set(normalized, { content, mtimeMs });
    }
  }

  setNow(now: () => number): void {
    this.now = now;
  }

  injectNextWriteFailure(failure: MemoryWriteFailure): void {
    this.nextFailure = failure;
  }

  clearInjectedWriteFailure(): void {
    this.nextFailure = null;
  }

  /** Direct external write (bypasses failure injection and repository baselines). */
  writeExternal(path: string, content: string, mtimeMs?: number): number {
    const normalized = normalizeNotebookPath(path);
    const mtime = mtimeMs ?? this.now();
    this.files.set(normalized, { content, mtimeMs: mtime });
    return mtime;
  }

  /** Convenience snapshot for assertions; sorted by path. */
  snapshot(): Readonly<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const [path, file] of Array.from(this.files.entries()).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)
    )) {
      result[path] = file.content;
    }
    return result;
  }

  private directories(): Set<string> {
    const dirs = new Set<string>();
    for (const path of this.files.keys()) {
      for (const parent of parentSegments(path)) dirs.add(parent);
    }
    return dirs;
  }

  async readFile(path: string): Promise<string> {
    const normalized = normalizeNotebookPath(path);
    const file = this.files.get(normalized);
    if (!file) throw new NotebookFsError("not-found", normalized);
    return file.content;
  }

  async writeFileAtomic(path: string, content: string): Promise<void> {
    const normalized = normalizeNotebookPath(path);
    if (normalized === "") {
      throw new NotebookFsError(
        "invalid-path",
        path,
        "Cannot write to the notebook root"
      );
    }
    if (path.endsWith("/")) {
      throw new NotebookFsError(
        "invalid-path",
        path,
        "Cannot write to a directory"
      );
    }
    const failure = this.nextFailure;
    if (
      failure !== null &&
      (failure.path === undefined ||
        normalizeNotebookPath(failure.path) === normalized)
    ) {
      this.nextFailure = null;
      if (failure.mode === "partial") {
        const afterChars = Math.max(
          0,
          Math.min(
            content.length,
            failure.afterChars ?? Math.floor(content.length / 2)
          )
        );
        this.files.set(normalized, {
          content: content.slice(0, afterChars),
          mtimeMs: this.now(),
        });
        throw new Error(`Injected partial write failure: ${normalized}`);
      }
      throw new Error(`Injected write failure: ${normalized}`);
    }
    this.files.set(normalized, { content, mtimeMs: this.now() });
  }

  async createFileExclusive(path: string, content: string): Promise<boolean> {
    const normalized = normalizeNotebookPath(path);
    if (normalized === "" || path.endsWith("/")) {
      throw new NotebookFsError(
        "invalid-path",
        path,
        "Cannot create a file at this path"
      );
    }
    if (this.files.has(normalized) || this.directories().has(normalized)) {
      return false;
    }
    this.files.set(normalized, { content, mtimeMs: this.now() });
    return true;
  }

  async deleteFile(path: string): Promise<void> {
    const normalized = normalizeNotebookPath(path);
    this.files.delete(normalized);
  }

  async listDir(path: string): Promise<ReadonlyArray<NotebookDirEntry>> {
    const normalized = normalizeNotebookPath(path);
    if (this.files.has(normalized)) {
      throw new NotebookFsError("not-directory", normalized);
    }
    const dirs = this.directories();
    if (normalized !== "" && !dirs.has(normalized)) return [];
    const entries: NotebookDirEntry[] = [];
    const prefix = normalized === "" ? "" : `${normalized}/`;
    for (const filePath of this.files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const remainder = filePath.slice(prefix.length);
      if (remainder.includes("/")) continue;
      entries.push({
        name: remainder,
        path: filePath,
        kind: "file",
      });
    }
    for (const dir of dirs) {
      if (normalized === "") {
        if (!dir.includes("/")) {
          entries.push({ name: dir, path: dir, kind: "directory" });
        }
      } else if (dir.startsWith(prefix)) {
        const remainder = dir.slice(prefix.length);
        if (remainder.length > 0 && !remainder.includes("/")) {
          entries.push({ name: remainder, path: dir, kind: "directory" });
        }
      }
    }
    return entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
  }

  async exists(path: string): Promise<boolean> {
    const normalized = normalizeNotebookPath(path);
    if (normalized === "") return true;
    if (this.files.has(normalized)) return true;
    return this.directories().has(normalized);
  }

  async stat(path: string): Promise<NotebookFileStat | null> {
    const normalized = normalizeNotebookPath(path);
    const file = this.files.get(normalized);
    if (file) {
      return {
        kind: "file",
        size: utf8Size(file.content),
        mtimeMs: file.mtimeMs,
      };
    }
    if (normalized === "" || this.directories().has(normalized)) {
      return { kind: "directory", size: 0, mtimeMs: 0 };
    }
    return null;
  }
}

/* --------------------------------------------------------------------------
 * Repository
 * ------------------------------------------------------------------------ */

export type NotebookRepositoryErrorCode =
  | "manifest-unreadable"
  | "tombstones-unreadable"
  | "not-loaded"
  | "not-found"
  | "invalid-note"
  | "invalid-title"
  | "tombstoned"
  | "write-failed"
  | "delete-failed"
  | "read-failed";

export interface NotebookRepositoryError {
  readonly code: NotebookRepositoryErrorCode;
  readonly message: string;
}

export interface NotebookLoadIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface LoadedNotebook {
  readonly manifest: NotebookManifest;
  readonly notes: ReadonlyArray<TapyNote>;
  readonly trashedNotes: ReadonlyArray<TapyNote>;
  readonly tombstones: ReadonlyArray<NotebookTombstone>;
  readonly conflicts: ReadonlyArray<ConflictCopyInfo>;
  readonly issues: ReadonlyArray<NotebookLoadIssue>;
}

export type NotebookLoadResult =
  | { readonly ok: true; readonly notebook: LoadedNotebook }
  | { readonly ok: false; readonly error: NotebookRepositoryError };

export interface SavedSheetResult {
  readonly status: "saved";
  readonly filePath: string;
  readonly note: TapyNote;
  readonly renamedFrom?: string;
}

export interface ConflictedSheetResult {
  readonly status: "conflict";
  readonly conflictPath: string;
  readonly conflictFileName: string;
  readonly existingFilePath: string;
  readonly existingUpdatedAt?: number;
}

export interface FailedSheetResult {
  readonly status: "error";
  readonly error: NotebookRepositoryError;
}

export type SaveSheetResult =
  SavedSheetResult | ConflictedSheetResult | FailedSheetResult;

export interface DeletedSheetResult {
  readonly status: "deleted";
  readonly tombstone: NotebookTombstone;
  readonly trashedPath: string;
  readonly removedPath: string;
}

export type DeleteSheetResult =
  | DeletedSheetResult
  | ConflictedSheetResult
  | { readonly status: "not-found"; readonly id: string }
  | FailedSheetResult;

export interface PruneTombstonesResult {
  readonly removedIds: ReadonlyArray<string>;
  readonly tombstones: Readonly<Record<string, NotebookTombstone>>;
}

export interface NotebookRepositoryOptions {
  readonly now?: () => number;
  readonly deviceId?: string;
  readonly historyLimit?: number;
  readonly tombstoneRetentionMs?: number;
}

interface SheetBaseline {
  readonly path: string;
  readonly rawContent: string;
  readonly mtimeMs: number;
  readonly updatedAt: number;
  readonly lineEnding: TapyLineEnding;
  readonly hadBom: boolean;
  readonly note: TapyNote;
}

interface ExternalSnapshot {
  readonly changed: boolean;
  readonly existingUpdatedAt?: number;
}

function errorResult(
  code: NotebookRepositoryErrorCode,
  message: string
): FailedSheetResult {
  return { status: "error", error: { code, message } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class NotebookRepository {
  private readonly adapter: NotebookAdapter;
  private readonly now: () => number;
  private readonly deviceId: string;
  private readonly historyLimit: number;
  private readonly tombstoneRetentionMs: number;
  private readonly baselines = new Map<string, SheetBaseline>();
  private tombstones: Record<string, NotebookTombstone> = {};
  private loaded = false;
  private loadPromise: Promise<NotebookLoadResult> | null = null;
  private lastLoadError: NotebookRepositoryError | null = null;

  constructor(
    adapter: NotebookAdapter,
    options: NotebookRepositoryOptions = {}
  ) {
    this.adapter = adapter;
    this.now = options.now ?? (() => Date.now());
    this.deviceId = options.deviceId ?? "device";
    this.historyLimit = options.historyLimit ?? NOTEBOOK_HISTORY_LIMIT;
    this.tombstoneRetentionMs =
      options.tombstoneRetentionMs ?? NOTEBOOK_TOMBSTONE_RETENTION_MS;
  }

  loadNotebook(): Promise<NotebookLoadResult> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.performLoad().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async performLoad(): Promise<NotebookLoadResult> {
    this.baselines.clear();
    this.loaded = false;
    this.lastLoadError = null;
    this.tombstones = {};

    const manifestResult = await readNotebookManifest(this.adapter);
    if (!manifestResult.ok) {
      this.lastLoadError = {
        code: "manifest-unreadable",
        message: manifestResult.error.message,
      };
      return { ok: false, error: this.lastLoadError };
    }
    const tombstonesResult = await readNotebookTombstones(this.adapter);
    if (!tombstonesResult.ok) {
      this.lastLoadError = {
        code: "tombstones-unreadable",
        message: tombstonesResult.error.message,
      };
      return { ok: false, error: this.lastLoadError };
    }
    this.tombstones = tombstonesResult.file.tombstones;

    const issues: NotebookLoadIssue[] = [];
    const notes: TapyNote[] = [];
    const trashedNotes: TapyNote[] = [];
    const loadFile = async (
      path: string,
      forceTrashed: boolean
    ): Promise<void> => {
      let raw: string;
      try {
        raw = await this.adapter.readFile(path);
      } catch (error) {
        issues.push({ path, code: "read-error", message: errorMessage(error) });
        return;
      }
      const parsed = parseTapyFile(raw);
      if (!parsed.ok) {
        issues.push({
          path,
          code: parsed.error.code,
          message: parsed.error.message,
        });
        return;
      }
      if (this.baselines.has(parsed.note.id)) {
        issues.push({
          path,
          code: "duplicate-sheet-id",
          message: `Duplicate sheet id ${parsed.note.id}`,
        });
        return;
      }
      const stat = await this.adapter.stat(path);
      const baseline: SheetBaseline = {
        path,
        rawContent: raw,
        mtimeMs: stat?.mtimeMs ?? 0,
        updatedAt: parsed.note.updatedAt,
        lineEnding: parsed.lineEnding,
        hadBom: parsed.hadBom,
        note: parsed.note,
      };
      this.baselines.set(parsed.note.id, baseline);
      if (forceTrashed || parsed.note.trashed) trashedNotes.push(parsed.note);
      else notes.push(parsed.note);
    };

    try {
      for (const entry of await this.adapter.listDir("")) {
        if (entry.kind === "file" && entry.name.endsWith(TAPY_EXTENSION)) {
          await loadFile(entry.path, false);
        }
      }
      for (const entry of await this.adapter.listDir(NOTEBOOK_TRASH_DIR)) {
        if (entry.kind === "file" && entry.name.endsWith(TAPY_EXTENSION)) {
          await loadFile(entry.path, true);
        }
      }
    } catch (error) {
      const failure: NotebookRepositoryError = {
        code: "read-failed",
        message: errorMessage(error),
      };
      this.lastLoadError = failure;
      return { ok: false, error: failure };
    }

    let conflicts: ReadonlyArray<ConflictCopyInfo>;
    try {
      conflicts = await listConflictCopies(this.adapter);
    } catch (error) {
      const failure: NotebookRepositoryError = {
        code: "read-failed",
        message: errorMessage(error),
      };
      this.lastLoadError = failure;
      return { ok: false, error: failure };
    }
    this.loaded = true;
    this.lastLoadError = null;
    return {
      ok: true,
      notebook: {
        manifest: manifestResult.manifest,
        notes,
        trashedNotes,
        tombstones: Object.values(tombstonesResult.file.tombstones),
        conflicts,
        issues,
      },
    };
  }

  private async ensureLoaded(): Promise<NotebookRepositoryError | null> {
    if (this.loadPromise) {
      const pending = await this.loadPromise;
      if (!pending.ok) return pending.error;
    }
    if (this.loaded && this.lastLoadError === null) return null;
    const loaded = await this.loadNotebook();
    if (!loaded.ok) return loaded.error;
    return null;
  }

  private async inspectExternal(
    baseline: SheetBaseline
  ): Promise<ExternalSnapshot> {
    const stat = await this.adapter.stat(baseline.path);
    if (!stat || stat.kind !== "file") {
      return { changed: true };
    }
    let raw: string;
    try {
      raw = await this.adapter.readFile(baseline.path);
    } catch {
      return { changed: true };
    }
    const parsed = parseTapyFile(raw);
    const existingUpdatedAt = parsed.ok ? parsed.note.updatedAt : undefined;
    if (!parsed.ok) return { changed: true, existingUpdatedAt };
    if (
      stat.mtimeMs !== baseline.mtimeMs ||
      raw !== baseline.rawContent ||
      parsed.note.updatedAt !== baseline.updatedAt
    ) {
      return { changed: true, existingUpdatedAt };
    }
    return { changed: false, existingUpdatedAt };
  }

  private async writeConflictFor(
    note: TapyNote,
    baseline: SheetBaseline,
    existingUpdatedAt?: number,
    serializedText?: string
  ): Promise<ConflictedSheetResult | FailedSheetResult> {
    let content = serializedText;
    if (content === undefined) {
      const serialized = serializeTapyFile(note, {
        lineEnding: baseline.lineEnding,
        bom: baseline.hadBom,
      });
      if (!serialized.ok)
        return errorResult("invalid-note", serialized.error.message);
      content = serialized.text;
    }
    try {
      const conflict = await writeConflictCopy(this.adapter, {
        sheetId: note.id,
        content,
        deviceId: this.deviceId,
        now: this.now(),
      });
      return {
        status: "conflict",
        conflictPath: conflict.path,
        conflictFileName: conflict.fileName,
        existingFilePath: baseline.path,
        ...(existingUpdatedAt !== undefined ? { existingUpdatedAt } : {}),
      };
    } catch (error) {
      return errorResult("write-failed", errorMessage(error));
    }
  }

  private baselineFromRaw(
    path: string,
    raw: string,
    mtimeMs: number,
    note: TapyNote,
    lineEnding: TapyLineEnding,
    hadBom: boolean
  ): SheetBaseline {
    return {
      path,
      rawContent: raw,
      mtimeMs,
      updatedAt: note.updatedAt,
      note,
      lineEnding,
      hadBom,
    };
  }

  async saveSheet(note: TapyNote): Promise<SaveSheetResult> {
    const loadedError = await this.ensureLoaded();
    if (loadedError) return { status: "error", error: loadedError };
    if (this.tombstones[note.id]) {
      return errorResult(
        "tombstoned",
        `Sheet ${note.id} has an active deletion tombstone`
      );
    }

    const baseline = this.baselines.get(note.id);
    const lineEnding: TapyLineEnding = baseline?.lineEnding ?? "\n";
    const hadBom = baseline?.hadBom ?? false;
    const serialized = serializeTapyFile(note, { lineEnding, bom: hadBom });
    if (!serialized.ok) {
      return errorResult("invalid-note", serialized.error.message);
    }

    if (baseline) {
      const external = await this.inspectExternal(baseline);
      if (external.changed) {
        return this.writeConflictFor(
          note,
          baseline,
          external.existingUpdatedAt,
          serialized.text
        );
      }
      try {
        await this.adapter.writeFileAtomic(baseline.path, serialized.text);
      } catch (error) {
        return errorResult("write-failed", errorMessage(error));
      }
      const stat = await this.adapter.stat(baseline.path);
      this.baselines.set(
        note.id,
        this.baselineFromRaw(
          baseline.path,
          serialized.text,
          stat?.mtimeMs ?? this.now(),
          note,
          lineEnding,
          hadBom
        )
      );
      return { status: "saved", filePath: baseline.path, note };
    }

    let existingNames: string[];
    try {
      existingNames = (await this.adapter.listDir("")).map(
        (entry) => entry.name
      );
    } catch (error) {
      return errorResult("read-failed", errorMessage(error));
    }
    let filePath = chooseTapyFileName(note.title, existingNames);
    try {
      const exclusive = this.adapter.createFileExclusive;
      if (typeof exclusive === "function") {
        const taken = [...existingNames];
        for (let attempt = 0; attempt < 10000; attempt++) {
          const created = await exclusive.call(
            this.adapter,
            filePath,
            serialized.text
          );
          if (created) break;
          taken.push(filePath);
          filePath = chooseTapyFileName(note.title, taken);
        }
      } else {
        await this.adapter.writeFileAtomic(filePath, serialized.text);
      }
    } catch (error) {
      return errorResult("write-failed", errorMessage(error));
    }
    const stat = await this.adapter.stat(filePath);
    this.baselines.set(
      note.id,
      this.baselineFromRaw(
        filePath,
        serialized.text,
        stat?.mtimeMs ?? this.now(),
        note,
        lineEnding,
        hadBom
      )
    );
    return { status: "saved", filePath, note };
  }

  async renameSheet(
    id: string,
    nextTitle: string,
    updatedAt?: number
  ): Promise<SaveSheetResult> {
    const loadedError = await this.ensureLoaded();
    if (loadedError) return { status: "error", error: loadedError };
    const baseline = this.baselines.get(id);
    if (!baseline) {
      return errorResult("not-found", `Sheet not found: ${id}`);
    }
    if (this.tombstones[id]) {
      return errorResult(
        "tombstoned",
        `Sheet ${id} has an active deletion tombstone`
      );
    }
    if (typeof nextTitle !== "string") {
      return errorResult("invalid-title", "Title must be a string");
    }
    const nextNote: TapyNote = {
      ...baseline.note,
      title: nextTitle,
      updatedAt: updatedAt ?? this.now(),
    };
    const serialized = serializeTapyFile(nextNote, {
      lineEnding: baseline.lineEnding,
      bom: baseline.hadBom,
    });
    if (!serialized.ok) {
      return errorResult("invalid-note", serialized.error.message);
    }
    const external = await this.inspectExternal(baseline);
    if (external.changed) {
      return this.writeConflictFor(
        nextNote,
        baseline,
        external.existingUpdatedAt,
        serialized.text
      );
    }

    const trashPrefix = `${NOTEBOOK_TRASH_DIR}/`;
    const directory = baseline.path.startsWith(trashPrefix)
      ? NOTEBOOK_TRASH_DIR
      : "";
    let existingNames: string[];
    try {
      const dirEntries = await this.adapter.listDir(directory);
      const currentName = baseline.path.slice(
        baseline.path.lastIndexOf("/") + 1
      );
      existingNames = dirEntries
        .filter((entry) => entry.kind === "file")
        .map((entry) => entry.name)
        .filter((name) => name !== currentName);
    } catch (error) {
      return errorResult("read-failed", errorMessage(error));
    }
    const newName = chooseTapyFileName(nextTitle, existingNames);
    const newPath = directory === "" ? newName : `${directory}/${newName}`;

    try {
      await this.adapter.writeFileAtomic(newPath, serialized.text);
    } catch (error) {
      return errorResult("write-failed", errorMessage(error));
    }
    if (newPath !== baseline.path) {
      try {
        // On case-insensitive filesystems a case-only rename writes the same
        // underlying file; deleting the old spelling would delete the note.
        // Delete only when both spellings are distinct directory entries.
        const afterWrite = await this.adapter.listDir(directory);
        const oldStillPresent = afterWrite.some(
          (entry) => entry.path === baseline.path
        );
        const newPresent = afterWrite.some((entry) => entry.path === newPath);
        if (oldStillPresent && newPresent) {
          await this.adapter.deleteFile(baseline.path);
        }
      } catch (error) {
        try {
          await this.adapter.deleteFile(newPath);
        } catch {
          // best-effort rollback
        }
        return errorResult("delete-failed", errorMessage(error));
      }
    }
    const stat = await this.adapter.stat(newPath);
    this.baselines.set(
      id,
      this.baselineFromRaw(
        newPath,
        serialized.text,
        stat?.mtimeMs ?? this.now(),
        nextNote,
        baseline.lineEnding,
        baseline.hadBom
      )
    );
    return {
      status: "saved",
      filePath: newPath,
      note: nextNote,
      ...(newPath !== baseline.path ? { renamedFrom: baseline.path } : {}),
    };
  }

  /**
   * Soft-deletes a sheet: appends a 14-day tombstone, moves the `.tapy` file
   * into `.tapy/trash/` (with `trashed: true`), and removes the old root file.
   * The history sidecar stays in place until the tombstone is pruned.
   */
  async deleteSheet(id: string): Promise<DeleteSheetResult> {
    const loadedError = await this.ensureLoaded();
    if (loadedError) return { status: "error", error: loadedError };
    const baseline = this.baselines.get(id);
    if (!baseline) return { status: "not-found", id };

    const external = await this.inspectExternal(baseline);
    if (external.changed) {
      let currentRaw: string;
      try {
        currentRaw = await this.adapter.readFile(baseline.path);
      } catch (error) {
        return errorResult("read-failed", errorMessage(error));
      }
      try {
        const conflict = await writeConflictCopy(this.adapter, {
          sheetId: id,
          content: currentRaw,
          deviceId: this.deviceId,
          now: this.now(),
        });
        return {
          status: "conflict",
          conflictPath: conflict.path,
          conflictFileName: conflict.fileName,
          existingFilePath: baseline.path,
          ...(external.existingUpdatedAt !== undefined
            ? { existingUpdatedAt: external.existingUpdatedAt }
            : {}),
        };
      } catch (error) {
        return errorResult("write-failed", errorMessage(error));
      }
    }

    const now = this.now();
    const tombstonesResult = await readNotebookTombstones(this.adapter);
    if (!tombstonesResult.ok) {
      return errorResult(
        "tombstones-unreadable",
        tombstonesResult.error.message
      );
    }
    const nextTombstones = addNotebookTombstone(
      tombstonesResult.file,
      id,
      now,
      this.tombstoneRetentionMs
    );
    const nextNote: TapyNote = {
      ...baseline.note,
      trashed: true,
      updatedAt: now,
    };
    const serialized = serializeTapyFile(nextNote, {
      lineEnding: baseline.lineEnding,
      bom: baseline.hadBom,
    });
    if (!serialized.ok) {
      return errorResult("invalid-note", serialized.error.message);
    }

    const trashPrefix = `${NOTEBOOK_TRASH_DIR}/`;
    const alreadyTrashed = baseline.path.startsWith(trashPrefix);
    let trashedPath = baseline.path;
    if (!alreadyTrashed) {
      try {
        const trashEntries = await this.adapter.listDir(NOTEBOOK_TRASH_DIR);
        trashedPath = `${NOTEBOOK_TRASH_DIR}/${chooseTapyFileName(
          nextNote.title,
          trashEntries.map((entry) => entry.name)
        )}`;
      } catch (error) {
        return errorResult("read-failed", errorMessage(error));
      }
    }

    try {
      // Write the trash copy first, then the tombstone, then remove the root
      // file. On failure, roll back the marker/copy so the live note and
      // tombstone state do not silently diverge.
      await this.adapter.writeFileAtomic(trashedPath, serialized.text);
      await writeNotebookTombstones(this.adapter, nextTombstones);
      if (trashedPath !== baseline.path) {
        await this.adapter.deleteFile(baseline.path);
      }
    } catch (error) {
      if (trashedPath !== baseline.path) {
        try {
          await this.adapter.deleteFile(trashedPath);
        } catch {
          // best-effort rollback
        }
      }
      try {
        await writeNotebookTombstones(this.adapter, tombstonesResult.file);
      } catch {
        // The original tombstone file could not be restored; surface the error.
      }
      return errorResult("write-failed", errorMessage(error));
    }

    this.tombstones[id] = nextTombstones.tombstones[id];
    const stat = await this.adapter.stat(trashedPath);
    this.baselines.set(
      id,
      this.baselineFromRaw(
        trashedPath,
        serialized.text,
        stat?.mtimeMs ?? now,
        nextNote,
        baseline.lineEnding,
        baseline.hadBom
      )
    );
    return {
      status: "deleted",
      tombstone: nextTombstones.tombstones[id],
      trashedPath,
      removedPath: baseline.path,
    };
  }

  /**
   * Removes expired tombstones (at the 14-day boundary) and, for those ids,
   * deletes the trash copy and history sidecar. Conflict copies are never
   * auto-deleted.
   */
  /**
   * Removes expired tombstones (at the exact 14-day boundary) and, for those
   * ids, deletes the trash copy and history sidecar. Cleanup runs before the
   * tombstones file is rewritten so a failure never loses the retry marker.
   * Conflict copies are never auto-deleted.
   */
  async pruneTombstones(
    nowOverride?: number
  ): Promise<PruneTombstonesResult | FailedSheetResult> {
    const loadedError = await this.ensureLoaded();
    if (loadedError) return { status: "error", error: loadedError };
    const now = nowOverride ?? this.now();
    const current = await readNotebookTombstones(this.adapter);
    if (!current.ok) {
      return errorResult("tombstones-unreadable", current.error.message);
    }
    const pruned = pruneExpiredNotebookTombstones(current.file, now);
    if (pruned.removedIds.length === 0) {
      return { removedIds: [], tombstones: pruned.file.tombstones };
    }
    const removed = new Set(pruned.removedIds);

    let trashEntries: ReadonlyArray<NotebookDirEntry>;
    try {
      trashEntries = await this.adapter.listDir(NOTEBOOK_TRASH_DIR);
    } catch (error) {
      return errorResult("read-failed", errorMessage(error));
    }
    const trashPathsById = new Map<string, string[]>();
    for (const entry of trashEntries) {
      if (entry.kind !== "file" || !entry.name.endsWith(TAPY_EXTENSION))
        continue;
      let raw: string;
      try {
        raw = await this.adapter.readFile(entry.path);
      } catch (error) {
        return errorResult("read-failed", errorMessage(error));
      }
      const parsed = parseTapyFile(raw);
      if (!parsed.ok) {
        // Don't drop tombstones/history while a trash file is unreadable;
        // otherwise it would be left orphaned with no marker to retry.
        return errorResult(
          "read-failed",
          `Unreadable trash file ${entry.path}: ${parsed.error.message}`
        );
      }
      if (removed.has(parsed.note.id)) {
        const paths = trashPathsById.get(parsed.note.id) ?? [];
        paths.push(entry.path);
        trashPathsById.set(parsed.note.id, paths);
      }
    }

    // Delete trash copies first; if any delete fails, the tombstone remains
    // and a later prune retries the cleanup.
    for (const paths of trashPathsById.values()) {
      for (const path of paths) {
        try {
          await this.adapter.deleteFile(path);
        } catch (error) {
          return errorResult("delete-failed", errorMessage(error));
        }
      }
    }
    for (const id of pruned.removedIds) {
      const historyPath = historyFilePath(id);
      try {
        if (await this.adapter.exists(historyPath)) {
          await this.adapter.deleteFile(historyPath);
        }
      } catch (error) {
        return errorResult("delete-failed", errorMessage(error));
      }
    }
    try {
      await writeNotebookTombstones(this.adapter, pruned.file);
    } catch (error) {
      return errorResult("write-failed", errorMessage(error));
    }
    for (const id of pruned.removedIds) {
      this.baselines.delete(id);
      delete this.tombstones[id];
    }
    return {
      removedIds: pruned.removedIds,
      tombstones: pruned.file.tombstones,
    };
  }

  async readHistory(sheetId: string) {
    return readSheetHistory(this.adapter, sheetId);
  }

  async appendHistory(sheetId: string, entry: NotebookHistoryEntry) {
    return appendSheetHistory(this.adapter, sheetId, entry, {
      limit: this.historyLimit,
    });
  }

  async pruneHistory(sheetId: string) {
    return pruneSheetHistory(this.adapter, sheetId, this.historyLimit);
  }

  async listConflicts() {
    return listConflictCopies(this.adapter);
  }
}

export {
  NOTEBOOK_METADATA_DIR,
  NOTEBOOK_TOMBSTONES_PATH,
  buildConflictFileName,
};
