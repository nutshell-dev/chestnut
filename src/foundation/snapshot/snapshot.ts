/**
 * L2a Snapshot implemented exclusively on the L1 VersionEngine contract.
 * Repository storage, ignore rules and degraded state live under snapshot/.
 */
import { formatErr } from '../node-utils/index.js';
import { isFileNotFound, type FileSystem, hostPath } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import {
  inspectVersionStore,
  openReadonlyVersionEngine,
  openVersionEngine,
  VersionEngineError,
  type VersionEngine,
} from '../version-engine/index.js';
import {
  emitSnapshotCommitFailed,
  emitSnapshotCommitted,
  emitSnapshotDegraded,
  emitSnapshotInitCleanupFailed,
  emitSnapshotInitFailed,
  emitSnapshotLegacySchemaMigrated,
  emitSnapshotIgnoreRefreshed,
  emitSnapshotIgnoreRefreshFailed,
  emitSnapshotPersistFailed,
  emitSnapshotRealpathFailed,
  emitSnapshotStateCorrupt,
  emitSnapshotSyncCleanFailed,
  emitSnapshotSyncRestoreFailed,
  emitSnapshotTryClearFailed,
  observeSnapshotEngineDiagnostic,
} from './audit-emit.js';
import { assertSnapshotStateShape } from './invariants.js';
import { auditSnapshotStateCrossSource } from './state-cross-source-audit.js';
import { runSnapshotMaintenance } from './maintenance.js';
import type { SnapshotMaintenanceOptions, SnapshotMaintenanceResult } from './maintenance-types.js';

type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

/** Kept structurally compatible with the former public commit failure union. */
export type SnapshotFailure =
  | { kind: 'not_a_repo'; output: string; persistFailed?: boolean }
  | { kind: 'nothing_to_commit'; output: string; persistFailed?: boolean }
  | { kind: 'no_commits_yet'; output: string; persistFailed?: boolean }
  | { kind: 'no_repo_handle'; output: string; persistFailed?: boolean }
  | { kind: 'uncategorized'; exitCode: number; output: string; persistFailed?: boolean };

export type SnapshotCommitResult = Result<void, SnapshotFailure>;

export interface SnapshotIgnoreMigration {
  path: string;
  bytes: number | null;
}

export type SnapshotIgnoreRefreshResult = Result<
  | { kind: 'updated' | 'unchanged'; addedPatterns: number; migratedFiles: SnapshotIgnoreMigration[] }
  | { kind: 'skipped'; reason: 'staged_changes'; stagedPaths: string[] },
  SnapshotFailure
>;

// @verifies Snapshot-COMMIT-PORT
export interface SnapshotCommitter {
  commit(message: string): Promise<SnapshotCommitResult>;
}

export interface SnapshotEngineProvider {
  readonly inspectVersionStore: typeof inspectVersionStore;
  readonly openVersionEngine: typeof openVersionEngine;
  readonly openReadonlyVersionEngine: typeof openReadonlyVersionEngine;
}

const DEFAULT_ENGINE_PROVIDER: SnapshotEngineProvider = Object.freeze({
  inspectVersionStore,
  openVersionEngine,
  openReadonlyVersionEngine,
});
const DEFAULT_IGNORES = ['logs/', '*.tmp'];
const SNAPSHOT_DIR = 'snapshot';
const SNAPSHOT_STORE_DIR = hostPath.join(SNAPSHOT_DIR, 'store');
const SNAPSHOT_IGNORE_FILE = hostPath.join(SNAPSHOT_DIR, 'ignore-patterns.json');
const SNAPSHOT_STATE_FILE = hostPath.join(SNAPSHOT_DIR, 'state.json');
const SNAPSHOT_SELF_EXCLUDES = ['snapshot/', 'snapshot/**'] as const;

/** Minimum interval between commits (ms). Commits within this window are skipped. */
export const COMMIT_THROTTLE_MS = 30_000;

type SnapshotState = { kind: 'ok' } | { kind: 'degraded'; failures: number; degradedAt: number };
const INITIAL_STATE: SnapshotState = { kind: 'ok' };

function onCommitFailure(state: SnapshotState, now: number): SnapshotState {
  if (state.kind === 'ok') return { kind: 'degraded', failures: 1, degradedAt: now };
  return { ...state, failures: state.failures + 1 };
}

