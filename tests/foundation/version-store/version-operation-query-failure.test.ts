/**
 * Phase 1934 Step F（F-10）：Snapshot 发布对账——历史查询未知与未找到分离。
 *
 * 覆盖：
 * ① 发布已生效但本地记录未完成（prepared attempts）时祖先查询非零：
 *    必须抛 backend_failure，ref/候选/记录不变，绝不写 completed conflict
 * ② 撤销故障后同 operationId 重放恢复既有 published（attempt 祖先）
 * ③ 无已应用 attempt 时正常走路径基准比对（新 operation 可发布）
 * ④ spawn 级故障（无 exitCode）包装 backend_failure，保留原 cause 与 unknown 提交事实
 * ⑤ git log 成功但输出非法（无可解析条目）拒绝，不按「未找到」继续
 * 反向三项：
 * R1 真正路径冲突（git log 健康）仍 conflict
 * R2 同幂等键不同输入仍 invalid_argument
 * R3 查询失败不清 .git/候选/历史（ref 与候选 commit 均可达）
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { VersionStoreError } from '../../../src/foundation/version-store/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import type { OperationHead, OperationRecord } from '../../../src/foundation/version-store/operation-records.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import type { VersionId, VersionStore } from '../../../src/foundation/version-store/index.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import {
  deterministicGate,
  expectRawSignalFailure,
  injectGitFaultOnce,
  makeOperationJournal,
  makeSignalFailure,
  readOperationFact,
  replaceOperationFact,
} from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

type Exec = typeof realExec;

function gitInput(repositoryDir: string, input: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8', input }).trim();
}

function treeFact(root: string): string {
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else if (stat.isSymbolicLink()) {
      lines.push(`l:${rel}:${stat.mtimeMs}:${fsSync.readlinkSync(abs)}`);
    } else {
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(fsSync.readFileSync(abs)).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

const FS_WRITE_METHODS = new Set([
  'writeAtomic', 'writeAtomicExisting', 'writeAtomicSync', 'writeExclusive', 'writeExclusiveSync',
  'append', 'appendSync', 'delete', 'deleteSync', 'move', 'moveSync', 'moveDir', 'moveDirSync',
  'ensureDir', 'ensureDirSync', 'removeDir', 'removeDirSync', 'linkExclusiveSync', 'mkdirExclusiveSync',
  'chmodSync', 'utimes', 'utimesSync',
]);

function observedFileSystem(baseDir: string): { fs: FileSystem; counts: { writes: number; syncs: number } } {
  const target = new NodeFileSystem({ baseDir });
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function seedSaveOperation(repositoryDir: string, operationId: string): Promise<OperationHead> {
  const message = `record for ${operationId}`;
  const input = {
    kind: 'save' as const, operationId, workspaceId: 'ws-phase2319-j', message,
    messageSha256: createHash('sha256').update(message).digest('hex'),
  };
  const record: OperationRecord = {
    schema: 2, kind: 'save', operationId, input,
    data: {
      schema: 1, kind: 'save', operationId, workspaceId: input.workspaceId,
      messageSha256: input.messageSha256, status: 'prepared',
    },
  };
  return makeOperationJournal(repositoryDir).claim(input, record);
}

const CORRUPT_CASES = [
  { name: 'blob', kind: 'record_corrupt' },
  { name: 'tree', kind: 'record_corrupt' },
  { name: 'tag', kind: 'record_corrupt' },
  { name: 'symbolic-valid', kind: 'record_corrupt' },
  { name: 'symbolic-dangling', kind: 'record_corrupt' },
  { name: 'object-missing', kind: 'observation_failed' },
  { name: 'malformed', kind: 'observation_failed' },
  { name: 'multi-file', kind: 'record_corrupt' },
  { name: 'wrong-mode', kind: 'record_corrupt' },
  { name: 'bad-json', kind: 'record_corrupt' },
  { name: 'wrong-operation-id', kind: 'record_corrupt' },
] as const;
type CorruptCase = typeof CORRUPT_CASES[number]['name'];
const BACKUP_REF = 'refs/version/operation-journal-test/public-original';

function installCorruption(
  repositoryDir: string,
  operationId: string,
  head: OperationHead,
  name: CorruptCase,
): void {
  const ref = operationRef(operationId);
  git(repositoryDir, 'update-ref', BACKUP_REF, head.revision);
  const recordBlob = () => git(repositoryDir, 'rev-parse', `${head.revision}:record.json`);
  const update = (revision: string) => git(repositoryDir, 'update-ref', ref, revision);
  const commit = (entries: string) => {
    const tree = gitInput(repositoryDir, entries, 'mktree');
    return git(repositoryDir, 'commit-tree', tree, '-m', 'phase 2319 J corrupt operation record');
  };
  if (name === 'blob') {
    update(gitInput(repositoryDir, 'not an operation record\n', 'hash-object', '-w', '--stdin'));
  } else if (name === 'tree') {
    update(git(repositoryDir, 'rev-parse', `${head.revision}^{tree}`));
  } else if (name === 'tag') {
    git(repositoryDir, 'tag', '-a', 'phase2319-j-public-target', head.revision, '-m', 'operation tag');
    update(git(repositoryDir, 'rev-parse', 'refs/tags/phase2319-j-public-target'));
  } else if (name === 'symbolic-valid') {
    git(repositoryDir, 'symbolic-ref', ref, BACKUP_REF);
  } else if (name === 'symbolic-dangling') {
    git(repositoryDir, 'symbolic-ref', ref, 'refs/version/operation-journal-test/missing');
  } else if (name === 'object-missing' || name === 'malformed') {
    const value = name === 'malformed'
      ? 'not-an-object-id'
      : createHash('sha256').update(`missing:${operationId}`).digest('hex');
    fsSync.writeFileSync(path.join(repositoryDir, '.git', ...ref.split('/')), `${value}\n`);
  } else {
    let blob = recordBlob();
    if (name === 'bad-json') blob = gitInput(repositoryDir, '{broken', 'hash-object', '-w', '--stdin');
    if (name === 'wrong-operation-id') {
      const raw = git(repositoryDir, 'cat-file', 'blob', `${head.revision}:record.json`);
      const changed = raw.replaceAll(`"operationId":"${operationId}"`, '"operationId":"phase2319-wrong-id"');
      expect(changed).not.toBe(raw);
      blob = gitInput(repositoryDir, changed, 'hash-object', '-w', '--stdin');
    }
    const mode = name === 'wrong-mode' ? '100755' : '100644';
    const extra = name === 'multi-file'
      ? `100644 blob ${gitInput(repositoryDir, 'extra\n', 'hash-object', '-w', '--stdin')}\textra.txt\n`
      : '';
    update(commit(`${mode} blob ${blob}\trecord.json\n${extra}`));
  }
}

function isExpectedReadError(value: unknown, kind: string, cause?: unknown, diagnostic?: string): boolean {
  if (!(value instanceof VersionStoreError) || value.kind !== kind) return false;
  if (kind !== 'record_corrupt' && (value.cause === undefined || value.context.evidence.length === 0)) return false;
  if (cause !== undefined && value.cause !== cause) return false;
  return diagnostic === undefined || value.context.evidence.some(line => line.includes(diagnostic));
}

describe.skipIf(!gitAvailable)('version-store 发布对账查询失败（phase 1934 Step F）', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-store-f10-');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  async function makeFixture() {
    const repositoryDir = path.join(tmpDir, 'repo');
    const workspaceParent = path.join(tmpDir, 'ws-parent');
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const { audit, events } = makeAudit();
    let counter = 0;

    async function makeStore(
      exec?: Exec,
      fileSystem?: FileSystem,
      auditOverride?: ReturnType<typeof makeAudit>['audit'],
    ): Promise<VersionStore> {
      const fs = fileSystem ?? new NodeFileSystem({ baseDir: repositoryDir });
      return createGitVersionStore({
        repositoryDir, workspaceParent, fs, audit: auditOverride ?? audit, openMode: 'create-if-absent',
      }, exec ?? realExec);
    }

    const fixture = {
      repositoryDir,
      workspaceParent,
      events,
      makeStore,
      published: () => git(repositoryDir, 'rev-parse', 'refs/version/published'),
      pathRev: (prefix: string) => {
        const out = git(repositoryDir, 'rev-list', '--first-parent', '-n', '1', 'refs/version/published', '--', prefix);
        return out === '' ? null : out;
      },
      beginEdit: async (base: VersionId, opTag: string, files: Record<string, string>) => {
        const s = await makeStore();
        const ws = await s.begin({ operationId: `${opTag}-begin-${counter++}`, base });
        for (const [rel, content] of Object.entries(files)) {
          const abs = path.join(ws.path, rel);
          fsSync.mkdirSync(path.dirname(abs), { recursive: true });
          fsSync.writeFileSync(abs, content);
        }
        const candidate = await s.save({ workspaceId: ws.id, operationId: `${opTag}-save`, message: `edit ${opTag}` });
        return { candidate };
      },
      publish: async (
        exec: Exec | undefined,
        input: { operationId: string; candidate: VersionId; prefix: string; expectedPathRevision: VersionId | null; metadata: string },
      ) => {
        const store = await makeStore(exec);
        return store.publish(input);
      },
    };
    // 初始化库
    await makeStore();
    return fixture;
  }

  /** 祖先对账故障注入：只命中固定 attempt 与本轮冻结 head 的查询。 */
  function logFailExec(armed: { value: boolean }, attempt: string, publishedHead: string): {
    exec: Exec; hits: () => number;
  } {
    let hits = 0;
    const exec = (async (cmd: string, args: string[], opts: unknown) => {
      if (armed.value && cmd === 'git' && args.includes('merge-base') &&
          args.includes('--is-ancestor') && args.at(-2) === attempt && args.at(-1) === publishedHead) {
        hits++;
        throw new ProcessExecError({ message: 'git log failed', output: 'fatal: unable to read log', exitCode: 128 });
      }
      return realExec(cmd, args, opts as never);
    }) as Exec;
    return { exec, hits: () => hits };
  }

  it('①② 发布已生效但记录未完成 + 祖先查询非零 → backend_failure、零 completed conflict；故障撤销后重放恢复 published', async () => {
    const f = await makeFixture();
    // seed：prefix 首次发布
    const seedBase = f.published() as VersionId;
    const seedEdit = await f.beginEdit(seedBase, 'seed', { 'skills/a/SKILL.md': 'v1\n' });
    const seedResult = await f.publish(undefined, {
      operationId: 'op-seed', candidate: seedEdit.candidate, prefix: 'skills/a',
      expectedPathRevision: null, metadata: 'seed',
    });
    expect(seedResult.kind).toBe('published');

    // twin：同 operationId 的发布提交已在历史中（模拟另一进程/twin 完成）
    const twinBase = f.published() as VersionId;
    const twinEdit = await f.beginEdit(twinBase, 'twin', { 'skills/a/SKILL.md': 'v2\n' });
    const twinInput = {
      operationId: 'op-twin', candidate: twinEdit.candidate, prefix: 'skills/a',
      expectedPathRevision: f.pathRev('skills/a') as VersionId, metadata: 'twin',
    };
    const twinResult = await f.publish(undefined, twinInput);
    expect(twinResult.kind).toBe('published');
    const publishedV1 = f.published();

    // 模拟「发布已生效但本地完成记录未完成」：prepared 且保留全部 attempts
    const completed = await readOperationFact(f.repositoryDir, 'op-twin');
    expect(completed.record.kind === 'publish' && completed.record.data.status).toBe('completed');
    if (completed.record.kind !== 'publish') throw new Error('publish fixture expected');
    await replaceOperationFact(f.repositoryDir, completed, {
      ...completed.record,
      data: { ...completed.record.data, status: 'prepared', result: undefined },
    });

    // 重放时祖先查询非零 → 必须 backend_failure，不得 fall through 写 completed conflict
    const armed = { value: true };
    const frozenHead = f.published();
    const injected = logFailExec(armed, publishedV1, frozenHead);
    await expect(f.publish(injected.exec, twinInput)).rejects.toSatisfy(
      (e) => e instanceof VersionStoreError && e.kind === 'backend_failure' &&
        e.context.stage === 'observe' && e.context.commit.kind === 'unknown',
    );
    expect(injected.hits()).toBe(1);

    // 断言事实不变：ref 未动、记录仍 prepared、无 conflict 审计、无 completed 记录
    expect(f.published()).toBe(publishedV1);
    const recAfterFail = await readOperationFact(f.repositoryDir, 'op-twin');
    expect(recAfterFail.record.kind === 'publish' && recAfterFail.record.data.status).toBe('prepared');
    expect(recAfterFail.record.kind === 'publish' && recAfterFail.record.data.result).toBeUndefined();
    expect(f.events.filter(e => e[0] === 'snapshot_version_publish_conflict')).toHaveLength(0);

    // R3：候选 commit 与历史均未清理
    expect(git(f.repositoryDir, 'cat-file', '-t', twinEdit.candidate)).toBe('commit');

    // ② 撤销故障：同 operationId 重放恢复既有 published（attempt 祖先），版本即首次发布
    armed.value = false;
    const recovered = await f.publish(undefined, twinInput);
    expect(recovered).toEqual({ kind: 'published', version: publishedV1 });
    const recAfterRecovery = await readOperationFact(f.repositoryDir, 'op-twin');
    expect(recAfterRecovery.record.kind === 'publish' && recAfterRecovery.record.data.status).toBe('completed');
    expect(recAfterRecovery.record.kind === 'publish' && recAfterRecovery.record.data.result).toMatchObject({
      kind: 'published', version: publishedV1,
    });
  });

  it('③ 无已应用 attempt → 正常按路径基准发布新 operation', async () => {
    const f = await makeFixture();
    const base = f.published() as VersionId;
    const edit = await f.beginEdit(base, 'fresh', { 'skills/b/SKILL.md': 'b1\n' });
    const result = await f.publish(undefined, {
      operationId: 'op-fresh', candidate: edit.candidate, prefix: 'skills/b',
      expectedPathRevision: null, metadata: 'fresh',
    });
    expect(result.kind).toBe('published');
  });

  it('④ spawn 级故障（无 exitCode）包装 backend_failure，保留原 cause 与 unknown', async () => {
    const f = await makeFixture();
    const base = f.published() as VersionId;
    const edit = await f.beginEdit(base, 'spawn', { 'skills/c/SKILL.md': 'c1\n' });
    const spawnErr = new Error('spawn git ENOENT');
    const spawnFailExec: Exec = (async (cmd: string, args: string[], opts: unknown) => {
      if (cmd === 'git' && args.includes('rev-list')) throw spawnErr;
      return realExec(cmd, args, opts as never);
    }) as Exec;

    await expect(f.publish(spawnFailExec, {
      operationId: 'op-spawn', candidate: edit.candidate, prefix: 'skills/c',
      expectedPathRevision: null, metadata: 'spawn',
    })).rejects.toSatisfy((e) => e instanceof VersionStoreError &&
      e.kind === 'backend_failure' && e.cause === spawnErr && e.context.commit.kind === 'unknown');
    // 记录保持 prepared（查询失败不完成任何方向）
    const rec = await readOperationFact(f.repositoryDir, 'op-spawn');
    expect(rec.record.kind === 'publish' && rec.record.data.status).toBe('prepared');
  });

  it('⑤ history 的 git log 成功但输出非法 → observation_failed，不按空历史继续', async () => {
    const f = await makeFixture();
    const base = f.published() as VersionId;
    const edit = await f.beginEdit(base, 'garbage', { 'skills/d/SKILL.md': 'd1\n' });
    const published = await f.publish(undefined, {
      operationId: 'op-garbage', candidate: edit.candidate, prefix: 'skills/d',
      expectedPathRevision: null, metadata: 'garbage',
    });
    expect(published.kind).toBe('published');
    const garbageExec: Exec = (async (cmd: string, args: string[], opts: unknown) => {
      if (cmd === 'git' && args.includes('log')) {
        return { output: '\0not-a-sha\0broken\0', stdout: '\0not-a-sha\0broken\0', stderr: '' };
      }
      return realExec(cmd, args, opts as never);
    }) as Exec;

    const store = await f.makeStore(garbageExec);
    await expect(store.history('skills/d')).rejects.toSatisfy(
      (e) => e instanceof VersionStoreError && e.kind === 'observation_failed' &&
        e.context.stage === 'observe' && e.context.commit.kind === 'not_applied' &&
        e.context.evidence.some(line => line.includes('not-a-sha')),
    );
  });

  it('R1 真正路径冲突（祖先查询健康）仍 conflict', async () => {
    const f = await makeFixture();
    // 先推进 prefix skills/a 的 pathRevision
    const base = f.published() as VersionId;
    const e1 = await f.beginEdit(base, 'r1-seed', { 'skills/a/SKILL.md': 'v1\n' });
    const r1 = await f.publish(undefined, {
      operationId: 'op-r1-seed', candidate: e1.candidate, prefix: 'skills/a',
      expectedPathRevision: null, metadata: 'r1 seed',
    });
    expect(r1.kind).toBe('published');

    // 基于旧 base 的候选 + 过期 expectedPathRevision（null）→ 真实路径冲突
    const e2 = await f.beginEdit(base, 'r1-stale', { 'skills/a/SKILL.md': 'v1-alt\n' });
    const stale = await f.publish(undefined, {
      operationId: 'op-r1-stale', candidate: e2.candidate, prefix: 'skills/a',
      expectedPathRevision: null, metadata: 'r1 stale',
    });
    expect(stale.kind).toBe('conflict');
  });

  it('R2 同幂等键不同输入仍 invalid_argument', async () => {
    const f = await makeFixture();
    const base = f.published() as VersionId;
    const edit = await f.beginEdit(base, 'r2', { 'skills/e/SKILL.md': 'e1\n' });
    const first = await f.publish(undefined, {
      operationId: 'op-r2', candidate: edit.candidate, prefix: 'skills/e',
      expectedPathRevision: null, metadata: 'first',
    });
    expect(first.kind).toBe('published');

    await expect(f.publish(undefined, {
      operationId: 'op-r2', candidate: edit.candidate, prefix: 'skills/e',
      expectedPathRevision: null, metadata: 'drifted',
    })).rejects.toSatisfy(
      (e) => e instanceof VersionStoreError && e.kind === 'invalid_argument',
    );
  });

  it('J public: absent is unknown; loose/packed records retain their stage with zero writes/syncs', async () => {
    const f = await makeFixture();
    const observed = observedFileSystem(f.repositoryDir);
    const store = await f.makeStore(undefined, observed.fs);
    observed.counts.writes = 0;
    observed.counts.syncs = 0;
    let before = treeFact(f.repositoryDir);
    await expect(store.inspectOperation('phase2319-j-public-absent')).resolves.toEqual({
      kind: 'unknown', operationId: 'phase2319-j-public-absent',
    });
    expect(treeFact(f.repositoryDir)).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });

    const operationId = 'phase2319-j-public-valid';
    const head = await seedSaveOperation(f.repositoryDir, operationId);
    git(f.repositoryDir, 'update-ref', BACKUP_REF, head.revision);
    const expected = {
      kind: 'save', operationId, status: 'prepared', workspaceId: 'ws-phase2319-j', version: null,
    };
    before = treeFact(f.repositoryDir);
    await expect(store.inspectOperation(operationId)).resolves.toEqual(expected);
    expect(treeFact(f.repositoryDir)).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
    expect(git(f.repositoryDir, 'rev-parse', BACKUP_REF)).toBe(head.revision);

    git(f.repositoryDir, 'pack-refs', '--all');
    expect(fsSync.existsSync(path.join(f.repositoryDir, '.git', ...operationRef(operationId).split('/')))).toBe(false);
    before = treeFact(f.repositoryDir);
    await expect(store.inspectOperation(operationId)).resolves.toEqual(expected);
    expect(treeFact(f.repositoryDir)).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
    expect(git(f.repositoryDir, 'rev-parse', BACKUP_REF)).toBe(head.revision);
  });

  for (const item of CORRUPT_CASES) {
    it(`J public: real ${item.name} ref is ${item.kind}, never unknown, with zero writes/syncs`, async () => {
      const f = await makeFixture();
      const operationId = `phase2319-j-public-${item.name}`;
      const head = await seedSaveOperation(f.repositoryDir, operationId);
      const observed = observedFileSystem(f.repositoryDir);
      const store = await f.makeStore(undefined, observed.fs);
      installCorruption(f.repositoryDir, operationId, head, item.name);
      observed.counts.writes = 0;
      observed.counts.syncs = 0;
      const before = treeFact(f.repositoryDir);
      await expect(store.inspectOperation(operationId)).rejects.toSatisfy(
        value => isExpectedReadError(value, item.kind),
      );
      expect(treeFact(f.repositoryDir)).toBe(before);
      expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
      expect(git(f.repositoryDir, 'rev-parse', BACKUP_REF)).toBe(head.revision);
    });
  }

  const faults = [
    { name: 'EACCES', command: 'rev-parse', kind: 'backend_failure' },
    { name: 'exit128', command: 'rev-parse', kind: 'observation_failed' },
    { name: 'exit1-diagnostic', command: 'rev-parse', kind: 'observation_failed' },
    { name: 'symbolic-exit1-diagnostic', command: 'symbolic-ref', kind: 'observation_failed' },
    { name: 'signal-with-exit1', command: 'rev-parse', kind: 'backend_failure' },
    { name: 'killed-with-exit1', command: 'rev-parse', kind: 'backend_failure' },
  ] as const;

  for (const fault of faults) {
    it(`J public: injected ${fault.name} on the raw ref preserves its cause and never becomes unknown`, async () => {
      const f = await makeFixture();
      const operationId = `phase2319-j-public-${fault.name}`;
      const head = await seedSaveOperation(f.repositoryDir, operationId);
      git(f.repositoryDir, 'update-ref', BACKUP_REF, head.revision);
      const ref = operationRef(operationId);
      const diagnostic = `phase2319-public-${fault.name}-diagnostic`;
      const cause = new ProcessExecError({
        message: diagnostic, output: diagnostic, stderr: diagnostic,
        ...(fault.name === 'EACCES' ? { code: 'EACCES' } : { exitCode: fault.name === 'exit128' ? 128 : 1 }),
        ...(fault.name === 'signal-with-exit1' ? { signal: 'SIGTERM' } : {}),
        ...(fault.name === 'killed-with-exit1' ? { killed: true } : {}),
      });
      const entered = deferred();
      const release = deferred();
      let hits = 0;
      const refArgs: string[] = [];
      const failing: Exec = (async (cmd: string, args: string[], opts: unknown) => {
        if (cmd === 'git' && (args.includes('symbolic-ref') || args.includes('rev-parse'))) {
          refArgs.push(...args.filter(value => value.startsWith('refs/version/operations/')));
          if (args.includes(fault.command) && args.includes(ref)) {
            hits++;
            entered.resolve();
            await release.promise;
            throw cause;
          }
        }
        return realExec(cmd, args, opts as never);
      }) as Exec;
      const observed = observedFileSystem(f.repositoryDir);
      const store = await f.makeStore(failing, observed.fs);
      observed.counts.writes = 0;
      observed.counts.syncs = 0;
      const before = treeFact(f.repositoryDir);
      const rejection = expect(store.inspectOperation(operationId)).rejects.toSatisfy(
        value => isExpectedReadError(value, fault.kind, cause, diagnostic),
      );
      try { await entered.promise; } finally { release.resolve(); }
      await rejection;
      expect(hits).toBe(1);
      expect(refArgs.length).toBeGreaterThan(0);
      expect(refArgs.every(value => value === ref)).toBe(true);
      expect(treeFact(f.repositoryDir)).toBe(before);
      expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
      expect(git(f.repositoryDir, 'rev-parse', BACKUP_REF)).toBe(head.revision);
    });
  }

  // Phase 2323 Step C: every helper below inspectOperation inherits the
  // per-call readonly diagnostic policy, rather than the instance-owned policy.
  type Fixture = Awaited<ReturnType<typeof makeFixture>>;
  type QueryTarget = {
    name: string;
    predicate: (args: readonly string[]) => boolean;
    /** merge-base --is-ancestor 的未应用分支真实返回 1；warning 随该非零原文注入。 */
    warningExitCode?: 1;
    /** The initial workspace locator query has not yet learned its operationId. */
    locatorWithoutOperationId?: boolean;
    /** Direct-ref execution failures retain the operation-record diagnostic stage. */
    directRefQuery?: boolean;
  };
  const ALL_QUERY_FAULTS = ['warning', 'exit', 'signal'] as const;

  function countedAudit() {
    const { audit } = makeAudit();
    let calls = 0;
    return {
      audit: {
        ...audit,
        write: (type: string, ...cols: (string | number)[]) => {
          calls++;
          audit.write(type, ...cols);
        },
      },
      calls: () => calls,
      reset: () => { calls = 0; },
    };
  }

  async function expectReadonlySuccess(f: Fixture, operationId: string, expected: unknown): Promise<void> {
    const observed = observedFileSystem(f.repositoryDir);
    const audit = countedAudit();
    const store = await f.makeStore(undefined, observed.fs, audit.audit);
    observed.counts.writes = 0;
    observed.counts.syncs = 0;
    audit.reset();
    const before = treeFact(f.repositoryDir);
    await expect(store.inspectOperation(operationId)).resolves.toEqual(expected);
    expect(treeFact(f.repositoryDir)).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
    expect(audit.calls()).toBe(0);
  }

  async function expectReadonlyFaults(
    f: Fixture,
    operationId: string,
    targets: readonly QueryTarget[],
  ): Promise<void> {
    for (const target of targets) {
      for (const fault of ALL_QUERY_FAULTS) {
        const tag = `phase2323-${target.name}-${fault}`;
        const warning = `warning: ${tag}\n`;
        const warningFailure = new ProcessExecError({
          message: tag, exitCode: target.warningExitCode ?? 1, output: warning, stderr: warning,
        });
        const ordinary = new ProcessExecError({
          message: tag, exitCode: 128,
          output: `output:${tag}`, stderr: `stderr:${tag}`,
        }) as ProcessExecError & { stdout?: string };
        ordinary.stdout = `stdout:${tag}`;
        const signal = makeSignalFailure(tag);
        const gate = deterministicGate();
        const injected = injectGitFaultOnce(
          target.predicate,
          gate,
          fault === 'warning'
            ? target.warningExitCode === undefined ? { warning } : { cause: warningFailure }
            : { cause: fault === 'exit' ? ordinary : signal.cause },
        );
        let armed = false;
        const exec: Exec = (async (cmd: string, args: string[], opts: unknown) => armed
          ? injected.execute(cmd, args, opts as never)
          : realExec(cmd, args, opts as never)) as Exec;
        const observed = observedFileSystem(f.repositoryDir);
        const audit = countedAudit();
        const store = await f.makeStore(exec, observed.fs, audit.audit);
        armed = true;
        observed.counts.writes = 0;
        observed.counts.syncs = 0;
        audit.reset();
        const before = treeFact(f.repositoryDir);
        const pending = store.inspectOperation(operationId).catch((cause: unknown) => cause);
        try { await gate.entered; } finally { gate.release(); }
        const error = await pending;

        expect(injected.hits()).toBe(1);
        expect(error).toMatchObject({
          context: {
            stage: target.directRefQuery === true && fault === 'signal'
              ? 'operation_record' : 'observe',
            operationId: target.locatorWithoutOperationId === true ? undefined : operationId,
          },
        });
        if (fault === 'warning') {
          expect(error).toMatchObject({ kind: 'observation_failed' });
          expect((error as VersionStoreError).context.evidence).toContain(`stderr=${warning}`);
          if (target.warningExitCode !== undefined) expect((error as VersionStoreError).cause).toBe(warningFailure);
        } else if (fault === 'exit') {
          expect(isExpectedReadError(error, 'observation_failed', ordinary, tag)).toBe(true);
        } else {
          expect(error).toMatchObject({ kind: 'backend_failure' });
          expectRawSignalFailure(error, signal);
        }
        expect(treeFact(f.repositoryDir)).toBe(before);
        expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
        expect(audit.calls()).toBe(0);
      }
    }
  }

  async function saveCandidateFixture(f: Fixture, tag: string, applied: boolean) {
    const base = f.published() as VersionId;
    await f.beginEdit(base, tag, { 'skills/a/SKILL.md': `${tag}\n` });
    const operationId = `${tag}-save`;
    const completed = await readOperationFact(f.repositoryDir, operationId);
    if (completed.record.kind !== 'save' || completed.record.data.candidate === undefined ||
      completed.record.data.baseTip === undefined) throw new Error('completed save candidate fixture expected');
    const data = completed.record.data;
    await replaceOperationFact(f.repositoryDir, completed, {
      ...completed.record,
      data: { ...data, status: 'candidate', version: undefined, noChange: undefined },
    });
    const branch = `refs/version/workspaces/${data.workspaceId}`;
    if (!applied) git(f.repositoryDir, 'update-ref', branch, data.baseTip, data.candidate);
    return {
      operationId,
      workspaceId: data.workspaceId,
      candidate: data.candidate,
      branch,
      tip: applied ? data.candidate : data.baseTip,
    };
  }

  async function publishQueryFixture(
    f: Fixture,
    tag: string,
    variant: 'prepared-applied' | 'prepared-unapplied' | 'completed-published' | 'completed-conflict' | 'completed-noChange',
  ) {
    const operationId = `${tag}-publish`;
    const metadata = `metadata:${tag}`;
    if (variant === 'completed-conflict') {
      const seedBase = f.published() as VersionId;
      const seed = await f.beginEdit(seedBase, `${tag}-seed`, { 'skills/a/SKILL.md': `${tag}-seed\n` });
      await f.publish(undefined, {
        operationId: `${tag}-seed-publish`, candidate: seed.candidate, prefix: 'skills/a',
        expectedPathRevision: null, metadata: 'conflict seed',
      });
      await f.publish(undefined, {
        operationId, candidate: seedBase, prefix: 'skills/a', expectedPathRevision: null, metadata,
      });
    } else {
      if (variant === 'completed-noChange') {
        const initial = f.published() as VersionId;
        const seed = await f.beginEdit(initial, `${tag}-seed`, { 'skills/a/SKILL.md': `${tag}-seed\n` });
        await f.publish(undefined, {
          operationId: `${tag}-seed-publish`, candidate: seed.candidate, prefix: 'skills/a',
          expectedPathRevision: null, metadata: 'noChange seed',
        });
      }
      const base = f.published() as VersionId;
      const edit = variant === 'completed-noChange'
        ? { candidate: git(f.repositoryDir, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', `${tag}-nochange`) as VersionId }
        : await f.beginEdit(base, `${tag}-edit`, { 'skills/a/SKILL.md': `${tag}-published\n` });
      if (variant === 'completed-noChange') {
        git(f.repositoryDir, 'update-ref', `refs/version/candidates/${tag}`, edit.candidate);
      }
      await f.publish(undefined, {
        operationId, candidate: edit.candidate, prefix: 'skills/a',
        expectedPathRevision: variant === 'completed-noChange' ? base : null, metadata,
      });
      if (variant === 'prepared-applied' || variant === 'prepared-unapplied') {
        const completed = await readOperationFact(f.repositoryDir, operationId);
        if (completed.record.kind !== 'publish') throw new Error('publish fixture expected');
        await replaceOperationFact(f.repositoryDir, completed, {
          ...completed.record,
          data: { ...completed.record.data, status: 'prepared', result: undefined },
        });
        if (variant === 'prepared-unapplied') {
          const attempt = completed.record.data.attempts[0];
          if (attempt === undefined) throw new Error('unapplied publish attempt fixture expected');
          git(f.repositoryDir, 'update-ref', 'refs/version/published', attempt.base, attempt.commit);
        }
      }
    }
    const current = await readOperationFact(f.repositoryDir, operationId);
    if (current.record.kind !== 'publish') throw new Error('publish query fixture expected');
    return {
      operationId,
      metadata,
      record: current.record.data,
      publishedHead: f.published(),
    };
  }

  it('Phase2323 C: begin planned/ready and completed save are read-only without Git helper faults', async () => {
    const f = await makeFixture();
    const setup = await f.makeStore();
    const base = f.published() as VersionId;
    const operationId = 'phase2323-readonly-begin';
    const workspace = await setup.begin({ operationId, base });
    await expectReadonlySuccess(f, operationId, {
      kind: 'workspace', operationId, workspaceId: workspace.id, path: workspace.path, base,
    });
    await expectReadonlyFaults(f, operationId, [
      {
        name: 'ready-locator',
        locatorWithoutOperationId: true,
        directRefQuery: true,
        predicate: args => args.includes('for-each-ref') &&
          args.at(-1) === `refs/version/workspace-records/${workspace.id}`,
      },
      {
        name: 'ready-canonical',
        directRefQuery: true,
        predicate: args => args.includes('for-each-ref') && args.at(-1) === operationRef(operationId),
      },
    ]);

    const saveOperation = 'phase2323-readonly-save';
    fsSync.mkdirSync(path.join(workspace.path, 'skills', 'a'), { recursive: true });
    fsSync.writeFileSync(path.join(workspace.path, 'skills', 'a', 'SKILL.md'), 'completed save\n');
    const version = await setup.save({ workspaceId: workspace.id, operationId: saveOperation, message: 'completed' });
    await expectReadonlySuccess(f, saveOperation, {
      kind: 'save', operationId: saveOperation, status: 'completed', workspaceId: workspace.id, version,
    });

    const plannedOperation = 'phase2329-readonly-planned-begin';
    const plannedInput = { kind: 'begin' as const, operationId: plannedOperation, base };
    const plannedId = `ws-${createHash('sha256').update(`begin:${plannedOperation}`).digest('hex').slice(0, 24)}`;
    await makeOperationJournal(f.repositoryDir).claim(plannedInput, {
      schema: 2, kind: 'begin', operationId: plannedOperation, input: plannedInput,
      state: 'planned', workspaceId: plannedId, path: path.join(f.workspaceParent, plannedId),
    });
    const observed = observedFileSystem(f.repositoryDir);
    const audit = countedAudit();
    const store = await f.makeStore(undefined, observed.fs, audit.audit);
    observed.counts.writes = 0;
    observed.counts.syncs = 0;
    audit.reset();
    const before = treeFact(f.repositoryDir);
    await expect(store.inspectOperation(plannedOperation)).rejects.toMatchObject({
      kind: 'observation_failed', context: { stage: 'observe', operationId: plannedOperation },
    });
    expect(treeFact(f.repositoryDir)).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
    expect(audit.calls()).toBe(0);
  });

  it.each(['killed', 'timeout', 'max-buffer'] as const)(
    'Phase2329 E: direct locator query preserves %s execution failure readonly', async variant => {
      const f = await makeFixture();
      const setup = await f.makeStore();
      const operationId = `phase2329-locator-${variant}`;
      const workspace = await setup.begin({ operationId, base: f.published() as VersionId });
      const locator = `refs/version/workspace-records/${workspace.id}`;
      const tag = `phase2329-locator-${variant}`;
      const cause = new ProcessExecError({
        message: tag, output: `output:${tag}`, stderr: `stderr:${tag}`, exitCode: 1,
        ...(variant === 'killed' ? { killed: true } : {}),
        ...(variant === 'timeout' ? {
          killed: true,
          termination: {
            status: 'indeterminate' as const, trigger: 'timeout' as const,
            termSent: true, killSent: true, reason: 'injected timeout',
          },
        } : {}),
        ...(variant === 'max-buffer' ? { maxBufferExceeded: true } : {}),
      });
      const gate = deterministicGate();
      const injected = injectGitFaultOnce(
        args => args.includes('for-each-ref') && args.at(-1) === locator, gate, { cause },
      );
      let armed = false;
      const exec: Exec = (async (cmd: string, args: string[], opts: unknown) => armed
        ? injected.execute(cmd, args, opts as never)
        : realExec(cmd, args, opts as never)) as Exec;
      const observed = observedFileSystem(f.repositoryDir);
      const audit = countedAudit();
      const store = await f.makeStore(exec, observed.fs, audit.audit);
      armed = true;
      observed.counts.writes = 0;
      observed.counts.syncs = 0;
      audit.reset();
      const before = treeFact(f.repositoryDir);
      const pending = store.inspectOperation(operationId).catch((caught: unknown) => caught);
      try { await gate.entered; } finally { gate.release(); }
      const error = await pending;
      expect(injected.hits()).toBe(1);
      expect(error).toMatchObject({
        kind: 'backend_failure', cause,
        context: { stage: 'operation_record', operationId: undefined },
      });
      expect(treeFact(f.repositoryDir)).toBe(before);
      expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
      expect(audit.calls()).toBe(0);
    },
  );

  it('Phase2329 E: locator stat failure is not a missing workspace and stays readonly', async () => {
    const f = await makeFixture();
    const setup = await f.makeStore();
    const base = f.published() as VersionId;
    const operationId = 'phase2329-locator-stat';
    const workspace = await setup.begin({ operationId, base });
    const locator = `refs/version/workspace-records/${workspace.id}`;
    git(f.repositoryDir, 'update-ref', '-d', locator);
    const statCause = Object.assign(new Error('injected locator stat EACCES'), { code: 'EACCES' });
    const observed = observedFileSystem(f.repositoryDir);
    let statHits = 0;
    const failingFs = new Proxy(observed.fs, {
      get(object, property, receiver) {
        if (property === 'stat') {
          return async (rel: string, options?: { followSymlinks?: boolean }) => {
            if (rel === path.join('.git', ...locator.split('/'))) {
              statHits++;
              expect(options).toEqual({ followSymlinks: false });
              throw statCause;
            }
            return object.stat(rel, options);
          };
        }
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
    const store = await f.makeStore(undefined, failingFs);
    observed.counts.writes = 0;
    observed.counts.syncs = 0;
    const before = treeFact(f.repositoryDir);
    await expect(store.inspectOperation(operationId)).rejects.toMatchObject({
      kind: 'observation_failed', cause: statCause,
    });
    expect(statHits).toBe(1);
    expect(treeFact(f.repositoryDir)).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
  });

  it('Phase2323 C: applied save candidate tip/ancestry diagnostics stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await saveCandidateFixture(f, 'phase2323-save-applied', true);
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'save', operationId: fixture.operationId, status: 'completed',
      workspaceId: fixture.workspaceId, version: fixture.candidate,
    });
    await expectReadonlyFaults(f, fixture.operationId, [
      {
        name: 'save-applied-tip',
        predicate: args => args.includes('rev-parse') && args.at(-1) === `${fixture.branch}^{commit}`,
      },
      {
        name: 'save-applied-ancestor',
        predicate: args => args.includes('merge-base') && args.at(-2) === fixture.candidate && args.at(-1) === fixture.tip,
      },
    ]);
  });

  it('Phase2323 C: unapplied save candidate diagnostics stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await saveCandidateFixture(f, 'phase2323-save-unapplied', false);
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'save', operationId: fixture.operationId, status: 'prepared',
      workspaceId: fixture.workspaceId, version: null,
    });
    await expectReadonlyFaults(f, fixture.operationId, [
      {
        name: 'save-unapplied-tip',
        predicate: args => args.includes('rev-parse') && args.at(-1) === `${fixture.branch}^{commit}`,
      },
      {
        name: 'save-unapplied-ancestor',
        predicate: args => args.includes('merge-base') && args.at(-2) === fixture.candidate && args.at(-1) === fixture.tip,
        warningExitCode: 1,
      },
    ]);
  });

  it('Phase2323 C: applied prepared publish attempt diagnostics stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await publishQueryFixture(f, 'phase2323-publish-prepared-applied', 'prepared-applied');
    const attempt = fixture.record.attempts[0];
    if (attempt === undefined) throw new Error('applied publish attempt expected');
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'publish', operationId: fixture.operationId, status: 'completed',
      result: { kind: 'published', version: attempt.commit }, metadata: fixture.metadata,
    });
    await expectReadonlyFaults(f, fixture.operationId, [
      {
        name: 'publish-prepared-applied-rev-list',
        predicate: args => args.includes('rev-list') && args.includes('--parents') && args.at(-1) === attempt.commit,
      },
      {
        name: 'publish-prepared-applied-ancestor',
        predicate: args => args.includes('merge-base') && args.at(-2) === attempt.commit &&
          args.at(-1) === fixture.publishedHead,
      },
    ]);
  });

  it('Phase2323 C: unapplied prepared publish attempt diagnostics stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await publishQueryFixture(f, 'phase2323-publish-prepared-unapplied', 'prepared-unapplied');
    const attempt = fixture.record.attempts[0];
    if (attempt === undefined) throw new Error('unapplied publish attempt expected');
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'publish', operationId: fixture.operationId, status: 'prepared',
      result: undefined, metadata: fixture.metadata,
    });
    await expectReadonlyFaults(f, fixture.operationId, [
      {
        name: 'publish-prepared-unapplied-rev-list',
        predicate: args => args.includes('rev-list') && args.includes('--parents') && args.at(-1) === attempt.commit,
      },
      {
        name: 'publish-prepared-unapplied-ancestor',
        predicate: args => args.includes('merge-base') && args.at(-2) === attempt.commit &&
          args.at(-1) === fixture.publishedHead,
        warningExitCode: 1,
      },
    ]);
  });

  it('Phase2323 C: completed published validation diagnostics stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await publishQueryFixture(f, 'phase2323-publish-completed', 'completed-published');
    const attempt = fixture.record.attempts[0];
    if (attempt === undefined) throw new Error('completed publish attempt expected');
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'publish', operationId: fixture.operationId, status: 'completed',
      result: { kind: 'published', version: attempt.commit }, metadata: fixture.metadata,
    });
    await expectReadonlyFaults(f, fixture.operationId, [{
      name: 'publish-completed-attempt-ancestor',
      predicate: args => args.includes('merge-base') && args.at(-2) === attempt.commit &&
        args.at(-1) === fixture.publishedHead,
    }]);
  });

  it('Phase2323 C: completed conflict published-head diagnostics stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await publishQueryFixture(f, 'phase2323-conflict-completed', 'completed-conflict');
    if (fixture.record.result?.kind !== 'conflict') throw new Error('completed conflict fixture expected');
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'publish', operationId: fixture.operationId, status: 'completed',
      result: fixture.record.result, metadata: fixture.metadata,
    });
    await expectReadonlyFaults(f, fixture.operationId, [{
      name: 'publish-completed-conflict-head',
      predicate: args => args.includes('rev-parse') && args.at(-1) === 'refs/version/published^{commit}',
    }]);
  });

  it('Phase2323 C: completed noChange ancestry and both prefix helpers stay readonly', async () => {
    const f = await makeFixture();
    const fixture = await publishQueryFixture(f, 'phase2323-nochange-completed', 'completed-noChange');
    if (fixture.record.result?.kind !== 'published') throw new Error('completed noChange fixture expected');
    const recorded = fixture.record.result.version;
    expect(recorded).not.toBe(fixture.record.candidate);
    await expectReadonlySuccess(f, fixture.operationId, {
      kind: 'publish', operationId: fixture.operationId, status: 'completed',
      result: { kind: 'published', version: recorded }, metadata: fixture.metadata,
    });
    await expectReadonlyFaults(f, fixture.operationId, [
      {
        name: 'publish-nochange-version-ancestor',
        predicate: args => args.includes('merge-base') && args.at(-2) === recorded &&
          args.at(-1) === fixture.publishedHead,
      },
      {
        name: 'publish-nochange-recorded-prefix',
        predicate: args => args.includes('rev-parse') && args.at(-1) === `${recorded}:skills/a`,
      },
      {
        name: 'publish-nochange-candidate-prefix',
        predicate: args => args.includes('rev-parse') && args.at(-1) === `${fixture.record.candidate}:skills/a`,
      },
    ]);
  });

  it('Phase2323 C: gated query and owned action on one instance keep separate diagnostic policies', async () => {
    const f = await makeFixture();
    const fixture = await saveCandidateFixture(f, 'phase2323-concurrent-query', true);
    const queryWarning = 'warning: phase2323-concurrent-query-readonly\n';
    const actionWarning = 'warning: phase2323-concurrent-action-owned\n';
    const actionBase = f.published() as VersionId;
    const auditError = new Error('phase2323 concurrent owned audit unavailable');
    const queryGate = deterministicGate();
    const actionGate = deterministicGate();
    let queryHits = 0;
    let actionHits = 0;
    let actionArmed = false;
    const exec: Exec = (async (cmd: string, args: string[], opts: unknown) => {
      if (cmd === 'git' && queryHits === 0 && args.includes('rev-parse') &&
        args.at(-1) === `${fixture.branch}^{commit}`) {
        queryHits++;
        queryGate.arrive();
        await queryGate.released;
        const result = await realExec(cmd, args, opts as never);
        return { ...result, stderr: (result.stderr ?? '') + queryWarning };
      }
      if (cmd === 'git' && actionArmed && actionHits === 0 && args.includes('cat-file') &&
        args.includes('-t') && args.at(-1) === actionBase) {
        actionHits++;
        actionGate.arrive();
        await actionGate.released;
        const result = await realExec(cmd, args, opts as never);
        return { ...result, stderr: (result.stderr ?? '') + actionWarning };
      }
      return realExec(cmd, args, opts as never);
    }) as Exec;
    const observed = observedFileSystem(f.repositoryDir);
    const { audit: baseAudit } = makeAudit();
    let auditCalls = 0;
    const audit = {
      ...baseAudit,
      write: (type: string, ...cols: (string | number)[]) => {
        auditCalls++;
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) throw auditError;
        baseAudit.write(type, ...cols);
      },
    };
    const store = await f.makeStore(exec, observed.fs, audit);
    const queryPending = store.inspectOperation(fixture.operationId).catch((cause: unknown) => cause);
    try {
      await queryGate.entered;
      actionArmed = true;
      const actionPending = store.begin({
        operationId: 'phase2323-concurrent-owned-action', base: actionBase,
      }).catch((cause: unknown) => cause);
      try { await actionGate.entered; } finally { actionGate.release(); }
      const actionError = await actionPending;
      expect(actionHits).toBe(1);
      expect(actionError).toMatchObject({
        kind: 'backend_failure', cause: auditError,
        context: { stage: 'audit', operationId: 'phase2323-concurrent-owned-action' },
      });
      expect(auditCalls).toBe(1);
      const diagnosticDir = path.join(f.repositoryDir, '.git', 'version-store', 'diagnostics');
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
      auditCalls = 0;
      const beforeQueryRelease = treeFact(f.repositoryDir);
      queryGate.release();
      const queryError = await queryPending;
      expect(queryHits).toBe(1);
      expect(queryError).toMatchObject({
        kind: 'observation_failed', context: { stage: 'observe', operationId: fixture.operationId },
      });
      expect((queryError as VersionStoreError).context.evidence).toContain(`stderr=${queryWarning}`);
      expect(auditCalls).toBe(0);
      expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
      expect(treeFact(f.repositoryDir)).toBe(beforeQueryRelease);
    } finally {
      actionGate.release();
      queryGate.release();
      await queryPending;
    }
  });
});
