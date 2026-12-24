/** Bounded, observable and lossless maintenance through L1 VersionEngine. */
import type { FileSystem } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import { formatErr } from '../node-utils/index.js';
import type { StorageStats, VersionEngine } from '../version-engine/index.js';
import {
  emitSnapshotMaintenanceCompleted,
  emitSnapshotMaintenanceFailed,
  emitSnapshotMaintenanceSkipped,
  emitSnapshotSpaceWarning,
} from './audit-emit.js';
import type {
  SnapshotMaintenanceOptions,
  SnapshotMaintenanceResult,
  SnapshotMaintenanceThresholds,
  SnapshotRepositoryStats,
  SnapshotSpaceWarning,
} from './maintenance-types.js';

export const SNAPSHOT_MAINTENANCE_DEFAULT_TIMEOUT_MS = 300_000;
export const SNAPSHOT_MAINTENANCE_DEFAULT_GIT_WARN_BYTES = 512 * 1024 * 1024;
export const SNAPSHOT_MAINTENANCE_DEFAULT_LOOSE_OBJECT_WARN_COUNT = 10_000;
export const SNAPSHOT_MAINTENANCE_DEFAULT_DISK_AVAILABLE_WARN_BYTES = 1024 * 1024 * 1024;

interface MaintenanceDeps {
  dir: string;
  audit: AuditLog;
  fs: FileSystem;
  engine: VersionEngine;
}

const DEFAULT_THRESHOLDS: SnapshotMaintenanceThresholds = {
  gitWarnBytes: SNAPSHOT_MAINTENANCE_DEFAULT_GIT_WARN_BYTES,
  looseObjectWarnCount: SNAPSHOT_MAINTENANCE_DEFAULT_LOOSE_OBJECT_WARN_COUNT,
  diskAvailableWarnBytes: SNAPSHOT_MAINTENANCE_DEFAULT_DISK_AVAILABLE_WARN_BYTES,
};

function mapStats(stats: StorageStats, diskAvailableBytes: number): SnapshotRepositoryStats {
  return {
    gitBytes: stats.storeBytes,
    looseObjectCount: stats.uncompactedObjectCount,
    packBytes: stats.compactedBytes,
    packCount: stats.compactedSegmentCount,
    diskAvailableBytes,
  };
}

function collectWarnings(
  stats: SnapshotRepositoryStats,
  thresholds: SnapshotMaintenanceThresholds,
): SnapshotSpaceWarning[] {
  const warnings: SnapshotSpaceWarning[] = [];
  if (stats.gitBytes >= thresholds.gitWarnBytes) {
    warnings.push({ kind: 'git_size', actual: stats.gitBytes, threshold: thresholds.gitWarnBytes });
  }
  if (stats.looseObjectCount >= thresholds.looseObjectWarnCount) {
    warnings.push({ kind: 'loose_objects', actual: stats.looseObjectCount, threshold: thresholds.looseObjectWarnCount });
  }
  if (stats.diskAvailableBytes <= thresholds.diskAvailableWarnBytes) {
    warnings.push({ kind: 'disk_available', actual: stats.diskAvailableBytes, threshold: thresholds.diskAvailableWarnBytes });
  }
  return warnings;
}

function failureKind(rawErr: unknown): Extract<SnapshotMaintenanceResult, { kind: 'failed' }>['reason'] {
  const err = rawErr as { code?: string; termination?: { trigger?: string }; message?: string };
  if (err?.code === 'ENOSPC' || /no space left on device/i.test(err?.message ?? '')) return 'disk_full';
  if (err?.termination?.trigger === 'timeout' || /timed out|timeout/i.test(err?.message ?? '')) return 'timeout';
  if (err?.termination?.trigger === 'abort' || err?.code === 'ABORT_ERR') return 'cancelled';
  return 'git';
}

export async function runSnapshotMaintenance(
  deps: MaintenanceDeps,
  options: SnapshotMaintenanceOptions = {},
): Promise<SnapshotMaintenanceResult> {
  if (options.signal?.aborted) {
    emitSnapshotMaintenanceSkipped(deps.audit, { dir: deps.dir, reason: 'cancelled' });
    return { kind: 'skipped', reason: 'cancelled' };
  }

  let diskBefore: number;
  try {
    diskBefore = (await deps.fs.statFs('.')).availableBytes;
  } catch (error) {
    const reason = formatErr(error);
    emitSnapshotMaintenanceFailed(deps.audit, { dir: deps.dir, kind: 'stats', reason });
    return { kind: 'failed', reason: 'stats', error: reason };
  }

  let maintained;
  try {
    maintained = await deps.engine.maintain({
      timeoutMs: options.timeoutMs ?? SNAPSHOT_MAINTENANCE_DEFAULT_TIMEOUT_MS,
      signal: options.signal,
    });
  } catch (error) {
    const kind = failureKind(error);
    const reason = formatErr(error);
    emitSnapshotMaintenanceFailed(deps.audit, { dir: deps.dir, kind, reason });
    return { kind: 'failed', reason: kind, error: reason };
  }
  if (maintained.kind === 'cancelled') {
    emitSnapshotMaintenanceSkipped(deps.audit, { dir: deps.dir, reason: 'cancelled' });
    return { kind: 'skipped', reason: 'cancelled' };
  }

  let diskAfter: number;
  try {
    diskAfter = (await deps.fs.statFs('.')).availableBytes;
  } catch (error) {
    const reason = formatErr(error);
    emitSnapshotMaintenanceFailed(deps.audit, { dir: deps.dir, kind: 'stats', reason });
    return { kind: 'failed', reason: 'stats', error: reason };
  }
  const before = mapStats(maintained.before, diskBefore);
  const after = mapStats(maintained.after, diskAfter);
  const warnings = collectWarnings(before, options.thresholds ?? DEFAULT_THRESHOLDS);
  for (const warning of warnings) emitSnapshotSpaceWarning(deps.audit, { dir: deps.dir, ...warning });
  emitSnapshotMaintenanceCompleted(deps.audit, { dir: deps.dir, before, after, warnings: warnings.length });
  return { kind: 'completed', before, after, warnings };
}
