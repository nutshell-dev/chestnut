import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { GitOperationJournal, operationRef } from '../../../../src/foundation/version-store/operation-journal.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import {
  createRealAudit,
  createRepositoryLayout,
  openRepository,
  treeFact,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { injectAuditFault } from './helpers/fault-injection.js';
import { createBarrier, type TestBarrier } from './helpers/barrier.js';
import { VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

// T-layer gap registered in G0: no compile/dependency-exclusion gate was found that
// proves query results cannot expose write/confirmation capabilities. Runtime G/Q
// isolation is asserted here without inventing a parallel public type for that gate.

const REAL_EXEC = realExec;

function injectGitFault(
  predicate: (args: readonly string[]) => boolean,
  warning: string,
  barrier: TestBarrier,
): { execute: typeof realExec; faultHit: () => boolean } {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git' && hits === 0 && predicate(args)) {
      hits++;
      barrier.arrive();
      await barrier.released;
      const result = await REAL_EXEC(file as 'git', args, options as never);
      return { ...result, stderr: (result.stderr ?? '') + warning };
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, faultHit: () => hits === 1 };
}

const FS_WRITE_METHODS = new Set([
  'writeAtomic', 'writeAtomicExisting', 'writeAtomicSync', 'writeExclusive', 'writeExclusiveSync',
  'append', 'appendSync', 'delete', 'deleteSync', 'move', 'moveSync', 'moveDir', 'moveDirSync',
  'ensureDir', 'ensureDirSync', 'removeDir', 'removeDirSync', 'linkExclusiveSync', 'mkdirExclusiveSync',
  'chmodSync', 'utimes', 'utimesSync',
]);

function observedFileSystem(target: NodeFileSystem): {
  fs: NodeFileSystem;
  counts: { writes: number; syncs: number };
} {
  const counts = { writes: 0, syncs: 0 };
  const fs = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (property === 'syncSync') counts.syncs++;
        if (FS_WRITE_METHODS.has(String(property))) counts.writes++;
        return Reflect.apply(value, object, args) as unknown;
      };
    },
  });
  return { fs, counts };
}

