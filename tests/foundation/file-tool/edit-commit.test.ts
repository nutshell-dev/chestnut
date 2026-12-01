import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * phase 1109 Step C: edit-commit coordinator tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';

import { editCommit } from '../../../src/foundation/file-tool/edit-commit.js';
import { backupToSync } from '../../../src/foundation/file-tool/sync-backup.js';
import { computeContentHash } from '../../../src/foundation/file-tool/file-hash.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';

import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

function createAuditWriter() {
  return {
    __brand: 'AuditLog' as const,
    write: vi.fn(),
    preview: vi.fn(),
    message: vi.fn(),
    summary: vi.fn(),
  };
}

describe('edit-commit coordinator', () => {
  let tempDir: string;
  let mockFs: NodeFileSystem;
  let ctx: ExecContextImpl;

  beforeEach(async () => {
    tempDir = await createTempDir();
    mockFs = new NodeFileSystem({ baseDir: tempDir });
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
    });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('commits a simple edit and returns hash metadata', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const result = await editCommit({
      ctx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await ctx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.beforeHash).toHaveLength(64);
    expect(result.afterHash).toHaveLength(64);
    expect(result.afterHash).not.toBe(result.beforeHash);
    expect(result.backupPath).toContain('tasks/sync/write/');
    expect(result).not.toHaveProperty('mtime');
    expect(ctx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: result.afterHash,
      isFullRead: false,
    });

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hi world');
  });

  it.each([
    ['same-version full read', 'full-current', true],
    ['same-version partial read', 'partial-current', false],
    ['stale full read', 'full-stale', false],
    ['no prior read', 'missing', false],
  ] as const)('Phase 2281 D01-D03: %s controls full-file inheritance and before_hash audit', async (_name, mode, expectedFull) => {
    const original = 'hello world';
    const candidate = 'hi world';
    const beforeHash = computeContentHash(original);
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', original);
    if (mode !== 'missing') {
      ctx.readFileState.set('clawspace/file.txt', {
        hash: mode === 'full-stale' ? computeContentHash('an older version') : beforeHash,
        isFullRead: mode !== 'partial-current',
      });
    }
    const auditWriter = createAuditWriter();
    ctx.auditWriter = auditWriter;

    const result = await editCommit({
      ctx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await ctx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original,
      candidate,
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.beforeHash).toBe(beforeHash);
    expect(ctx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash(candidate),
      isFullRead: expectedFull,
    });
    const recorded = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'read_file_state_recorded' && call.includes('op=edit')
    );
    expect(recorded).toBeDefined();
    expect(recorded).toContain(`before_hash=${beforeHash}`);
    expect(recorded).toContain(`hash=${result.afterHash}`);
    expect(recorded).toContain(`isFullRead=${expectedFull}`);
  });

  it('Phase 2281 C11: committed edit succeeds from verified text when target stat throws', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');
    let statCalls = 0;
    const noStatFs = new Proxy(mockFs, {
      get(target, prop, receiver) {
        if (prop === 'stat') {
          return async () => {
            statCalls++;
            throw Object.assign(new Error('synthetic stat EIO'), { code: 'EIO' });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as FileSystem;
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: noStatFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
    });

    const result = await editCommit({
      ctx: testCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await testCtx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(true);
    expect(statCalls).toBe(0);
    expect(await mockFs.read('clawspace/file.txt')).toBe('hi world');
    if (result.ok) {
      expect(testCtx.readFileState.get('clawspace/file.txt')?.hash).toBe(result.afterHash);
    }
  });

  it('detects content-hash conflict and writes nothing', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    // Coordinator reads current after the tool already read original; simulate external edit.
    let readCount = 0;
    const racedFs: FileSystem = new Proxy(mockFs, {
      get(target, prop, receiver) {
        if (prop === 'read') {
          return async (p: string): Promise<string> => {
            readCount++;
            if (readCount === 1 && p === 'clawspace/file.txt') {
              return 'hello CHANGED world';
            }
            return target.read(p);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as FileSystem;

    const auditWriter = createAuditWriter();
    const racedCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: racedFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter,
    });

    racedCtx.readFileState.set('clawspace/file.txt', {
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });
    const result = await editCommit({
      ctx: racedCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await racedCtx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('conflict');

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');
    expect(racedCtx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });

    expect(auditWriter.write).toHaveBeenCalled();
    const conflictCall = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'file_edit_conflict'
    );
    expect(conflictCall).toBeDefined();
    expect(conflictCall!.slice(1).join(' ')).toContain('stage=precommit');
  });

  it('fails closed when backup fails and does not write target', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.ensureDir('tasks/sync/write');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const originalWriteAtomic = mockFs.writeAtomic.bind(mockFs);
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic').mockImplementation(async (...args: [string, string]) => {
      const [targetPath] = args;
      if (targetPath.includes('/sync/write/') || targetPath.includes('tasks\\sync\\write\\')) {
        throw new Error('disk full');
      }
      return originalWriteAtomic(...args);
    });

    const auditWriter = createAuditWriter();
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter,
    });

    testCtx.readFileState.set('clawspace/file.txt', {
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });
    const result = await editCommit({
      ctx: testCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await testCtx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('backup-failed');
    expect(testCtx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');

    const targetWrites = writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt');
    expect(targetWrites.length).toBe(0);

    const backupFailedCall = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'file_edit_backup_failed'
    );
    expect(backupFailedCall).toBeDefined();

    writeSpy.mockRestore();
  });

  it('detects post-write verification failure and keeps backup', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    let readCount = 0;
    const racedFs: FileSystem = new Proxy(mockFs, {
      get(target, prop, receiver) {
        if (prop === 'read') {
          return async (p: string): Promise<string> => {
            readCount++;
            // 1: pre-commit current, 2: backup content, 3: post-write verification
            if (readCount === 3 && p === 'clawspace/file.txt') {
              return 'verification tampered';
            }
            return target.read(p);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as FileSystem;

    const auditWriter = createAuditWriter();
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: racedFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter,
    });

    testCtx.readFileState.set('clawspace/file.txt', {
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });
    const result = await editCommit({
      ctx: testCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await testCtx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('verification-failed');
    expect(testCtx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });

    // Backup should still exist; target may have been overwritten by the failed verification path.
    const backupFiles = await mockFs.list('tasks/sync/write');
    expect(backupFiles.length).toBeGreaterThan(0);

    const verifyFailedCall = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'file_edit_verification_failed'
    );
    expect(verifyFailedCall).toBeDefined();
    expect(verifyFailedCall!.slice(1).join(' ')).toContain('expected_hash=');
    expect(verifyFailedCall!.slice(1).join(' ')).toContain('actual_hash=');
  });

  it('sequential second commit with stale original returns conflict and 0 target write', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const first = await editCommit({
      ctx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await ctx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });
    expect(first.ok).toBe(true);

    const auditWriter = createAuditWriter();
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter,
    });

    // Second commit still carries the original content from before the first edit;
    // precommit hash check must detect the drift and write nothing.
    const second = await editCommit({
      ctx: testCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await testCtx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hey world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('conflict');

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hi world');

    const conflictCall = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'file_edit_conflict'
    );
    expect(conflictCall).toBeDefined();
    expect(conflictCall!.slice(1).join(' ')).toContain('stage=precommit');
  });

  it('emits committed audit with hash metadata', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const auditWriter = createAuditWriter();
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter,
    });

    const result = await editCommit({
      ctx: testCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await testCtx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(true);

    const committedCall = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'file_edit_committed'
    );
    expect(committedCall).toBeDefined();
    const payload = committedCall!.slice(1).join(' ');
    expect(payload).toContain('tool=edit');
    expect(payload).toContain('path=file.txt');
    expect(payload).toContain('before_hash=');
    expect(payload).toContain('after_hash=');
    expect(payload).toContain('backup_path=');
    expect(payload).toContain('replaced=1');
    expect(payload).toContain('edit_count=1');
  });
});

