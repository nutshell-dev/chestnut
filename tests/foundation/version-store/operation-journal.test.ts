import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import type { OperationRecord } from '../../../src/foundation/version-store/operation-records.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import type { VersionId, VersionStore } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { makeOperationJournal, readOperationFact, versionGit } from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

describe.skipIf(!gitAvailable)('Phase 2319 F operation journal', () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-operation-journal-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');
  async function makeStore(exec = realExec): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const { audit } = makeAudit();
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: new NodeFileSystem({ baseDir: repositoryDir() }), audit, openMode: 'create-if-absent',
    }, exec);
  }

  it('two independent stores converge identical claims and reject cross-kind reuse before business writes', async () => {
    const a = await makeStore();
    const b = await makeStore();
    const base = await a.readPublished();
    const [wa, wb] = await Promise.all([
      a.begin({ operationId: 'shared-begin', base }),
      b.begin({ operationId: 'shared-begin', base }),
    ]);
    expect(wa).toEqual(wb);
    const before = versionGit(repositoryDir(), 'rev-parse', `refs/version/workspaces/${wa.id}`);
    await expect(b.save({ workspaceId: wa.id, operationId: 'shared-begin', message: 'cross-kind' }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(versionGit(repositoryDir(), 'rev-parse', `refs/version/workspaces/${wa.id}`)).toBe(before);
  });

  it('different begin inputs have one winner and the loser creates no additional worktree', async () => {
    const a = await makeStore();
    const b = await makeStore();
    const base = await a.readPublished();
    const first = await a.begin({ operationId: 'source', base });
    fsSync.writeFileSync(path.join(first.path, 'other'), 'other');
    const other = await a.save({ workspaceId: first.id, operationId: 'source-save', message: 'other' });
    await Promise.allSettled([
      a.begin({ operationId: 'input-collision', base }),
      b.begin({ operationId: 'input-collision', base: other }),
    ]);
    const winner = await a.inspectOperation('input-collision');
    expect(winner.kind).toBe('workspace');
    await expect(b.begin({
      operationId: 'input-collision', base: winner.kind === 'workspace' && winner.base === base ? other : base,
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(fsSync.readdirSync(path.join(repositoryDir(), '.git', 'worktrees'))).toHaveLength(2);
  });

  it('a stale prepared revision cannot overwrite completed', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'stale-begin', base });
    const journalA = makeOperationJournal(repositoryDir());
    const journalB = makeOperationJournal(repositoryDir());
    const input = {
      kind: 'save' as const, operationId: 'stale-save', workspaceId: ws.id,
      message: 'm', messageSha256: createHash('sha256').update('m').digest('hex'),
    };
    const initial: OperationRecord = {
      schema: 2, kind: 'save', operationId: input.operationId, input,
      data: {
        schema: 1, kind: 'save', operationId: input.operationId, workspaceId: ws.id,
        messageSha256: input.messageSha256, status: 'prepared',
      },
    };
    const stale = await journalA.claim(input, initial);
    const winner = await journalB.claim(input, initial);
    const completed: OperationRecord = {
      ...initial, data: { ...initial.data, status: 'completed', version: base, noChange: true },
    };
    expect((await journalB.replace(winner, completed)).kind).toBe('written');
    const staleResult = await journalA.replace(stale, initial);
    expect(staleResult.kind).toBe('advanced');
    expect(staleResult.head.record.kind === 'save' && staleResult.head.record.data.status).toBe('completed');
    const persisted = await readOperationFact(repositoryDir(), input.operationId);
    expect(persisted.record).toMatchObject({ data: { status: 'completed', version: base } });
  });

  it('save-only inspection returns its persisted version and operation commits are not public versions', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'inspect-save-begin', base });
    const version = await store.save({ workspaceId: ws.id, operationId: 'inspect-save', message: 'm' });
    expect(await store.inspectOperation('inspect-save')).toEqual({
      kind: 'save', operationId: 'inspect-save', status: 'completed', workspaceId: ws.id, version,
    });
    const log = await readOperationFact(repositoryDir(), 'inspect-save');
    await expect(store.pathRevision(log.revision as VersionId, 'skills/a'))
      .rejects.toMatchObject({ kind: 'unknown_version' });
  });

  it('planned begin and journal read failures are loud observations', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const input = { kind: 'begin' as const, operationId: 'planned', base };
    await makeOperationJournal(repositoryDir()).claim(input, {
      schema: 2, kind: 'begin', operationId: 'planned', input,
      state: 'planned',
      workspaceId: `ws-${createHash('sha256').update('begin:planned').digest('hex').slice(0, 24)}`,
      path: path.join(workspaceParent(), 'planned'),
    });
    await expect(store.inspectOperation('planned')).rejects.toMatchObject({ kind: 'observation_failed' });

    const failing = (async (file: string, args: string[], options: unknown) => {
      if (args.includes('rev-parse') && args.some(value => value.startsWith('refs/version/operations/'))) {
        throw new ProcessExecError({ message: 'read failed', output: 'read failed', exitCode: 128 });
      }
      return realExec(file as 'git', args, options as never);
    }) as typeof realExec;
    const injected = await makeStore(failing);
    await expect(injected.inspectOperation('planned')).rejects.toMatchObject({ kind: 'observation_failed' });
  });
});
