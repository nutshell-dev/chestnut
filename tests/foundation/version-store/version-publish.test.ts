/**
 * phase 1918 Step C：按路径条件发布（version-store publish）契约测试。
 *
 * 真实 Git 验证：
 * - 首发/常规发布：prepare 记录 → 私有 index 组合 → CAS 唯一提交点 → 完整结果记录
 * - 同 operationId 重放相同结果；输入漂移抛 invalid_argument
 * - 反向三项：同路径 loser 不覆盖 winner；不同路径 winner 不被整树覆盖；
 *   改后改回（ABA）仍按版本身份判冲突
 * - 屏障确定性并发：compose 后 CAS 交错，loser conflict 且候选可达（GC 后可读）
 * - busy：lock 竞争不归为语义冲突，记录保持 prepared，恢复后可续作成功
 */

import { describe, it, expect, beforeEach, afterEach, type TestContext } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import { createRequire } from 'node:module';
import * as fsSync from 'fs';
import * as path from 'path';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { VersionStoreError, type PublishResult, type VersionId, type VersionStore } from '../../../src/foundation/version-store/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import {
  createTrackedTempDir,
  cleanupTempDir,
  createScopedTempDirSync,
  getTrackedDirs,
  untrackTempDir,
} from '../../utils/temp.js';
import { RETENTION_RECORD_FILENAME, type RetentionScope } from '../../utils/resource-retention.js';
import { runChildProcess } from '../../utils/child-process.js';
import { reclaimStaleRunRoots } from '../../../.config/vitest-global-setup.js';
import {
  exec as defaultExec,
  execWithHandle,
  type ExecHandle,
  type ExecutionIdentity,
} from '../../../src/foundation/process-exec/index.js';
import { runPublishCase, type PublishCase } from '../snapshot/publish-case.js';
import { readOperationFact } from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
const INNER_RUNNER_TIMEOUT_MS = 8_000; // 100ms deliberate timeout plus Node/Vite startup and bounded disposition.
const INNER_TEST_TIMEOUT_MS = 100;
const INNER_DRAIN_MS = 50;
const STALE_RUN_ROOT_AGE_MS = 11 * 60 * 1_000;
const INNER_TIMEOUT_TITLE = 'Phase2260 deliberate runner timeout retains the publish case';
const parentRunRoot = process.env.CHESTNUT_RUN_ROOT;
let innerAbortObserved = false;
let innerAfterEachObserved = false;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

type Exec = typeof defaultExec;

interface Fixture {
  repositoryDir: string;
  workspaceParent: string;
  events: Array<[string, ...(string | number)[]]>;
  makeStore(exec?: Exec): Promise<VersionStore>;
  published(): string;
  pathRev(prefix: string): string | null;
  seed(prefix: string, files: Record<string, string>, opTag: string): Promise<{ published: string; pathRev: string }>;
  beginEdit(base: VersionId, opTag: string, files: Record<string, string>, exec?: Exec): Promise<{ workspaceId: string; candidate: VersionId }>;
}

interface InjectedFaultHost {
  readonly runRoot: string;
  readonly retention: RetentionScope;
}