/* ========================================================================
 * phase 2093 Step B：backup 判别联合消费回归
 *  - helper 三态（created / absent / failed）直接断言
 *  - editCommit 只接受 created：absent（备份前消失）与 failed 均沿原
 *    backup-failed 结果返回，且 0 目标写入
 * ===================================================================== */
describe('phase 2093 Step B: backup result union consumption', () => {
  let tempDir: string;
  let syncFs: NodeFileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    syncFs = new NodeFileSystem({ baseDir: tempDir });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  function makeCtx(fsImpl: NodeFileSystem, auditWriter = createAuditWriter()): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: fsImpl,
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: syncFs }),
      auditWriter,
    });
  }

  it('helper 返回 absent：目标确定不存在时不产生备份文件', async () => {
    await syncFs.ensureDir('clawspace');
    const ctx = makeCtx(syncFs);

    const result = await backupToSync(ctx, 'clawspace/missing.txt', 'file_backup');

    expect(result.kind).toBe('absent');
    expect(await syncFs.list('tasks/sync/write').catch(() => [])).toEqual([]);
  });

  it('helper 返回 created：备份含旧全文，path 相对 workspaceDir', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');
    const ctx = makeCtx(syncFs);

    const result = await backupToSync(ctx, 'clawspace/file.txt', 'edit_backup');

    expect(result.kind).toBe('created');
    if (result.kind !== 'created') return;
    expect(result.path).toContain('tasks/sync/write/');
    expect(result.durability).toBe('durable');
    const backupPath = path.relative(tempDir, path.resolve(ctx.workspaceDir, result.path));
    const backup = await syncFs.read(backupPath);
    expect(backup).toContain('source: edit_backup');
    expect(backup).toContain('hello world');
  });

  it.each([
    ['committed_platform_limited', 'platform_limited', 'EINVAL'],
    ['committed_durability_unknown', 'unknown', 'EIO'],
  ] as const)('helper 保留 %s：created + notice + 相对 artifact path + audit，单次写', async (kind, durability, code) => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');
    const error = Object.assign(new Error(`synthetic ${code} after rename`), { code });
    let backupWrites = 0;
    const committedFs = new Proxy(syncFs, {
      get(target, prop, receiver) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (!p.includes('tasks/sync/write/')) return target.writeAtomic(p, content);
            backupWrites++;
            await target.writeAtomic(p, content);
            return { kind, error };
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as NodeFileSystem;
    const auditWriter = createAuditWriter();
    const ctx = makeCtx(committedFs, auditWriter);

    const result = await backupToSync(ctx, 'clawspace/file.txt', 'edit_backup');

    expect(result.kind).toBe('created');
    if (result.kind !== 'created') return;
    expect(result).toMatchObject({ durability, error: expect.stringContaining(code) });
    expect(path.isAbsolute(result.path)).toBe(false);
    expect(result.path).not.toContain('durability');
    expect(backupWrites).toBe(1);
    const backupPath = path.relative(tempDir, path.resolve(ctx.workspaceDir, result.path));
    expect(await syncFs.read(backupPath)).toContain('hello world');
    const event = auditWriter.write.mock.calls.find((call: string[]) =>
      call[0] === 'file_tool_backup_durability_degraded'
    );
    expect(event).toBeDefined();
    expect(event).toContain(`commit=${kind}`);
    expect(event).toContain(`backup_path=${result.path}`);
    expect(event?.join(' ')).toContain(code);
  });

  it('helper 返回 failed 且 error 可读：备份写失败不吞成 absent', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');
    const failingFs = new Proxy(syncFs, {
      get(target, prop, receiver) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (p.includes('tasks/sync/write/')) throw new Error('[EIO] synthetic backup EIO');
            return target.writeAtomic(p, content);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as NodeFileSystem;
    const auditWriter = createAuditWriter();
    const ctx = makeCtx(failingFs, auditWriter);

    const result = await backupToSync(ctx, 'clawspace/file.txt', 'file_backup');

    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') return;
    expect(result.error).toContain('EIO');
    const failedCall = auditWriter.write.mock.calls.find((call: string[]) => call[0] === 'file_tool_backup_failed');
    expect(failedCall).toBeDefined();
  });

  it.each([
    ['durable', 'durable'],
    ['committed_platform_limited', 'platform_limited'],
    ['committed_durability_unknown', 'unknown'],
  ] as const)('editCommit 消费 %s：继续一次目标写，保留 artifact 并传递 notice/audit', async (kind, durability) => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');
    const error = Object.assign(new Error(`synthetic ${kind} after rename`), { code: 'EIO' });
    let backupWrites = 0;
    const committedFs = new Proxy(syncFs, {
      get(target, prop, receiver) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (!p.includes('tasks/sync/write/')) return target.writeAtomic(p, content);
            backupWrites++;
            await target.writeAtomic(p, content);
            const result: Awaited<ReturnType<FileSystem['writeAtomic']>> = kind === 'durable'
              ? { kind }
              : { kind, error };
            return result;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as NodeFileSystem;
    const auditWriter = createAuditWriter();
    const ctx = makeCtx(committedFs, auditWriter);
    const guarded = await ctx.permissionChecker!.prepareWrite('clawspace/file.txt');
    let targetWrites = 0;

    const result = await editCommit({
      ctx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: {
        target: guarded.target,
        write: async (content: string) => {
          targetWrites++;
          return guarded.write(content);
        },
        append: guarded.append.bind(guarded),
      },
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.backupNotice).toEqual(durability === 'durable'
      ? null
      : { durability, error: expect.stringContaining('EIO') });
    expect(path.isAbsolute(result.backupPath)).toBe(false);
    expect(result.backupPath).not.toContain('durability');
    expect(backupWrites).toBe(1);
    expect(targetWrites).toBe(1);
    expect(await syncFs.read('clawspace/file.txt')).toBe('hi world');
    const backupPath = path.relative(tempDir, path.resolve(ctx.workspaceDir, result.backupPath));
    expect(await syncFs.read(backupPath)).toContain('hello world');
    const committed = auditWriter.write.mock.calls.find((call: string[]) => call[0] === 'file_edit_committed');
    expect(committed).toContain(`backup_durability=${durability}`);
    expect(committed).toContain(`backup_path=${result.backupPath}`);
    if (durability !== 'durable') {
      expect(committed?.join(' ')).toContain('backup_durability_error=');
      expect(auditWriter.write.mock.calls.some((call: string[]) =>
        call[0] === 'file_tool_backup_durability_degraded'
      )).toBe(true);
    }
  });

  it('editCommit 消费 absent：备份前目标消失 → backup-failed 且 0 目标写入，文件仍缺失', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');

    let existsCalls = 0;
    const vanishingFs = new Proxy(syncFs, {
      get(target, prop, receiver) {
        if (prop === 'exists') {
          return async (p: string) => {
            existsCalls++;
            if (p === 'clawspace/file.txt' && existsCalls === 1) {
              // 冲突检测已读成功后，备份前目标消失
              await target.delete('clawspace/file.txt');
              return false;
            }
            return target.exists(p);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as NodeFileSystem;

    const auditWriter = createAuditWriter();
    const ctx = makeCtx(vanishingFs, auditWriter);

    const guardedWrite = await ctx.permissionChecker!.prepareWrite('clawspace/file.txt');
    let targetWrites = 0;
    const countingGuarded = {
      target: guardedWrite.target,
      write: async (content: string) => {
        targetWrites++;
        return guardedWrite.write(content);
      },
      append: guardedWrite.append.bind(guardedWrite),
    };

    const result = await editCommit({
      ctx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: countingGuarded,
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('backup-failed');
    expect(targetWrites).toBe(0);
    await expect(syncFs.stat('clawspace/file.txt')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
    const backupFailedCall = auditWriter.write.mock.calls.find((call: string[]) => call[0] === 'file_edit_backup_failed');
    expect(backupFailedCall).toBeDefined();
  });

  it('editCommit 消费 failed：备份写失败 → backup-failed，原文件保持（与既有用例互补）', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.ensureDir('tasks/sync/write');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');

    let backupWriteAttempts = 0;
    const failingFs = new Proxy(syncFs, {
      get(target, prop, receiver) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (p.includes('tasks/sync/write/')) {
              backupWriteAttempts++;
              throw new Error('[ENOSPC] synthetic backup ENOSPC');
            }
            return target.writeAtomic(p, content);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as NodeFileSystem;

    const auditWriter = createAuditWriter();
    const ctx = makeCtx(failingFs, auditWriter);

    const result = await editCommit({
      ctx,
      tool: 'multi_edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: await ctx.permissionChecker!.prepareWrite('clawspace/file.txt'),
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'multi_edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('backup-failed');
    expect(backupWriteAttempts).toBe(1);
    expect(await syncFs.read('clawspace/file.txt')).toBe('hello world');
    expect(auditWriter.write.mock.calls.some((call: string[]) => call[0] === 'file_edit_backup_failed')).toBe(true);
  });
});