function parseSnapshotState(raw: unknown, audit: AuditLog, dir: string): SnapshotState | undefined {
  if (typeof raw !== 'object' || raw === null) {
    emitSnapshotStateCorrupt(audit, { dir, reason: 'state_schema_invalid' });
    return undefined;
  }
  if ('kind' in raw) {
    const parsed = raw as { kind?: unknown; failures?: unknown; degradedAt?: unknown };
    if (parsed.kind === 'ok') return { kind: 'ok' };
    if (parsed.kind === 'degraded') {
      const failures = Number(parsed.failures);
      const degradedAt = Number(parsed.degradedAt);
      if (Number.isFinite(failures) && Number.isInteger(failures) && failures >= 0 && Number.isFinite(degradedAt)) {
        return { kind: 'degraded', failures, degradedAt };
      }
    }
    emitSnapshotStateCorrupt(audit, { dir, reason: 'state_schema_invalid' });
    return undefined;
  }
  if ('consecutiveFailures' in raw) {
    const legacy = raw as { consecutiveFailures?: unknown; degradedAt?: unknown };
    const failures = Number(legacy.consecutiveFailures);
    if (!Number.isFinite(failures) || !Number.isInteger(failures)) {
      emitSnapshotStateCorrupt(audit, { dir, reason: 'legacy_state_schema_invalid' });
      return undefined;
    }
    const degradedAt = legacy.degradedAt === undefined ? undefined : Number(legacy.degradedAt);
    emitSnapshotLegacySchemaMigrated(audit, {
      failures,
      degradedAt: Number.isFinite(degradedAt) ? degradedAt : undefined,
    });
    if (failures > 0) {
      return { kind: 'degraded', failures, degradedAt: Number.isFinite(degradedAt) ? degradedAt! : Date.now() };
    }
    return { kind: 'ok' };
  }
  emitSnapshotStateCorrupt(audit, { dir, reason: 'state_schema_invalid' });
  return undefined;
}

async function persistState(fs: FileSystem, dir: string, state: SnapshotState, audit?: AuditLog): Promise<boolean> {
  if (audit) {
    assertSnapshotStateShape(state, audit, dir);
    auditSnapshotStateCrossSource(state, audit, Date.now(), dir);
  }
  try {
    const written = await fs.writeAtomic(SNAPSHOT_STATE_FILE, JSON.stringify(state));
    if (written.kind === 'durable') return true;
    if (audit) {
      emitSnapshotPersistFailed(audit, { dir, reason: `${written.kind}: ${formatErr(written.error)}` });
    }
    return false;
  } catch (err) {
    if (audit) emitSnapshotPersistFailed(audit, { dir, reason: formatErr(err) });
    return false;
  }
}

async function tryClearPersist(fs: FileSystem, dir: string, audit?: AuditLog): Promise<void> {
  try {
    await fs.delete(SNAPSHOT_STATE_FILE);
  } catch (error) {
    if (!isFileNotFound(error) && audit) emitSnapshotTryClearFailed(audit, { dir, reason: formatErr(error) });
  }
}

function expectedFailure(error: VersionEngineError): SnapshotFailure {
  return { kind: 'uncategorized', exitCode: 1, output: `${error.kind}: ${error.message}` };
}

function resultFailure(kind: 'mismatch' | 'busy'): SnapshotFailure {
  return { kind: 'uncategorized', exitCode: 1, output: `append_version_${kind}` };
}

function classifyOrThrow(rawErr: unknown): SnapshotFailure {
  if (rawErr instanceof VersionEngineError) return expectedFailure(rawErr);
  throw rawErr;
}

export class Snapshot implements SnapshotCommitter {
  private readonly dir: string;
  private readonly fs: FileSystem;
  private readonly audit: AuditLog;
  private readonly ignorePatterns: readonly string[];
  private readonly syncCleanupDirs?: readonly string[];
  private readonly engineProvider: SnapshotEngineProvider;
  private engine?: VersionEngine;
  private _lastCommitMs = 0;
  private state: SnapshotState = INITIAL_STATE;
  private operationTail: Promise<void> = Promise.resolve();

