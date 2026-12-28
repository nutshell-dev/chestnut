import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BlockIdIndex, DIALOG_AUDIT_EVENTS, DialogStore } from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import snapshot from '../../../src/cli/audit-events.snapshot.json';

/**
 * phase 1822 (block-index-event-outside-catalog):
 * BlockIdIndex.load 的真实失败路径必须发射 owner catalog 内已登记的
 * block_id_index_load_failed 事件（值与 CLI 快照一致），成功/ENOENT 不新增事件。
 * 不使用 vi.mock：通过真实 NodeFileSystem + 边界注入驱动真实 load。
 */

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

/** 只让 readSync 抛 I/O 错误的真实 fs（load 的其余路径不变） */
class IndexReadUnavailableFs extends NodeFileSystem {
  override readSync(_relativePath: string): string {
    throw new Error('index read unavailable');
  }
}

describe('block index audit catalog', () => {
  let dir: string;
  let auditDir: string;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    dir = await createTrackedTempDir('chestnut-test-');
    auditDir = await createTrackedTempDir('chestnut-audit-');
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    const outcome = await audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dir);
    await cleanupTempDir(auditDir);
  });

  it('shape failure emits the registered event and unchanged reason', async () => {
    // @verifies DialogStore-BLOCK-INDEX
    const fs = new NodeFileSystem({ baseDir: dir });
    const index = new BlockIdIndex(fs, '');
    await fs.writeAtomic(index.indexPath, '[]');

    index.load(audit);

    const events = await readAuditTuples(auditFs);
    expect(events).toEqual([[
      DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_LOAD_FAILED,
      'reason=Error: BlockIdIndex: root must be a plain object',
    ]]);
    expect(DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_LOAD_FAILED)
      .toBe('block_id_index_load_failed');
    expect(snapshot.modules['foundation_dialog-store_audit-events'])
      .toContain('block_id_index_load_failed');
    expect(await fs.read(index.indexPath)).toBe('[]');
  });

  it('missing index file is ENOENT recovery without any event', async () => {
    // @verifies DialogStore-BLOCK-INDEX
    const fs = new NodeFileSystem({ baseDir: dir });
    const index = new BlockIdIndex(fs, '');

    index.load(audit);

    const events = await readAuditTuples(auditFs);
    expect(events).toEqual([]);
    expect(index.size).toBe(0);
  });

  it('valid index file resolves without any event', async () => {
    // @verifies DialogStore-BLOCK-INDEX
    const fs = new NodeFileSystem({ baseDir: dir });
    const index = new BlockIdIndex(fs, '');
    await fs.writeAtomic(index.indexPath, '{"abcdefgh":"full-id"}');

    index.load(audit);

    expect(index.resolve('abcdefgh')).toBe('full-id');
    const events = await readAuditTuples(auditFs);
    expect(events).toEqual([]);
  });

  it('raw read failure emits exactly one registered event with stable reason', async () => {
    // @verifies DialogStore-BLOCK-INDEX
    const index = new BlockIdIndex(new IndexReadUnavailableFs({ baseDir: dir }), '');

    index.load(audit);

    const events = await readAuditTuples(auditFs);
    expect(events).toEqual([[
      DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_LOAD_FAILED,
      'reason=Error: index read unavailable',
    ]]);
    expect(index.size).toBe(0);
  });

  it('DialogStore.save 分配不冲突块标识，持久化后新 BlockIdIndex 实例重开精确解析', async () => {
    // @verifies DialogStore-BLOCK-INDEX
    const fs = new NodeFileSystem({ baseDir: dir });
    const store = new DialogStore(fs, '', audit, 'current.json', 'claw-block-index');

    const saveResult = await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_1', name: 'alpha', input: { value: 1 } },
          { type: 'text', text: 'between tools' },
          { type: 'tool_use', id: 'tu_2', name: 'beta', input: { value: 2 } },
        ]},
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'r1' },
          { type: 'tool_result', tool_use_id: 'tu_2', content: 'r2' },
        ]},
      ],
      toolsForLLM: [],
    });

    expect(saveResult.blockIndexPersisted).toBe(true);
    expect(saveResult.assignedBlockIds.length).toBe(5);
    const shortIds = saveResult.assignedBlockIds.map(a => a.shortId);
    const fullIds = saveResult.assignedBlockIds.map(a => a.blockId);
    expect(new Set(shortIds).size).toBe(shortIds.length);
    expect(new Set(fullIds).size).toBe(fullIds.length);

    // 重开：全新实例从磁盘 block-index.json load
    const reopened = new BlockIdIndex(fs, '');
    reopened.load(audit);
    expect(reopened.size).toBe(shortIds.length);
    for (const assignment of saveResult.assignedBlockIds) {
      expect(reopened.resolve(assignment.shortId)).toBe(assignment.blockId);
    }
    const events = await readAuditTuples(auditFs);
    expect(events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_LOAD_FAILED)).toEqual([]);
  });

  it('索引写失败不推翻主写、保留 dirty 重试依据，恢复后再次 save 收敛全部映射', async () => {
    // @verifies DialogStore-BLOCK-INDEX
    const fs = new NodeFileSystem({ baseDir: dir });
    const probeIndex = new BlockIdIndex(fs, '');
    const indexPath = probeIndex.indexPath;
    const originalWriteAtomicSync = fs.writeAtomicSync.bind(fs);
    let injectedFailures = 0;
    const writeSpy = vi.spyOn(fs, 'writeAtomicSync').mockImplementation((path, content) => {
      if (path === indexPath && injectedFailures === 0) {
        injectedFailures += 1;
        throw Object.assign(new Error('EIO: simulated index write failure'), { code: 'EIO' });
      }
      return originalWriteAtomicSync(path, content);
    });

    const store = new DialogStore(fs, '', audit, 'current.json', 'claw-block-index');
    const firstSnapshot = {
      systemPrompt: 'first-system',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_first', name: 'alpha', input: { first: true } },
        ] },
      ],
      toolsForLLM: [],
    };
    const first = await store.save(firstSnapshot);

    expect(injectedFailures).toBe(1);
    expect(first.blockIndexPersisted).toBe(false);
    expect(first.assignedBlockIds).toHaveLength(1);

    // 主文件 current.json 已真实持久化新会话，不被索引失败推翻
    const persistedRaw = await fs.read('current.json');
    const persisted = JSON.parse(persistedRaw);
    expect(persisted.systemPrompt).toBe('first-system');
    expect(persisted.messages).toHaveLength(1);

    const failedEvents = (await readAuditTuples(auditFs))
      .filter(e => e[0] === DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_SAVE_FAILED);
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0][1]).toBe(`path=${indexPath}`);
    expect(failedEvents[0].join(' ')).toContain('EIO');

    // 恢复可写后再次保存：dirty 保留触发重试，全部短 ID 落盘收敛
    writeSpy.mockRestore();
    const secondSnapshot = {
      systemPrompt: 'second-system',
      messages: [
        { role: 'user', content: 'next turn' },
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_second', name: 'beta', input: { second: true } },
        ] },
      ],
      toolsForLLM: [],
    };
    const second = await store.save(secondSnapshot);
    expect(second.blockIndexPersisted).toBe(true);
    expect(second.assignedBlockIds).toHaveLength(1);

    const reopened = new BlockIdIndex(fs, '');
    reopened.load(audit);
    for (const assignment of [...first.assignedBlockIds, ...second.assignedBlockIds]) {
      expect(reopened.resolve(assignment.shortId)).toBe(assignment.blockId);
    }
    expect(reopened.size).toBe(first.assignedBlockIds.length + second.assignedBlockIds.length);
    const finalSaveFailures = (await readAuditTuples(auditFs))
      .filter(e => e[0] === DIALOG_AUDIT_EVENTS.BLOCK_ID_INDEX_SAVE_FAILED);
    expect(finalSaveFailures).toHaveLength(1);
  });
});
