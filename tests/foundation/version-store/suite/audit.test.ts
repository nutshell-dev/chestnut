import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditLog } from '../../../../src/foundation/audit/index.js';
import {
  createVersionStoreAuditFailure,
  emitVersionStoreBackendDiagnostic,
  emitVersionStoreExported,
  emitVersionStoreExportFailed,
  emitVersionStoreInitFailed,
  emitVersionStorePublishBusy,
  emitVersionStorePublishConflict,
  emitVersionStorePublished,
  emitVersionStorePublishFailed,
  emitVersionStoreSaved,
  emitVersionStoreSaveFailed,
  emitVersionStoreWorkspaceBegan,
} from '../../../../src/foundation/version-store/audit-emit.js';
import {
  VERSION_STORE_AUDIT_EVENTS,
  VERSION_STORE_FILE_ROUTING,
} from '../../../../src/foundation/version-store/audit-events.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../utils/temp.js';
import { injectAuditFault } from './helpers/fault-injection.js';
import {
  createRealAudit,
  createRepositoryLayout,
  openRepository,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { publishCandidate, writeFiles } from './helpers/workspace-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function layout(prefix: string): Promise<RepositoryLayout> {
  const value = await createRepositoryLayout(prefix);
  cleanups.push(value.cleanup);
  return value;
}

const E = VERSION_STORE_AUDIT_EVENTS;

function diagnosticFiles(repositoryDir: string): string[] {
  const dir = path.join(repositoryDir, '.git', 'version-store', 'diagnostics');
  if (!fsSync.existsSync(dir)) return [];
  return fsSync.readdirSync(dir).filter(name => name.endsWith('.json')).sort()
    .map(name => path.join(dir, name));
}