  constructor(
    dir: string,
    fs: FileSystem,
    audit: AuditLog,
    ignorePatterns: readonly string[],
    syncCleanupDirs?: readonly string[],
    engineProvider?: SnapshotEngineProvider,
  ) {
    this.dir = dir;
    this.fs = fs;
    this.audit = audit;
    this.ignorePatterns = ignorePatterns;
    this.syncCleanupDirs = syncCleanupDirs;
    this.engineProvider = engineProvider ?? DEFAULT_ENGINE_PROVIDER;
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation, operation);
    this.operationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private get storeDir(): string {
    return hostPath.join(this.dir, SNAPSHOT_STORE_DIR);
  }

  private openEngine(mode: 'existing' | 'create-if-absent'): Promise<VersionEngine> {
    return this.engineProvider.openVersionEngine({
      storeDir: this.storeDir,
      fs: this.fs,
      mode,
      onDiagnostic: diagnostic => observeSnapshotEngineDiagnostic(this.audit, this.dir, diagnostic),
    });
  }

  private async getEngine(): Promise<VersionEngine> {
    this.engine ??= await this.openEngine('existing');
    return this.engine;
  }

  private async loadPersistedState(): Promise<void> {
    try {
      if (await this.fs.exists(SNAPSHOT_STATE_FILE)) {
        const raw = await this.fs.read(SNAPSHOT_STATE_FILE);
        const parsed = parseSnapshotState(JSON.parse(raw) as unknown, this.audit, this.dir);
        if (parsed !== undefined) {
          this.state = parsed;
          if (this.state.kind === 'degraded') {
            emitSnapshotCommitFailed(this.audit, {
              dir: this.dir,
              context: 'state_restored_from_disk',
              consecutive: this.state.failures,
            });
          }
        }
      }
    } catch (error) {
      emitSnapshotStateCorrupt(this.audit, { dir: this.dir, reason: formatErr(error) });
    }
  }

  async init(): Promise<Result<void, SnapshotFailure>> {
    return this.runExclusive(() => this.initLocked());
  }

  private async initLocked(): Promise<Result<void, SnapshotFailure>> {
    await this.loadPersistedState();
    let inspection;
    try {
      inspection = await this.engineProvider.inspectVersionStore({ storeDir: this.storeDir, fs: this.fs });
    } catch (rawErr) {
      const failure = classifyOrThrow(rawErr);
      emitSnapshotInitFailed(this.audit, { dir: this.dir, kind: failure.kind });
      return { ok: false, error: failure };
    }

    if (inspection.kind === 'incomplete' || inspection.kind === 'incompatible') {
      const failure = expectedFailure(new VersionEngineError(
        inspection.kind === 'incomplete' ? 'store_incomplete' : 'store_incompatible',
        inspection.reason,
        { stage: 'inspect' },
      ));
      emitSnapshotInitFailed(this.audit, {
        dir: this.dir,
        context: 'incomplete_repo_reinit',
        kind: failure.kind,
      });
      return { ok: false, error: failure };
    }

    if (inspection.kind === 'ready') {
      try {
        this.engine = await this.openEngine('existing');
      } catch (rawErr) {
        const failure = classifyOrThrow(rawErr);
        emitSnapshotInitFailed(this.audit, { dir: this.dir, kind: failure.kind });
        return { ok: false, error: failure };
      }
      const refreshed = await this.refreshIgnorePatternsLocked();
      if (!refreshed.ok) return refreshed;
      return { ok: true, value: undefined };
    }

    let created = false;
    try {
      await this.fs.ensureDir(SNAPSHOT_DIR);
      const refreshed = await this.refreshIgnorePatternsLocked();
      if (!refreshed.ok) return refreshed;
      this.engine = await this.openEngine('create-if-absent');
      created = true;
      if (await this.engine.readLatest() === null) {
        const tree = await this.engine.captureDirectory({
          sourceDir: this.dir,
          excludePatterns: await this.captureExcludePatterns(),
        });
        const appended = await this.engine.appendVersion({
          expected: null,
          tree,
          summary: 'init',
          metadata: null,
        });
        if (appended.kind !== 'applied') throw new VersionEngineError(
          'engine_failure',
          `Initial snapshot append returned ${appended.kind}`,
          { stage: 'append_version' },
        );
      }
      this.state = { kind: 'ok' };
      return { ok: true, value: undefined };
    } catch (rawErr) {
      const failure = classifyOrThrow(rawErr);
      if (created || inspection.kind === 'absent') await this.tryCleanupSnapshot();
      emitSnapshotInitFailed(this.audit, { dir: this.dir, kind: failure.kind });
      return { ok: false, error: failure };
    }
  }

