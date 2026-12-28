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
import {
  createAuditWriter,
  createAuditReader,
  type AuditRecord,
  type AuditLog,
} from '../../../src/foundation/audit/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';

import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

function createRealAudit(baseTempDir: string, name = 'audit'): {
  audit: AuditLog;
  readRecords: () => Promise<AuditRecord[]>;
} {
  const auditFs = new NodeFileSystem({ baseDir: path.join(baseTempDir, name) });
  const audit = createAuditWriter(auditFs, 'audit.tsv');
  const reader = createAuditReader(auditFs, 'audit.tsv');
  return {
    audit,
    readRecords: async () => {
      const records: AuditRecord[] = [];
      for await (const record of reader.read()) records.push(record);
      return records;
    },
  };
}

function forwardNodeFileSystemProperty(target: NodeFileSystem, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

describe('edit-commit coordinator', () => {
  let tempDir: string;
  let mockFs: NodeFileSystem;
  let ctx: ExecContextImpl;
  let audit: AuditLog;
  let readAuditRecords: () => Promise<AuditRecord[]>;

  beforeEach(async () => {
    tempDir = await createTempDir();
    mockFs = new NodeFileSystem({ baseDir: tempDir });
    const realAudit = createRealAudit(tempDir);
    audit = realAudit.audit;
    readAuditRecords = realAudit.readRecords;
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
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

  // @verifies FileTool-EDIT-KNOWLEDGE-INHERIT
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
    const records = await readAuditRecords();
    const recorded = records.find((record) =>
      record.type === 'read_file_state_recorded' && record.cols.includes('op=edit')
    );
    expect(recorded).toBeDefined();
    expect(recorded!.cols).toEqual(expect.arrayContaining([
      'op=edit',
      `before_hash=${beforeHash}`,
      `hash=${result.afterHash}`,
      `isFullRead=${expectedFull}`,
    ]));
  });

  it('Phase 2281 C11: committed edit succeeds from verified text when target stat throws', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');
    let statCalls = 0;
    const noStatFs = new Proxy(mockFs, {
      get(target, prop) {
        if (prop === 'stat') {
          return async () => {
            statCalls++;
            throw Object.assign(new Error('synthetic stat EIO'), { code: 'EIO' });
          };
        }
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as FileSystem;
    const { audit } = createRealAudit(tempDir);
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: noStatFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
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

  // @verifies FileTool-EDIT-CONFLICT
  // @verifies FileTool-EDIT-FAILURE-EVENTS
  it('detects content-hash conflict and writes nothing', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    // Coordinator reads current after the tool already read original; simulate external edit.
    let readCount = 0;
    const racedFs: FileSystem = new Proxy(mockFs, {
      get(target, prop) {
        if (prop === 'read') {
          return async (p: string): Promise<string> => {
            readCount++;
            if (readCount === 1 && p === 'clawspace/file.txt') {
              return 'hello CHANGED world';
            }
            return target.read(p);
          };
        }
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as FileSystem;

    const { audit, readRecords } = createRealAudit(tempDir);
    const racedCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: racedFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
    });

    racedCtx.readFileState.set('clawspace/file.txt', {
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });
    const guardedWrite = await racedCtx.permissionChecker!.prepareWrite('clawspace/file.txt');
    let targetWrites = 0;
    const result = await editCommit({
      ctx: racedCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: {
        target: guardedWrite.target,
        write: async (content: string) => {
          targetWrites++;
          return guardedWrite.write(content);
        },
        append: guardedWrite.append.bind(guardedWrite),
      },
      original: 'hello world',
      candidate: 'hi world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(result).toMatchObject({ ok: false, reason: 'conflict' });
    if (result.ok) return;
    expect(targetWrites).toBe(0);

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');
    expect(racedCtx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });

    const records = await readRecords();
    const conflict = records.find((record) => record.type === 'file_edit_conflict');
    expect(conflict).toBeDefined();
    expect(conflict!.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `before_hash=${computeContentHash('hello world')}`,
      `current_hash=${computeContentHash('hello CHANGED world')}`,
      'stage=precommit',
    ]));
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

    const { audit, readRecords } = createRealAudit(tempDir);
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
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

    const records = await readRecords();
    const backupFailed = records.find((record) => record.type === 'file_edit_backup_failed');
    expect(backupFailed).toBeDefined();

    writeSpy.mockRestore();
  });

  // @verifies FileTool-EDIT-POST-VERIFY
  // @verifies FileTool-EDIT-FAILURE-EVENTS
  it('detects post-write verification failure and keeps backup', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    let readCount = 0;
    const racedFs: FileSystem = new Proxy(mockFs, {
      get(target, prop) {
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
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as FileSystem;

    const { audit, readRecords } = createRealAudit(tempDir);
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: racedFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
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

    expect(result).toMatchObject({ ok: false, reason: 'verification-failed' });
    if (result.ok) return;
    expect(testCtx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('hello world'),
      isFullRead: true,
    });

    // Backup should still exist; target may have been overwritten by the failed verification path.
    const backupFiles = await mockFs.list('tasks/sync/write');
    expect(backupFiles.length).toBeGreaterThan(0);

    const records = await readRecords();
    const verificationFailed = records.find((record) => record.type === 'file_edit_verification_failed');
    expect(verificationFailed).toBeDefined();
    expect(verificationFailed!.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `expected_hash=${computeContentHash('hi world')}`,
      `actual_hash=${computeContentHash('verification tampered')}`,
    ]));
    const backupPath = verificationFailed!.cols
      .find((col) => col.startsWith('backup_path='))
      ?.slice('backup_path='.length);
    expect(backupPath).toBeTruthy();
    const backupRelativePath = path.relative(
      tempDir,
      path.resolve(testCtx.workspaceDir, backupPath!),
    );
    expect(await mockFs.read(backupRelativePath)).toContain('hello world');
    expect(records.some((record) => record.type === 'file_edit_committed')).toBe(false);
  });

  // @verifies FileTool-EDIT-CONFLICT
  // @verifies FileTool-EDIT-FAILURE-EVENTS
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
    if (!first.ok) return;

    const { audit, readRecords } = createRealAudit(tempDir, 'second-audit');
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
    });
    testCtx.readFileState.set('clawspace/file.txt', {
      hash: first.afterHash,
      isFullRead: false,
    });

    // Second commit still carries the original content from before the first edit;
    // precommit hash check must detect the drift and write nothing.
    const guardedWrite = await testCtx.permissionChecker!.prepareWrite('clawspace/file.txt');
    let targetWrites = 0;
    const second = await editCommit({
      ctx: testCtx,
      tool: 'edit',
      path: 'file.txt',
      resolved: 'clawspace/file.txt',
      guardedWrite: {
        target: guardedWrite.target,
        write: async (content: string) => {
          targetWrites++;
          return guardedWrite.write(content);
        },
        append: guardedWrite.append.bind(guardedWrite),
      },
      original: 'hello world',
      candidate: 'hey world',
      backupSource: 'edit_backup',
      replaced: 1,
      editCount: 1,
    });

    expect(second).toMatchObject({ ok: false, reason: 'conflict' });
    if (second.ok) return;
    expect(targetWrites).toBe(0);

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hi world');
    expect(testCtx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: first.afterHash,
      isFullRead: false,
    });

    const records = await readRecords();
    const conflict = records.find((record) => record.type === 'file_edit_conflict');
    expect(conflict).toBeDefined();
    expect(conflict!.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `before_hash=${computeContentHash('hello world')}`,
      `current_hash=${computeContentHash('hi world')}`,
      'stage=precommit',
    ]));
  });

  // @verifies FileTool-EDIT-COMMIT-EVENT
  it('emits committed audit with hash metadata', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const { audit, readRecords } = createRealAudit(tempDir);
    const testCtx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: mockFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: mockFs }),
      auditWriter: audit,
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
    if (!result.ok) return;

    const records = await readRecords();
    const committedRecords = records.filter((record) => record.type === 'file_edit_committed');
    expect(committedRecords).toHaveLength(1);
    const committed = committedRecords[0]!;
    expect(committed.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `before_hash=${computeContentHash('hello world')}`,
      `after_hash=${computeContentHash('hi world')}`,
      `backup_path=${result.backupPath}`,
      'replaced=1',
      'edit_count=1',
    ]));
    const payload = committed.cols.join(' ');
    expect(payload).not.toContain('hello world');
    expect(payload).not.toContain('hi world');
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

  function makeCtx(fsImpl: NodeFileSystem, auditWriter: AuditLog): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: fsImpl,
      permissionChecker: createClawPermissionChecker({ audit: auditWriter, clawDir: tempDir, strict: true, fs: syncFs }),
      auditWriter,
    });
  }

  it('helper 返回 absent：目标确定不存在时不产生备份文件', async () => {
    await syncFs.ensureDir('clawspace');
    const { audit } = createRealAudit(tempDir);
    const ctx = makeCtx(syncFs, audit);

    const result = await backupToSync(ctx, 'clawspace/missing.txt', 'file_backup');

    expect(result.kind).toBe('absent');
    expect(await syncFs.list('tasks/sync/write').catch(() => [])).toEqual([]);
  });

  it('helper 返回 created：备份含旧全文，path 相对 workspaceDir', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');
    const { audit } = createRealAudit(tempDir);
    const ctx = makeCtx(syncFs, audit);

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
      get(target, prop) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (!p.includes('tasks/sync/write/')) return target.writeAtomic(p, content);
            backupWrites++;
            await target.writeAtomic(p, content);
            return { kind, error };
          };
        }
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as unknown as NodeFileSystem;
    const { audit, readRecords } = createRealAudit(tempDir);
    const ctx = makeCtx(committedFs, audit);

    const result = await backupToSync(ctx, 'clawspace/file.txt', 'edit_backup');

    expect(result.kind).toBe('created');
    if (result.kind !== 'created') return;
    expect(result).toMatchObject({ durability, error: expect.stringContaining(code) });
    expect(path.isAbsolute(result.path)).toBe(false);
    expect(result.path).not.toContain('durability');
    expect(backupWrites).toBe(1);
    const backupPath = path.relative(tempDir, path.resolve(ctx.workspaceDir, result.path));
    expect(await syncFs.read(backupPath)).toContain('hello world');
    const records = await readRecords();
    const event = records.find((record) => record.type === 'file_tool_backup_durability_degraded');
    expect(event).toBeDefined();
    expect(event!.cols).toContain(`commit=${kind}`);
    expect(event!.cols).toContain(`backup_path=${result.path}`);
    expect(event!.cols.join(' ')).toContain(code);
  });

  it('helper 返回 failed 且 error 可读：备份写失败不吞成 absent', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');
    const failingFs = new Proxy(syncFs, {
      get(target, prop) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (p.includes('tasks/sync/write/')) throw new Error('[EIO] synthetic backup EIO');
            return target.writeAtomic(p, content);
          };
        }
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as unknown as NodeFileSystem;
    const { audit, readRecords } = createRealAudit(tempDir);
    const ctx = makeCtx(failingFs, audit);

    const result = await backupToSync(ctx, 'clawspace/file.txt', 'file_backup');

    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') return;
    expect(result.error).toContain('EIO');
    const records = await readRecords();
    expect(records.some((record) => record.type === 'file_tool_backup_failed')).toBe(true);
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
      get(target, prop) {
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
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as unknown as NodeFileSystem;
    const { audit, readRecords } = createRealAudit(tempDir);
    const ctx = makeCtx(committedFs, audit);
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
    const records = await readRecords();
    const committed = records.find((record) => record.type === 'file_edit_committed');
    expect(committed).toBeDefined();
    expect(committed!.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `before_hash=${computeContentHash('hello world')}`,
      `after_hash=${computeContentHash('hi world')}`,
      `backup_path=${result.backupPath}`,
      `backup_durability=${durability}`,
      'replaced=1',
      'edit_count=1',
    ]));
    const payload = committed!.cols.join(' ');
    expect(payload).not.toContain('hello world');
    expect(payload).not.toContain('hi world');
    if (durability !== 'durable') {
      expect(payload).toContain('backup_durability_error=');
      expect(records.some((record) => record.type === 'file_tool_backup_durability_degraded')).toBe(true);
    }
  });

  it('editCommit 消费 absent：备份前目标消失 → backup-failed 且 0 目标写入，文件仍缺失', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');

    let existsCalls = 0;
    const vanishingFs = new Proxy(syncFs, {
      get(target, prop) {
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
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as unknown as NodeFileSystem;

    const { audit, readRecords } = createRealAudit(tempDir);
    const ctx = makeCtx(vanishingFs, audit);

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
    const records = await readRecords();
    expect(records.some((record) => record.type === 'file_edit_backup_failed')).toBe(true);
  });

  it('editCommit 消费 failed：备份写失败 → backup-failed，原文件保持（与既有用例互补）', async () => {
    await syncFs.ensureDir('clawspace');
    await syncFs.ensureDir('tasks/sync/write');
    await syncFs.writeAtomic('clawspace/file.txt', 'hello world');

    let backupWriteAttempts = 0;
    const failingFs = new Proxy(syncFs, {
      get(target, prop) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (p.includes('tasks/sync/write/')) {
              backupWriteAttempts++;
              throw new Error('[ENOSPC] synthetic backup ENOSPC');
            }
            return target.writeAtomic(p, content);
          };
        }
        return forwardNodeFileSystemProperty(target, prop);
      },
    }) as unknown as NodeFileSystem;

    const { audit, readRecords } = createRealAudit(tempDir);
    const ctx = makeCtx(failingFs, audit);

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
    const records = await readRecords();
    expect(records.some((record) => record.type === 'file_edit_backup_failed')).toBe(true);
  });
});
