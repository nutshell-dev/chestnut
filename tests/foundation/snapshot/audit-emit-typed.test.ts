import { describe, it, expect } from 'vitest';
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
import { makeMockAudit } from '../../helpers/audit.js';

describe('snapshot typed audit emit (phase 1127)', () => {
  const makeMockAuditLocal = makeMockAudit;

  // 主路径
  it('emitSnapshotCommitted serialize 到正确 cols', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotCommitted(audit, { dir: '/x', message: 'hello' });
    expect(audit.write).toHaveBeenCalledWith(SNAPSHOT_AUDIT_EVENTS.COMMITTED, 'dir=/x', 'message=hello');
  });

  it('emitSnapshotCommitFailed 含 optional fields serialize 顺序正确', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotCommitFailed(audit, { dir: '/x', kind: 'oom', consecutive: 3 });
    expect(audit.write).toHaveBeenCalledWith(SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED, 'dir=/x', 'kind=oom', 'consecutive=3');
  });

  it('emitSnapshotCommitFailed 含 context typed enum', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotCommitFailed(audit, { dir: '/x', context: 'state_restored_from_disk', consecutive: 1 });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED,
      'dir=/x',
      'context=state_restored_from_disk',
      'consecutive=1',
    );
  });

  it('emitSnapshotInitFailed 含 context', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotInitFailed(audit, { dir: '/x', context: 'incomplete_repo_reinit' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.INIT_FAILED,
      'dir=/x',
      'context=incomplete_repo_reinit',
    );
  });

  it('emitSnapshotInitFailed 含 kind', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotInitFailed(audit, { dir: '/x', kind: 'corrupt' });
    expect(audit.write).toHaveBeenCalledWith(SNAPSHOT_AUDIT_EVENTS.INIT_FAILED, 'dir=/x', 'kind=corrupt');
  });

  it('emitSnapshotInitCleanupFailed serialize 正确', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotInitCleanupFailed(audit, { dir: '/x', reason: 'EPERM' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.INIT_CLEANUP_FAILED,
      'dir=/x',
      'reason=EPERM',
    );
  });

  it('emitSnapshotStatusStderr serialize 正确', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotStatusStderr(audit, { dir: '/x', stderr: 'fatal: bad tree' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.STATUS_STDERR,
      'dir=/x',
      'stderr=fatal: bad tree',
    );
  });

  // @verifies Snapshot-ENGINE-DIAGNOSTIC
  it('emitSnapshotGitStderr serialize 正确（phase 1935 Step C）', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotGitStderr(audit, { dir: '/x', stderr: 'warning: confstr(_CS_DARWIN_USER_TEMP_DIR) failed' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.GIT_STDERR,
      'dir=/x',
      'stderr=warning: confstr(_CS_DARWIN_USER_TEMP_DIR) failed',
    );
  });

  it('emitSnapshotSyncCleanFailed 含 context + cleanupDir', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotSyncCleanFailed(audit, {
      dir: '/x',
      context: 'empty_or_escaping_relDir',
      cleanupDir: '/y',
    });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED,
      'dir=/x',
      'context=empty_or_escaping_relDir',
      'cleanupDir=/y',
    );
  });

  it('emitSnapshotSyncCleanFailed 含 context + cleanupDir + resolved', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotSyncCleanFailed(audit, {
      dir: '/x',
      context: 'symlink_traversal',
      cleanupDir: '/y',
      resolved: '/z',
    });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED,
      'dir=/x',
      'context=symlink_traversal',
      'cleanupDir=/y',
      'resolved=/z',
    );
  });

  it('emitSnapshotSyncCleanFailed 仅 reason', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotSyncCleanFailed(audit, { dir: '/x', reason: 'disk full' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED,
      'dir=/x',
      'reason=disk full',
    );
  });

  it('emitSnapshotSyncRestoreFailed serialize 正确', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotSyncRestoreFailed(audit, { dir: '/x', restoreReason: 'disk full' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.SYNC_RESTORE_FAILED,
      'dir=/x',
      'restoreReason=disk full',
    );
  });

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('emitSnapshotDegraded serialize 正确', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotDegraded(audit, { dir: '/x', consecutive: 3 });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.DEGRADED,
      'dir=/x',
      'consecutive=3',
    );
  });

  // @verifies Snapshot-STATE-DURABILITY
  it('emitSnapshotPersistFailed serialize 正确', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotPersistFailed(audit, { dir: '/x', reason: 'writeAtomic failed' });
    expect(audit.write).toHaveBeenCalledWith(
      SNAPSHOT_AUDIT_EVENTS.PERSIST_FAILED,
      'dir=/x',
      'reason=writeAtomic failed',
    );
  });

  // 反向 1（误删反向）：emit fn 内部 audit.write 删 → test fail
  it('反向 1: emit fn 实然调 audit.write', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotInitFailed(audit, { dir: '/x', kind: 'corrupt' });
    expect(audit.write).toHaveBeenCalled();
  });

  // 反向 3（边界路径反向）：optional field undefined 时不输出 col
  it('反向 3: optional field undefined 时 cols 不含该 key', () => {
    const audit = makeMockAuditLocal();
    emitSnapshotInitFailed(audit, { dir: '/x' }); // 无 kind + 无 context
    expect(audit.write).toHaveBeenCalledWith(SNAPSHOT_AUDIT_EVENTS.INIT_FAILED, 'dir=/x');
    // 确认 cols 数 = 1（仅 dir）
    expect((audit.write.mock.calls[0] as unknown as unknown[]).length).toBe(2); // event + dir col
  });
});