  private async tryCleanupSnapshot(): Promise<void> {
    try {
      await this.fs.removeDir(SNAPSHOT_DIR);
    } catch (cleanupErr) {
      emitSnapshotInitCleanupFailed(this.audit, { dir: this.dir, reason: formatErr(cleanupErr) });
    }
  }

  private async readIgnorePatterns(): Promise<string[]> {
    try {
      const parsed = JSON.parse(await this.fs.read(SNAPSHOT_IGNORE_FILE)) as unknown;
      if (!Array.isArray(parsed) || parsed.some(pattern => typeof pattern !== 'string')) {
        throw new Error('Snapshot ignore-patterns.json must contain a string array');
      }
      return parsed as string[];
    } catch (error) {
      if (isFileNotFound(error)) return [];
      throw error;
    }
  }

  private async captureExcludePatterns(): Promise<readonly string[]> {
    const persisted = await this.readIgnorePatterns();
    return [...persisted, ...this.ignorePatterns, ...DEFAULT_IGNORES, ...SNAPSHOT_SELF_EXCLUDES];
  }

  async refreshIgnorePatterns(): Promise<SnapshotIgnoreRefreshResult> {
    return this.runExclusive(() => this.refreshIgnorePatternsLocked());
  }

  private async refreshIgnorePatternsLocked(): Promise<SnapshotIgnoreRefreshResult> {
    let current: string[];
    try {
      current = await this.readIgnorePatterns();
    } catch (error) {
      emitSnapshotIgnoreRefreshFailed(this.audit, { dir: this.dir, stage: 'read_ignore', reason: formatErr(error) });
      throw error;
    }
    const existing = new Set(current);
    const missing = [...this.ignorePatterns, ...DEFAULT_IGNORES].filter(pattern => !existing.has(pattern));
    if (missing.length === 0) {
      return { ok: true, value: { kind: 'unchanged', addedPatterns: 0, migratedFiles: [] } };
    }
    try {
      const written = await this.fs.writeAtomic(
        SNAPSHOT_IGNORE_FILE,
        `${JSON.stringify([...current, ...missing], null, 2)}\n`,
      );
      if (written.kind !== 'durable') {
        throw new Error(`Ignore pattern durability was ${written.kind}: ${formatErr(written.error)}`);
      }
    } catch (error) {
      emitSnapshotIgnoreRefreshFailed(this.audit, { dir: this.dir, stage: 'write_ignore', reason: formatErr(error) });
      throw error;
    }
    emitSnapshotIgnoreRefreshed(this.audit, { dir: this.dir, addedPatterns: missing.length });
    return { ok: true, value: { kind: 'updated', addedPatterns: missing.length, migratedFiles: [] } };
  }

  async maintain(options: SnapshotMaintenanceOptions = {}): Promise<SnapshotMaintenanceResult> {
    return this.runExclusive(async () => runSnapshotMaintenance({
      dir: this.dir,
      audit: this.audit,
      fs: this.fs,
      engine: await this.getEngine(),
    }, options));
  }

  async commit(message: string): Promise<SnapshotCommitResult> {
    return this.runExclusive(() => this.commitLocked(message));
  }

  private async commitLocked(message: string): Promise<SnapshotCommitResult> {
    const now = Date.now();
    if (now - this._lastCommitMs < COMMIT_THROTTLE_MS) return { ok: true, value: undefined };
    try {
      const engine = await this.getEngine();
      const capturedTree = await engine.captureDirectory({
        sourceDir: this.dir,
        excludePatterns: await this.captureExcludePatterns(),
      });
      const latest = await engine.readLatest();
      if (latest !== null && latest.tree === capturedTree) {
        this.state = { kind: 'ok' };
        await tryClearPersist(this.fs, this.dir, this.audit);
        return { ok: true, value: undefined };
      }
      const appended = await engine.appendVersion({
        expected: latest?.id ?? null,
        tree: capturedTree,
        summary: message,
        metadata: null,
      });
      if (appended.kind !== 'applied') return this.recordCommitFailure(resultFailure(appended.kind));
      this._lastCommitMs = Date.now();
      this.state = { kind: 'ok' };
      await tryClearPersist(this.fs, this.dir, this.audit);
      emitSnapshotCommitted(this.audit, { dir: this.dir, message: this.audit.message(message) });
      await this.cleanupSyncDirs();
      return { ok: true, value: undefined };
    } catch (rawErr) {
      return this.recordCommitFailure(classifyOrThrow(rawErr));
    }
  }

