import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * edit tool tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';

import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { computeContentHash } from '../../../src/foundation/file-tool/file-hash.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { createAuditWriter, createAuditReader, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';

import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const MTIME_ADVANCE_OFFSET_MS = 5_000;

describe('edit tool', () => {
  let tempDir: string;
  let mockFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let ctx: ExecContextImpl;

  beforeEach(async () => {
    vi.restoreAllMocks();
    tempDir = await createTempDir();
    mockFs = new NodeFileSystem({ baseDir: tempDir });
    const auditDir = path.join(tempDir, 'audit');
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    const audit = createAuditWriter(auditFs, 'audit.tsv');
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

  async function readAuditRecords(): Promise<AuditRecord[]> {
    const records: AuditRecord[] = [];
    const reader = createAuditReader(auditFs, 'audit.tsv');
    for await (const record of reader.read()) records.push(record);
    reader.close();
    return records;
  }

  // @verifies FileTool-EDIT-SINGLE
  // @verifies FileTool-EDIT-COMMIT-EVENT
  it('should replace unique match', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'hello',
      newText: 'hi',
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('Edited:');
    expect(result.content).toContain('replaced 1/1');
    // phase 1434: diff preview shows context with - / + markers
    expect(result.content).toContain('@@ around line 1 @@');
    expect(result.content).toContain('- hello');
    expect(result.content).toContain('+ hi');
    expect(result.metadata).toEqual({ replaced: 1 });

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hi world');
    expect(ctx.readFileState.get('clawspace/file.txt')).toEqual({
      hash: computeContentHash('hi world'),
      isFullRead: false,
    });

    const backupPath = /\(backup: ([^)]+)\)/.exec(result.content)?.[1];
    expect(backupPath).toBeDefined();
    const committed = (await readAuditRecords()).find((record) => record.type === 'file_edit_committed');
    expect(committed).toBeDefined();
    expect(committed!.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `before_hash=${computeContentHash('hello world')}`,
      `after_hash=${computeContentHash('hi world')}`,
      `backup_path=${backupPath}`,
      'replaced=1',
      'edit_count=1',
    ]));
    expect(committed!.cols.join(' ')).not.toContain('hello world');
    expect(committed!.cols.join(' ')).not.toContain('hi world');
  });

  // @verifies FileTool-EDIT-KNOWLEDGE-INHERIT
  it.each([
    ['full-current', true],
    ['partial-current', false],
    ['full-stale', false],
  ] as const)('Phase 2281 D01-D03: unique edit inherits full-file knowledge only from %s source', async (mode, expectedFull) => {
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

    const result = await editTool.execute({
      path: 'knowledge.txt',
      oldText: 'local-old',
      newText: 'local-new',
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

  // @verifies FileTool-EDIT-SINGLE
  it('should replace all matches with replaceAll=true (requires prior full read — phase 1447)', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'foo bar foo baz foo');

    // phase 1447: replaceAll=true requires fullread gate (same as write overwrite)
    await readTool.execute({ path: 'file.txt' }, ctx);

    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'foo',
      newText: 'qux',
      replaceAll: true,
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('replaced 3/3');
    expect(result.metadata).toEqual({ replaced: 3 });

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('qux bar qux baz qux');
  });

  // @verifies FileTool-EDIT-SINGLE
  it('should fail loud on 0 match', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');

    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'notfound',
      newText: 'replacement',
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('0 matches');
    expect(result.content).toContain('Verify current content with `read`');

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');
  });

  // @verifies FileTool-EDIT-SINGLE
  it('should fail loud on multiple matches without replaceAll', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'foo bar foo');

    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'foo',
      newText: 'qux',
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('2 matches');
    expect(result.content).toContain('replaceAll=true');
    expect(result.content).toContain('Expand oldText with surrounding context');
    expect(result.content).toContain('Use `read` to confirm');

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('foo bar foo');
  });

  // @verifies FileTool-EDIT-SINGLE
  it('should reject when file does not exist', async () => {
    const result = await editTool.execute({
      path: 'nonexistent.txt',
      oldText: 'a',
      newText: 'b',
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('does not exist');
    expect(result.content).toContain('use write to create');
  });

  // @verifies FileTool-EDIT-SINGLE
  it('should backup to syncDir with frontmatter', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/versioned.txt', 'original content');

    const result = await editTool.execute({
      path: 'versioned.txt',
      oldText: 'original',
      newText: 'updated',
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('backup:');

    const syncDir = path.join(tempDir, 'tasks', 'sync');
    const syncFiles = await fs.readdir(path.join(syncDir, 'write')).catch(() => []);
    expect(syncFiles.length).toBeGreaterThan(0);
    const backupFile = syncFiles[0];
    const backupContent = await fs.readFile(path.join(syncDir, 'write', backupFile), 'utf-8');
    expect(backupContent).toContain('source: edit_backup');
    expect(backupContent).toContain('original_path: clawspace/versioned.txt');
    expect(backupContent).toContain('original content');
  });

  // @verifies FileTool-EDIT-SINGLE
  it('should use atomic write', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/atomic.txt', 'hello');
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

    await editTool.execute({
      path: 'atomic.txt',
      oldText: 'hello',
      newText: 'world',
    }, ctx);

    expect(writeSpy).toHaveBeenCalledWith('clawspace/atomic.txt', 'world');
    writeSpy.mockRestore();
  });

  // phase 1109 Step C: backup failure is now fail-closed (contract reversal)
  it('fails and leaves file untouched when backup fails', async () => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');
    const originalWriteAtomic = mockFs.writeAtomic.bind(mockFs);
    const writeSpy = vi.spyOn(mockFs, 'writeAtomic').mockImplementation(async (...args: [string, string]) => {
      const [targetPath] = args;
      // Fail the backup write (sync scratch) but let any target write pass through.
      if (targetPath.includes('/sync/write/') || targetPath.includes('tasks\\sync\\write\\')) {
        throw new Error('disk full');
      }
      return originalWriteAtomic(...args);
    });

    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'hello',
      newText: 'hi',
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('backup could not be created');

    const content = await mockFs.read('clawspace/file.txt');
    expect(content).toBe('hello world');
    expect(writeSpy.mock.calls.filter(([p]) => p.includes('tasks/sync/write/'))).toHaveLength(1);
    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(0);
    expect(await fs.readdir(path.join(tempDir, 'tasks', 'sync', 'write')).catch(() => [])).toEqual([]);
    const auditRecords = await readAuditRecords();
    expect(auditRecords.some((record) => record.type === 'file_tool_backup_failed')).toBe(true);
    expect(auditRecords.some((record) => record.type === 'file_edit_backup_failed')).toBe(true);
    writeSpy.mockRestore();
  });

  // @verifies FileTool-EDIT-COMMIT-EVENT
  it.each([
    ['durable', 'durable'],
    ['committed_platform_limited', 'platform_limited'],
    ['committed_durability_unknown', 'unknown'],
  ] as const)('phase 2154 B6 edit 消费 %s：一次备份/一次编辑，artifact path 与 notice/audit 可观察', async (kind, durability) => {
    await mockFs.ensureDir('clawspace');
    await mockFs.writeAtomic('clawspace/file.txt', 'hello world');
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
    const result = await editTool.execute({ path: 'file.txt', oldText: 'hello', newText: 'hi' }, ctx);

    expect(result.success).toBe(true);
    expect(await mockFs.read('clawspace/file.txt')).toBe('hi world');
    expect(writeSpy.mock.calls.filter(([p]) => p.includes('tasks/sync/write/'))).toHaveLength(1);
    expect(writeSpy.mock.calls.filter(([p]) => p === 'clawspace/file.txt')).toHaveLength(1);
    const backupPath = /\(backup: ([^)]+)\)/.exec(result.content)?.[1];
    expect(backupPath).toBeDefined();
    expect(path.isAbsolute(backupPath!)).toBe(false);
    expect(backupPath).not.toContain('durability');
    expect(await fs.readFile(path.resolve(ctx.workspaceDir, backupPath!), 'utf8')).toContain('hello world');
    const auditRecords = await readAuditRecords();
    const committed = auditRecords.find((record) => record.type === 'file_edit_committed');
    const degraded = auditRecords.find((record) => record.type === 'file_tool_backup_durability_degraded');
    expect(committed).toBeDefined();
    expect(committed!.cols).toEqual(expect.arrayContaining([
      'tool=edit',
      'path=file.txt',
      `before_hash=${computeContentHash('hello world')}`,
      `after_hash=${computeContentHash('hi world')}`,
      `backup_path=${backupPath}`,
      `backup_durability=${durability}`,
      'replaced=1',
      'edit_count=1',
    ]));
    expect(committed!.cols.join(' ')).not.toContain('hello world');
    expect(committed!.cols.join(' ')).not.toContain('hi world');
    if (durability === 'durable') {
      expect(result.metadata).toEqual({ replaced: 1 });
      expect(degraded).toBeUndefined();
    } else {
      expect(result.content).toContain(`[backup committed; durability ${durability}]`);
      expect(result.metadata).toEqual({
        replaced: 1,
        backup_notice: { durability, error: expect.stringContaining('EIO') },
      });
      expect(committed!.cols.join(' ')).toContain('backup_durability_error=');
      expect(degraded).toBeDefined();
    }
    writeSpy.mockRestore();
  });

  // phase 1447: replaceAll fullread + stale gate (asymmetry fix vs write overwrite)
  describe('phase 1447: replaceAll fullread + stale gate', () => {
    // @verifies FileTool-EDIT-SINGLE
    it('rejects replaceAll when file has never been read', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/r.txt', 'foo bar foo');

      const result = await editTool.execute({
        path: 'r.txt',
        oldText: 'foo',
        newText: 'qux',
        replaceAll: true,
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('Read the whole file with read before retrying');
      expect(result.content).not.toContain('replaceAll=true rewrites every match');
      expect(result.content).toContain('without replaceAll');

      const content = await mockFs.read('clawspace/r.txt');
      expect(content).toBe('foo bar foo');
    });

    // @verifies FileTool-EDIT-SINGLE
    it('rejects replaceAll after partial read (limit smaller than totalLines)', async () => {
      await mockFs.ensureDir('clawspace');
      const lines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1} foo`).join('\n');
      await mockFs.writeAtomic('clawspace/p.txt', lines);

      // partial read: only 10 lines of 50
      await readTool.execute({ path: 'p.txt', limit: 10 }, ctx);

      const result = await editTool.execute({
        path: 'p.txt',
        oldText: 'foo',
        newText: 'qux',
        replaceAll: true,
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('Read the whole file with read before retrying');
      expect(result.content).not.toContain('replaceAll=true rewrites every match');
    });

    // @verifies FileTool-EDIT-SINGLE
    it('allows replaceAll after full read', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/f.txt', 'foo bar foo');

      await readTool.execute({ path: 'f.txt' }, ctx);

      const result = await editTool.execute({
        path: 'f.txt',
        oldText: 'foo',
        newText: 'qux',
        replaceAll: true,
      }, ctx);

      expect(result.success).toBe(true);
      const content = await mockFs.read('clawspace/f.txt');
      expect(content).toBe('qux bar qux');
    });

    // @verifies FileTool-EDIT-SINGLE
    it('rejects replaceAll when file modified externally since last read (stale)', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/s.txt', 'foo bar foo');

      await readTool.execute({ path: 's.txt' }, ctx);

      // external modification: advance mtime + change content
      const target = path.join(tempDir, 'clawspace/s.txt');
      await fs.writeFile(target, 'foo CHANGED foo');
      const future = new Date(Date.now() + MTIME_ADVANCE_OFFSET_MS);
      await fs.utimes(target, future, future);

      const result = await editTool.execute({
        path: 's.txt',
        oldText: 'foo',
        newText: 'qux',
        replaceAll: true,
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('The contents of "s.txt" have changed.');

      // file should be unchanged (rollback)
      const content = await mockFs.read('clawspace/s.txt');
      expect(content).toBe('foo CHANGED foo');
    });

    // @verifies FileTool-EDIT-SINGLE
    it('allows replaceAll=false (default) without read prerequisite', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/d.txt', 'unique-pattern content');

      // no read; unique-match edit should still work
      const result = await editTool.execute({
        path: 'd.txt',
        oldText: 'unique-pattern',
        newText: 'changed',
      }, ctx);

      expect(result.success).toBe(true);
    });
  });

  // phase 1456: error diagnostic + edge case polish
  describe('phase 1456: error diagnostics + edge cases', () => {
    // @verifies FileTool-EDIT-SINGLE
    it('0 match error includes near-miss hint when similar line exists', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/n.txt', 'header\nexport function foo(x: number)\nfooter');

      const result = await editTool.execute({
        path: 'n.txt',
        oldText: 'export function foo(x: number, y: string)',
        newText: 'whatever',
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('0 matches for oldText');
      expect(result.content).toContain('Near matches');
      expect(result.content).toContain('exact-prefix');
      expect(result.content).toContain('export function foo(x: number)');
    });

    // @verifies FileTool-EDIT-SINGLE
    it('multi match error includes line numbers list (first 5 + overflow indicator)', async () => {
      await mockFs.ensureDir('clawspace');
      const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1} target`).join('\n');
      await mockFs.writeAtomic('clawspace/m.txt', lines);

      const result = await editTool.execute({
        path: 'm.txt',
        oldText: 'target',
        newText: 'replaced',
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('8 matches');
      expect(result.content).toContain('at lines: 1, 2, 3, 4, 5, +3 more');
    });

    // @verifies FileTool-EDIT-SINGLE
    it('rejects no-op edit (oldText === newText) without touching file', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/nop.txt', 'unique content');
      const writeSpy = vi.spyOn(mockFs, 'writeAtomic');

      const result = await editTool.execute({
        path: 'nop.txt',
        oldText: 'unique',
        newText: 'unique',
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('no-op');
      // no fs write should happen
      const fileWrites = writeSpy.mock.calls.filter(([p]) => p === 'clawspace/nop.txt');
      expect(fileWrites.length).toBe(0);
      writeSpy.mockRestore();
    });

    // phase 1109 Step B: literal replacement regression
    describe('phase 1109: literal replacement semantics', () => {
      it('writes replacement tokens literally (not as JS replacement templates)', async () => {
        await mockFs.ensureDir('clawspace');
        await mockFs.writeAtomic('clawspace/tokens.txt', "pattern = r'\\d+$'");

        const result = await editTool.execute({
          path: 'tokens.txt',
          oldText: "r'\\d+$'",
          newText: "r'\\w+'",
        }, ctx);

        expect(result.success).toBe(true);
        const content = await mockFs.read('clawspace/tokens.txt');
        expect(content).toBe("pattern = r'\\w+'");
      });

      it("treats $& / $$ / `$` / $\\' / \\1 / \\g<1> as literal newText", async () => {
        await mockFs.ensureDir('clawspace');
        await mockFs.writeAtomic('clawspace/lit.txt', 'PLACEHOLDER');

        const result = await editTool.execute({
          path: 'lit.txt',
          oldText: 'PLACEHOLDER',
          newText: "$$\\1\\g<1>$&$`$'",
        }, ctx);

        expect(result.success).toBe(true);
        const content = await mockFs.read('clawspace/lit.txt');
        expect(content).toBe("$$\\1\\g<1>$&$`$'");
      });

      it('preserves emoji and CRLF literally', async () => {
        await mockFs.ensureDir('clawspace');
        await mockFs.writeAtomic('clawspace/emoji.txt', 'hello 🌍\r\n世界');

        const result = await editTool.execute({
          path: 'emoji.txt',
          oldText: 'hello',
          newText: 'hi',
        }, ctx);

        expect(result.success).toBe(true);
        const content = await mockFs.read('clawspace/emoji.txt');
        expect(content).toBe('hi 🌍\r\n世界');
      });
    });

    // @verifies FileTool-EDIT-SINGLE
    it('rejects empty oldText immediately', async () => {
      await mockFs.ensureDir('clawspace');
      await mockFs.writeAtomic('clawspace/e.txt', 'content');

      const result = await editTool.execute({
        path: 'e.txt',
        oldText: '',
        newText: 'whatever',
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('oldText must be a non-empty string');
    });
  });
});
