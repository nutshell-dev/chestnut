import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * multi_edit tool tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';

import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { computeContentHash } from '../../../src/foundation/file-tool/file-hash.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { createAuditWriter, createAuditReader, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';

import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const MTIME_ADVANCE_OFFSET_MS = 5_000;

describe('multi_edit tool', () => {
  let tempDir: string;
  let mockFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let ctx: ExecContextImpl;

  const readAuditRecords = async (): Promise<AuditRecord[]> => {
    const records: AuditRecord[] = [];
    for await (const record of createAuditReader(auditFs, 'audit.tsv').read()) {
      records.push(record);
    }
    return records;
  };

  const readSyncWriteFiles = async (): Promise<string[]> =>
    fs.readdir(path.join(tempDir, 'tasks', 'sync', 'write')).catch(() => []);

  beforeEach(async () => {
    vi.restoreAllMocks();
    tempDir = await createTempDir();
    mockFs = new NodeFileSystem({ baseDir: tempDir });
    const auditDir = path.join(tempDir, 'audit');
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv');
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

  // @verifies FileTool-MULTI-EDIT
  it('should apply edits sequentially and succeed', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'a b c d');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'a', newText: 'x' },
        { oldText: 'c', newText: 'y' },
      ],
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('2 edits applied');
    // phase 1434: applied summary + first-edit preview
    expect(result.content).toContain('Applied:');
    expect(result.content).toMatch(/edit\[0\]: at line \d+/);
    expect(result.content).toMatch(/edit\[1\]: at line \d+/);
    expect(result.content).toContain('First edit preview:');
    expect(result.content).toContain('@@ around line 1 @@');
    expect(result.content).toContain('- a');
    expect(result.content).toContain('+ x');
    expect(result.metadata).toEqual({ results: [{ index: 0, replaced: 1, line: 1 }, { index: 1, replaced: 1, line: 1 }] });

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('x b y d');
    expect(ctx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('x b y d'),
      isFullRead: false,
    });
  });

  // @verifies FileTool-EDIT-KNOWLEDGE-INHERIT
  it.each([
    ['full-current', true],
    ['partial-current', false],
    ['full-stale', false],
  ] as const)('Phase 2281 D01-D03: unique multi_edit inherits full-file knowledge only from %s source', async (mode, expectedFull) => {
    const original = [
      'local-old',
      'context-1',
      'context-2',
      'context-3',
      'gap-1',
      'gap-2',
      'gap-3',
      'remote-original',
      '',
    ].join('\n');
    const externallyChanged = original.replace('remote-original', 'REMOTE_EXTERNAL_ONLY');
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/knowledge.txt', original);

    if (mode === 'full-current' || mode === 'full-stale') {
      expect((await readTool.execute({ path: 'knowledge.txt' }, ctx)).success).toBe(true);
    } else {
      expect((await readTool.execute({ path: 'knowledge.txt', limit: 1 }, ctx)).success).toBe(true);
    }
    if (mode === 'full-stale') {
      await mockFs.writeAtomic('clawspace/knowledge.txt', externallyChanged);
    }

    const result = await multiEditTool.execute({
      path: 'knowledge.txt',
      edits: [{ oldText: 'local-old', newText: 'local-new' }],
    }, ctx);
    const committed = (mode === 'full-stale' ? externallyChanged : original)
      .replace('local-old', 'local-new');

    expect(result.success).toBe(true);
    expect(result.content).not.toContain('REMOTE_EXTERNAL_ONLY');
    expect(await mockFs.read('clawspace/knowledge.txt')).toBe(committed);
    expect(ctx.readFileState.get('clawspace/knowledge.txt')).toEqual({
      hash: computeContentHash(committed),
      isFullRead: expectedFull,
    });
  });

  // @verifies FileTool-MULTI-EDIT
  it('should abort and rollback on mid-way 0 match', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'hello', newText: 'hi' },
        { oldText: 'notfound', newText: 'replacement' },
      ],
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('edit[1]');
    expect(result.content).toContain('0 matches');
    expect(result.content).toContain('Verify current content with `read`');
    expect(result.content).toContain('an earlier edit may have invalidated this one');
    expect(result.metadata).toEqual({ failed_index: 1, results: [{ index: 0, replaced: 1, line: 1 }] });

    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(0);
    expect(await readSyncWriteFiles()).toEqual([]);
    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');
    writeSpy.mockRestore();
  });

  // @verifies FileTool-MULTI-EDIT
  it('should abort and rollback on mid-way multiple matches without replaceAll', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'foo bar foo');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'bar', newText: 'qux' },
        { oldText: 'foo', newText: 'qux' },
      ],
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('edit[1]');
    expect(result.content).toContain('2 matches');

    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(0);
    expect(await readSyncWriteFiles()).toEqual([]);
    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('foo bar foo');
    writeSpy.mockRestore();
  });

  // @verifies FileTool-MULTI-EDIT
  it('should handle edits that invalidate subsequent edits', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'hello', newText: 'goodbye' },
        { oldText: 'hello', newText: 'hi' },
      ],
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('edit[1]');
    expect(result.content).toContain('0 matches');

    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(0);
    expect(await readSyncWriteFiles()).toEqual([]);
    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');
    writeSpy.mockRestore();
  });

  // @verifies FileTool-MULTI-EDIT
  it('should create a single backup file', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'original content');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'original', newText: 'updated' },
        { oldText: 'content', newText: 'data' },
      ],
    }, ctx);

    expect(result.success).toBe(true);
    expect(writeSpy.mock.calls.filter(([p]) => p.includes('tasks/sync/write/'))).toHaveLength(1);
    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(1);

    const syncDir = path.join(tempDir, 'tasks', 'sync');
    const syncFiles = await readSyncWriteFiles();
    expect(syncFiles).toHaveLength(1);
    const backupContent = await fs.readFile(path.join(syncDir, 'write', syncFiles[0]), 'utf-8');
    expect(backupContent).toContain('source: multi_edit_backup');
    expect(backupContent).toContain('original content');
    writeSpy.mockRestore();
  });

  // @verifies FileTool-MULTI-EDIT
  it('should write atomically once on success', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'a b c');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');
    const readSpy = vi.spyOn(mockFs, 'read');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'a', newText: 'x' },
        { oldText: 'b', newText: 'y' },
      ],
    }, ctx);

    expect(result.success).toBe(true);
    const targetWriteIndex = writeSpy.mock.calls.findIndex(([p]) => p === 'clawspace/file.txt');
    expect(targetWriteIndex).toBeGreaterThanOrEqual(0);
    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(1);
    expect(writeSpy.mock.calls.filter(([p]) => p.includes('tasks/sync/write/'))).toHaveLength(1);
    const targetWriteOrder = writeSpy.mock.invocationCallOrder[targetWriteIndex]!;
    const postWriteVerificationReads = readSpy.mock.calls.filter(([p], index) =>
      p === 'clawspace/file.txt' && readSpy.mock.invocationCallOrder[index]! > targetWriteOrder
    );
    expect(postWriteVerificationReads).toHaveLength(1);
    writeSpy.mockRestore();
    readSpy.mockRestore();
    expect(await mockFs.read('clawspace/file.txt')).toBe('x y c');
  });

  // @verifies FileTool-EDIT-COMMIT-EVENT
  it.each([
    ['durable', 'durable'],
    ['committed_platform_limited', 'platform_limited'],
    ['committed_durability_unknown', 'unknown'],
  ] as const)('phase 2154 B6 multi_edit 消费 %s：单次备份/提交，保留 artifact 并披露 notice/audit', async (kind, durability) => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'a b c');
    const originalWriteAtomic = mockFs.writeAtomic.bind(mockFs);
    const error = Object.assign(new Error(`synthetic ${kind} after rename`), { code: 'EIO' });
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic').mockImplementation(async (p: string, content: string) => {
      const written = await originalWriteAtomic(p, content);
      if (!p.includes('tasks/sync/write/')) return written;
      const override: Awaited<ReturnType<NodeFileSystem['writeAtomic']>> = kind === 'durable'
        ? { kind }
        : { kind, error };
      return override;
    });
    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [{ oldText: 'a', newText: 'x' }, { oldText: 'b', newText: 'y' }],
    }, ctx);

    expect(result.success).toBe(true);
    expect(await mockFs.read('clawspace/file.txt')).toBe('x y c');
    expect(writeSpy.mock.calls.filter(([p]) => p.includes('tasks/sync/write/'))).toHaveLength(1);
    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(1);
    const backupPath = /\(backup: ([^)]+)\)/.exec(result.content)?.[1];
    expect(backupPath).toBeDefined();
    expect(path.isAbsolute(backupPath!)).toBe(false);
    expect(backupPath).not.toContain('durability');
    expect(await fs.readFile(path.resolve(ctx.workspaceDir, backupPath!), 'utf8')).toContain('a b c');
    const records = await readAuditRecords();
    const committedRecords = records.filter((record) => record.type === 'file_edit_committed');
    expect(committedRecords).toHaveLength(1);
    const committed = committedRecords[0]!;
    expect(committed.cols).toEqual(expect.arrayContaining([
      'tool=multi_edit',
      'path=file.txt',
      `before_hash=${computeContentHash('a b c')}`,
      `after_hash=${computeContentHash('x y c')}`,
      `backup_path=${backupPath}`,
      `backup_durability=${durability}`,
      'replaced=2',
      'edit_count=2',
    ]));
    const committedText = committed.cols.join(' ');
    expect(committedText).not.toContain('a b c');
    expect(committedText).not.toContain('x y c');
    const degradedRecords = records.filter((record) => record.type === 'file_tool_backup_durability_degraded');
    if (durability === 'durable') {
      expect(result.metadata).toEqual({
        results: [{ index: 0, replaced: 1, line: 1 }, { index: 1, replaced: 1, line: 1 }],
      });
      expect(degradedRecords).toHaveLength(0);
    } else {
      expect(result.content).toContain(`[backup committed; durability ${durability}]`);
      expect(result.metadata).toEqual({
        results: [{ index: 0, replaced: 1, line: 1 }, { index: 1, replaced: 1, line: 1 }],
        backup_notice: { durability, error: expect.stringContaining('EIO') },
      });
      expect(committedText).toContain('backup_durability_error=');
      expect(degradedRecords).toHaveLength(1);
      expect(degradedRecords[0]!.cols).toEqual(expect.arrayContaining([
        'source=multi_edit_backup',
        'path=clawspace/file.txt',
        `backup_path=${backupPath}`,
        `commit=${kind}`,
        `durability=${durability}`,
      ]));
      expect(degradedRecords[0]!.cols.join(' ')).not.toContain('a b c');
      expect(degradedRecords[0]!.cols.join(' ')).not.toContain('x y c');
    }
    writeSpy.mockRestore();
  });

  it('phase 2154 B6 multi_edit 备份 throw：fail-closed、0 目标写/artifact，BACKUP_FAILED 可见', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'a b c');
    const originalWriteAtomic = mockFs.writeAtomic.bind(mockFs);
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic').mockImplementation(async (p: string, content: string) => {
      if (p.includes('tasks/sync/write/')) throw new Error('[ENOSPC] synthetic backup failure');
      return originalWriteAtomic(p, content);
    });
    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [{ oldText: 'a', newText: 'x' }],
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('backup could not be created');
    expect(await mockFs.read('clawspace/file.txt')).toBe('a b c');
    expect(writeSpy.mock.calls.filter(([p]) => p.includes('tasks/sync/write/'))).toHaveLength(1);
    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(0);
    expect(await readSyncWriteFiles()).toEqual([]);
    const records = await readAuditRecords();
    const toolBackupFailed = records.filter((record) => record.type === 'file_tool_backup_failed');
    const editBackupFailed = records.filter((record) => record.type === 'file_edit_backup_failed');
    expect(toolBackupFailed).toHaveLength(1);
    expect(editBackupFailed).toHaveLength(1);
    expect(toolBackupFailed[0]!.cols).toEqual(expect.arrayContaining([
      'source=multi_edit_backup',
      'path=clawspace/file.txt',
    ]));
    expect(toolBackupFailed[0]!.cols.join(' ')).toContain('ENOSPC');
    expect(editBackupFailed[0]!.cols).toEqual(expect.arrayContaining([
      'tool=multi_edit',
      'path=file.txt',
      `before_hash=${computeContentHash('a b c')}`,
    ]));
    for (const record of [toolBackupFailed[0]!, editBackupFailed[0]!]) {
      expect(record.cols.join(' ')).not.toContain('a b c');
      expect(record.cols.join(' ')).not.toContain('x y c');
    }
    expect(records.some((record) => record.type === 'file_edit_committed')).toBe(false);
    writeSpy.mockRestore();
  });

  // @verifies FileTool-MULTI-EDIT
  it('should write zero times on failure', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'a b c');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'a', newText: 'x' },
        { oldText: 'notfound', newText: 'y' },
      ],
    }, ctx);

    expect(result.success).toBe(false);
    const fileWrites = writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt');
    expect(fileWrites.length).toBe(0);
    expect(await readSyncWriteFiles()).toEqual([]);
    expect(await mockFs.read('clawspace/file.txt')).toBe('a b c');
    writeSpy.mockRestore();
  });

  // @verifies FileTool-MULTI-EDIT
  it('should reject empty edits array', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [],
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('at least 1 edit');
  });

  // phase 1447: multi_edit with any replaceAll=true requires fullread + stale gate
  describe('phase 1447: multi_edit replaceAll fullread + stale gate', () => {
    it('rejects multi_edit when any edit has replaceAll=true and file not fully read', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/r.txt', 'foo bar foo baz');

      const result = await multiEditTool.execute({
        path: 'r.txt',
        edits: [
          { oldText: 'bar', newText: 'BAR' },
          { oldText: 'foo', newText: 'qux', replaceAll: true },
        ],
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('Read the whole file with read before retrying');
      expect(result.content).not.toContain('at least one edit uses replaceAll=true');
      expect(result.content).toContain('without replaceAll');

      const content = await mockFs.read('clawspace/r.txt');
      expect(content).toBe('foo bar foo baz');
    });

    it('allows multi_edit with all unique-match edits (no replaceAll) without prior read', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/u.txt', 'alpha beta gamma');

      const result = await multiEditTool.execute({
        path: 'u.txt',
        edits: [
          { oldText: 'alpha', newText: 'A' },
          { oldText: 'gamma', newText: 'G' },
        ],
      }, ctx);

      expect(result.success).toBe(true);
      const content = await mockFs.read('clawspace/u.txt');
      expect(content).toBe('A beta G');
    });

    it('allows multi_edit with replaceAll after full read', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/f.txt', 'foo bar foo');

      await readTool.execute({ path: 'f.txt' }, ctx);

      const result = await multiEditTool.execute({
        path: 'f.txt',
        edits: [
          { oldText: 'foo', newText: 'qux', replaceAll: true },
        ],
      }, ctx);

      expect(result.success).toBe(true);
      const content = await mockFs.read('clawspace/f.txt');
      expect(content).toBe('qux bar qux');
    });

    it('rejects multi_edit replaceAll when file modified externally since read (stale)', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/s.txt', 'foo bar foo');

      await readTool.execute({ path: 's.txt' }, ctx);

      const target = path.join(tempDir, 'clawspace/s.txt');
      await fs.writeFile(target, 'foo CHANGED foo');
      const future = new Date(Date.now() + MTIME_ADVANCE_OFFSET_MS);
      await fs.utimes(target, future, future);

      const result = await multiEditTool.execute({
        path: 's.txt',
        edits: [
          { oldText: 'foo', newText: 'qux', replaceAll: true },
        ],
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('The contents of "s.txt" have changed.');

      const content = await mockFs.read('clawspace/s.txt');
      expect(content).toBe('foo CHANGED foo');
    });
  });

  // phase 1456: error diagnostic + edge case polish
  describe('phase 1456: error diagnostics + edge cases', () => {
    // @verifies FileTool-MULTI-EDIT
    it('edit[i] 0 match error includes near-miss hint', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/n.txt', 'alpha\nexport function bar(x: number)\nomega');

      const result = await multiEditTool.execute({
        path: 'n.txt',
        edits: [
          { oldText: 'export function bar(x: number, y: string)', newText: 'whatever' },
        ],
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('edit[0] 0 matches');
      expect(result.content).toContain('Near matches');
      expect(result.content).toContain('exact-prefix');
    });

    // @verifies FileTool-MULTI-EDIT
    it('edit[i] multi match error includes line numbers list', async () => {
      await mockFs.ensureDir('clawspace');
      const lines = Array.from({ length: 6 }, (_, i) => `line ${i + 1} target`).join('\n');
      await mockFs.writeAtomic('clawspace/m.txt', lines);

      const result = await multiEditTool.execute({
        path: 'm.txt',
        edits: [
          { oldText: 'target', newText: 'replaced' },
        ],
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('6 matches at lines: 1, 2, 3, 4, 5, +1 more');
    });

    // @verifies FileTool-MULTI-EDIT
    it('rejects no-op edit (oldText === newText) at entry without touching file', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/nop.txt', 'content');
      const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

      const result = await multiEditTool.execute({
        path: 'nop.txt',
        edits: [
          { oldText: 'content', newText: 'replaced' },  // valid first
          { oldText: 'same', newText: 'same' },         // no-op second
        ],
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('edit[1]');
      expect(result.content).toContain('no-op');
      // no fs write should happen
      const fileWrites = writeSpy.mock.calls.filter(([p]) => p === 'clawspace/nop.txt');
      expect(fileWrites.length).toBe(0);
      writeSpy.mockRestore();
    });

    // @verifies FileTool-MULTI-EDIT
    it('rejects empty oldText at entry validation', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/e.txt', 'content');

      const result = await multiEditTool.execute({
        path: 'e.txt',
        edits: [
          { oldText: '', newText: 'whatever' },
        ],
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('edit[0].oldText must be a non-empty string');
    });

    // phase 1109 Step B: literal replacement regression
    describe('phase 1109: literal replacement semantics', () => {
      it('applies replacement tokens literally in a chain', async () => {
        await mockFs.ensureDir('clawspace');
        await mockFs.writeAtomic('clawspace/tokens.txt', "a = r'\\d+$'\nb = r'\\w+'");

        const result = await multiEditTool.execute({
          path: 'tokens.txt',
          edits: [
            { oldText: "r'\\d+$'", newText: "r'\\s+'" },
            { oldText: "r'\\w+'", newText: "r'\\W+'" },
          ],
        }, ctx);

        expect(result.success).toBe(true);
        const content = await mockFs.read('clawspace/tokens.txt');
        expect(content).toBe("a = r'\\s+'\nb = r'\\W+'");
      });

      // @verifies FileTool-MULTI-EDIT
      it('matches against output of previous edit literally', async () => {
        await mockFs.ensureDir('clawspace');
        await mockFs.writeAtomic('clawspace/chain.txt', 'alpha beta');

        const result = await multiEditTool.execute({
          path: 'chain.txt',
          edits: [
            { oldText: 'alpha', newText: '$&' },
            { oldText: '$& beta', newText: 'done' },
          ],
        }, ctx);

        expect(result.success).toBe(true);
        const content = await mockFs.read('clawspace/chain.txt');
        expect(content).toBe('done');
      });
    });

    // @verifies FileTool-MULTI-EDIT
    it('Applied summary annotates line numbers as "before this edit"', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/a.txt', 'alpha beta gamma');

      const result = await multiEditTool.execute({
        path: 'a.txt',
        edits: [
          { oldText: 'alpha', newText: 'A' },
          { oldText: 'gamma', newText: 'G' },
        ],
      }, ctx);

      expect(result.success).toBe(true);
      expect(result.content).toContain('at line 1 (before this edit)');
    });
  });
});
