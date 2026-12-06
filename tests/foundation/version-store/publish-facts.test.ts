/** Phase 2319 Step H：发布事实、CAS 分类与只读恢复。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import type { OperationRecord } from '../../../src/foundation/version-store/operation-records.js';
import {
  VersionStoreError,
  type PublishInput,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { readOperationFact, replaceOperationFact, versionGit } from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
type Exec = typeof realExec;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function operationRecordForUpdate(args: readonly string[]): OperationRecord | undefined {
  const update = args.indexOf('update-ref');
  const ref = update < 0 ? undefined : args[update + 1];
  if (!ref?.startsWith('refs/version/operations/')) return undefined;
  const gitDir = args[args.indexOf('--git-dir') + 1];
  const revision = args[update + 2];
  const raw = versionGit(gitDir, '--git-dir', gitDir, 'cat-file', 'blob', `${revision}:record.json`);
  return JSON.parse(raw) as OperationRecord;
}

const PUBLISH_FACTS_RUNNER_TIMEOUT_MS = 120_000;

describe.skipIf(!gitAvailable)('VersionStore 发布事实（Phase 2319 Step H）', { timeout: PUBLISH_FACTS_RUNNER_TIMEOUT_MS }, () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-publish-facts-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');

  async function makeStore(exec: Exec = realExec): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: new NodeFileSystem({ baseDir: repositoryDir() }), audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, exec);
  }

  async function candidate(store: VersionStore, base: VersionId, tag: string, prefix = 'skills/a') {
    const ws = await store.begin({ operationId: `${tag}-begin`, base });
    const file = path.join(ws.path, prefix, 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, `${tag}\n`);
    return store.save({ workspaceId: ws.id, operationId: `${tag}-save`, message: tag });
  }

  function input(operationId: string, candidateVersion: VersionId, prefix = 'skills/a'): PublishInput {
    return { operationId, candidate: candidateVersion, prefix, expectedPathRevision: null, metadata: `meta:${operationId}` };
  }

  function published(): string {
    return versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
  }

  function advancePadding(tag: string): string {
    const head = published();
    const tree = versionGit(repositoryDir(), 'rev-parse', `${head}^{tree}`);
    const commit = versionGit(repositoryDir(), 'commit-tree', tree, '-p', head, '-m', tag);
    versionGit(repositoryDir(), 'update-ref', 'refs/version/published', commit, head);
    return commit;
  }

  it('CAS 执行结果未知但 attempt 已入祖先：确认原版本并补完成记录', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'unknown-applied');
    const cause = new Error('injected after successful published CAS');
    let injections = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('update-ref') && args.includes('refs/version/published')) {
        injections++;
        await realExec(file, args, options);
        throw cause;
      }
      return realExec(file, args, options);
    };
    const publishing = await makeStore(exec);
    const result = await publishing.publish(input('unknown-applied-publish', candidateVersion));

    expect(injections).toBe(1);
    expect(result).toEqual({ kind: 'published', version: published() });
    expect(result.kind === 'published' && result.version).not.toBe(base);
    const fact = await readOperationFact(repositoryDir(), 'unknown-applied-publish');
    expect(fact.record.kind === 'publish' && fact.record.data).toMatchObject({
      status: 'completed', result,
    });
  });

  it('inspectOperation 只读恢复 prepared attempts，越过 32 条仍保持原 version/metadata', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'deep-recovery');
    const cause = new ProcessExecError({ message: 'receipt failed', output: 'receipt failed', exitCode: 128 });
    let failReceipt = true;
    const exec: Exec = async (file, args, options) => {
      const updated = operationRecordForUpdate(args);
      if (failReceipt && updated?.kind === 'publish' && updated.operationId === 'deep-recovery-publish'
        && updated.data.status === 'completed') throw cause;
      return realExec(file, args, options);
    };
    const crashing = await makeStore(exec);
    await expect(crashing.publish(input('deep-recovery-publish', candidateVersion))).rejects.toBeDefined();
    failReceipt = false;
    const original = published();
    const operation = 'deep-recovery-publish';
    const metadata = `meta:${operation}`;

    for (let i = 0; i < 35; i++) advancePadding(`padding ${i}`);
    expect(Number(versionGit(repositoryDir(), 'rev-list', '--count', `${original}..refs/version/published`)))
      .toBeGreaterThan(32);
    expect(await store.inspectOperation(operation)).toEqual({
      kind: 'publish', operationId: operation, status: 'completed',
      result: { kind: 'published', version: original }, metadata,
    });
    const stalled = await readOperationFact(repositoryDir(), operation);
    expect(stalled.record.kind === 'publish' && stalled.record.data.status).toBe('prepared');

    const recovered = await store.publish(input(operation, candidateVersion));
    expect(recovered).toEqual({ kind: 'published', version: original as VersionId });
    expect(published()).not.toBe(original);
    expect((await readOperationFact(repositoryDir(), operation)).record.kind === 'publish'
      && (await readOperationFact(repositoryDir(), operation)).record.data.status).toBe('completed');
  });

  it('不解析 commit message operation-id 冒充日志选定的 attempt', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const forged = advancePadding('publish skills/forged\n\noperation-id: message-only-publish\n');
    const candidateVersion = await candidate(store, forged as VersionId, 'message-only', 'skills/real');
    const result = await store.publish(input('message-only-publish', candidateVersion, 'skills/real'));

    expect(result.kind).toBe('published');
    expect(result.kind === 'published' && result.version).not.toBe(forged);
    expect(versionGit(repositoryDir(), 'show', `${published()}:skills/real/SKILL.md`)).toBe('message-only');
  });

  it('同一操作多个不同 applied attempts 判 record_corrupt', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'multiple-applied');
    const operation = 'multiple-applied-publish';
    expect((await store.publish(input(operation, candidateVersion))).kind).toBe('published');
    const first = published();
    const second = advancePadding('second applied attempt');
    const fact = await readOperationFact(repositoryDir(), operation);
    if (fact.record.kind !== 'publish') throw new Error('publish fixture expected');
    await replaceOperationFact(repositoryDir(), fact, {
      ...fact.record,
      data: {
        ...fact.record.data, status: 'prepared', result: undefined,
        attempts: [{ commit: first, base }, { commit: second, base: first }],
      },
    });

    await expect(store.inspectOperation(operation)).rejects.toMatchObject({ kind: 'record_corrupt' });
    await expect(store.publish(input(operation, candidateVersion))).rejects.toMatchObject({ kind: 'record_corrupt' });
  });

  it('真实 published.lock 只有确切 EEXIST 才是 busy，释放后从已记录 attempts 续作', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'real-lock');
    const lockPath = path.join(repositoryDir(), '.git', 'refs', 'version', 'published.lock');
    fsSync.writeFileSync(lockPath, 'real Git lock\n');
    const operation = 'real-lock-publish';

    expect(await store.publish(input(operation, candidateVersion))).toEqual({ kind: 'busy', operationId: operation });
    expect(published()).toBe(base);
    const selected = await readOperationFact(repositoryDir(), operation);
    expect(selected.record.kind === 'publish' && selected.record.data.attempts).toHaveLength(3);
    const attempt = selected.record.kind === 'publish'
      ? selected.record.data.attempts[selected.record.data.attempts.length - 1].commit : '';

    fsSync.rmSync(lockPath);
    const recovered = await store.publish(input(operation, candidateVersion));
    expect(recovered.kind).toBe('published');
    expect(published()).toBe(recovered.kind === 'published' ? recovered.version : '');
    expect(recovered.kind === 'published' && recovered.version).not.toBe(base);
    const completed = await readOperationFact(repositoryDir(), operation);
    expect(completed.record.kind === 'publish' && completed.record.data.attempts.at(-1)?.commit)
      .toBe(recovered.kind === 'published' ? recovered.version : '');
    expect(completed.record.kind === 'publish' && completed.record.data.attempts
      .every(item => item.base === base)).toBe(true);
    expect(attempt).not.toBe('');
  });

  it.each(['EIO', 'bad object', 'broad lock text'])('正常非零 %s 且 head 未变是 backend_failure/not_applied', async diagnostic => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, `failure-${diagnostic}`);
    const output = diagnostic === 'broad lock text'
      ? "fatal: cannot lock ref 'refs/version/published': Unable to create lock File exists"
      : `fatal: ${diagnostic}`;
    const cause = new ProcessExecError({ message: output, output, exitCode: 128 });
    let injections = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('update-ref') && args.includes('refs/version/published')) {
        injections++;
        throw cause;
      }
      return realExec(file, args, options);
    };
    const failing = await makeStore(exec);
    const operation = `failure-publish-${diagnostic}`;
    const error = await failing.publish(input(operation, candidateVersion)).catch((caught: unknown) => caught);

    expect(injections).toBe(1);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure', cause,
      context: { stage: 'publish_commit', commit: { kind: 'not_applied' } },
    });
    expect(published()).toBe(base);
    expect((await store.inspectOperation(operation)).kind).toBe('publish');
  });

  it('CAS 未知与祖先查询失败保留双因，不把查询异常覆盖提交异常', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'dual-failure');
    const original = new ProcessExecError({
      message: 'signal after possible CAS', output: 'signal after possible CAS', exitCode: 1, signal: 'SIGTERM',
    });
    const observation = new ProcessExecError({
      message: 'bad object during reconciliation', output: 'fatal: bad object', exitCode: 128,
    });
    const exec: Exec = async (file, args, options) => {
      if (args.includes('update-ref') && args.includes('refs/version/published')) throw original;
      if (args.includes('merge-base') && args.includes('--is-ancestor')
        && args.includes('refs/version/published')) throw observation;
      return realExec(file, args, options);
    };
    const failing = await makeStore(exec);
    const error = await failing.publish(input('dual-failure-publish', candidateVersion)).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'observation_failed', context: { commit: { kind: 'unknown' } } });
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors[0]).toBeInstanceOf(VersionStoreError);
    expect(((aggregate as AggregateError).errors[0] as VersionStoreError).cause).toBe(original);
    expect((aggregate as AggregateError).errors[1]).toBeInstanceOf(VersionStoreError);
    expect(((aggregate as AggregateError).errors[1] as VersionStoreError).cause).toBe(observation);
    expect(published()).toBe(base);
  });

  it('完成记录失败保留 applied(version)，inspect 无需补写即可恢复原事实', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'applied-receipt');
    const cause = new Error('publish receipt unavailable');
    const exec: Exec = async (file, args, options) => {
      const updated = operationRecordForUpdate(args);
      if (updated?.kind === 'publish' && updated.operationId === 'applied-receipt-publish'
        && updated.data.status === 'completed') throw cause;
      return realExec(file, args, options);
    };
    const failing = await makeStore(exec);
    const operation = 'applied-receipt-publish';
    const error = await failing.publish(input(operation, candidateVersion)).catch((caught: unknown) => caught);
    const version = published();

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure', cause,
      context: { stage: 'publish_receipt', commit: { kind: 'applied', version } },
    });
    expect(await store.inspectOperation(operation)).toEqual({
      kind: 'publish', operationId: operation, status: 'completed',
      result: { kind: 'published', version }, metadata: `meta:${operation}`,
    });
    const fact = await readOperationFact(repositoryDir(), operation);
    expect(fact.record.kind === 'publish' && fact.record.data.status).toBe('prepared');
  });

  it('CAS 真实竞争后不同 prefix 在最新 head 重组并保留双方字节', async () => {
    const setup = await makeStore();
    const base = await setup.readPublished();
    const candidateA = await candidate(setup, base, 'race-a', 'skills/a');
    const candidateB = await candidate(setup, base, 'race-b', 'skills/b');
    const entered = deferred();
    const release = deferred();
    let firstCas = true;
    const execB: Exec = async (file, args, options) => {
      if (firstCas && args.includes('update-ref') && args.includes('refs/version/published')) {
        firstCas = false;
        entered.resolve();
        await release.promise;
      }
      return realExec(file, args, options);
    };
    const a = await makeStore();
    const b = await makeStore(execB);
    const pendingB = b.publish(input('race-b-publish', candidateB, 'skills/b'));
    await entered.promise;
    const resultA = await a.publish(input('race-a-publish', candidateA, 'skills/a'));
    release.resolve();
    const resultB = await pendingB;

    expect(resultA.kind).toBe('published');
    expect(resultB.kind).toBe('published');
    expect(versionGit(repositoryDir(), 'show', `${published()}:skills/a/SKILL.md`)).toBe('race-a');
    expect(versionGit(repositoryDir(), 'show', `${published()}:skills/b/SKILL.md`)).toBe('race-b');
    const fact = await readOperationFact(repositoryDir(), 'race-b-publish');
    expect(fact.record.kind === 'publish' && fact.record.data.attempts).toHaveLength(2);
  });

  it('noChange 由日志 CAS 选定，后续 head 推进不改变已完成结果', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'nochange-begin', base });
    const saved = await store.save({ workspaceId: ws.id, operationId: 'nochange-save', message: 'no change' });
    const operation = 'nochange-publish';
    const first = await store.publish(input(operation, saved));
    expect(first).toEqual({ kind: 'published', version: base });

    advancePadding('later publication');
    expect(published()).not.toBe(base);
    expect(await store.publish(input(operation, saved))).toEqual(first);
    const fact = await readOperationFact(repositoryDir(), operation);
    expect(fact.record.kind === 'publish' && fact.record.data).toMatchObject({
      status: 'completed', attempts: [], result: first,
    });
  });

  it('同 ID 日志 CAS 败者只采用已选定 attempt，不执行自己的 published CAS', async () => {
    const setup = await makeStore();
    const base = await setup.readPublished();
    const candidateVersion = await candidate(setup, base, 'twin-publish');
    const operation = 'twin-publish-operation';
    const entered = deferred();
    const release = deferred();
    let aPublishedCas = 0;
    const execA: Exec = async (file, args, options) => {
      const updated = operationRecordForUpdate(args);
      if (updated?.kind === 'publish' && updated.operationId === operation
        && updated.data.status === 'prepared' && updated.data.attempts.length === 1) {
        entered.resolve();
        await release.promise;
      }
      if (args.includes('update-ref') && args.includes('refs/version/published')) aPublishedCas++;
      return realExec(file, args, options);
    };
    const a = await makeStore(execA);
    const b = await makeStore();
    const pendingA = a.publish(input(operation, candidateVersion));
    await entered.promise;
    const resultB = await b.publish(input(operation, candidateVersion));
    release.resolve();
    const resultA = await pendingA;

    expect(resultA).toEqual(resultB);
    expect(aPublishedCas).toBe(0);
    expect(published()).toBe(resultB.kind === 'published' ? resultB.version : '');
    const fact = await readOperationFact(repositoryDir(), operation);
    expect(fact.record.kind === 'publish' && fact.record.data.attempts).toHaveLength(1);
  });
});