describe('VS-AUDIT: stable event schema and real business wiring', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('L: all thirteen compatibility and independent names route only to audit', () => {
    expect(VERSION_STORE_AUDIT_EVENTS).toEqual({
      VERSION_INIT_FAILED: 'snapshot_version_init_failed',
      VERSION_WORKSPACE_BEGAN: 'snapshot_version_workspace_began',
      VERSION_SAVED: 'snapshot_version_saved',
      VERSION_SAVE_FAILED: 'snapshot_version_save_failed',
      VERSION_PUBLISHED: 'snapshot_version_published',
      VERSION_PUBLISH_CONFLICT: 'snapshot_version_publish_conflict',
      VERSION_PUBLISH_BUSY: 'snapshot_version_publish_busy',
      VERSION_PUBLISH_FAILED: 'snapshot_version_publish_failed',
      VERSION_EXPORTED: 'snapshot_version_exported',
      VERSION_EXPORT_FAILED: 'snapshot_version_export_failed',
      BACKEND_DIAGNOSTIC: 'directory_version_backend_diagnostic',
      LIBRARY_DELETED: 'directory_version_library_deleted',
      LIBRARY_DELETE_FAILED: 'directory_version_library_delete_failed',
    });
    expect(Object.keys(VERSION_STORE_FILE_ROUTING)).toHaveLength(13);
    expect(VERSION_STORE_FILE_ROUTING).toEqual(Object.fromEntries(
      Object.values(VERSION_STORE_AUDIT_EVENTS).map(event => [event, 'audit']),
    ));
  });

  it('L: typed emitters preserve field order, optional columns and numeric attempts without a repository', async () => {
    const cases: Array<{
      name: string;
      emit: (audit: AuditLog) => void;
      expected: [string, ...(string | number)[]];
    }> = [
      {
        name: 'init failed with reason',
        emit: audit => emitVersionStoreInitFailed(audit, { dir: '/x', kind: 'repo_init_failed', reason: 'boom' }),
        expected: [E.VERSION_INIT_FAILED, 'dir=/x', 'kind=repo_init_failed', 'reason=boom'],
      },
      {
        name: 'init failed without reason',
        emit: audit => emitVersionStoreInitFailed(audit, { dir: '/x', kind: 'repository_incompatible' }),
        expected: [E.VERSION_INIT_FAILED, 'dir=/x', 'kind=repository_incompatible'],
      },
      {
        name: 'workspace began',
        emit: audit => emitVersionStoreWorkspaceBegan(audit, {
          dir: '/x', workspace: 'ws-1', base: 'b', branch: 'refs/version/workspaces/ws-1', operationId: 'op',
        }),
        expected: [E.VERSION_WORKSPACE_BEGAN, 'dir=/x', 'workspace=ws-1', 'base=b',
          'branch=refs/version/workspaces/ws-1', 'operationId=op'],
      },
      {
        name: 'saved with outcome',
        emit: audit => emitVersionStoreSaved(audit, {
          dir: '/x', workspace: 'ws-1', version: 'v', operationId: 'op', outcome: 'no_change',
        }),
        expected: [E.VERSION_SAVED, 'dir=/x', 'workspace=ws-1', 'version=v', 'operationId=op', 'outcome=no_change'],
      },
      {
        name: 'saved without outcome',
        emit: audit => emitVersionStoreSaved(audit, { dir: '/x', workspace: 'ws-1', version: 'v', operationId: 'op' }),
        expected: [E.VERSION_SAVED, 'dir=/x', 'workspace=ws-1', 'version=v', 'operationId=op'],
      },
      {
        name: 'save failed with optional fields',
        emit: audit => emitVersionStoreSaveFailed(audit, {
          dir: '/x', reason: 'r', workspace: 'ws-1', operationId: 'op',
        }),
        expected: [E.VERSION_SAVE_FAILED, 'dir=/x', 'reason=r', 'workspace=ws-1', 'operationId=op'],
      },
      {
        name: 'save failed without optional fields',
        emit: audit => emitVersionStoreSaveFailed(audit, { dir: '/x', reason: 'r' }),
        expected: [E.VERSION_SAVE_FAILED, 'dir=/x', 'reason=r'],
      },
      {
        name: 'published recovered',
        emit: audit => emitVersionStorePublished(audit, {
          dir: '/x', prefix: 'skills/a', version: 'v', operationId: 'op', outcome: 'recovered',
        }),
        expected: [E.VERSION_PUBLISHED, 'dir=/x', 'prefix=skills/a', 'version=v', 'operationId=op', 'outcome=recovered'],
      },
      {
        name: 'published without outcome',
        emit: audit => emitVersionStorePublished(audit, {
          dir: '/x', prefix: 'skills/a', version: 'v', operationId: 'op',
        }),
        expected: [E.VERSION_PUBLISHED, 'dir=/x', 'prefix=skills/a', 'version=v', 'operationId=op'],
      },
      {
        name: 'publish conflict',
        emit: audit => emitVersionStorePublishConflict(audit, {
          dir: '/x', prefix: 'skills/a', current: 'c', candidate: 'k', operationId: 'op',
        }),
        expected: [E.VERSION_PUBLISH_CONFLICT, 'dir=/x', 'prefix=skills/a', 'current=c', 'candidate=k', 'operationId=op'],
      },
      {
        name: 'publish busy',
        emit: audit => emitVersionStorePublishBusy(audit, { dir: '/x', prefix: 'skills/a', operationId: 'op', attempts: 3 }),
        expected: [E.VERSION_PUBLISH_BUSY, 'dir=/x', 'prefix=skills/a', 'operationId=op', 'attempts=3'],
      },
      {
        name: 'publish failed with optional fields',
        emit: audit => emitVersionStorePublishFailed(audit, {
          dir: '/x', reason: 'r', prefix: 'skills/a', operationId: 'op',
        }),
        expected: [E.VERSION_PUBLISH_FAILED, 'dir=/x', 'reason=r', 'prefix=skills/a', 'operationId=op'],
      },
      {
        name: 'publish failed without optional fields',
        emit: audit => emitVersionStorePublishFailed(audit, { dir: '/x', reason: 'r' }),
        expected: [E.VERSION_PUBLISH_FAILED, 'dir=/x', 'reason=r'],
      },
      {
        name: 'exported',
        emit: audit => emitVersionStoreExported(audit, { dir: '/x', version: 'v', prefix: 'skills/a', destination: '/d' }),
        expected: [E.VERSION_EXPORTED, 'dir=/x', 'version=v', 'prefix=skills/a', 'destination=/d'],
      },
      {
        name: 'export failed with optional fields',
        emit: audit => emitVersionStoreExportFailed(audit, {
          dir: '/x', reason: 'r', version: 'v', prefix: 'skills/a', destination: '/d',
        }),
        expected: [E.VERSION_EXPORT_FAILED, 'dir=/x', 'reason=r', 'version=v', 'prefix=skills/a', 'destination=/d'],
      },
      {
        name: 'export failed without optional fields',
        emit: audit => emitVersionStoreExportFailed(audit, { dir: '/x', reason: 'r' }),
        expected: [E.VERSION_EXPORT_FAILED, 'dir=/x', 'reason=r'],
      },
      {
        name: 'backend diagnostic',
        emit: audit => emitVersionStoreBackendDiagnostic(audit, { dir: '/x', stderr: 'warning: backend' }),
        expected: [E.BACKEND_DIAGNOSTIC, 'dir=/x', 'stderr=warning: backend'],
      },
    ];
    const root = await createTrackedTempDir('version-suite-emitters-');
    try {
      for (const [index, testCase] of cases.entries()) {
        const harness = createRealAudit(root, 'no-fsync', `emitter-${index}.tsv`);
        try {
          testCase.emit(harness.audit);
          expect(await harness.readEvents(), testCase.name).toEqual([testCase.expected]);
        } finally {
          harness.dispose();
        }
      }
    } finally {
      await cleanupTempDir(root);
    }
  });

  it('G: begin/save/publish/export emit their events at the real operation call sites', async () => {
    const f = await layout('version-suite-audit-wiring-');
    const { store, readEvents } = await openRepository(f, { openMode: 'create-if-absent' });
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: 'audit-wiring-begin', base });
    writeFiles(workspace.path, { 'skills/a/SKILL.md': 'audit wiring\n' });
    const candidate = await store.save({
      workspaceId: workspace.id,
      operationId: 'audit-wiring-save',
      message: 'audit wiring',
    });
    const published = await publishCandidate(store, 'audit-wiring', candidate, 'skills/a', null);
    expect(published.kind).toBe('published');
    if (published.kind !== 'published') throw new Error('published result required');
    const destination = path.join(f.root, 'audit-export');
    await store.exportVersion(published.version, 'skills/a', destination);

    const businessTypes = new Set<string>([
      E.VERSION_WORKSPACE_BEGAN,
      E.VERSION_SAVED,
      E.VERSION_PUBLISHED,
      E.VERSION_EXPORTED,
    ]);
    const businessEvents = (await readEvents()).filter(event => businessTypes.has(event[0]));
    expect(businessEvents).toEqual([
      [E.VERSION_WORKSPACE_BEGAN,
        `dir=${f.repositoryDir}`,
        `workspace=${workspace.id}`,
        `base=${base}`,
        `branch=refs/version/workspaces/${workspace.id}`,
        'operationId=audit-wiring-begin'],
      [E.VERSION_SAVED,
        `dir=${f.repositoryDir}`,
        `workspace=${workspace.id}`,
        `version=${candidate}`,
        'operationId=audit-wiring-save'],
      [E.VERSION_PUBLISHED,
        `dir=${f.repositoryDir}`,
        'prefix=skills/a',
        `version=${published.version}`,
        'operationId=audit-wiring-publish'],
      [E.VERSION_EXPORTED,
        `dir=${f.repositoryDir}`,
        `version=${published.version}`,
        'prefix=skills/a',
        `destination=${destination}`],
    ]);
  });

  it('D: old diagnostics remain readable, new ones are independent, and dual failure keeps applied commits', async () => {
    const f = await layout('version-suite-audit-diagnostics-');
    const { audit } = f.createAudit();
    const auditError = new Error('saved audit unavailable');
    const injected = injectAuditFault(audit, E.VERSION_SAVED, auditError);
    const { store } = await openRepository(f, {
      openMode: 'create-if-absent',
      audit: injected.audit,
    });
    const base = await store.readPublished();

    async function saveWithAuditFailure(tag: string) {
      const workspace = await store.begin({ operationId: `${tag}-begin`, base });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': `${tag}\n` });
      const error = await store.save({
        workspaceId: workspace.id,
        operationId: `${tag}-save`,
        message: tag,
      }).catch((caught: unknown) => caught);
      const fact = await store.inspectOperation(`${tag}-save`);
      if (fact.kind !== 'save' || fact.status !== 'completed' || fact.version === null) {
        throw new Error(`completed save fact required for ${tag}`);
      }
      return { error, version: fact.version };
    }

    const first = await saveWithAuditFailure('diagnostic-first');
    expect(injected.faultHit()).toBe(true);
    expect(first.error).toMatchObject({
      kind: 'backend_failure',
      cause: auditError,
      context: { stage: 'audit', commit: { kind: 'applied', version: first.version } },
    });
    const firstFiles = diagnosticFiles(f.repositoryDir);
    expect(firstFiles).toHaveLength(1);
    const firstBytes = fsSync.readFileSync(firstFiles[0]);
    const oldDiagnostic = JSON.parse(firstBytes.toString('utf8')) as {
      schema: number;
      diagnosticId: string;
      event: string;
      diagnostic: { workspace: string; version: string };
      auditError: { message: string };
      commit: { kind: string; version: string };
    };
    expect(oldDiagnostic).toMatchObject({
      schema: 1,
      event: E.VERSION_SAVED,
      diagnostic: { version: first.version },
      auditError: { message: auditError.message },
      commit: { kind: 'applied', version: first.version },
    });
    expect(path.basename(firstFiles[0], '.json')).toBe(oldDiagnostic.diagnosticId);

    const second = await saveWithAuditFailure('diagnostic-second');
    expect(second.error).toMatchObject({
      kind: 'backend_failure',
      context: { commit: { kind: 'applied', version: second.version } },
    });
    const secondFiles = diagnosticFiles(f.repositoryDir);
    expect(secondFiles).toHaveLength(2);
    expect(secondFiles).toContain(firstFiles[0]);
    expect(secondFiles.filter(file => file !== firstFiles[0])).toHaveLength(1);
    expect(fsSync.readFileSync(firstFiles[0])).toEqual(firstBytes);

    const diskError = new Error('diagnostic disk unavailable');
    const originalWriteAtomic = f.fs.writeAtomic.bind(f.fs);
    let diskHits = 0;
    const diskSpy = vi.spyOn(f.fs, 'writeAtomic').mockImplementation(async (relative: string, body: string) => {
      if (relative.startsWith('.git/version-store/diagnostics/')) {
        diskHits++;
        throw diskError;
      }
      return originalWriteAtomic(relative, body);
    });
    const third = await saveWithAuditFailure('diagnostic-third');
    diskSpy.mockRestore();
    expect(diskHits).toBe(1);
    expect(third.error).toBeInstanceOf(VersionStoreError);
    expect(third.error).toMatchObject({
      kind: 'persistence_unconfirmed',
      context: { stage: 'audit', commit: { kind: 'applied', version: third.version } },
    });
    expect(((third.error as VersionStoreError).cause as AggregateError).errors).toEqual([auditError, diskError]);
    expect(diagnosticFiles(f.repositoryDir)).toHaveLength(2);
    expect(JSON.parse(fsSync.readFileSync(firstFiles[0], 'utf8'))).toEqual(oldDiagnostic);
    expect(injected.hits()).toBe(3);
  });

  it('L: business, audit and diagnostic-media failures are all retained in order', async () => {
    const f = await layout('version-suite-audit-aggregate-');
    const business = new VersionStoreError('backend_failure', 'original business failure', {
      context: { stage: 'save_receipt', evidence: ['original-evidence'], commit: { kind: 'unknown' } },
    });
    const auditError = new Error('audit broken');
    const diskError = new Error('diagnostic disk broken');
    vi.spyOn(f.fs, 'writeAtomic').mockImplementation(async () => { throw diskError; });

    const error = await createVersionStoreAuditFailure(f.fs, {
      event: E.VERSION_SAVE_FAILED,
      detail: { stderr: 'untruncated-original-stderr' },
    }, {
      stage: 'save_receipt',
      operationId: 'audit-aggregate',
      evidence: ['original-evidence'],
      commit: { kind: 'unknown' },
    }, auditError, business);

    expect(error).toMatchObject({
      kind: 'persistence_unconfirmed',
      context: {
        stage: 'audit',
        operationId: 'audit-aggregate',
        evidence: expect.arrayContaining(['original-evidence', 'originalStage=save_receipt']),
        commit: { kind: 'unknown' },
      },
    });
    expect(error.cause).toBeInstanceOf(AggregateError);
    expect((error.cause as AggregateError).errors).toEqual([business, auditError, diskError]);
  });
});
