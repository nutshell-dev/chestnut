import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  emitSnapshotCommitted,
  emitSnapshotCommitFailed,
  emitSnapshotDegraded,
  emitSnapshotGitStderr,
  emitSnapshotInitCleanupFailed,
  emitSnapshotInitFailed,
  emitSnapshotPersistFailed,
  emitSnapshotStatusStderr,
  emitSnapshotSyncCleanFailed,
  emitSnapshotSyncRestoreFailed,
} from '../../../src/foundation/snapshot/audit-emit.js';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

describe('snapshot typed audit emit (phase 1127)', () => {
  let tempDir: string;
  let fs: FileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('snapshot-typed-emit-audit-');
    fs = createNoFsyncFileSystem(tempDir);
    audit = createAuditWriter(fs, 'audit.tsv', null);
    reader = createAuditReader(fs, 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  async function readEvents(): Promise<Array<[string, ...string[]]>> {
    const events: Array<[string, ...string[]]> = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  }

  // 主路径（仅验证序列化落盘，不作为业务提交触发的覆盖）
  it('emitSnapshotCommitted serialize 到正确 cols', async () => {
    emitSnapshotCommitted(audit, { dir: '/x', message: 'hello' });
    expect(await readEvents()).toEqual([[SNAPSHOT_AUDIT_EVENTS.COMMITTED, 'dir=/x', 'message=hello']]);
  });

  it('emitSnapshotCommitFailed 含 optional fields serialize 顺序正确', async () => {
    emitSnapshotCommitFailed(audit, { dir: '/x', kind: 'oom', consecutive: 3 });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED, 'dir=/x', 'kind=oom', 'consecutive=3'],
    ]);
  });

  it('emitSnapshotCommitFailed 含 context typed enum', async () => {
    emitSnapshotCommitFailed(audit, { dir: '/x', context: 'state_restored_from_disk', consecutive: 1 });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED, 'dir=/x', 'context=state_restored_from_disk', 'consecutive=1'],
    ]);
  });

  it('emitSnapshotInitFailed 含 context', async () => {
    emitSnapshotInitFailed(audit, { dir: '/x', context: 'incomplete_repo_reinit' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.INIT_FAILED, 'dir=/x', 'context=incomplete_repo_reinit'],
    ]);
  });

  it('emitSnapshotInitFailed 含 kind', async () => {
    emitSnapshotInitFailed(audit, { dir: '/x', kind: 'corrupt' });
    expect(await readEvents()).toEqual([[SNAPSHOT_AUDIT_EVENTS.INIT_FAILED, 'dir=/x', 'kind=corrupt']]);
  });

  it('emitSnapshotInitCleanupFailed serialize 正确', async () => {
    emitSnapshotInitCleanupFailed(audit, { dir: '/x', reason: 'EPERM' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.INIT_CLEANUP_FAILED, 'dir=/x', 'reason=EPERM'],
    ]);
  });

  it('emitSnapshotStatusStderr serialize 正确', async () => {
    emitSnapshotStatusStderr(audit, { dir: '/x', stderr: 'fatal: bad tree' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.STATUS_STDERR, 'dir=/x', 'stderr=fatal: bad tree'],
    ]);
  });

  it('emitSnapshotGitStderr serialize 正确（phase 1935 Step C）', async () => {
    emitSnapshotGitStderr(audit, { dir: '/x', stderr: 'warning: confstr(_CS_DARWIN_USER_TEMP_DIR) failed' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.GIT_STDERR, 'dir=/x', 'stderr=warning: confstr(_CS_DARWIN_USER_TEMP_DIR) failed'],
    ]);
  });

  it('emitSnapshotSyncCleanFailed 含 context + cleanupDir', async () => {
    emitSnapshotSyncCleanFailed(audit, {
      dir: '/x',
      context: 'empty_or_escaping_relDir',
      cleanupDir: '/y',
    });
    expect(await readEvents()).toEqual([[
      SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED,
      'dir=/x',
      'context=empty_or_escaping_relDir',
      'cleanupDir=/y',
    ]]);
  });

  it('emitSnapshotSyncCleanFailed 含 context + cleanupDir + resolved', async () => {
    emitSnapshotSyncCleanFailed(audit, {
      dir: '/x',
      context: 'symlink_traversal',
      cleanupDir: '/y',
      resolved: '/z',
    });
    expect(await readEvents()).toEqual([[
      SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED,
      'dir=/x',
      'context=symlink_traversal',
      'cleanupDir=/y',
      'resolved=/z',
    ]]);
  });

  it('emitSnapshotSyncCleanFailed 仅 reason', async () => {
    emitSnapshotSyncCleanFailed(audit, { dir: '/x', reason: 'disk full' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED, 'dir=/x', 'reason=disk full'],
    ]);
  });

  it('emitSnapshotSyncRestoreFailed serialize 正确', async () => {
    emitSnapshotSyncRestoreFailed(audit, { dir: '/x', restoreReason: 'disk full' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.SYNC_RESTORE_FAILED, 'dir=/x', 'restoreReason=disk full'],
    ]);
  });

  it('emitSnapshotDegraded serialize 正确', async () => {
    emitSnapshotDegraded(audit, { dir: '/x', consecutive: 3 });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.DEGRADED, 'dir=/x', 'consecutive=3'],
    ]);
  });

  it('emitSnapshotPersistFailed serialize 正确', async () => {
    emitSnapshotPersistFailed(audit, { dir: '/x', reason: 'writeAtomic failed' });
    expect(await readEvents()).toEqual([
      [SNAPSHOT_AUDIT_EVENTS.PERSIST_FAILED, 'dir=/x', 'reason=writeAtomic failed'],
    ]);
  });

  // 反向 1（误删反向）：emit fn 内部 audit.write 删 → 落盘记录为空
  it('反向 1: emit fn 实然写入 audit', async () => {
    emitSnapshotInitFailed(audit, { dir: '/x', kind: 'corrupt' });
    expect(await readEvents()).toEqual([[SNAPSHOT_AUDIT_EVENTS.INIT_FAILED, 'dir=/x', 'kind=corrupt']]);
  });

  // 反向 3（边界路径反向）：optional field undefined 时不输出 col
  it('反向 3: optional field undefined 时 cols 不含该 key', async () => {
    emitSnapshotInitFailed(audit, { dir: '/x' }); // 无 kind + 无 context
    const events = await readEvents();
    expect(events).toEqual([[SNAPSHOT_AUDIT_EVENTS.INIT_FAILED, 'dir=/x']]);
    expect(events[0]).toHaveLength(2); // event + dir col
  });
});