describe('Phase2333 A4 READ-ISOLATION', { timeout: VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS }, () => {
  let layout: RepositoryLayout | undefined;
  afterEach(async () => {
    await layout?.cleanup();
    layout = undefined;
  });

  it('keeps completed journal read and public inspection zero-write zero-sync', async () => {
    layout = await createRepositoryLayout('phase2333-read-completed-', { durability: 'real' });
    const setup = await openRepository(layout, { openMode: 'create-if-absent' });
    const base = await setup.store.readPublished();
    const workspace = await setup.store.begin({ operationId: 'read-completed-begin', base });
    const operationId = 'read-completed-save';
    const version = await setup.store.save({ workspaceId: workspace.id, operationId, message: 'readonly' });
    const observed = observedFileSystem(new NodeFileSystem({ baseDir: layout.repositoryDir }));
    layout.fs = observed.fs;
    const { store, readEvents } = await openRepository(layout);
    const readerAudit = createRealAudit(layout.root, layout.durability, 'reader-audit.tsv');
    const reader = new GitOperationJournal({
      repositoryDir: layout.repositoryDir,
      realGitDir: fsSync.realpathSync(path.join(layout.repositoryDir, '.git')),
      fs: observed.fs,
      audit: readerAudit.audit,
      execute: realExec,
    });
    observed.counts.writes = 0;
    observed.counts.syncs = 0;
    const eventsBefore = await readEvents();
    const before = treeFact(layout.repositoryDir);

    await expect(reader.read(operationId)).resolves.toMatchObject({
      record: { kind: 'save', data: { status: 'completed', version } },
    });
    await expect(store.inspectOperation(operationId)).resolves.toEqual({
      kind: 'save', operationId, status: 'completed', workspaceId: workspace.id, version,
    });
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
    expect(treeFact(layout.repositoryDir)).toBe(before);
    expect(await readEvents()).toEqual(eventsBefore);
    expect(await readerAudit.readEvents()).toEqual([]);
    readerAudit.dispose();
  });

  it('keeps interleaved query and owned-action diagnostics separate per invocation', async () => {
    layout = await createRepositoryLayout('phase2333-read-diagnostics-', { durability: 'real' });
    const setup = await openRepository(layout, { openMode: 'create-if-absent' });
    const base = await setup.store.readPublished();
    const workspace = await setup.store.begin({ operationId: 'read-diagnostic-begin', base });
    const queryOperation = 'read-diagnostic-save';
    await setup.store.save({ workspaceId: workspace.id, operationId: queryOperation, message: 'query' });
    const queryWarning = 'warning: phase2333-query-readonly\n';
    const actionWarning = 'warning: phase2333-action-owned\n';
    const queryBarrier = createBarrier();
    const actionBarrier = createBarrier();
    const queryPredicate = (args: readonly string[]): boolean =>
      args.includes('rev-parse') && args.at(-1) === operationRef(queryOperation);
    const actionPredicate = (args: readonly string[]): boolean =>
      args.includes('cat-file') && args.includes('-t') && args.at(-1) === base;
    const queryFault = injectGitFault(queryPredicate, queryWarning, queryBarrier);
    const actionFault = injectGitFault(actionPredicate, actionWarning, actionBarrier);
    const auditError = new Error('injected owned diagnostic audit failure');
    const auditFault = injectAuditFault(setup.audit, 'directory_version_backend_diagnostic', auditError);
    let actionArmed = false;
    const execute = (async (file: string, args: string[], options: unknown) => {
      if (queryPredicate(args)) return queryFault.execute(file as 'git', args, options as never);
      if (actionArmed && actionPredicate(args)) return actionFault.execute(file as 'git', args, options as never);
      return REAL_EXEC(file as 'git', args, options as never);
    }) as typeof realExec;
    const observed = observedFileSystem(new NodeFileSystem({ baseDir: layout.repositoryDir }));
    layout.fs = observed.fs;
    const { store } = await openRepository(layout, { exec: execute, audit: auditFault.audit });
    const actionOperation = 'read-diagnostic-owned-action';
    const queryPending = store.inspectOperation(queryOperation).catch((caught: unknown) => caught);
    let actionPending: Promise<unknown> | undefined;
    try {
      await queryBarrier.waitUntilReached();
      actionArmed = true;
      actionPending = store.begin({ operationId: actionOperation, base }).catch((caught: unknown) => caught);
      await actionBarrier.waitUntilReached();
      actionBarrier.release();
      const actionError = await actionPending;
      expect(actionFault.faultHit(), 'the owned action Git boundary must be reached').toBe(true);
      expect(auditFault.faultHit(), 'the owned diagnostic audit must be reached').toBe(true);
      expect(actionError).toMatchObject({
        kind: 'backend_failure', cause: auditError,
        context: { stage: 'audit', operationId: actionOperation },
      });
      const diagnosticDir = path.join(layout.repositoryDir, '.git', 'version-store', 'diagnostics');
      const files = fsSync.readdirSync(diagnosticDir).filter(name => name.endsWith('.json'));
      expect(files).toHaveLength(1);
      const diagnostic = JSON.parse(fsSync.readFileSync(path.join(diagnosticDir, files[0]), 'utf8')) as {
        diagnostic: { stderr: string };
        auditError: { message: string };
      };
      expect(diagnostic.diagnostic.stderr).toBe(actionWarning);
      expect(diagnostic.auditError.message).toBe(auditError.message);

      observed.counts.writes = 0;
      observed.counts.syncs = 0;
      const beforeQueryRelease = treeFact(layout.repositoryDir);
      queryBarrier.release();
      const queryError = await queryPending;
      expect(queryFault.faultHit(), 'the readonly query Git boundary must be reached').toBe(true);
      expect(queryError).toBeInstanceOf(VersionStoreError);
      if (!(queryError instanceof VersionStoreError)) throw new Error('readonly query must reject');
      expect(queryError).toMatchObject({
        kind: 'observation_failed', context: { stage: 'observe', operationId: queryOperation },
      });
      expect(queryError.context.evidence).toContain(`stderr=${queryWarning}`);
      expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
      expect(treeFact(layout.repositoryDir)).toBe(beforeQueryRelease);
      expect(auditFault.hits()).toBe(1);
    } finally {
      if (actionBarrier.reached()) actionBarrier.release();
      if (queryBarrier.reached()) queryBarrier.release();
      await queryPending;
      await actionPending;
    }
  });
});
