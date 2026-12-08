/**
 * phase 1918 Step D：固定版本读取与恢复（version-store read/recovery）契约测试。
 *
 * 真实 Git 验证：
 * - readPublished/pathRevision/history 只消费持久事实（Git ref 权威，不借投影）
 * - 恢复 prepare→CAS→receipt：CAS 已成功但回执丢失 → 重启按全部 attempts 祖先识别已提交，
 *   不再次发布、不改版本身份；CAS 未发生 → 保持待重试可续作
 * - inspectOperation 只暴露持久事实；history 不将冲突候选混为已发布版本
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import { exec as defaultExec } from '../../../src/foundation/process-exec/index.js';
import type { VersionId, VersionStore } from '../../../src/foundation/version-store/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import {
  convertOperationsToLegacyFixture,
  failOperationRecordExec,
  readOperationFact,
} from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function workspaceRef(workspaceId: string): string {
  return `refs/version/workspaces/${workspaceId}`;
}

function treeFact(root: string): string {
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else {
      lines.push(`f:${rel}:${stat.mtimeMs}:${fsSync.readFileSync(abs).toString('base64')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

function observedFileSystem(baseDir: string): { fs: FileSystem; counts: { writes: number; syncs: number } } {
  const target = new NodeFileSystem({ baseDir });
  const counts = { writes: 0, syncs: 0 };
  const writes = new Set([
    'writeAtomic', 'writeAtomicExisting', 'writeAtomicSync', 'writeExclusive', 'writeExclusiveSync',
    'append', 'appendSync', 'delete', 'deleteSync', 'move', 'moveSync', 'moveDir', 'moveDirSync',
    'ensureDir', 'ensureDirSync', 'removeDir', 'removeDirSync', 'linkExclusiveSync', 'mkdirExclusiveSync',
    'chmodSync', 'utimes', 'utimesSync',
  ]);
  const fs = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (property === 'syncSync') counts.syncs++;
        if (writes.has(String(property))) counts.writes++;
        return Reflect.apply(value, object, args) as unknown;
      };
    },
  });
  return { fs, counts };
}

describe.skipIf(!gitAvailable)('version-store 固定版本读取与恢复（phase 1918 Step D）', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-store-d-');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'ws-parent');

  async function makeStore(
    events?: { events: Array<[string, ...(string | number)[]]> },
    fsOverride?: FileSystem,
    exec: typeof defaultExec = defaultExec,
  ): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const fs = fsOverride ?? new NodeFileSystem({ baseDir: repositoryDir() });
    const { audit, events: ev } = makeAudit();
    if (events) events.events = ev;
    return createGitVersionStore({ repositoryDir: repositoryDir(), workspaceParent: workspaceParent(), fs, audit, openMode: 'create-if-absent' }, exec);
  }

  async function beginEdit(store: VersionStore, base: VersionId, opTag: string, files: Record<string, string>): Promise<VersionId> {
    const ws = await store.begin({ operationId: `${opTag}-begin`, base });
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(ws.path, rel);
      fsSync.mkdirSync(path.dirname(abs), { recursive: true });
      fsSync.writeFileSync(abs, content);
    }
    return store.save({ workspaceId: ws.id, operationId: `${opTag}-save`, message: `edit ${opTag}` });
  }

  it('E: known ready begin with a missing locator fails readonly and replays recovery', async () => {
    const setup = await makeStore();
    const base = await setup.readPublished();
    const operationId = 'phase2329-missing-locator';
    const workspace = await setup.begin({ operationId, base });
    const targetRef = `refs/version/workspace-records/${workspace.id}`;
    const creation = git(repositoryDir(), 'rev-parse', operationRef(operationId));
    git(repositoryDir(), 'update-ref', '-d', targetRef);
    const observed = observedFileSystem(repositoryDir());
    const reader = await makeStore(undefined, observed.fs);
    observed.counts.writes = 0;
    observed.counts.syncs = 0;
    const before = treeFact(repositoryDir());
    await expect(reader.inspectOperation(operationId)).rejects.toMatchObject({
      kind: 'observation_failed', message: 'workspace locator publication is incomplete',
      context: { stage: 'observe', operationId },
    });
    expect(treeFact(repositoryDir())).toBe(before);
    expect(observed.counts).toEqual({ writes: 0, syncs: 0 });
    const recovered = await makeStore();
    await expect(recovered.begin({ operationId, base })).resolves.toEqual(workspace);
    expect(git(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(creation);
    expect(git(repositoryDir(), 'rev-parse', targetRef)).toBe(creation);
    await expect(recovered.inspectOperation(operationId)).resolves.toMatchObject({
      kind: 'workspace', operationId, workspaceId: workspace.id,
    });
  });

  it('readPublished/pathRevision：初始为 init 提交，发布后推进；未发布 prefix 为 null', async () => {
    const store = await makeStore();
    const initial = await store.readPublished();
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(initial);
    expect(await store.pathRevision(initial, 'skills/a')).toBe(null);

    const candidate = await beginEdit(store, initial, 'rd', { 'skills/a/SKILL.md': 'v1\n' });
    const r = await store.publish({ operationId: 'pub-rd', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    expect(r.kind).toBe('published');
    const published = await store.readPublished();
    expect(published).not.toBe(initial);
    expect(await store.pathRevision(published, 'skills/a')).toBe(published);
    expect(await store.pathRevision(published, 'skills/b')).toBe(null);
    // 非法 version / prefix
    await expect(store.pathRevision('1'.repeat(40) as VersionId, 'skills/a')).rejects.toMatchObject({ kind: 'unknown_version' });
    await expect(store.pathRevision(published, '../x')).rejects.toMatchObject({ kind: 'invalid_argument' });
  });

  it('history 新→旧含 operationId；冲突候选不混为已发布版本', async () => {
    const store = await makeStore();
    const v0 = await store.readPublished();
    const c1 = await beginEdit(store, v0, 'h1', { 'skills/a/SKILL.md': 'v1\n' });
    const r1 = await store.publish({ operationId: 'pub-h1', candidate: c1, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    const rev1 = (await store.pathRevision(await store.readPublished(), 'skills/a')) as VersionId;
    const c2 = await beginEdit(store, await store.readPublished(), 'h2', { 'skills/a/SKILL.md': 'v2\n' });
    const r2 = await store.publish({ operationId: 'pub-h2', candidate: c2, prefix: 'skills/a', expectedPathRevision: rev1, metadata: 'm' });
    // 制造一个冲突候选（基于 rev1 的过期发布）
    const c3 = await beginEdit(store, await store.readPublished(), 'h3', { 'skills/a/SKILL.md': 'v3\n' });
    const conflict = await store.publish({ operationId: 'pub-h3', candidate: c3, prefix: 'skills/a', expectedPathRevision: rev1, metadata: 'm' });
    expect(conflict.kind).toBe('conflict');

    const hist = await store.history('skills/a');
    expect(hist.map(h => h.version)).toEqual([
      r2.kind === 'published' ? r2.version : '',
      r1.kind === 'published' ? r1.version : '',
    ]);
    expect(hist.map(h => h.operationId)).toEqual(['pub-h2', 'pub-h1']);
    // Phase 1923 Step B：commit 时间随历史条目返回（ISO 8601 可解析，新→旧单调不增）
    for (const h of hist) {
      expect(Number.isNaN(Date.parse(h.committedAt))).toBe(false);
    }
    expect(Date.parse(hist[0].committedAt)).toBeGreaterThanOrEqual(Date.parse(hist[1].committedAt));
    // 冲突候选不在已发布历史；其操作事实经 inspectOperation 独立查询
    expect(hist.some(h => h.operationId === 'pub-h3')).toBe(false);
    const insp = await store.inspectOperation('pub-h3');
    expect(insp.kind).toBe('publish');
    expect(insp.kind === 'publish' && insp.result?.kind).toBe('conflict');
    // 从未发布的 prefix 无历史
    expect(await store.history('skills/never')).toEqual([]);
  });

  it('CAS 后回执丢失：重启（新实例）按 attempt 祖先识别已提交，不重发、不改版本身份', async () => {
    const holder = { events: [] as Array<[string, ...(string | number)[]]> };
    // 第一实例：注入 fs 故障——completed 结果记录写入失败（模拟 CAS 成功后崩溃）
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const failCompleted = { value: true };
    const injectExec = failOperationRecordExec(failCompleted,
      record => record.kind === 'publish' && record.data.status === 'completed');
    const store1 = await makeStore(holder, undefined, injectExec);
    const v0 = await store1.readPublished();
    const candidate = await beginEdit(store1, v0, 'rec', { 'skills/a/SKILL.md': 'v1\n' });

    await expect(
      store1.publish({ operationId: 'pub-rec', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' }),
    ).rejects.toThrow('injected operation record failure');

    // CAS 已真实发生：published 已推进，但记录停在 prepared
    const attemptCommit = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    expect(attemptCommit).not.toBe(v0);
    const inspBefore = await store1.inspectOperation('pub-rec');
    expect(inspBefore.kind === 'publish' && inspBefore.status).toBe('completed');
    expect(inspBefore.kind === 'publish' && inspBefore.result).toEqual({
      kind: 'published', version: attemptCommit,
    });
    const stalled = await readOperationFact(repositoryDir(), 'pub-rec');
    expect(stalled.record.kind === 'publish' && stalled.record.data.status).toBe('prepared');

    // 重启：全新实例（无注入），同 operationId 重试 → 识别全部 attempts 中已提交者，不再次发布
    failCompleted.value = false;
    const store2 = await makeStore(holder);
    const healed = await store2.publish({ operationId: 'pub-rec', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    expect(healed).toEqual({ kind: 'published', version: attemptCommit as VersionId });
    // 版本身份不变、ref 未二次推进
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(attemptCommit);
    expect(holder.events.some(([t, ...cols]) => t === 'snapshot_version_published' && cols.includes('outcome=recovered'))).toBe(true);
    // 恢复后记录完成
    const inspAfter = await store2.inspectOperation('pub-rec');
    expect(inspAfter.kind === 'publish' && inspAfter.status).toBe('completed');
    expect(inspAfter.kind === 'publish' && inspAfter.result).toEqual({ kind: 'published', version: attemptCommit });
    // 再次重试：重放相同结果
    const replay = await store2.publish({ operationId: 'pub-rec', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    expect(replay).toEqual(healed);
  });

  it('CAS 未发生（prepared 停滞）：新实例续作发布成功', async () => {
    const holder = { events: [] as Array<[string, ...(string | number)[]]> };
    const store1 = await makeStore();
    const lockPath = path.join(repositoryDir(), '.git', 'refs', 'version', 'published.lock');
    const v0 = await store1.readPublished();
    const candidate = await beginEdit(store1, v0, 'stale', { 'skills/a/SKILL.md': 'v1\n' });
    fsSync.writeFileSync(lockPath, 'held by a real Git ref lock\n');
    const busy = await store1.publish({ operationId: 'pub-stale', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    fsSync.rmSync(lockPath);
    expect(busy.kind).toBe('busy');
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(v0);
    const insp = await store1.inspectOperation('pub-stale');
    expect(insp.kind === 'publish' && insp.status).toBe('prepared');
    expect(insp.kind === 'publish' && 'attempts' in insp).toBe(false);
    expect(git(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/candidates/'))
      .toContain('refs/version/candidates/');

    // 重启：全新实例（无注入）续作 → prepared 记录 + 尝试 ref 保留 → 发布成功
    const store2 = await makeStore(holder);
    const r = await store2.publish({ operationId: 'pub-stale', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    expect(r.kind).toBe('published');
    expect(git(repositoryDir(), 'show', 'refs/version/published:skills/a/SKILL.md')).toBe('v1');
  });

  it('save 回执丢失后重启（新实例）：按持久事实恢复首次保存版本，不二次捕获（phase 1920）', async () => {
    const holder = { events: [] as Array<[string, ...(string | number)[]]> };
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const failCompleted = { value: true };
    const injectExec = failOperationRecordExec(failCompleted,
      record => record.kind === 'save' && record.data.status === 'completed');
    const store1 = await makeStore(holder, undefined, injectExec);
    const v0 = await store1.readPublished();
    const ws = await store1.begin({ operationId: 'rec-save-begin', base: v0 });
    fsSync.writeFileSync(path.join(ws.path, 'a.txt'), 'v1\n');

    await expect(store1.save({ workspaceId: ws.id, operationId: 'rec-save', message: 'm' }))
      .rejects.toThrow('injected operation record failure');
    // CAS 已真实发生：分支尖 = 首次提交
    const firstTip = git(repositoryDir(), 'rev-parse', workspaceRef(ws.id));
    expect(firstTip).not.toBe(v0);

    // 重启：全新实例（无注入）；工作区在崩溃后继续被改写
    failCompleted.value = false;
    fsSync.writeFileSync(path.join(ws.path, 'a.txt'), 'v2-after-crash\n');
    const store2 = await makeStore(holder);
    const healed = await store2.save({ workspaceId: ws.id, operationId: 'rec-save', message: 'm' });
    expect(healed).toBe(firstTip);
    // 不二次捕获：分支历史仍是 init + 首次提交两个提交
    expect(git(repositoryDir(), 'rev-list', '--count', workspaceRef(ws.id))).toBe('2');
    expect(git(repositoryDir(), 'show', `${healed}:a.txt`)).toBe('v1');
    // 重放稳定；消息漂移仍 typed 拒绝
    const replay = await store2.save({ workspaceId: ws.id, operationId: 'rec-save', message: 'm' });
    expect(replay).toBe(firstTip);
    await expect(store2.save({ workspaceId: ws.id, operationId: 'rec-save', message: 'drift' }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
  });

  it('inspectOperation 只读对账 prepared candidate：后续分支推进仍按祖先识别原版本', async () => {
    const failCompleted = { value: true };
    const injectExec = failOperationRecordExec(failCompleted,
      record => record.kind === 'save' && record.data.status === 'completed');
    const store1 = await makeStore(undefined, undefined, injectExec);
    const base = await store1.readPublished();
    const ws = await store1.begin({ operationId: 'inspect-ancestor-begin', base });
    const file = path.join(ws.path, 'skills', 'a', 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, 'candidate bytes\n');
    await expect(store1.save({ workspaceId: ws.id, operationId: 'inspect-ancestor-save', message: 'first' }))
      .rejects.toThrow('injected operation record failure');
    const candidate = git(repositoryDir(), 'rev-parse', workspaceRef(ws.id));

    expect(await store1.inspectOperation('inspect-ancestor-save')).toEqual({
      kind: 'save', operationId: 'inspect-ancestor-save', status: 'completed', workspaceId: ws.id,
      version: candidate,
    });
    // 记录仍是 candidate/prepared；另一个保存把 branch 推到 candidate 之后。
    const stalled = await readOperationFact(repositoryDir(), 'inspect-ancestor-save');
    expect(stalled.record.kind === 'save' && stalled.record.data.status).toBe('candidate');
    fsSync.writeFileSync(file, 'later bytes\n');
    const store2 = await makeStore();
    const later = await store2.save({ workspaceId: ws.id, operationId: 'inspect-ancestor-later', message: 'later' });
    expect(git(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(later);
    expect(await store2.inspectOperation('inspect-ancestor-save')).toEqual({
      kind: 'save', operationId: 'inspect-ancestor-save', status: 'completed', workspaceId: ws.id,
      version: candidate,
    });

    failCompleted.value = false;
    const healed = await store2.save({ workspaceId: ws.id, operationId: 'inspect-ancestor-save', message: 'first' });
    expect(healed).toBe(candidate);
    expect(git(repositoryDir(), 'rev-parse', workspaceRef(ws.id))).toBe(later);
    expect(git(repositoryDir(), 'show', `${healed}:skills/a/SKILL.md`)).toBe('candidate bytes');
  });

  it('metadata 原文恢复：发布后重启可读取；CAS 后回执丢失恢复同版本同依据；旧记录显式 null（phase 1920）', async () => {
    const holder = { events: [] as Array<[string, ...(string | number)[]]> };
    const metadata = 'basis: retro 依据原文\n多行 ✓';

    // 第一实例：CAS 后完成记录写失败（回执丢失）
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const failCompleted = { value: true };
    const injectExec = failOperationRecordExec(failCompleted,
      record => record.kind === 'publish' && record.data.status === 'completed');
    const store1 = await makeStore(holder, undefined, injectExec);
    const v0 = await store1.readPublished();
    const candidate = await beginEdit(store1, v0, 'meta-rec', { 'skills/a/SKILL.md': 'v1\n' });
    await expect(
      store1.publish({ operationId: 'pub-meta-rec', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata }),
    ).rejects.toThrow('injected operation record failure');
    const committed = git(repositoryDir(), 'rev-parse', 'refs/version/published');

    // 重启（新实例）：识别已提交，同一版本；metadata 原文仍在
    failCompleted.value = false;
    const store2 = await makeStore(holder);
    const healed = await store2.publish({ operationId: 'pub-meta-rec', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata });
    expect(healed).toEqual({ kind: 'published', version: committed as VersionId });
    const insp = await store2.inspectOperation('pub-meta-rec');
    expect(insp.kind).toBe('publish');
    expect(insp.kind === 'publish' && insp.metadata).toBe(metadata);

    // 旧记录无 metadata 经一次性升级后显式 null；format2 不再消费旧 JSON。
    convertOperationsToLegacyFixture(repositoryDir(), { publishWithoutMetadata: true });
    const store3 = await makeStore(holder);
    const legacyInsp = await store3.inspectOperation('pub-meta-rec');
    expect(legacyInsp.kind === 'publish' && legacyInsp.metadata).toBe(null);
    const legacyReplay = await store3.publish({ operationId: 'pub-meta-rec', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata });
    expect(legacyReplay).toEqual(healed);
    const dir = path.join(repositoryDir(), '.git', 'version-store', 'publishes');
    const full = path.join(dir, fsSync.readdirSync(dir)[0]);
    const legacy = JSON.parse(fsSync.readFileSync(full, 'utf8')) as Record<string, unknown>;
    legacy.metadata = 'tampered 原文';
    fsSync.writeFileSync(full, JSON.stringify(legacy));
    const format2Insp = await store3.inspectOperation('pub-meta-rec');
    expect(format2Insp.kind === 'publish' && format2Insp.metadata).toBe(null);
  });

  it('inspectOperation：unknown / workspace / publish 各形态只暴露持久事实', async () => {
    const store = await makeStore();
    expect(await store.inspectOperation('op-nothing')).toEqual({ kind: 'unknown', operationId: 'op-nothing' });

    const v0 = await store.readPublished();
    const ws = await store.begin({ operationId: 'op-insp-ws', base: v0 });
    const wsInsp = await store.inspectOperation('op-insp-ws');
    expect(wsInsp).toEqual({
      kind: 'workspace',
      operationId: 'op-insp-ws',
      workspaceId: ws.id,
      path: ws.path,
      base: v0,
    });

    const candidate = await store.save({ workspaceId: ws.id, operationId: 'op-insp-save', message: 'm' });
    void candidate;
    const pub = await store.publish({ operationId: 'op-insp-pub', candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'm' });
    expect(pub.kind).toBe('published');
    const pubInsp = await store.inspectOperation('op-insp-pub');
    expect(pubInsp.kind).toBe('publish');
    expect(pubInsp.kind === 'publish' && pubInsp.status).toBe('completed');
    expect(pubInsp.kind === 'publish' && pubInsp.result).toEqual(pub);
  });
});
