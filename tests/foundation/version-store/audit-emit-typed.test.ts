import { describe, it, expect } from 'vitest';
import {
  emitVersionStoreBackendDiagnostic,
  emitVersionStoreInitFailed,
  emitVersionStoreExported,
  emitVersionStoreExportFailed,
  emitVersionStorePublishBusy,
  emitVersionStorePublishConflict,
  emitVersionStorePublished,
  emitVersionStorePublishFailed,
  emitVersionStoreSaved,
  emitVersionStoreSaveFailed,
  emitVersionStoreWorkspaceBegan,
} from '../../../src/foundation/version-store/audit-emit.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeMockAudit } from '../../helpers/audit.js';

describe('version-store typed audit emit (phase 1918 Step B)', () => {
  const makeMockAuditLocal = makeMockAudit;

  it('emitVersionStoreInitFailed serialize 顺序正确（含 reason）', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreInitFailed(audit, { dir: '/x', kind: 'repository_incompatible', reason: 'boom' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_INIT_FAILED, 'dir=/x', 'kind=repository_incompatible', 'reason=boom');
  });

  it('emitVersionStoreInitFailed 无 reason 时不输出 col', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreInitFailed(audit, { dir: '/x', kind: 'repo_init_failed' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_INIT_FAILED, 'dir=/x', 'kind=repo_init_failed');
  });

  it('emitVersionStoreWorkspaceBegan serialize 顺序正确', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreWorkspaceBegan(audit, {
      dir: '/x', workspace: 'ws-1', base: 'b', branch: 'refs/version/workspaces/ws-1', operationId: 'op',
    });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_WORKSPACE_BEGAN,
      'dir=/x', 'workspace=ws-1', 'base=b', 'branch=refs/version/workspaces/ws-1', 'operationId=op');
  });

  it('emitVersionStoreSaved 含 outcome=no_change；缺省不输出', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreSaved(audit, { dir: '/x', workspace: 'ws-1', version: 'v', operationId: 'op', outcome: 'no_change' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_SAVED, 'dir=/x', 'workspace=ws-1', 'version=v', 'operationId=op', 'outcome=no_change');
    const audit2 = makeMockAuditLocal();
    emitVersionStoreSaved(audit2, { dir: '/x', workspace: 'ws-1', version: 'v', operationId: 'op' });
    expect(audit2.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_SAVED, 'dir=/x', 'workspace=ws-1', 'version=v', 'operationId=op');
  });

  it('emitVersionStoreSaveFailed 含 optional workspace/operationId', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreSaveFailed(audit, { dir: '/x', reason: 'r', workspace: 'ws-1', operationId: 'op' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_SAVE_FAILED, 'dir=/x', 'reason=r', 'workspace=ws-1', 'operationId=op');
  });
});

describe('version-store publish typed audit emit (phase 1918 Step C)', () => {
  const makeMockAuditLocal = makeMockAudit;

  it('emitVersionStorePublished serialize 顺序正确（含 outcome=recovered）', () => {
    const audit = makeMockAuditLocal();
    emitVersionStorePublished(audit, { dir: '/x', prefix: 'skills/a', version: 'v', operationId: 'op', outcome: 'recovered' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISHED, 'dir=/x', 'prefix=skills/a', 'version=v', 'operationId=op', 'outcome=recovered');
    const audit2 = makeMockAuditLocal();
    emitVersionStorePublished(audit2, { dir: '/x', prefix: 'skills/a', version: 'v', operationId: 'op' });
    expect(audit2.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISHED, 'dir=/x', 'prefix=skills/a', 'version=v', 'operationId=op');
  });

  it('emitVersionStorePublishConflict serialize 顺序正确', () => {
    const audit = makeMockAuditLocal();
    emitVersionStorePublishConflict(audit, { dir: '/x', prefix: 'skills/a', current: 'c', candidate: 'k', operationId: 'op' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_CONFLICT,
      'dir=/x', 'prefix=skills/a', 'current=c', 'candidate=k', 'operationId=op');
  });

  it('emitVersionStorePublishBusy serialize 顺序正确', () => {
    const audit = makeMockAuditLocal();
    emitVersionStorePublishBusy(audit, { dir: '/x', prefix: 'skills/a', operationId: 'op', attempts: 3 });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_BUSY, 'dir=/x', 'prefix=skills/a', 'operationId=op', 'attempts=3');
  });

  it('emitVersionStorePublishFailed 含 optional prefix/operationId；缺省不输出', () => {
    const audit = makeMockAuditLocal();
    emitVersionStorePublishFailed(audit, { dir: '/x', reason: 'r', prefix: 'skills/a', operationId: 'op' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_FAILED, 'dir=/x', 'reason=r', 'prefix=skills/a', 'operationId=op');
    const audit2 = makeMockAuditLocal();
    emitVersionStorePublishFailed(audit2, { dir: '/x', reason: 'r' });
    expect(audit2.write).toHaveBeenCalledWith(VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_FAILED, 'dir=/x', 'reason=r');
  });
});

describe('version-store export typed audit emit (phase 1918 Step D)', () => {
  const makeMockAuditLocal = makeMockAudit;

  it('emitVersionStoreExported serialize 顺序正确', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreExported(audit, { dir: '/x', version: 'v', prefix: 'skills/a', destination: '/d' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_EXPORTED, 'dir=/x', 'version=v', 'prefix=skills/a', 'destination=/d');
  });

  it('emitVersionStoreExportFailed 含 optional 字段；缺省不输出', () => {
    const audit = makeMockAuditLocal();
    emitVersionStoreExportFailed(audit, { dir: '/x', reason: 'r', version: 'v', prefix: 'skills/a', destination: '/d' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.VERSION_EXPORT_FAILED, 'dir=/x', 'reason=r', 'version=v', 'prefix=skills/a', 'destination=/d');
    const audit2 = makeMockAuditLocal();
    emitVersionStoreExportFailed(audit2, { dir: '/x', reason: 'r' });
    expect(audit2.write).toHaveBeenCalledWith(VERSION_STORE_AUDIT_EVENTS.VERSION_EXPORT_FAILED, 'dir=/x', 'reason=r');
  });
});


describe('version-store backend diagnostic audit emit (Phase 2319 Step B)', () => {
  it('serializes the VersionStore-owned diagnostic event', () => {
    const audit = makeMockAudit();
    emitVersionStoreBackendDiagnostic(audit, { dir: '/x', stderr: 'warning: backend' });
    expect(audit.write).toHaveBeenCalledWith(
      VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC,
      'dir=/x',
      'stderr=warning: backend',
    );
  });
});
