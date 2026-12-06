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
import * as fsSync from 'fs';
import * as path from 'path';
import { VersionStoreError } from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import type { VersionId, VersionStore } from '../../../src/foundation/version-store/index.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { readOperationFact, replaceOperationFact } from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

type Exec = typeof realExec;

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

    async function makeStore(exec?: Exec): Promise<VersionStore> {
      const fs = new NodeFileSystem({ baseDir: repositoryDir });
      return createGitVersionStore({ repositoryDir, workspaceParent, fs, audit, openMode: 'create-if-absent' }, exec ?? realExec);
    }

    const fixture = {
      repositoryDir,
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

  /** 祖先对账故障注入：armed 时对 published 的 merge-base 抛非零退出。 */
  function logFailExec(armed: { value: boolean }): Exec {
    return (async (cmd: string, args: string[], opts: unknown) => {
      if (armed.value && cmd === 'git' && args.includes('merge-base') && args.includes('refs/version/published')) {
        throw new ProcessExecError({ message: 'git log failed', output: 'fatal: unable to read log', exitCode: 128 });
      }
      return realExec(cmd, args, opts as never);
    }) as Exec;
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
    await expect(f.publish(logFailExec(armed), twinInput)).rejects.toSatisfy(
      (e) => e instanceof VersionStoreError && e.kind === 'backend_failure' &&
        e.context.stage === 'observe' && e.context.commit.kind === 'unknown',
    );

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
});
