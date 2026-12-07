/** Phase 2319 Steps H/M：发布事实、真实父版本、CAS 分类与只读恢复。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import type { OperationRecord, PublishRecord } from '../../../src/foundation/version-store/operation-records.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import {
  VersionStoreError,
  type PublishInput,
  type PublishResult,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  decodeRefCommands, deterministicGate, expectRawSignalFailure, makeOperationJournal, makeSignalFailure,
  readOperationFact, replaceOperationFact, versionGit,
} from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
type Exec = typeof realExec;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function publishCandidateRef(operationId: string): string {
  const opHash = createHash('sha256').update(operationId, 'utf8').digest('hex');
  return `refs/version/candidates/${opHash}/publish-0`;
}

function operationRecordForUpdate(args: readonly string[], stdin?: string): OperationRecord | undefined {
  const update = decodeRefCommands(args, stdin).find(command =>
    command.kind === 'update' && command.ref.startsWith('refs/version/operations/'));
  if (update?.next === undefined) return undefined;
  const gitDir = args[args.indexOf('--git-dir') + 1];
  const raw = versionGit(gitDir, '--git-dir', gitDir, 'cat-file', 'blob', `${update.next}:record.json`);
  return JSON.parse(raw) as OperationRecord;
}

function failingOperationConfirmation(
  repositoryDir: string,
  operationId: string,
  tag: string,
  armed: { value: boolean },
): { fs: FileSystem; cause: Error; hits: () => number; syncs: () => number } {
  const target = new NodeFileSystem({ baseDir: repositoryDir });
  const cause = Object.assign(new Error(`injected completed operation confirmation EIO: ${tag}`), { code: 'EIO' });
  const refPath = path.join('.git', ...operationRef(operationId).split('/'));
  const packedRefs = path.join('.git', 'packed-refs');
  let hits = 0;
  let syncs = 0;
  const fs = new Proxy(target, {
    get(object, property, receiver) {
      if (property === 'syncSync') {
        return (rel: string) => {
          syncs++;
          if (armed.value && (rel === refPath || rel === packedRefs)) {
            hits++;
            throw cause;
          }
          object.syncSync(rel);
        };
      }
      const value = Reflect.get(object, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
  return { fs, cause, hits: () => hits, syncs: () => syncs };
}

const PUBLISH_FACTS_RUNNER_TIMEOUT_MS = 120_000;

describe.skipIf(!gitAvailable)('VersionStore 发布事实（Phase 2319 Step H）', { timeout: PUBLISH_FACTS_RUNNER_TIMEOUT_MS }, () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-publish-facts-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');

  async function makeStore(exec: Exec = realExec, fs?: FileSystem): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: fs ?? new NodeFileSystem({ baseDir: repositoryDir() }), audit: makeAudit().audit,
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

  function actualParents(commit: string): string[] {
    return versionGit(repositoryDir(), 'rev-list', '--parents', '-n', '1', commit).split(/\s+/);
  }

  async function readPublishData(operationId: string): Promise<PublishRecord> {
    const fact = await readOperationFact(repositoryDir(), operationId);
    if (fact.record.kind !== 'publish') throw new Error('publish fixture expected');
    return fact.record.data;
  }

  function expectRealAttemptBases(record: PublishRecord): void {
    for (const attempt of record.attempts) {
      expect(actualParents(attempt.commit)).toEqual([attempt.commit, attempt.base]);
    }
  }

  /** The real create-only update succeeds, then this process fails before the attempt journal CAS. */
  function crashAfterCandidateRetention(operationId: string): {
    exec: Exec; injections: () => number; retained: () => string;
  } {
    const ref = publishCandidateRef(operationId);
    let injections = 0;
    const exec: Exec = async (file, args, options) => {
      const updates = decodeRefCommands(args, options?.stdin);
      if (injections === 0 && updates.some(command => command.kind === 'update' && command.ref === ref)) {
        await realExec(file, args, options);
        injections++;
        throw new Error(`injected after retained publish candidate: ${operationId}`);
      }
      return realExec(file, args, options);
    };
    return {
      exec,
      injections: () => injections,
      retained: () => versionGit(repositoryDir(), 'rev-parse', ref),
    };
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
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) {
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
      const updated = operationRecordForUpdate(args, options?.stdin);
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

  it('真实 operation.lock 的 noChange 终态重试有界且不虚构 conflict', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'operation-lock-begin', base });
    const saved = await store.save({ workspaceId: ws.id, operationId: 'operation-lock-save', message: 'no change' });
    const operation = 'operation-lock-publish';
    const ref = operationRef(operation);
    const lockPath = path.join(repositoryDir(), '.git', ...`${ref}.lock`.split('/'));
    let hits = 0;
    const exec: Exec = async (file, args, options) => {
      const updated = operationRecordForUpdate(args, options?.stdin);
      if (updated?.kind === 'publish' && updated.operationId === operation &&
          updated.data.status === 'completed') {
        hits++;
        if (hits === 1) fsSync.writeFileSync(lockPath, 'held operation receipt lock\n');
      }
      return realExec(file, args, options);
    };
    const failing = await makeStore(exec);

    await expect(failing.publish(input(operation, saved))).resolves.toEqual({ kind: 'busy', operationId: operation });
    expect(hits).toBe(3);
    expect(published()).toBe(base);
    expect((await readPublishData(operation)).status).toBe('prepared');
    expect((await readPublishData(operation)).result).toBeUndefined();
  });

  it('D: twin publishers both retain the applied version while completed-record confirmation keeps failing', async () => {
    const setup = await makeStore();
    const base = await setup.readPublished();
    const candidateVersion = await candidate(setup, base, 'confirmed-twin');
    const operation = 'confirmed-twin-publish';
    const request = input(operation, candidateVersion);
    const armed = { value: false };
    const aFailure = failingOperationConfirmation(repositoryDir(), operation, 'A', armed);
    const bFailure = failingOperationConfirmation(repositoryDir(), operation, 'B', armed);
    const gate = deterministicGate();
    let aPublishedCas = 0;
    let bPublishedCas = 0;
    let bReceipts = 0;
    const execA: Exec = async (file, args, options) => {
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) {
        aPublishedCas++;
        gate.arrive();
        await gate.released;
      }
      return realExec(file, args, options);
    };
    const execB: Exec = async (file, args, options) => {
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) bPublishedCas++;
      const updated = operationRecordForUpdate(args, options?.stdin);
      if (updated?.kind === 'publish' && updated.operationId === operation && updated.data.status === 'completed') {
        const result = await realExec(file, args, options);
        bReceipts++;
        armed.value = true;
        return result;
      }
      return realExec(file, args, options);
    };
    const a = await makeStore(execA, aFailure.fs);
    const b = await makeStore(execB, bFailure.fs);
    const pendingA = a.publish(request).catch((caught: unknown) => caught);
    let bOutcome: unknown;
    try {
      await gate.entered;
      bOutcome = await b.publish(request).catch((caught: unknown) => caught);
    } finally {
      gate.release();
    }
    const aOutcome = await pendingA;
    const version = published();

    expect(version).not.toBe(base);
    expect(aPublishedCas).toBe(1);
    expect(bPublishedCas).toBe(1);
    expect(bReceipts).toBe(1);
    expect(bOutcome).toMatchObject({
      kind: 'persistence_unconfirmed', cause: bFailure.cause,
      context: { stage: 'publish_receipt', operationId: operation, commit: { kind: 'applied', version } },
    });
    expect(bFailure.hits()).toBeGreaterThan(0);
    expect(aOutcome).toBeInstanceOf(VersionStoreError);
    if (!(aOutcome instanceof VersionStoreError)) throw new Error('A must retain its confirmation failure');
    expect(aOutcome).toMatchObject({
      kind: 'persistence_unconfirmed',
      context: { stage: 'publish_receipt', operationId: operation, commit: { kind: 'applied', version } },
    });
    const aggregate = aOutcome.cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    const reasons = (aggregate as AggregateError).errors as unknown[];
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toBeInstanceOf(ProcessExecError);
    expect(reasons[1]).toBeInstanceOf(VersionStoreError);
    expect((reasons[1] as VersionStoreError).cause).toBe(aFailure.cause);
    expect(aFailure.hits()).toBeGreaterThan(0);
    expect(published()).toBe(version);

    const beforeReadonlySyncs = aFailure.syncs();
    await expect(a.inspectOperation(operation)).resolves.toEqual({
      kind: 'publish', operationId: operation, status: 'completed',
      result: { kind: 'published', version }, metadata: `meta:${operation}`,
    });
    expect(aFailure.syncs()).toBe(beforeReadonlySyncs);

    armed.value = false;
    let replayPublishedCas = 0;
    const replayExec: Exec = async (file, args, options) => {
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) replayPublishedCas++;
      return realExec(file, args, options);
    };
    const reopened = await makeStore(replayExec);
    await expect(reopened.publish(request)).resolves.toEqual({ kind: 'published', version });
    expect(replayPublishedCas).toBe(0);
    expect(published()).toBe(version);
    expect(versionGit(repositoryDir(), 'show', `${version}:skills/a/SKILL.md`)).toBe('confirmed-twin');
  });

  it.each(['loose', 'packed-refs', 'gc'] as const)(
    'D: %s budget exhaustion confirms a concurrently completed record before adopting it',
    async storage => {
      const setup = await makeStore();
      const base = await setup.readPublished();
      const candidateVersion = await candidate(setup, base, `exhausted-${storage}`);
      const operation = `exhausted-${storage}-publish`;
      const request = input(operation, candidateVersion);
      const armed = { value: false };
      const failure = failingOperationConfirmation(repositoryDir(), operation, storage, armed);
      const gate = deterministicGate();
      const lockPath = path.join(repositoryDir(), '.git', 'refs', 'version', 'published.lock');
      fsSync.writeFileSync(lockPath, 'held published lock for budget exhaustion\n');
      let publishedCas = 0;
      let gateHits = 0;
      let gateUsed = false;
      const execA: Exec = async (file, args, options) => {
        if (decodeRefCommands(args, options?.stdin).some(command =>
          command.kind === 'update' && command.ref === 'refs/version/published')) publishedCas++;
        if (!gateUsed && publishedCas === 3 && args.includes('merge-base') && args.includes('--is-ancestor')) {
          gateUsed = true;
          try {
            return await realExec(file, args, options);
          } catch (cause) {
            gateHits++;
            gate.arrive();
            await gate.released;
            throw cause;
          }
        }
        return realExec(file, args, options);
      };
      const a = await makeStore(execA, failure.fs);
      const pendingA = a.publish(request).catch((caught: unknown) => caught);
      let bOutcome: PublishResult | undefined;
      try {
        await gate.entered;
        fsSync.rmSync(lockPath);
        bOutcome = await (await makeStore()).publish(request);
        if (storage === 'packed-refs') versionGit(repositoryDir(), 'pack-refs', '--all');
        if (storage === 'gc') versionGit(repositoryDir(), 'gc', '--prune=now');
        armed.value = true;
      } finally {
        gate.release();
        fsSync.rmSync(lockPath, { force: true });
      }
      const aOutcome = await pendingA;
      const version = published();

      expect(publishedCas).toBe(3);
      expect(gateHits).toBe(1);
      expect(bOutcome).toEqual({ kind: 'published', version });
      expect(aOutcome).toMatchObject({
        kind: 'persistence_unconfirmed', cause: failure.cause,
        context: { stage: 'publish_receipt', operationId: operation, commit: { kind: 'applied', version } },
      });
      expect(failure.hits()).toBeGreaterThan(0);
      expect((await readPublishData(operation)).result).toEqual({ kind: 'published', version });
      const beforeReadonlySyncs = failure.syncs();
      await expect(a.inspectOperation(operation)).resolves.toMatchObject({
        kind: 'publish', status: 'completed', result: { kind: 'published', version },
      });
      expect(failure.syncs()).toBe(beforeReadonlySyncs);
    },
  );

  it('E: public publish does not downgrade an unknown completed-record CAS after its publication was applied', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'unknown-public-receipt');
    const operation = 'unknown-public-receipt-publish';
    const failure = makeSignalFailure('unknown-public-receipt');
    let publishedCas = 0;
    let receiptCalls = 0;
    let receiptInjections = 0;
    let appliedVersion = '';
    let revisionAtInjection = '';
    const exec: Exec = async (file, args, options) => {
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) publishedCas++;
      const updated = operationRecordForUpdate(args, options?.stdin);
      if (updated?.kind === 'publish' && updated.operationId === operation && updated.data.status === 'completed') {
        receiptCalls++;
        if (receiptInjections === 0) {
          receiptInjections++;
          revisionAtInjection = versionGit(repositoryDir(), 'rev-parse', operationRef(operation));
          appliedVersion = published();
          advancePadding('real writer after public publication');
          throw failure.cause;
        }
      }
      return realExec(file, args, options);
    };
    const failing = await makeStore(exec);

    const error = await failing.publish(input(operation, candidateVersion)).catch((caught: unknown) => caught);

    expect(publishedCas).toBe(1);
    expect(receiptCalls).toBe(1);
    expect(receiptInjections).toBe(1);
    expect(appliedVersion).not.toBe('');
    expect(error).toBeInstanceOf(VersionStoreError);
    if (!(error instanceof VersionStoreError)) throw new Error('public publish must reject the unknown receipt CAS');
    expect(error).toMatchObject({
      kind: 'backend_failure',
      context: {
        stage: 'publish_receipt', operationId: operation,
        commit: { kind: 'applied', version: appliedVersion },
      },
    });
    expectRawSignalFailure(error, failure);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operation))).toBe(revisionAtInjection);
    expect((await readPublishData(operation)).status).toBe('prepared');
    const current = published();
    expect(current).not.toBe(appliedVersion);
    expect(actualParents(current)).toEqual([current, appliedVersion]);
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
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) {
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
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) throw original;
      if (args.includes('merge-base') && args.includes('--is-ancestor') && args.at(-1) === base) {
        throw observation;
      }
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
      const updated = operationRecordForUpdate(args, options?.stdin);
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
      if (firstCas && decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) {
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

  it('M：真实保留后/记录前故障，无并发时采用原候选并记录真实父', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'retained-solo');
    const operation = 'retained-solo-publish';
    const fault = crashAfterCandidateRetention(operation);
    const crashing = await makeStore(fault.exec);

    await expect(crashing.publish(input(operation, candidateVersion))).rejects.toBeDefined();
    expect(fault.injections()).toBe(1);
    const retained = fault.retained();
    expect(actualParents(retained)).toEqual([retained, base]);
    expect((await readPublishData(operation)).attempts).toEqual([]);
    expect(published()).toBe(base);

    const replayed = await store.publish(input(operation, candidateVersion));
    expect(replayed).toEqual({ kind: 'published', version: retained as VersionId });
    expect(published()).toBe(retained);
    expect(versionGit(repositoryDir(), 'show', `${retained}:skills/a/SKILL.md`)).toBe('retained-solo');
    const record = await readPublishData(operation);
    expect(record).toMatchObject({
      status: 'completed', attempts: [{ commit: retained, base }], result: replayed,
    });
    expectRealAttemptBases(record);
    expect(versionGit(repositoryDir(), 'rev-parse', publishCandidateRef(operation))).toBe(retained);
  });

  it('M：真实保留后/记录前故障，beta 先发布则旧 attempt 仅记录，重组后保留双字节', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateA = await candidate(store, base, 'retained-alpha', 'skills/a');
    const candidateB = await candidate(store, base, 'retained-beta', 'skills/b');
    const operation = 'retained-alpha-publish';
    const fault = crashAfterCandidateRetention(operation);
    const crashing = await makeStore(fault.exec);
    await expect(crashing.publish(input(operation, candidateA, 'skills/a'))).rejects.toBeDefined();
    expect(fault.injections()).toBe(1);
    const retained = fault.retained();
    expect(actualParents(retained)).toEqual([retained, base]);

    const beta = await store.publish(input('retained-beta-publish', candidateB, 'skills/b'));
    expect(beta.kind).toBe('published');
    const betaHead = published();
    expect(betaHead).not.toBe(base);
    const replayed = await store.publish(input(operation, candidateA, 'skills/a'));

    expect(replayed.kind).toBe('published');
    expect(replayed.kind === 'published' && replayed.version).not.toBe(retained);
    const finalHead = published();
    expect(actualParents(finalHead)).toEqual([finalHead, betaHead]);
    expect(versionGit(repositoryDir(), 'show', `${finalHead}:skills/a/SKILL.md`)).toBe('retained-alpha');
    expect(versionGit(repositoryDir(), 'show', `${finalHead}:skills/b/SKILL.md`)).toBe('retained-beta');
    expect(versionGit(repositoryDir(), 'show', `${retained}:skills/a/SKILL.md`)).toBe('retained-alpha');
    const record = await readPublishData(operation);
    expect(record.attempts).toHaveLength(2);
    expect(record.attempts[0]).toEqual({ commit: retained, base });
    expect(record.attempts[1]).toEqual({ commit: finalHead, base: betaHead });
    expectRealAttemptBases(record);
    expect(actualParents(retained)).toEqual([retained, base]);
  });

  it('M：真实保留后/记录前故障，另一操作先发布 alpha 则冲突且原候选可读', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const original = await candidate(store, base, 'retained-original', 'skills/a');
    const winner = await candidate(store, base, 'retained-winner', 'skills/a');
    const operation = 'retained-original-publish';
    const fault = crashAfterCandidateRetention(operation);
    const crashing = await makeStore(fault.exec);
    await expect(crashing.publish(input(operation, original))).rejects.toBeDefined();
    expect(fault.injections()).toBe(1);
    const retained = fault.retained();

    const other = await store.publish(input('retained-winner-publish', winner));
    expect(other.kind).toBe('published');
    const winnerHead = published();
    const replayed = await store.publish(input(operation, original));

    expect(replayed).toEqual({
      kind: 'conflict', current: winnerHead as VersionId, retainedCandidate: original,
    });
    expect(published()).toBe(winnerHead);
    expect(versionGit(repositoryDir(), 'show', `${winnerHead}:skills/a/SKILL.md`)).toBe('retained-winner');
    expect(versionGit(repositoryDir(), 'show', `${retained}:skills/a/SKILL.md`)).toBe('retained-original');
    expect(versionGit(repositoryDir(), 'rev-parse', publishCandidateRef(operation))).toBe(retained);
    expect(actualParents(retained)).toEqual([retained, base]);
    expect((await readPublishData(operation)).attempts).toEqual([]);
  });

  it('M：同 ID 双实例采用真实保留候选，只发布日志选定 attempt', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'retained-twin');
    const operation = 'retained-twin-publish';
    const fault = crashAfterCandidateRetention(operation);
    const crashing = await makeStore(fault.exec);
    await expect(crashing.publish(input(operation, candidateVersion))).rejects.toBeDefined();
    expect(fault.injections()).toBe(1);
    const retained = fault.retained();

    const entered = deferred();
    const release = deferred();
    let aPublishedCas = 0;
    let aAdoptions = 0;
    let bAdoptions = 0;
    const ref = publishCandidateRef(operation);
    const execA: Exec = async (file, args, options) => {
      if (args.includes(ref)) aAdoptions++;
      const updated = operationRecordForUpdate(args, options?.stdin);
      if (updated?.kind === 'publish' && updated.operationId === operation
        && updated.data.status === 'prepared' && updated.data.attempts.length === 1) {
        entered.resolve();
        await release.promise;
      }
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) aPublishedCas++;
      return realExec(file, args, options);
    };
    const execB: Exec = async (file, args, options) => {
      if (args.includes(ref)) bAdoptions++;
      return realExec(file, args, options);
    };
    const a = await makeStore(execA);
    const b = await makeStore(execB);
    const pendingA = a.publish(input(operation, candidateVersion));
    let resultB: PublishResult;
    try {
      await entered.promise;
      resultB = await b.publish(input(operation, candidateVersion));
    } finally {
      release.resolve();
    }
    const resultA = await pendingA;

    expect(resultA).toEqual(resultB);
    expect(resultA).toEqual({ kind: 'published', version: retained as VersionId });
    expect(aPublishedCas).toBe(0);
    expect(aAdoptions).toBe(1);
    expect(bAdoptions).toBe(1);
    expect(published()).toBe(retained);
    const record = await readPublishData(operation);
    expect(record.attempts).toEqual([{ commit: retained, base }]);
    expectRealAttemptBases(record);
    expect(versionGit(repositoryDir(), 'show', `${retained}:skills/a/SKILL.md`)).toBe('retained-twin');
  });

  it('M：多父真实保留候选在记录前判 record_corrupt，不删除或改写候选', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'corrupt-multiple-parents');
    const operation = 'corrupt-multiple-parents-publish';
    const tree = versionGit(repositoryDir(), 'rev-parse', `${base}^{tree}`);
    const otherParent = versionGit(repositoryDir(), 'commit-tree', tree, '-p', base, '-m', 'other parent');
    const corrupt = versionGit(repositoryDir(), 'commit-tree', tree,
      '-p', base, '-p', otherParent, '-m', 'corrupt retained candidate');
    versionGit(repositoryDir(), 'update-ref', publishCandidateRef(operation), corrupt,
      '0000000000000000000000000000000000000000');

    const error = await store.publish(input(operation, candidateVersion)).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'record_corrupt' });
    expect((error as VersionStoreError).context.evidence.join('\n')).toContain(`commit=${corrupt}`);
    expect(published()).toBe(base);
    expect((await readPublishData(operation)).attempts).toEqual([]);
    expect(versionGit(repositoryDir(), 'rev-parse', publishCandidateRef(operation))).toBe(corrupt);
    expect(actualParents(corrupt)).toEqual([corrupt, base, otherParent]);
    expect(versionGit(repositoryDir(), 'cat-file', '-t', corrupt)).toBe('commit');
  });

  it('M：错树真实保留候选按真实 base 重组核对并拒绝', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'corrupt-wrong-tree');
    const operation = 'corrupt-wrong-tree-publish';
    const baseTree = versionGit(repositoryDir(), 'rev-parse', `${base}^{tree}`);
    const corrupt = versionGit(repositoryDir(), 'commit-tree', baseTree,
      '-p', base, '-m', 'wrong tree retained candidate');
    versionGit(repositoryDir(), 'update-ref', publishCandidateRef(operation), corrupt,
      '0000000000000000000000000000000000000000');

    const error = await store.publish(input(operation, candidateVersion)).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'record_corrupt' });
    const evidence = (error as VersionStoreError).context.evidence.join('\n');
    expect(evidence).toContain(`commit=${corrupt}`);
    expect(evidence).toContain(`base=${base}`);
    expect(evidence).toContain(`actualTree=${baseTree}`);
    expect(published()).toBe(base);
    expect((await readPublishData(operation)).attempts).toEqual([]);
    expect(versionGit(repositoryDir(), 'rev-parse', publishCandidateRef(operation))).toBe(corrupt);
    expect(versionGit(repositoryDir(), 'cat-file', '-t', corrupt)).toBe('commit');
  });

  it('M：已有 attempt 记录 base 与真实父不符时拒绝且不自动修正', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'corrupt-attempt-base');
    const operation = 'corrupt-attempt-base-publish';
    expect((await store.publish(input(operation, candidateVersion))).kind).toBe('published');
    const appliedCommit = published();
    const fact = await readOperationFact(repositoryDir(), operation);
    if (fact.record.kind !== 'publish') throw new Error('publish fixture expected');
    await replaceOperationFact(repositoryDir(), fact, {
      ...fact.record,
      data: {
        ...fact.record.data, status: 'prepared', result: undefined,
        attempts: [{ commit: appliedCommit, base: candidateVersion }],
      },
    });

    const error = await store.inspectOperation(operation).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'record_corrupt' });
    const evidence = (error as VersionStoreError).context.evidence.join('\n');
    expect(evidence).toContain(`commit=${appliedCommit}`);
    expect(evidence).toContain(`recordedBase=${candidateVersion}`);
    expect(evidence).toContain(`actualBase=${base}`);
    expect((await readPublishData(operation)).attempts).toEqual([
      { commit: appliedCommit, base: candidateVersion },
    ]);
    expect(published()).toBe(appliedCommit);
  });

  it('M：已有 attempt 多父拒绝，先前已知 applied 事实保留在错误上下文', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'corrupt-attempt-parents');
    const operation = 'corrupt-attempt-parents-publish';
    expect((await store.publish(input(operation, candidateVersion))).kind).toBe('published');
    const appliedCommit = published();
    const tree = versionGit(repositoryDir(), 'rev-parse', `${base}^{tree}`);
    const otherParent = versionGit(repositoryDir(), 'commit-tree', tree, '-p', base, '-m', 'other parent');
    const multiple = versionGit(repositoryDir(), 'commit-tree', tree,
      '-p', base, '-p', otherParent, '-m', 'multiple parents');
    const fact = await readOperationFact(repositoryDir(), operation);
    if (fact.record.kind !== 'publish') throw new Error('publish fixture expected');
    await replaceOperationFact(repositoryDir(), fact, {
      ...fact.record,
      data: {
        ...fact.record.data, status: 'prepared', result: undefined,
        attempts: [{ commit: appliedCommit, base }, { commit: multiple, base }],
      },
    });

    const error = await store.inspectOperation(operation).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      kind: 'record_corrupt', context: { commit: { kind: 'applied', version: appliedCommit } },
    });
    expect((error as VersionStoreError).context.evidence.join('\n')).toContain(`commit=${multiple}`);
    expect(published()).toBe(appliedCommit);
  });

  it('M：candidate prefix 查询非确定缺席时保留原错误，不静默删除目录', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const candidateVersion = await candidate(store, base, 'prefix-io');
    const cause = new ProcessExecError({
      message: 'prefix I/O failed', output: 'fatal: prefix I/O failed', exitCode: 128,
    });
    let injections = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('rev-parse') && args.includes(`${candidateVersion}:skills/a`)) {
        injections++;
        throw cause;
      }
      return realExec(file, args, options);
    };
    const failing = await makeStore(exec);
    const operation = 'prefix-io-publish';

    const error = await failing.publish(input(operation, candidateVersion)).catch((caught: unknown) => caught);
    expect(injections).toBe(1);
    expect(error).toMatchObject({ kind: 'backend_failure', cause });
    expect(published()).toBe(base);
    expect((await readPublishData(operation)).attempts).toEqual([]);
    expect(versionGit(repositoryDir(), 'show', `${candidateVersion}:skills/a/SKILL.md`)).toBe('prefix-io');
  });

  it('同操作发布已生效，旧观察者不能写成完成冲突', async () => {
    const setup = await makeStore();
    const base = await setup.readPublished();
    const version = await candidate(setup, base, 'guard-race');
    const request = input('guard-race-publish', version);
    const beforeCas = deferred(), allowCas = deferred();
    const afterCas = deferred(), allowReceipt = deferred();
    const sawOld = deferred(), allowOld = deferred();
    let aHits = 0, bHits = 0, bArmed = true;
    const execA: Exec = async (file, args, options) => {
      const commands = decodeRefCommands(args, options?.stdin);
      if (commands.some(command => command.kind === 'update' &&
          command.ref === 'refs/version/published')) {
        aHits++;
        beforeCas.resolve();
        await allowCas.promise;
        const result = await realExec(file, args, options);
        afterCas.resolve();
        await allowReceipt.promise;
        return result;
      }
      return realExec(file, args, options);
    };
    const execB: Exec = async (file, args, options) => {
      if (bArmed && args.includes('merge-base') && args.includes('--is-ancestor') &&
          args.at(-1) === base) {
        bArmed = false;
        try { return await realExec(file, args, options); }
        catch (cause) {
          if (!(cause instanceof ProcessExecError) || cause.exitCode !== 1) throw cause;
          bHits++;
          sawOld.resolve();
          await allowOld.promise;
          throw cause;
        }
      }
      return realExec(file, args, options);
    };
    const a = await makeStore(execA), b = await makeStore(execB);
    let pendingA: ReturnType<VersionStore['publish']> | undefined;
    let pendingB: ReturnType<VersionStore['publish']> | undefined;
    try {
      pendingA = a.publish(request);
      await beforeCas.promise;
      pendingB = b.publish(request);
      await sawOld.promise;
      allowCas.resolve();
      await afterCas.promise;
      const applied = published();
      allowOld.resolve();
      const resultB = await pendingB;
      allowReceipt.resolve();
      const resultA = await pendingA;
      expect(aHits).toBe(1);
      expect(bHits).toBe(1);
      expect(resultA).toEqual({ kind: 'published', version: applied });
      expect(resultB).toEqual(resultA);
      const fact = await readOperationFact(repositoryDir(), request.operationId);
      expect(fact.record).toMatchObject({ kind: 'publish', data: {
        status: 'completed', result: { kind: 'published', version: applied },
      } });
      expect(published()).toBe(applied);
      expect(versionGit(repositoryDir(), 'show', `${applied}:skills/a/SKILL.md`))
        .toBe('guard-race');
    } finally {
      allowCas.resolve(); allowReceipt.resolve(); allowOld.resolve();
      await Promise.allSettled([pendingA, pendingB]);
    }
  });

  it('终态先选定时，持旧 operation revision 的发布不能应用', async () => {
    const setup = await makeStore();
    const base = await setup.readPublished();
    const version = await candidate(setup, base, 'terminal-first');
    const request = input('terminal-first-publish', version);
    const beforeCas = deferred(), allowCas = deferred();
    let hits = 0;
    const execA: Exec = async (file, args, options) => {
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) {
        hits++;
        beforeCas.resolve();
        await allowCas.promise;
      }
      return realExec(file, args, options);
    };
    const a = await makeStore(execA);
    let pending: ReturnType<VersionStore['publish']> | undefined;
    try {
      pending = a.publish(request);
      await beforeCas.promise;
      const selected = await readOperationFact(repositoryDir(), request.operationId);
      if (selected.record.kind !== 'publish') throw new Error('publish fixture expected');
      const terminal = await makeOperationJournal(repositoryDir()).replaceIfRef(selected, {
        ...selected.record,
        data: {
          ...selected.record.data, status: 'completed',
          result: { kind: 'conflict', current: base, retainedCandidate: version },
        },
      }, { ref: 'refs/version/published', expected: base });
      expect(terminal.kind).toBe('written');
      allowCas.resolve();
      await expect(pending).resolves.toEqual({
        kind: 'conflict', current: base, retainedCandidate: version,
      });
      expect(hits).toBe(1);
      expect(published()).toBe(base);
      expect(await readOperationFact(repositoryDir(), request.operationId)).toEqual(terminal.head);
      expect(versionGit(repositoryDir(), 'cat-file', '-t', version)).toBe('commit');
    } finally {
      allowCas.resolve();
      if (pending !== undefined) await Promise.allSettled([pending]);
    }
  });

  it('completed conflict 与已应用 attempt 矛盾时拒绝且不改写历史', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const version = await candidate(store, base, 'completed-conflict-applied');
    const operation = 'completed-conflict-applied-publish';
    await store.publish(input(operation, version));
    const applied = published();
    const fact = await readOperationFact(repositoryDir(), operation);
    if (fact.record.kind !== 'publish') throw new Error('publish fixture expected');
    await replaceOperationFact(repositoryDir(), fact, {
      ...fact.record,
      data: {
        ...fact.record.data, status: 'completed',
        result: { kind: 'conflict', current: base, retainedCandidate: version },
      },
    });

    for (const observed of [
      await store.inspectOperation(operation).catch((cause: unknown) => cause),
      await store.publish(input(operation, version)).catch((cause: unknown) => cause),
    ]) {
      expect(observed).toMatchObject({
        kind: 'record_corrupt', context: { commit: { kind: 'applied', version: applied } },
      });
    }
    expect(published()).toBe(applied);
    expect((await readPublishData(operation)).result).toEqual({
      kind: 'conflict', current: base, retainedCandidate: version,
    });
    expect(versionGit(repositoryDir(), 'show', `${applied}:skills/a/SKILL.md`))
      .toBe('completed-conflict-applied');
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
      const updated = operationRecordForUpdate(args, options?.stdin);
      if (updated?.kind === 'publish' && updated.operationId === operation
        && updated.data.status === 'prepared' && updated.data.attempts.length === 1) {
        entered.resolve();
        await release.promise;
      }
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === 'refs/version/published')) aPublishedCas++;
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
