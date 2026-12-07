/**
 * Phase 2319 Step G：一次捕获、候选应用与回执恢复。
 *
 * 所有业务提交都由真实 Git 完成；注入只落在 exec/audit 缝。覆盖同 ID
 * 双实例、不同 save 的 index 隔离、noChange 竞争和每个持久化故障窗口。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import type { OperationRecord } from '../../../src/foundation/version-store/operation-records.js';
import {
  VersionStoreError,
  type EditWorkspace,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { decodeRefCommands, readOperationFact, versionGit } from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

type Exec = typeof realExec;
type ExecOptions = Parameters<Exec>[2];
type Audit = ReturnType<typeof makeAudit>['audit'];

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function workspaceRef(workspaceId: string): string {
  return `refs/version/workspaces/${workspaceId}`;
}

function saveIndex(options: ExecOptions, workspaceId: string): string | undefined {
  const index = options.env?.GIT_INDEX_FILE;
  return index?.includes(`${path.sep}save-${workspaceId}-`) ? index : undefined;
}

function operationRecordForUpdate(args: readonly string[], stdin?: string): OperationRecord | undefined {
  const update = decodeRefCommands(args, stdin).find(command =>
    command.kind === 'update' && command.ref.startsWith('refs/version/operations/'));
  if (update?.next === undefined) return undefined;
  const gitDir = args[args.indexOf('--git-dir') + 1];
  const raw = execFileSync('git', [
    '--git-dir', gitDir, 'cat-file', 'blob', `${update.next}:record.json`,
  ], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  return JSON.parse(raw) as OperationRecord;
}

describe.skipIf(!gitAvailable)('VersionStore 保存事实（Phase 2319 Step G）', () => {
  let tmpDir: string;

  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-save-facts-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');

  async function makeStore(exec: Exec = realExec, audit?: Audit, fs?: FileSystem): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: fs ?? new NodeFileSystem({ baseDir: repositoryDir() }),
      audit: audit ?? makeAudit().audit,
      openMode: 'create-if-absent',
    }, exec);
  }

  async function beginWorkspace(content = 'v1\n'): Promise<{
    store: VersionStore; base: VersionId; ws: EditWorkspace; file: string;
  }> {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'fixture-begin', base });
    const file = path.join(ws.path, 'skills', 'a', 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, content);
    return { store, base, ws, file };
  }

  async function exportedBytes(store: VersionStore, version: VersionId, name: string): Promise<Buffer> {
    const destination = path.join(tmpDir, name);
    await store.exportVersion(version, 'skills', destination);
    return fsSync.readFileSync(path.join(destination, 'a', 'SKILL.md'));
  }

  it('保存后工作区改写不会改变同 operationId 的版本或导出字节', async () => {
    const { store, ws, file } = await beginWorkspace('first\n');
    const input = { workspaceId: ws.id, operationId: 'stable-save', message: 'stable' };
    const first = await store.save(input);
    fsSync.writeFileSync(file, 'late rewrite\n');

    const reopened = await makeStore();
    expect(await reopened.save(input)).toBe(first);
    expect((await exportedBytes(reopened, first, 'stable-export')).toString('utf8')).toBe('first\n');
    const fact = await readOperationFact(repositoryDir(), input.operationId);
    expect(fact.record.kind === 'save' && fact.record.data).toMatchObject({
      status: 'completed', version: first, candidate: first, noChange: false,
    });
    expect(versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(first);
  });

  it.each([
    { name: 'changed', noChange: false, initial: 'captured bytes\n' },
    { name: 'noChange', noChange: true, initial: '' },
  ] as const)(
    'L: $name completed save 重放持续确认原记录，恢复后零重写且不捕获新字节',
    async variant => {
      const { base, ws, file } = await beginWorkspace(variant.initial);
      if (variant.noChange) fsSync.rmSync(file);
      const operationId = `durable-replay-save-${variant.name}`;
      const input = { workspaceId: ws.id, operationId, message: 'durable replay' };
      const durabilityError = Object.assign(new Error(`injected ${variant.name} receipt fsync failure`), { code: 'EIO' });
      const state = { enabled: true, hits: 0 };
      const target = new NodeFileSystem({ baseDir: repositoryDir() });
      const refPath = path.join('.git', ...operationRef(operationId).split('/'));
      const failingFs = new Proxy(target, {
        get(object, property, receiver) {
          if (property === 'syncSync') {
            return (rel: string): void => {
              if (state.enabled && rel === refPath) {
                const revision = object.readSync(rel).trim();
                const raw = versionGit(repositoryDir(), 'cat-file', 'blob', `${revision}:record.json`);
                const record = JSON.parse(raw) as OperationRecord;
                if (record.kind === 'save' && record.data.status === 'completed') {
                  state.hits++;
                  throw durabilityError;
                }
              }
              object.syncSync(rel);
            };
          }
          const value = Reflect.get(object, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
      const failing = await makeStore(realExec, undefined, failingFs);
      const firstError = await failing.save(input).catch((caught: unknown) => caught);
      const version = versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id)) as VersionId;
      const original = await readOperationFact(repositoryDir(), operationId);

      expect(firstError).toMatchObject({
        kind: 'persistence_unconfirmed', cause: durabilityError,
        context: { stage: 'save_receipt', operationId, commit: { kind: 'applied', version } },
      });
      expect(state.hits).toBe(1);
      expect(original.record.kind === 'save' && original.record.data).toMatchObject({
        status: 'completed', version, noChange: variant.noChange,
      });
      fsSync.writeFileSync(file, 'late bytes must not be recaptured\n');

      const stillFailing = await makeStore(realExec, undefined, failingFs);
      const secondError = await stillFailing.save(input).catch((caught: unknown) => caught);
      expect(secondError).toMatchObject({
        kind: 'persistence_unconfirmed', cause: durabilityError,
        context: { stage: 'save_receipt', operationId, commit: { kind: 'applied', version } },
      });
      expect(state.hits).toBe(2);
      expect(await readOperationFact(repositoryDir(), operationId)).toEqual(original);

      state.enabled = false;
      const mutations = { hashObject: 0, mktree: 0, commitTree: 0, updateRef: 0, worktreeAdd: 0, captureAdd: 0 };
      const replayExec: Exec = async (fileToRun, args, options) => {
        if (args.includes('hash-object')) mutations.hashObject++;
        if (args.includes('mktree')) mutations.mktree++;
        if (args.includes('commit-tree')) mutations.commitTree++;
        if (args.includes('update-ref')) mutations.updateRef++;
        if (args.includes('worktree') && args.includes('add')) mutations.worktreeAdd++;
        if (saveIndex(options, ws.id) !== undefined && args.includes('add')) mutations.captureAdd++;
        return realExec(fileToRun, args, options);
      };
      const replayed = await makeStore(replayExec, undefined, failingFs);
      await expect(replayed.save(input)).resolves.toBe(version);

      expect(mutations).toEqual({
        hashObject: 0, mktree: 0, commitTree: 0, updateRef: 0, worktreeAdd: 0, captureAdd: 0,
      });
      expect(state.hits).toBe(2);
      expect(await readOperationFact(repositoryDir(), operationId)).toEqual(original);
      expect(versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(version);
      if (variant.noChange) {
        expect(version).toBe(base);
      } else {
        expect((await exportedBytes(replayed, version, `durable-replay-${variant.name}`)).toString('utf8'))
          .toBe(variant.initial);
      }
    },
  );

  for (const barrier of ['capture', 'workspace', 'receipt'] as const) {
    it(`同 ID 双实例 ${barrier} 屏障：采用同一事实且 prepared 不覆盖 completed`, async () => {
      const { ws } = await beginWorkspace('shared\n');
      const entered = deferred();
      const release = deferred();
      let aAdd = 0;
      let bAdd = 0;
      const input = { workspaceId: ws.id, operationId: `twin-${barrier}`, message: 'twin' };

      const execA: Exec = async (file, args, options) => {
        if (saveIndex(options, ws.id) !== undefined && args.includes('add')) aAdd++;
        if (barrier === 'capture' && saveIndex(options, ws.id) !== undefined && args.includes('write-tree')) {
          const result = await realExec(file, args, options);
          entered.resolve();
          await release.promise;
          return result;
        }
        if (barrier === 'workspace' && decodeRefCommands(args, options?.stdin).some(command =>
          command.kind === 'update' && command.ref === workspaceRef(ws.id))) {
          entered.resolve();
          await release.promise;
        }
        const updated = barrier === 'receipt' ? operationRecordForUpdate(args, options?.stdin) : undefined;
        if (updated?.kind === 'save' && updated.data.status === 'completed') {
          entered.resolve();
          await release.promise;
        }
        return realExec(file, args, options);
      };
      const execB: Exec = async (file, args, options) => {
        if (saveIndex(options, ws.id) !== undefined && args.includes('add')) bAdd++;
        return realExec(file, args, options);
      };
      const storeA = await makeStore(execA);
      const storeB = await makeStore(execB);
      const pendingA = storeA.save(input);
      await entered.promise;
      const pendingB = storeB.save(input);
      let versionB: VersionId;
      try {
        versionB = await pendingB;
      } finally {
        release.resolve();
      }
      const versionA = await pendingA;

      expect(versionA).toBe(versionB);
      expect(aAdd).toBe(1);
      expect(aAdd + bAdd).toBe(barrier === 'capture' ? 2 : 1);
      expect(versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(versionA);
      const fact = await readOperationFact(repositoryDir(), input.operationId);
      expect(fact.record.kind === 'save' && fact.record.data.status).toBe('completed');
      expect(fact.record.kind === 'save' && fact.record.data.version).toBe(versionA);
    });
  }

  it('不同 save 使用带 workspace/opHash/UUID 的独立 index，分支 CAS 只有一个胜者', async () => {
    const { ws } = await beginWorkspace('contended\n');
    const bothEntered = deferred();
    const release = deferred();
    const indexes: Record<string, string | undefined> = { A: undefined, B: undefined };
    let entered = 0;
    const makeBarrierExec = (label: 'A' | 'B'): Exec => async (file, args, options) => {
      const index = saveIndex(options, ws.id);
      if (index !== undefined && args.includes('add')) {
        indexes[label] = index;
        entered++;
        if (entered === 2) bothEntered.resolve();
        await release.promise;
      }
      return realExec(file, args, options);
    };
    const storeA = await makeStore(makeBarrierExec('A'));
    const storeB = await makeStore(makeBarrierExec('B'));
    const pending = Promise.allSettled([
      storeA.save({ workspaceId: ws.id, operationId: 'race-A', message: 'A' }),
      storeB.save({ workspaceId: ws.id, operationId: 'race-B', message: 'B' }),
    ]);
    await bothEntered.promise;
    release.resolve();
    const results = await pending;

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(VersionStoreError);
    expect(rejected.reason).toMatchObject({ kind: 'save_conflict' });
    expect(indexes.A).toBeDefined();
    expect(indexes.B).toBeDefined();
    expect(indexes.A).not.toBe(indexes.B);
    expect(indexes.A).toContain(sha256(`save:${ws.id}:race-A`));
    expect(indexes.B).toContain(sha256(`save:${ws.id}:race-B`));
    expect(path.basename(indexes.A as string)).toMatch(/[0-9a-f-]{36}\.index$/);
    expect(path.basename(indexes.B as string)).toMatch(/[0-9a-f-]{36}\.index$/);
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/candidates/')
      .split('\n').filter(Boolean)).toHaveLength(2);
    // New saves never rewrite the legacy attempt namespace.
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/attempts/')).toBe('');
  });

  it('noChange 固定记录 baseTip：他方推进后不返回未捕获的新 tip', async () => {
    const { base, ws, file } = await beginWorkspace('');
    fsSync.rmSync(file); // start from the base tree; directories alone are not Git content
    const entered = deferred();
    const release = deferred();
    const blockReceipt: Exec = async (fileToRun, args, options) => {
      const updated = operationRecordForUpdate(args, options?.stdin);
      if (updated?.kind === 'save' && updated.operationId === 'noop-save' &&
        updated.data.status === 'completed') {
        entered.resolve();
        await release.promise;
      }
      return realExec(fileToRun, args, options);
    };
    const noopStore = await makeStore(blockReceipt);
    const writer = await makeStore();
    const pendingNoop = noopStore.save({ workspaceId: ws.id, operationId: 'noop-save', message: 'noop' });
    await entered.promise;

    fsSync.writeFileSync(file, 'other save\n');
    const other = await writer.save({ workspaceId: ws.id, operationId: 'other-save', message: 'other' });
    release.resolve();
    const noop = await pendingNoop;

    expect(noop).toBe(base);
    expect(noop).not.toBe(other);
    expect(versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(other);
    const fact = await readOperationFact(repositoryDir(), 'noop-save');
    expect(fact.record.kind === 'save' && fact.record.data).toMatchObject({
      status: 'completed', baseTip: base, version: base, noChange: true,
    });
  });

  const windows = [
    { name: 'capture', status: 'claimed', commit: 'not_applied', recovered: 'v2\n' },
    { name: 'captured-record', status: 'claimed', commit: 'unknown', recovered: 'v2\n' },
    { name: 'candidate-record', status: 'captured', commit: 'unknown', recovered: 'v1\n' },
    { name: 'workspace-before', status: 'candidate', commit: 'unknown', recovered: 'v1\n' },
    { name: 'workspace-after', status: 'candidate', commit: 'applied', recovered: 'v1\n' },
    { name: 'complete', status: 'candidate', commit: 'applied', recovered: 'v1\n' },
    { name: 'audit', status: 'completed', commit: 'applied', recovered: 'v1\n' },
  ] as const;

  for (const window of windows) {
    it(`${window.name} 故障保留原始原因/commit 事实，新实例恢复固定字节`, async () => {
      const { base, ws, file } = await beginWorkspace('v1\n');
      const operationId = `fault-${window.name}`;
      const input = { workspaceId: ws.id, operationId, message: 'fault' };
      const primary = new Error(`injected ${window.name}`) as Error & { exitCode?: number; output?: string };
      if (window.name === 'captured-record') {
        // Ordinary non-zero with an unchanged authority must not be mistaken for
        // a winner and must not trigger a second capture.
        primary.exitCode = 128;
        primary.output = primary.message;
      }
      let injections = 0;
      const { audit } = makeAudit();
      const failingAudit: Audit = {
        ...audit,
        write: (type, ...cols) => {
          if (type === VERSION_STORE_AUDIT_EVENTS.VERSION_SAVED) {
            injections++;
            throw primary;
          }
          audit.write(type, ...cols);
        },
      };
      const injectedExec: Exec = async (fileToRun, args, options) => {
        const index = saveIndex(options, ws.id);
        const updated = operationRecordForUpdate(args, options?.stdin);
        const branchCas = decodeRefCommands(args, options?.stdin).some(command =>
          command.kind === 'update' && command.ref === workspaceRef(ws.id));
        const matches =
          (window.name === 'capture' && index !== undefined && args.includes('add')) ||
          (window.name === 'captured-record' && updated?.kind === 'save' && updated.data.status === 'captured') ||
          (window.name === 'candidate-record' && updated?.kind === 'save' && updated.data.status === 'candidate') ||
          (window.name === 'workspace-before' && branchCas) ||
          (window.name === 'workspace-after' && branchCas) ||
          (window.name === 'complete' && updated?.kind === 'save' && updated.data.status === 'completed');
        if (matches) {
          injections++;
          if (window.name === 'workspace-after') await realExec(fileToRun, args, options);
          throw primary;
        }
        return realExec(fileToRun, args, options);
      };
      const failing = await makeStore(injectedExec, window.name === 'audit' ? failingAudit : undefined);
      const error = await failing.save(input).catch((caught: unknown) => caught);

      expect(injections).toBe(1);
      expect(error).toBeInstanceOf(VersionStoreError);
      const typed = error as VersionStoreError;
      expect(typed.kind).toBe('backend_failure');
      expect(typed.cause).toBe(primary);
      expect(typed.context.commit.kind).toBe(window.commit);
      if (window.commit === 'applied') {
        expect(typed.context.commit).toEqual({
          kind: 'applied',
          version: versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id)),
        });
      } else {
        expect(versionGit(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(base);
      }
      const stalled = await readOperationFact(repositoryDir(), operationId);
      expect(stalled.record.kind === 'save' && stalled.record.data.status).toBe(window.status);

      let legacyAttemptRef: string | undefined;
      let retainedCandidate: string | undefined;
      if (window.name === 'candidate-record') {
        const candidateRef = `refs/version/candidates/${sha256(operationId)}/save`;
        retainedCandidate = versionGit(repositoryDir(), 'rev-parse', candidateRef);
        legacyAttemptRef = `refs/version/attempts/save-${ws.id}-${sha256(`save:${ws.id}:${operationId}`).slice(0, 16)}`;
        versionGit(repositoryDir(), 'update-ref', legacyAttemptRef, base);
      }

      // Once captured/candidate/applied, late bytes must not enter the recovery.
      fsSync.writeFileSync(file, 'v2\n');
      const reopened = await makeStore();
      const recovered = await reopened.save(input);
      expect((await exportedBytes(reopened, recovered, `recover-${window.name}`)).toString('utf8'))
        .toBe(window.recovered);
      const completed = await readOperationFact(repositoryDir(), operationId);
      expect(completed.record.kind === 'save' && completed.record.data).toMatchObject({
        status: 'completed', version: recovered, noChange: false,
      });
      if (retainedCandidate !== undefined) {
        expect(recovered).toBe(retainedCandidate);
        expect(versionGit(repositoryDir(), 'rev-parse', `refs/version/candidates/${sha256(operationId)}/save`))
          .toBe(retainedCandidate);
        expect(versionGit(repositoryDir(), 'rev-parse', legacyAttemptRef as string)).toBe(base);
      }
    });
  }
});
