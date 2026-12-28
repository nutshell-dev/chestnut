/**
 * Archive invariants — real NodeFileSystem + real AuditWriter/AuditReader
 * (archive lifecycle, archive read typing, listArchiveDialogFiles error/TOCTOU).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeSession } from '../../helpers/session-fixtures.js';
import { DialogStore } from '../../../src/foundation/dialog-store/store.js';
import { listArchiveDialogFiles } from '../../../src/foundation/dialog-store/list-archive.js';
import { DialogStoreError, DialogIOError, CorruptionError } from '../../../src/foundation/dialog-store/errors.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { isFileNotFound, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, createAuditReader } from '../../../src/foundation/audit/index.js';
import { DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/audit-events.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

type AuditEventTuple = [string, ...string[]];

async function readAuditTuples(auditFs: FileSystem): Promise<AuditEventTuple[]> {
  const reader = createAuditReader(auditFs, 'audit.tsv');
  try {
    const events: AuditEventTuple[] = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  } finally {
    reader.close();
  }
}

/** 仅对指定归档文件 read 注入 EIO，其余路径走真实 NodeFileSystem */
class ArchiveReadFaultFs extends NodeFileSystem {
  constructor(baseDir: string, private readonly failingPath: string) {
    super({ baseDir });
  }

  override async read(path: string): Promise<string> {
    if (path === this.failingPath) {
      throw Object.assign(new Error('EIO: simulated archive read failure'), { code: 'EIO' });
    }
    return super.read(path);
  }
}

describe('DialogStore archive lifecycle', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let store: DialogStore;
  const dialogDir = 'dialog';
  const filename = 'current.json';
  const clawId = 'test-claw';

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('chestnut-archive-data-');
    auditDir = await createTrackedTempDir('chestnut-archive-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    store = new DialogStore(fs, dialogDir, audit, filename, clawId);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const outcome = await audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dataDir);
    await cleanupTempDir(auditDir);
  });

  it('归档将当前会话移为时间戳加随机后缀的不可变文件并可完整读回', async () => {
    // @verifies DialogStore-ARCHIVE-LIFECYCLE
    const snapshot = {
      systemPrompt: 'pre-archive',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello archive' }] }],
      toolsForLLM: [],
    };
    await store.save(snapshot);

    await store.archive();

    expect(await store.hasCurrent()).toBe(false);
    const archives = await store.listArchives();
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatch(/^\d+_[a-zA-Z0-9-]+\.json$/);

    const restored = await store.readArchive(archives[0]);
    expect(restored.version).toBe(2);
    expect(restored.systemPrompt).toBe('pre-archive');
    expect(restored.messages).toHaveLength(1);
    expect(restored.messages[0].role).toBe('user');
    expect(restored.messages[0].content).toEqual([
      expect.objectContaining({ type: 'text', text: 'hello archive' }),
    ]);

    // 后续保存新会话不改写已归档快照（不可变历史）
    await store.save({
      systemPrompt: 'next-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'new session' }] }],
      toolsForLLM: [],
    });
    const reread = await store.readArchive(archives[0]);
    expect(reread.systemPrompt).toBe('pre-archive');
    expect(reread.updatedAt).toBe(restored.updatedAt);
    expect(await store.listArchives()).toEqual(archives);
  });

  it('归档重置派生长度缓存，归档后保存更短新会话不触发长度回退告警', async () => {
    // @verifies DialogStore-ARCHIVE-LIFECYCLE
    await store.save({
      systemPrompt: 'long-session',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'm1' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'm2' }] },
        { role: 'user', content: [{ type: 'text', text: 'm3' }] },
      ],
      toolsForLLM: [],
    });

    await store.archive();
    expect(await store.hasCurrent()).toBe(false);

    await store.save({
      systemPrompt: 'short-new-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'only one' }] }],
      toolsForLLM: [],
    });

    const events = await readAuditTuples(auditFs);
    const lengthRegressions = events.filter(
      e => e[0] === DIALOG_AUDIT_EVENTS.DIALOG_INVARIANT_VIOLATED && e.includes('kind=length_regressed'),
    );
    expect(lengthRegressions).toEqual([]);
  });

  it('当前文件缺席时 archive 幂等不抛错、不产生归档并留可观察审计', async () => {
    // @verifies DialogStore-ARCHIVE-LIFECYCLE
    await expect(store.archive()).resolves.toBeUndefined();
    await expect(store.archive()).resolves.toBeUndefined();

    expect(await store.hasCurrent()).toBe(false);
    expect(await store.listArchives()).toEqual([]);

    const events = await readAuditTuples(auditFs);
    const idempotentEvents = events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.ARCHIVE_ALREADY_ARCHIVED);
    expect(idempotentEvents).toEqual([
      [DIALOG_AUDIT_EVENTS.ARCHIVE_ALREADY_ARCHIVED, 'path=dialog/current.json'],
      [DIALOG_AUDIT_EVENTS.ARCHIVE_ALREADY_ARCHIVED, 'path=dialog/current.json'],
    ]);
  });

  it('归档 move 失败保留原始错误、原 current 文件与 ARCHIVE_FAILED 审计', async () => {
    // @verifies DialogStore-ARCHIVE-LIFECYCLE
    await store.save({
      systemPrompt: 'pre-archive',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'keep me' }] }],
      toolsForLLM: [],
    });

    const moveSpy = vi.spyOn(fs, 'move').mockRejectedValueOnce(new Error('disk full'));

    await expect(store.archive()).rejects.toThrow('disk full');

    expect(moveSpy).toHaveBeenCalledTimes(1);
    expect(await store.hasCurrent()).toBe(true);
    expect(await store.listArchives()).toEqual([]);
    const events = await readAuditTuples(auditFs);
    const failed = events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.ARCHIVE_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0][1]).toBe('path=dialog/current.json');
    expect(failed[0][2]).toContain('disk full');
  });
});