function retentionRecords(runRoot: string): Array<Record<string, unknown>> {
  return fsSync.readFileSync(path.join(runRoot, RETENTION_RECORD_FILENAME), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

interface ScopeTaskEvidence {
  id: number;
  actor: 'body' | 'B' | 'exec';
  status: 'pending' | 'fulfilled' | 'rejected';
  identity?: ExecutionIdentity;
  termination?: { status: 'gone' | 'still_alive' | 'indeterminate' };
  error?: unknown;
}

function retainedScope(runRoot: string, scopeId: string): Record<string, unknown> {
  const retained = retentionRecords(runRoot).find(event => event.id === scopeId
    && event.type === 'scope_retained');
  if (retained === undefined) throw new Error(`Missing retained scope ${scopeId}`);
  return retained;
}

function resolveRetentionRef(value: unknown, root: Record<string, unknown>): unknown {
  if (typeof value !== 'object' || value === null || !('$ref' in value)) return value;
  const reference = (value as { $ref?: unknown }).$ref;
  if (typeof reference !== 'string' || !reference.startsWith('$.')) throw new Error('Malformed retention reference');
  let target: unknown = root;
  for (const key of reference.slice(2).split('.')) {
    if (typeof target !== 'object' || target === null) throw new Error(`Broken retention reference ${reference}`);
    target = Array.isArray(target)
      ? target[Number(key)]
      : (target as Record<string, unknown>)[key];
  }
  return target;
}

function retainedTasks(runRoot: string, scopeId: string): ScopeTaskEvidence[] {
  const retained = retainedScope(runRoot, scopeId);
  const evidence = retained.evidence;
  if (typeof evidence !== 'object' || evidence === null || !Array.isArray(
    (evidence as Record<string, unknown>).tasks,
  )) throw new Error(`Retained scope ${scopeId} has no task evidence`);
  const tasks = (evidence as { tasks: unknown[] }).tasks;
  for (const task of tasks) {
    if (typeof task !== 'object' || task === null || !('id' in task) || !('actor' in task) || !('status' in task)) {
      throw new Error('Malformed task evidence');
    }
  }
  return tasks.map(value => {
    const task = value as Record<string, unknown>;
    return {
      ...task,
      identity: resolveRetentionRef(task.identity, retained),
      termination: resolveRetentionRef(task.termination, retained),
    } as ScopeTaskEvidence;
  });
}

async function captureError(action: Promise<unknown>): Promise<unknown> {
  try { await action; } catch (error) { return error; }
  throw new Error('Expected the managed publish case to reject');
}

/** Only an asserted injected-fault host may be consumed; unexpected failures stay protected. */
async function withInjectedFaultHost<T>(run: (host: InjectedFaultHost) => Promise<T>): Promise<T> {
  const outer = createScopedTempDirSync('snapshot-publish-fault-host-');
  const runRoot = path.join(outer.dir, 'run-root');
  fsSync.mkdirSync(runRoot);
  process.env.CHESTNUT_RUN_ROOT = runRoot;
  let value: T;
  try {
    value = await run({ runRoot, retention: outer.retention });
  } catch (primary) {
    try { outer.retention.retain({ code: 'unexpected_test_failure', error: primary }); }
    catch (recording) { throw new AggregateError([primary, recording], 'Publish fault and host retention failed'); }
    throw primary;
  } finally {
    if (parentRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
    else process.env.CHESTNUT_RUN_ROOT = parentRunRoot;
  }
  for (const tracked of [...getTrackedDirs()]) {
    if (tracked === outer.dir || tracked.startsWith(`${outer.dir}${path.sep}`)) untrackTempDir(tracked);
  }
  fsSync.rmSync(outer.dir, { recursive: true, force: true });
  untrackTempDir(outer.dir);
  outer.retention.complete();
  return value;
}

describe.skipIf(!gitAvailable)('version-store 按路径条件发布（phase 1918 Step C）', () => {
  let tmpDir: string;
  let storeCounter = 0;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-store-c-');
    storeCounter = 0;
  });

  afterEach(async () => {
    if (process.env.CHESTNUT_PUBLISH_CASE_INNER_TIMEOUT === '1') innerAfterEachObserved = true;
    await cleanupTempDir(tmpDir);
  });

  async function makeFixture(options: { root?: string; exec?: Exec } = {}): Promise<Fixture> {
    const repositoryDir = path.join(options.root ?? tmpDir, 'repo');
    const workspaceParent = path.join(options.root ?? tmpDir, 'ws-parent');
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const { audit, events } = makeAudit();

    async function makeStore(exec: Exec | undefined = options.exec): Promise<VersionStore> {
      const fs = new NodeFileSystem({ baseDir: repositoryDir });
      return createGitVersionStore({ repositoryDir, workspaceParent, fs, audit, openMode: 'create-if-absent' }, exec ?? defaultExec);
    }

    // 每个fixture只初始化一个准备实例；显式makeStore仍创建独立发布者。
    const preparationStore = await makeStore();

    const fixture: Fixture = {
      repositoryDir,
      workspaceParent,
      events,
      makeStore,
      published: () => git(repositoryDir, 'rev-parse', 'refs/version/published'),
      pathRev: (prefix) => {
        const out = git(repositoryDir, 'rev-list', '--first-parent', '-n', '1', 'refs/version/published', '--', prefix);
        return out === '' ? null : out;
      },
      seed: async (prefix, files, opTag) => {
        const store = preparationStore;
        const base = fixture.published() as VersionId;
        const { candidate } = await fixture.beginEdit(base, opTag, files);
        const result = await store.publish({
          operationId: `${opTag}-publish`,
          candidate,
          prefix,
          expectedPathRevision: null,
          metadata: `seed ${opTag}`,
        });
        expect(result.kind).toBe('published');
        return { published: fixture.published(), pathRev: fixture.pathRev(prefix) as string };
      },
      beginEdit: async (base, opTag, files, exec) => {
        const s = exec === undefined ? preparationStore : await makeStore(exec);
        const ws = await s.begin({ operationId: `${opTag}-begin-${storeCounter++}`, base });
        for (const [rel, content] of Object.entries(files)) {
          const abs = path.join(ws.path, rel);
          fsSync.mkdirSync(path.dirname(abs), { recursive: true });
          fsSync.writeFileSync(abs, content);
        }
        const candidate = await s.save({ workspaceId: ws.id, operationId: `${opTag}-save`, message: `edit ${opTag}` });
        return { workspaceId: ws.id, candidate };
      },
    };
    return fixture;
  }

  interface ManagedRaceOptions {
    makeAExec?: () => Exec;
    beforeBBarrier?: () => void | Promise<void>;
    afterBBarrier?: () => void | Promise<void>;
    afterArrival?: () => void | Promise<void>;
    afterA?: () => void | Promise<void>;
    observeExec?: (file: string, args: readonly string[]) => void;
    onExecIdentity?: (identity: ExecutionIdentity) => void;
  }

  async function runManagedRace(owned: PublishCase, options: ManagedRaceOptions = {}): Promise<void> {
    const managedExec: Exec = async (file, args, execOptions) => {
      options.observeExec?.(file, args);
      return owned.exec(file, args, {
        ...execOptions,
        onExecutionIdentity(identity) {
          options.onExecIdentity?.(identity);
          execOptions.onExecutionIdentity?.(identity);
        },
      });
    };
    const f = await makeFixture({ root: owned.dir, exec: managedExec });
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-bar');
    const base = f.published();
    const barrierExec: Exec = async (file, args, execOptions) => {
      const m = args.indexOf('-m');
      if (args.includes('commit-tree') && m >= 0 && String(args[m + 1]).startsWith('publish ')) {
        await options.beforeBBarrier?.();
        await owned.pauseB();
        await options.afterBBarrier?.();
      }
      return managedExec(file, args, execOptions);
    };
    const storeA = await f.makeStore(options.makeAExec?.());
    const storeB = await f.makeStore(barrierExec);
    const { candidate: candA } = await f.beginEdit(base as VersionId, 'barA', { 'skills/a/SKILL.md': 'A\n' });
    const { candidate: candB } = await f.beginEdit(base as VersionId, 'barB', { 'skills/a/SKILL.md': 'B\n' });
    const inputA = {
      operationId: 'pub-barA', candidate: candA, prefix: 'skills/a',
      expectedPathRevision: pathRev as VersionId, metadata: 'A',
    };
    const inputB = {
      operationId: 'pub-barB', candidate: candB, prefix: 'skills/a',
      expectedPathRevision: pathRev as VersionId, metadata: 'B',
    };
    owned.startB(() => storeB.publish(inputB));
    try {
      await owned.waitForBArrival();
      await options.afterArrival?.();
      const rA = await storeA.publish(inputA);
      expect(rA.kind).toBe('published');
      await options.afterA?.();
    } finally {
      owned.releaseB();
    }
    const resultB = await owned.resultB();
    expect(resultB).toEqual({ kind: 'conflict', current: f.published() as VersionId, retainedCandidate: candB });
    expect(git(f.repositoryDir, 'show', `${f.published()}:skills/a/SKILL.md`)).toBe('A');
    const replay = await storeB.publish(inputB);
    expect(replay).toEqual(resultB);
  }

  for (const status of ['still_alive', 'indeterminate'] as const) {
    it(`G05 real VersionStore history preserves raw numeric ${status} termination`, async context => {
      await withInjectedFaultHost(async ({ runRoot }) => {
        const identity = { leaderPid: 12345, processGroupId: 12345 };
        const raw = Object.assign(new Error(`controlled ${status}`), {
          exitCode: 128,
          killed: true,
          output: 'controlled failure',
          termination: {
            status,
            trigger: 'abort',
            termSent: true,
            killSent: true,
            identity,
            ...(status === 'indeterminate' ? { reason: 'injected observation uncertainty' } : {}),
          },
        });
        const resource = createScopedTempDirSync(`snapshot-numeric-${status}-`);
        let armed = false;
        let converted: unknown;
        const error = await captureError(runPublishCase(context, resource, async owned => {
          const f = await makeFixture({ root: owned.dir, exec: owned.exec });
          const store = await f.makeStore();
          armed = true;
          try { await store.history('skills/a'); }
          catch (caught) { converted = caught; }
          expect(converted).not.toBe(raw);
          expect(converted).toMatchObject({ kind: 'backend_failure' });
        }, {
          startExec(file, args, execOptions) {
            if (armed && args.includes('log')) {
              const handle: ExecHandle = {
                identity,
                promise: Promise.reject(raw),
                detach() {},
                subscribeOutput() { return () => {}; },
                async terminate() { throw new Error('injected handle has no OS process'); },
              };
              return handle;
            }
            return execWithHandle(file, args, execOptions);
          },
          drainMs: 20,
        }));
        expect(error).toMatchObject({ message: 'Exec termination is not confirmed gone' });
        expect((error as Error).cause).toBe(raw);
        expect(fsSync.existsSync(resource.dir)).toBe(true);
        const tasks = retainedTasks(runRoot, resource.retention.id);
        const exec = tasks.find(task => task.identity?.leaderPid === identity.leaderPid);
        expect(exec).toMatchObject({
          status: 'rejected',
          identity,
          termination: { status },
        });
        expect(retentionRecords(runRoot).some(event => event.id === resource.retention.id
          && event.type === 'scope_completed')).toBe(false);
      });
    });
  }

  it('首发发布成功：ref 原子推进、parent=旧 published、候选子树进入、operation-id 入提交信息', async () => {
    const f = await makeFixture();
    const store = await f.makeStore();
    const base = f.published();
    const { candidate } = await f.beginEdit(base as VersionId, 'first', { 'skills/a/SKILL.md': 'v1\n' });

    const result = await store.publish({
      operationId: 'pub-first', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm',
    });
    expect(result).toEqual({ kind: 'published', version: f.published() as VersionId });
    expect(result.kind === 'published' && result.version !== base).toBe(true);

    const head = f.published();
    expect(git(f.repositoryDir, 'rev-parse', `${head}^`)).toBe(base);
    expect(git(f.repositoryDir, 'show', `${head}:skills/a/SKILL.md`)).toBe('v1');
    expect(git(f.repositoryDir, 'log', '-1', '--format=%B', head)).toContain('operation-id: pub-first');
    expect(f.pathRev('skills/a')).toBe(head);
    const fact = await readOperationFact(f.repositoryDir, 'pub-first');
    expect(fact.record.kind === 'publish' && fact.record.data.attempts).toEqual([{ commit: head, base }]);
    expect(f.events.some(([t]) => t === 'snapshot_version_published')).toBe(true);
  });

  it('幂等重放：同 operationId 同输入返回相同结果且不推进 ref；输入漂移抛 invalid_argument', async () => {
    const f = await makeFixture();
    const store = await f.makeStore();
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-a');
    const base = f.published();
    const { candidate } = await f.beginEdit(base as VersionId, 'replay', { 'skills/a/SKILL.md': 'v2\n' });

    const r1 = await store.publish({ operationId: 'pub-replay', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'm' });
    expect(r1.kind).toBe('published');
    const headAfterFirst = f.published();
    const r2 = await store.publish({ operationId: 'pub-replay', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'm' });
    expect(r2).toEqual(r1);
    expect(f.published()).toBe(headAfterFirst);

    const { candidate: other } = await f.beginEdit(base as VersionId, 'drift', { 'skills/a/SKILL.md': 'v3\n' });
    await expect(
      store.publish({ operationId: 'pub-replay', candidate: other, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'm' }),
    ).rejects.toMatchObject({ kind: 'invalid_argument' });
  });

  it('反向：同路径并发 loser 不覆盖 winner，冲突返回 current + retainedCandidate 且候选可达', async () => {
    const f = await makeFixture();
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-a2');
    const base = f.published();
    const storeA = await f.makeStore();
    const storeB = await f.makeStore();
    const { candidate: candA } = await f.beginEdit(base as VersionId, 'raceA', { 'skills/a/SKILL.md': 'A\n' });
    const { candidate: candB } = await f.beginEdit(base as VersionId, 'raceB', { 'skills/a/SKILL.md': 'B\n' });

    const rA = await storeA.publish({ operationId: 'pub-raceA', candidate: candA, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'A' });
    expect(rA.kind).toBe('published');
    const rB = await storeB.publish({ operationId: 'pub-raceB', candidate: candB, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'B' });

    expect(rB).toEqual({ kind: 'conflict', current: f.published() as VersionId, retainedCandidate: candB });
    // loser 不覆盖 winner
    expect(git(f.repositoryDir, 'show', `${f.published()}:skills/a/SKILL.md`)).toBe('A');
    // 冲突候选以可达 ref 保留（不靠 reflog）：GC 后仍可读
    git(f.repositoryDir, 'gc', '--prune=now');
    expect(git(f.repositoryDir, 'show', `${candB}:skills/a/SKILL.md`)).toBe('B');
    expect(f.events.some(([t]) => t === 'snapshot_version_publish_conflict')).toBe(true);
  });

  it('屏障确定性并发：B 在 CAS 前被 A 抢先 → B conflict；同 operationId 重放同一冲突结果', async context => {
    const resource = createScopedTempDirSync('snapshot-publish-case-');
    const value = await runPublishCase(context, resource, async owned => {
      await runManagedRace(owned);
      return 'managed-race';
    });
    expect(value).toBe('managed-race');
    expect(fsSync.existsSync(resource.dir)).toBe(false);
  });

  it('真实发布边界：B 提前失败立即传播，不等待 runner 超时', async context => {
    await withInjectedFaultHost(async ({ runRoot }) => {
      const primary = new Error('B Git failed before arrival');
      const resource = createScopedTempDirSync('snapshot-publish-early-b-');
      const error = await captureError(runPublishCase(context, resource, async owned => {
        await runManagedRace(owned, { beforeBBarrier() { throw primary; } });
      }));
      expect(error).toBeInstanceOf(VersionStoreError);
      expect((error as VersionStoreError).cause).toBe(primary);
      expect(fsSync.existsSync(resource.dir)).toBe(true);
      expect(retentionRecords(runRoot).some(event => event.code === 'test_failed')).toBe(true);
    });
  });

  for (const mode of ['publish', 'assertion'] as const) {
    it(`真实发布边界：A ${mode} 失败停止并收束 B`, async context => {
      await withInjectedFaultHost(async ({ runRoot }) => {
        const primary = new Error(`A ${mode} failed`);
        const resource = createScopedTempDirSync(`snapshot-publish-a-${mode}-`);
        const error = await captureError(runPublishCase(context, resource, async owned => {
          await runManagedRace(owned, {
            makeAExec: () => async (file, args, execOptions) => {
              const m = args.indexOf('-m');
              if (mode === 'publish' && args.includes('commit-tree') && m >= 0
                && String(args[m + 1]).startsWith('publish ')) throw primary;
              return owned.exec(file, args, execOptions);
            },
            async afterA() { if (mode === 'assertion') throw primary; },
          });
        }));
        const causes = error instanceof AggregateError ? error.errors : [error];
        const firstCause = causes[0] instanceof VersionStoreError ? causes[0].cause : causes[0];
        expect(firstCause).toBe(primary);
        if (error instanceof AggregateError) {
          expect(error.cause instanceof VersionStoreError ? error.cause.cause : error.cause).toBe(primary);
        }
        const tasks = retainedTasks(runRoot, resource.retention.id);
        expect(tasks.filter(task => task.status === 'pending')).toEqual([]);
        expect(['fulfilled', 'rejected']).toContain(tasks.find(task => task.actor === 'B')?.status);
        for (const task of tasks.filter(task => task.termination !== undefined)) {
          expect(task.termination?.status).toBe('gone');
        }
        expect(fsSync.existsSync(resource.dir)).toBe(true);
      });
  });
  }

  it('真实发布边界：A/B 双错保留两个原始 cause', async context => {
    await withInjectedFaultHost(async ({ runRoot }) => {
      const primary = new Error('A real Git injection failed');
      const secondary = new Error('B real Git injection failed');
      const resource = createScopedTempDirSync('snapshot-publish-double-fault-');
      let markBFaulted!: () => void;
      const bFaulted = new Promise<void>(resolve => { markBFaulted = resolve; });
      const error = await captureError(runPublishCase(context, resource, async owned => {
        await runManagedRace(owned, {
          makeAExec: () => async (file, args, execOptions) => {
            const m = args.indexOf('-m');
            if (args.includes('commit-tree') && m >= 0 && String(args[m + 1]).startsWith('publish ')) {
              owned.releaseB();
              await bFaulted;
              throw primary;
            }
            return owned.exec(file, args, execOptions);
          },
          afterBBarrier() { markBFaulted(); throw secondary; },
        });
      }));
      expect(error).toBeInstanceOf(AggregateError);
      const causes = (error as AggregateError).errors.map((cause: unknown) =>
        cause instanceof VersionStoreError ? cause.cause : cause);
      expect(causes).toContain(primary);
      expect(causes).toContain(secondary);
      expect(causes[0]).toBe(primary);
      const aggregateCause = (error as AggregateError).cause;
      expect(aggregateCause instanceof VersionStoreError ? aggregateCause.cause : aggregateCause).toBe(primary);
      const tasks = retainedTasks(runRoot, resource.retention.id);
      expect(tasks.filter(task => task.status === 'pending')).toEqual([]);
      expect(tasks.find(task => task.actor === 'B')?.status).toBe('rejected');
      expect(retentionRecords(runRoot).some(event => event.code === 'test_failed')).toBe(true);
    });
  });

  it('真实内部失败：已登记 Git 收到主因取消，停止后拒绝新进程', async context => {
    await withInjectedFaultHost(async ({ runRoot }) => {
      const primary = new Error('internal failure must cancel real Git');
      const resource = createScopedTempDirSync('snapshot-publish-internal-cancel-');
      const identities: ExecutionIdentity[] = [];
      let ownedCase: PublishCase | undefined;
      let observedProbe: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> | undefined;
      const error = await captureError(runPublishCase(context, resource, async owned => {
        ownedCase = owned;
        observedProbe = owned.exec('git', ['hash-object', '--stdin'], {
          cwd: owned.dir,
          onExecutionIdentity(identity) { identities.push(identity); },
        }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
        throw primary;
      }));
      expect(error).toBe(primary);
      expect(identities).toHaveLength(1);
      const probe = await observedProbe;
      expect(probe?.ok).toBe(false);
      if (probe?.ok === false) {
        expect(probe.error).toMatchObject({ termination: { status: 'gone', trigger: 'abort' } });
      }
      const tasks = retainedTasks(runRoot, resource.retention.id);
      const exec = tasks.find(task => task.actor === 'exec');
      expect(exec).toMatchObject({ status: 'rejected', identity: identities[0], termination: { status: 'gone' } });
      const refused = await captureError(ownedCase!.exec('git', ['status'], { cwd: resource.dir }));
      expect(refused).toBe(primary);
      expect(identities).toHaveLength(1);
    });
  });

  for (const stage of ['barrier', 'A', 'B'] as const) {
    it(`真实取消 ${stage}：有界终态且拒绝新进程`, async context => {
      await withInjectedFaultHost(async ({ runRoot }) => {
        const controller = new AbortController();
        const cancellation = new Error(`cancel at ${stage}`);
        const identities: ExecutionIdentity[] = [];
        let probeIdentity: ExecutionIdentity | undefined;
        let identityCountAtCancel = 0;
        const resource = createScopedTempDirSync(`snapshot-publish-cancel-${stage}-`);
        const managedContext: Pick<TestContext, 'signal' | 'onTestFinished'> = {
          signal: controller.signal,
          onTestFinished: context.onTestFinished,
        };
        const error = await captureError(runPublishCase(managedContext, resource, async owned => {
          const startProbe = (): ReturnType<typeof owned.exec> => owned.exec(
            'git', ['hash-object', '--stdin'],
            {
              cwd: owned.dir,
              onExecutionIdentity(identity) {
                probeIdentity = identity;
                identityCountAtCancel = identities.length + 1;
                controller.abort(cancellation);
              },
            },
          );
          await runManagedRace(owned, {
            onExecIdentity: identity => { identities.push(identity); },
            async afterArrival() {
              if (stage === 'barrier') {
                identityCountAtCancel = identities.length;
                controller.abort(cancellation);
              }
            },
            makeAExec: () => async (file, args, execOptions) => {
              const m = args.indexOf('-m');
              if (stage === 'A' && args.includes('commit-tree') && m >= 0
                && String(args[m + 1]).startsWith('publish ')) return startProbe();
              return owned.exec(file, args, execOptions);
            },
            async afterBBarrier() { if (stage === 'B') await startProbe(); },
          });
        }));
        expect(error).toBeDefined();
        expect(fsSync.existsSync(resource.dir)).toBe(true);
        if (stage === 'barrier') expect(probeIdentity).toBeUndefined();
        else {
          expect(probeIdentity).toBeDefined();
          const tasks = retainedTasks(runRoot, resource.retention.id);
          const probe = tasks.find(task => task.identity?.leaderPid === probeIdentity!.leaderPid);
          expect(probe).toMatchObject({ status: 'rejected', termination: { status: 'gone', trigger: 'abort' } });
          expect(retainedScope(runRoot, resource.retention.id).code).not.toBe('unconfirmed_process_group');
        }
        expect(identities.length + (probeIdentity === undefined ? 0 : 1)).toBe(identityCountAtCancel);
      });
  });
  }

  it('反向：不同路径 winner 不被整树覆盖——双方均发布，另一方子树原样保留', async () => {
    const f = await makeFixture();
    await f.seed('skills/a', { 'skills/a/SKILL.md': 'a0\n' }, 'seed-da');
    const { pathRev: revB0 } = await f.seed('skills/b', { 'skills/b/SKILL.md': 'b0\n' }, 'seed-db');
    const revA0 = f.pathRev('skills/a') as string;
    const base = f.published();

    const storeA = await f.makeStore();
    const storeB = await f.makeStore();
    expect(storeA).not.toBe(storeB);
    const { candidate: candA } = await f.beginEdit(base as VersionId, 'dpA', { 'skills/a/SKILL.md': 'a1\n' });
    const { candidate: candB } = await f.beginEdit(base as VersionId, 'dpB', { 'skills/b/SKILL.md': 'b1\n' });

    const rA = await storeA.publish({ operationId: 'pub-dpA', candidate: candA, prefix: 'skills/a', expectedPathRevision: revA0 as VersionId, metadata: 'A' });
    expect(rA.kind).toBe('published');
    // B 的路径基准未变（A 只动了 skills/a）→ 系统重试组合最新 tree 后发布
    const rB = await storeB.publish({ operationId: 'pub-dpB', candidate: candB, prefix: 'skills/b', expectedPathRevision: revB0 as VersionId, metadata: 'B' });
    expect(rB.kind).toBe('published');

    const head = f.published();
    expect(git(f.repositoryDir, 'show', `${head}:skills/a/SKILL.md`)).toBe('a1');
    expect(git(f.repositoryDir, 'show', `${head}:skills/b/SKILL.md`)).toBe('b1');
    // B 的发布提交 parent = A 的 published（线性历史，不是覆盖整树）
    expect(git(f.repositoryDir, 'rev-parse', `${head}^`)).toBe(rA.kind === 'published' ? rA.version : '');
  });

  it('反向：改后改回（ABA）仍冲突——按版本身份而非 tree hash 判路径基准', async () => {
    const f = await makeFixture();
    const { pathRev: rev1 } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'X\n' }, 'aba-1');
    const store = await f.makeStore();

    // v2: X → Y
    let base = f.published();
    let edit = await f.beginEdit(base as VersionId, 'aba-2', { 'skills/a/SKILL.md': 'Y\n' });
    let r = await store.publish({ operationId: 'pub-aba-2', candidate: edit.candidate, prefix: 'skills/a', expectedPathRevision: rev1 as VersionId, metadata: 'Y' });
    expect(r.kind).toBe('published');
    const rev2 = f.pathRev('skills/a') as string;

    // v3: Y → X（内容与 v1 相同，但版本身份必须不同）
    base = f.published();
    edit = await f.beginEdit(base as VersionId, 'aba-3', { 'skills/a/SKILL.md': 'X\n' });
    r = await store.publish({ operationId: 'pub-aba-3', candidate: edit.candidate, prefix: 'skills/a', expectedPathRevision: rev2 as VersionId, metadata: 'X2' });
    expect(r.kind).toBe('published');
    const rev3 = f.pathRev('skills/a') as string;
    expect(rev3).not.toBe(rev1);
    expect(git(f.repositoryDir, 'show', `${f.published()}:skills/a/SKILL.md`)).toBe('X');

    // 基于 rev1 观察的候选（即使内容与当前一致）必须冲突
    const stale = await f.beginEdit(base as VersionId, 'aba-stale', { 'skills/a/SKILL.md': 'X\n' });
    const conflict = await store.publish({ operationId: 'pub-aba-stale', candidate: stale.candidate, prefix: 'skills/a', expectedPathRevision: rev1 as VersionId, metadata: 'stale' });
    expect(conflict.kind).toBe('conflict');
  });

  it('候选改了 prefix 外路径 → 抛 candidate_out_of_scope，published 不动、候选保留', async () => {
    const f = await makeFixture();
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-scope');
    const base = f.published();
    const store = await f.makeStore();
    const { candidate, workspaceId } = await f.beginEdit(base as VersionId, 'scope', {
      'skills/a/SKILL.md': 'v2\n',
      'skills/other/SKILL.md': 'escape\n',
    });

    await expect(
      store.publish({ operationId: 'pub-scope', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'm' }),
    ).rejects.toMatchObject({ kind: 'candidate_out_of_scope' });
    expect(git(f.repositoryDir, 'show', `${f.published()}:skills/a/SKILL.md`)).toBe('v1');
    expect(() => git(f.repositoryDir, 'show', `${f.published()}:skills/other/SKILL.md`)).toThrow();
    // 候选保留：分支 ref 可达
    expect(git(f.repositoryDir, 'rev-parse', `refs/version/workspaces/${workspaceId}`)).toBe(candidate);
  });

  it('busy：CAS lock 竞争不归为语义冲突；记录保持 prepared，恢复后同 operationId 续作成功', async () => {
    const f = await makeFixture();
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-busy');
    const base = f.published();
    const storeBusy = await f.makeStore();
    const lockPath = path.join(f.repositoryDir, '.git', 'refs', 'version', 'published.lock');
    const { candidate } = await f.beginEdit(base as VersionId, 'busy', { 'skills/a/SKILL.md': 'v2\n' });
    fsSync.writeFileSync(lockPath, 'held by a real Git ref lock\n');
    const r = await storeBusy.publish({ operationId: 'pub-busy', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'm' });
    expect(r).toEqual({ kind: 'busy', operationId: 'pub-busy' });
    expect(f.events.some(([t]) => t === 'snapshot_version_publish_busy')).toBe(true);
    expect(f.events.some(([t]) => t === 'snapshot_version_publish_conflict')).toBe(false);
    // ref 未被伪造推进
    expect(f.published()).toBe(base);

    // 恢复：释放真实锁后同 operationId 续作（prepared 记录 + 尝试 ref 保留）
    fsSync.rmSync(lockPath);
    const r2 = await storeBusy.publish({ operationId: 'pub-busy', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'm' });
    expect(r2.kind).toBe('published');
    expect(git(f.repositoryDir, 'show', `${f.published()}:skills/a/SKILL.md`)).toBe('v2');
    // 全部尝试 commit 均可达
    const attemptRefs = git(f.repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/candidates/');
    expect(attemptRefs).toContain('refs/version/candidates/');
    const fact = await readOperationFact(f.repositoryDir, 'pub-busy');
    if (fact.record.kind !== 'publish') throw new Error('publish fixture expected');
    // 三次真实锁竞争各保留一个候选；解除后第四次基于同一真实 base 发布。
    expect(fact.record.data.attempts).toHaveLength(4);
    for (const attempt of fact.record.data.attempts) {
      expect(git(f.repositoryDir, 'rev-list', '--parents', '-n', '1', attempt.commit).split(/\s+/))
        .toEqual([attempt.commit, attempt.base]);
    }
  });

  it('expectedPathRevision=null 但 prefix 已有发布历史 → conflict（首发语义不覆盖既有版本）', async () => {
    const f = await makeFixture();
    await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-null');
    const base = f.published();
    const store = await f.makeStore();
    const { candidate } = await f.beginEdit(base as VersionId, 'nullcase', { 'skills/a/SKILL.md': 'v2\n' });
    const r = await store.publish({ operationId: 'pub-null', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    expect(r.kind).toBe('conflict');
  });

  it('metadata 只校验大小/编码：超长抛 invalid_argument，任意不透明内容原样接受', async () => {
    const f = await makeFixture();
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-meta');
    const base = f.published();
    const store = await f.makeStore();
    const { candidate } = await f.beginEdit(base as VersionId, 'meta', { 'skills/a/SKILL.md': 'v2\n' });
    await expect(
      store.publish({ operationId: 'pub-meta-long', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: 'x'.repeat(16_001) }),
    ).rejects.toMatchObject({ kind: 'invalid_argument' });
    const opaque = '任意 opaque 内容\nwith\nnewlines 与 unicode ✓';
    const r = await store.publish({ operationId: 'pub-meta', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: opaque });
    expect(r.kind).toBe('published');
  });

  it('prefix 校验：越界/绝对/语法元字符一律 invalid_argument', async () => {
    const f = await makeFixture();
    const store = await f.makeStore();
    const base = f.published();
    const { candidate } = await f.beginEdit(base as VersionId, 'pbad', { 'skills/a/SKILL.md': 'v2\n' });
    for (const bad of ['', '/abs', '../escape', 'a/../b', 'a//b', 'a/', 'a\\b', 'a:b', 'a*b', 'a?b', 'a[b']) {
      await expect(
        store.publish({ operationId: `pub-pbad-${bad}`, candidate, prefix: bad, expectedPathRevision: null, metadata: 'm' }),
      ).rejects.toMatchObject({ kind: 'invalid_argument' });
    }
  });

  it('真实 inner Vitest 超时：pending scope 依次阻止 cleanup、global teardown 与 stale reclaim', async context => {
    await withInjectedFaultHost(async ({ runRoot }) => {
      const runnerHost = path.join(runRoot, 'inner-runner-host');
      fsSync.mkdirSync(runnerHost);
      const repoRoot = path.resolve(__dirname, '../../..');
      const require = createRequire(import.meta.url);
      const cli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
      const child = await runChildProcess(
        process.execPath,
        [
          cli, 'run', '--config', path.join(repoRoot, '.config/vitest.config.ts'),
          'tests/foundation/version-store/version-publish.test.ts', '-t', INNER_TIMEOUT_TITLE,
        ],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            CHESTNUT_HOST_TMPDIR: runnerHost,
            CHESTNUT_PUBLISH_CASE_INNER_TIMEOUT: '1',
          },
          timeoutMs: INNER_RUNNER_TIMEOUT_MS,
          signal: context.signal,
        },
      );
      const output = `${child.stdout}\n${child.stderr}`;
      expect(child.status, output).toBe(1);
      expect(child.directChild).toMatchObject({ state: 'exited', status: 1 });
      expect(child.stdio).toBe('closed');
      expect(child.outputTruncated).toBe(false);
      expect(output).toContain('Test timed out in 100ms');
      const failed = output.split('\n').filter(line => line.includes('×'));
      expect(failed, output).toHaveLength(1);
      expect(failed[0]).toContain(INNER_TIMEOUT_TITLE);

      const runRoots = fsSync.readdirSync(runnerHost).filter(name => name.startsWith('chestnut-run-'));
      expect(runRoots).toHaveLength(1);
      const innerRunRoot = path.join(runnerHost, runRoots[0]);
      const caseDirs = fsSync.readdirSync(innerRunRoot).filter(name => name.startsWith('snapshot-publish-runner-'));
      expect(caseDirs).toHaveLength(1);
      const sentinel = path.join(innerRunRoot, caseDirs[0], 'sentinel.txt');
      expect(fsSync.readFileSync(sentinel, 'utf8')).toBe('pending body evidence');
      const observation = JSON.parse(fsSync.readFileSync(
        path.join(innerRunRoot, 'publish-case-consumer.json'), 'utf8',
      )) as Record<string, unknown>;
      expect(observation).toMatchObject({
        aborted: true,
        afterEach: true,
        cleanupPreserved: true,
        sentinel: true,
      });
      expect(fsSync.readFileSync(path.join(innerRunRoot, RETENTION_RECORD_FILENAME), 'utf8'))
        .toContain('unconfirmed_process_group');

      const stale = new Date(Date.now() - STALE_RUN_ROOT_AGE_MS);
      fsSync.utimesSync(innerRunRoot, stale, stale);
      reclaimStaleRunRoots(runnerHost, 'phase2260-next-invocation');
      expect(fsSync.readFileSync(sentinel, 'utf8')).toBe('pending body evidence');
    });
  });

  it.runIf(process.env.CHESTNUT_PUBLISH_CASE_INNER_TIMEOUT === '1')(INNER_TIMEOUT_TITLE, async context => {
    const resource = createScopedTempDirSync('snapshot-publish-runner-');
    context.signal.addEventListener('abort', () => { innerAbortObserved = true; }, { once: true });
    await runPublishCase(context, resource, async owned => {
      fsSync.writeFileSync(path.join(owned.dir, 'sentinel.txt'), 'pending body evidence');
      context.onTestFinished(async () => {
        await cleanupTempDir(owned.dir);
        const observation = {
          aborted: innerAbortObserved,
          afterEach: innerAfterEachObserved,
          cleanupPreserved: fsSync.existsSync(owned.dir),
          sentinel: fsSync.existsSync(path.join(owned.dir, 'sentinel.txt')),
        };
        fsSync.writeFileSync(
          path.join(process.env.CHESTNUT_RUN_ROOT!, 'publish-case-consumer.json'),
          JSON.stringify(observation),
        );
      });
      await new Promise<void>(() => {});
    }, { drainMs: INNER_DRAIN_MS });
  }, INNER_TEST_TIMEOUT_MS);

  it('metadata 原文随 prepare 持久化：记录原文与 hash 自洽，发布提交携带 metadata-sha256（phase 1920）', async () => {
    const f = await makeFixture();
    const { pathRev } = await f.seed('skills/a', { 'skills/a/SKILL.md': 'v1\n' }, 'seed-mrec');
    const base = f.published();
    const store = await f.makeStore();
    const { candidate } = await f.beginEdit(base as VersionId, 'mrec', { 'skills/a/SKILL.md': 'v2\n' });
    const metadata = 'basis: retro task-42\n依据原文 多行 ✓';
    const r = await store.publish({ operationId: 'pub-mrec', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata });
    expect(r.kind).toBe('published');

    // 发布提交与操作记录互证：提交消息携带 metadata hash，记录持有原文
    const head = f.published();
    const expectedSha = createHash('sha256').update(metadata, 'utf8').digest('hex');
    expect(git(f.repositoryDir, 'log', '-1', '--format=%B', head)).toContain(`metadata-sha256: ${expectedSha}`);
    const fact = await readOperationFact(f.repositoryDir, 'pub-mrec');
    expect(fact.record.kind).toBe('publish');
    expect(fact.record.kind === 'publish' && fact.record.input.metadata).toBe(metadata);
    expect(fact.record.kind === 'publish' && fact.record.input.metadataSha256).toBe(expectedSha);

    // 重放逐字校验原文：同 hash 不可能构造（hash 已含原文），不同原文 typed 拒绝
    await expect(
      store.publish({ operationId: 'pub-mrec', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata: `${metadata} ` }),
    ).rejects.toMatchObject({ kind: 'invalid_argument' });
    const replay = await store.publish({ operationId: 'pub-mrec', candidate, prefix: 'skills/a', expectedPathRevision: pathRev as VersionId, metadata });
    expect(replay).toEqual(r);
  });
});