  private async recordCommitFailure(failure: SnapshotFailure): Promise<SnapshotCommitResult> {
    this.state = onCommitFailure(this.state, Date.now());
    const persisted = await persistState(this.fs, this.dir, this.state, this.audit);
    const consecutive = this.state.kind === 'degraded' ? this.state.failures : 0;
    emitSnapshotCommitFailed(this.audit, { dir: this.dir, kind: failure.kind, consecutive });
    if (!persisted) {
      emitSnapshotCommitFailed(this.audit, {
        dir: this.dir,
        kind: failure.kind,
        consecutive,
        context: 'persist_failed',
      });
    }
    if (this.state.kind === 'degraded' && this.state.failures === 3) {
      emitSnapshotDegraded(this.audit, { dir: this.dir, consecutive: this.state.failures });
    }
    return { ok: false, error: { ...failure, persistFailed: !persisted } };
  }

  /** Whitelist cleanup of sync scratch subdirs after a successful commit. */
  private async cleanupSyncDirs(): Promise<void> {
    if (!this.syncCleanupDirs || this.syncCleanupDirs.length === 0) return;
    const sortedCleanupDirs = [...this.syncCleanupDirs].sort(
      (a, b) => hostPath.splitSegments(b).length - hostPath.splitSegments(a).length,
    );
    for (const cleanupDir of sortedCleanupDirs) {
      const relDir = hostPath.relative(this.dir, cleanupDir);
      if (relDir === '' || relDir.startsWith('..')) {
        emitSnapshotSyncCleanFailed(this.audit, {
          dir: this.dir,
          context: 'empty_or_escaping_relDir',
          cleanupDir,
        });
        continue;
      }
      let resolved: string;
      try {
        resolved = await this.fs.realpath(cleanupDir);
      } catch (err) {
        emitSnapshotSyncCleanFailed(this.audit, {
          dir: this.dir,
          context: 'realpath_failed',
          cleanupDir,
          reason: formatErr(err),
        });
        continue;
      }
      let resolvedDir: string;
      try {
        resolvedDir = await this.fs.realpath(this.dir);
      } catch (error) {
        emitSnapshotRealpathFailed(this.audit, { dir: this.dir, reason: formatErr(error) });
        continue;
      }
      const relResolved = hostPath.relative(resolvedDir, resolved);
      if (relResolved === '' || relResolved.startsWith('..') || hostPath.isAbsolute(relResolved)) {
        emitSnapshotSyncCleanFailed(this.audit, {
          dir: this.dir,
          context: 'symlink_traversal',
          cleanupDir,
          resolved,
        });
        continue;
      }
      try {
        const entries = await this.fs.list(relDir, { includeDirs: true });
        for (const entry of entries) {
          const entryPath = hostPath.join(relDir, entry.name);
          if (entry.isDirectory) await this.fs.removeDir(entryPath);
          else await this.fs.delete(entryPath);
        }
      } catch (error) {
        try {
          await this.fs.ensureDir(relDir);
        } catch (restoreErr) {
          emitSnapshotSyncRestoreFailed(this.audit, {
            dir: cleanupDir,
            restoreReason: formatErr(restoreErr),
          });
        }
        emitSnapshotSyncCleanFailed(this.audit, { dir: cleanupDir, reason: formatErr(error) });
      }
    }
  }
}

/** Create and initialize a Snapshot; expected initialization failures retain their structured cause. */
export async function createSnapshot(
  dir: string,
  fs: FileSystem,
  audit: AuditLog,
  ignorePatterns: readonly string[],
  syncCleanupDirs?: readonly string[],
  engineProvider?: SnapshotEngineProvider,
): Promise<Snapshot> {
  const snapshot = new Snapshot(dir, fs, audit, ignorePatterns, syncCleanupDirs, engineProvider);
  const initResult = await snapshot.init();
  if (!initResult.ok) {
    throw new Error(`Snapshot.init failed: ${initResult.error.kind}`, { cause: initResult.error });
  }
  return snapshot;
}