describe('DialogStore archive read invariants', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let store: DialogStore;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('chestnut-archive-data-');
    auditDir = await createTrackedTempDir('chestnut-archive-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    store = new DialogStore(fs, 'dialog', audit, 'current.json', 'c1');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const outcome = await audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dataDir);
    await cleanupTempDir(auditDir);
  });

  it('listArchives 跳过非数字前缀 .json 并按时间升序，load 从最新合法归档恢复', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    await fs.ensureDir('dialog/archive');
    await fs.writeAtomic('dialog/archive/1700000000_a.json', JSON.stringify(makeSession({
      clawId: 'c1',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
      systemPrompt: 'sp-older',
      messages: [{ role: 'user', content: 'older' }],
    })));
    await fs.writeAtomic('dialog/archive/1700000001_b.json', JSON.stringify(makeSession({
      clawId: 'c1',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
      systemPrompt: 'sp-latest',
      messages: [{ role: 'user', content: 'latest' }],
    })));
    await fs.writeAtomic('dialog/archive/notes.json', '{}');
    await fs.writeAtomic('dialog/archive/meta.json', '{}');
    await fs.writeAtomic('dialog/archive/1700000002_note.txt', 'not a json');
    await fs.writeAtomic('dialog/current.json', '{ broken json');

    expect(await store.listArchives()).toEqual(['1700000000_a.json', '1700000001_b.json']);

    const result = await store.load();
    if (result.source !== 'archive') {
      throw new Error(`expected archive recovery, got ${result.source}`);
    }
    expect(result.session.systemPrompt).toBe('sp-latest');
    expect(result.session.messages[0].content).toBe('latest');
  });

  it('readArchive 拒绝越界与非法文件名并抛 DialogStoreError', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    await fs.ensureDir('dialog/archive');
    for (const badName of ['../current.json', 'sub/1.json', '..', '.', '../../escape.json']) {
      await expect(store.readArchive(badName)).rejects.toBeInstanceOf(DialogStoreError);
      await expect(store.readArchive(badName)).rejects.toThrow(`Invalid archive filename: "${badName}"`);
    }
  });

  it('readArchive 对缺席文件抛文件未找到错误（不归类为 I/O 或损坏）', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    const missingName = '1700000999_missing.json';
    const err: unknown = await store.readArchive(missingName).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(isFileNotFound(err)).toBe(true);
    expect(err).not.toBeInstanceOf(DialogIOError);
    expect(err).not.toBeInstanceOf(CorruptionError);
  });

  it('readArchive 对底层读 I/O 异常抛 DialogIOError 且不隔离原文件', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    const ioName = '1700000004_io.json';
    const relPath = `dialog/archive/${ioName}`;
    await fs.writeAtomic(relPath, JSON.stringify(makeSession({ clawId: 'c1' })));

    const faultFs = new ArchiveReadFaultFs(dataDir, relPath);
    const faultAudit = audit;
    const faultStore = new DialogStore(faultFs, 'dialog', faultAudit, 'current.json', 'c1');

    await expect(faultStore.readArchive(ioName)).rejects.toBeInstanceOf(DialogIOError);
    expect(await fs.exists(relPath)).toBe(true);
    expect(await fs.exists(`dialog/archive/corrupted/${ioName}`)).toBe(false);
  });

  it('readArchive 对损坏 JSON 与未来版本抛 CorruptionError、隔离至 corrupted/ 并留真实审计', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    const brokenName = '1700000005_broken.json';
    const futureName = '1700000006_future.json';
    await fs.writeAtomic(`dialog/archive/${brokenName}`, 'not-valid-json');
    await fs.writeAtomic(`dialog/archive/${futureName}`, JSON.stringify({
      ...makeSession({ clawId: 'c1', systemPrompt: 'future' }),
      version: 999,
    }));

    await expect(store.readArchive(brokenName)).rejects.toBeInstanceOf(CorruptionError);
    await expect(store.readArchive(futureName)).rejects.toBeInstanceOf(CorruptionError);

    expect(await fs.exists(`dialog/archive/${brokenName}`)).toBe(false);
    expect(await fs.exists(`dialog/archive/${futureName}`)).toBe(false);
    expect(await fs.exists(`dialog/archive/corrupted/${brokenName}`)).toBe(true);
    expect(await fs.exists(`dialog/archive/corrupted/${futureName}`)).toBe(true);

    const events = await readAuditTuples(auditFs);
    const isolated = events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.CORRUPTED && e.some(c => c.startsWith('isolated=')));
    expect(isolated).toContainEqual([
      DIALOG_AUDIT_EVENTS.CORRUPTED,
      `file=${brokenName}`,
      `isolated=corrupted/${brokenName}`,
    ]);
    expect(isolated).toContainEqual([
      DIALOG_AUDIT_EVENTS.CORRUPTED,
      `file=${futureName}`,
      `isolated=corrupted/${futureName}`,
    ]);
    expect(events).toContainEqual([
      DIALOG_AUDIT_EVENTS.CORRUPTED,
      `file=${futureName}`,
      'reason=version_unknown',
    ]);
  });

  it('listArchiveDialogFiles 在真实 list 遇 EACCES 时原样传播错误而不吞成空数组', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    await fs.ensureDir('dialog/archive');
    const eaccesErr = Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
    const listSpy = vi.spyOn(fs, 'list').mockRejectedValueOnce(eaccesErr);

    await expect(listArchiveDialogFiles(fs, '')).rejects.toThrow('EACCES');
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('listArchiveDialogFiles 容忍列举后文件在 stat 时 ENOENT 并返回其余真实文件', async () => {
    // @verifies DialogStore-ARCHIVE-READ
    await fs.ensureDir('dialog/archive');
    await fs.writeAtomic('dialog/archive/1700000000_abc.json', JSON.stringify(makeSession({ clawId: 'c1' })));
    await fs.writeAtomic('dialog/archive/1700000001_gone.json', JSON.stringify(makeSession({ clawId: 'c1' })));

    const originalStat = fs.stat.bind(fs);
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (path, opts) => {
      if (path.endsWith('1700000001_gone.json')) {
        throw Object.assign(new Error('ENOENT: file vanished between list and stat'), { code: 'ENOENT' });
      }
      return originalStat(path, opts);
    });

    const refs = await listArchiveDialogFiles(fs, '');
    expect(refs).toHaveLength(1);
    expect(refs[0].name).toBe('1700000000_abc.json');
    expect(statSpy.mock.calls.some(([p]) => String(p).endsWith('1700000001_gone.json'))).toBe(true);
  });
});
