import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { STREAM_AUDIT_EVENTS } from '../../../src/foundation/stream/audit-events.js';
import { PerResourceStreamWriter } from '../../../src/foundation/stream/per-resource-writer.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';

type AuditTuple = [string, ...string[]];

/**
 * Phase 1189 r130 E fork β-4: PerResourceStreamWriter path forensics 现状 lock
 *
 * 应然：path 字段是 audit emit STREAM_AUDIT_EVENTS.APPEND_FAILED 的 forensics 关键 col
 *       caller convention 应保证 path 含 agent/claw/task 标识便于 root cause 定位
 * 实然 (phase 1189 Step A Path #1 实测):
 *   - subagent-executor.ts path = `${taskResultDir}/${STREAM_FILE}`  含 task 标识 forensics OK
 *   - subagent/run.ts        path = `${opts.resultDir}/${STREAM_FILE}` 含 agent 标识 forensics OK
 *   - cli/commands/contract.ts path = STREAM_FILE literal 无 clawId 前缀 真 gap
 * 本测 = 锁现状 + 标 cli/contract gap 推后续业务决策 phase 修
 * 全部使用真实 NodeFileSystem（越界路径触发真实路径守卫拒绝，同名目录触发真实 EISDIR）
 * 与真实 AuditWriter/AuditReader，不标 Stream-* @verifies（caller convention 归调用方核对）。
 */
describe('PerResourceStreamWriter path forensics lock (phase 1189 β-4)', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('writer-inv-data-');
    auditDir = await createTrackedTempDir('writer-inv-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    try {
      expect(audit.disposeWithOutcome().observations.every(o => o.kind === 'completed')).toBe(true);
    } finally {
      await cleanupTempDir(dataDir);
      await cleanupTempDir(auditDir);
    }
  });

  async function readFailedAudit(): Promise<AuditTuple[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const out: AuditTuple[] = [];
      for await (const rec of reader.read()) {
        if (rec.type === STREAM_AUDIT_EVENTS.APPEND_FAILED) out.push([rec.type, ...rec.cols]);
      }
      return out;
    } finally {
      reader.close();
    }
  }

  it('caller convention 1: path 含 agent identifier → audit emit path 字段含 agent-id 子串', async () => {
    const writer = new PerResourceStreamWriter(fs, '/tmp/agents/agent-xyz/stream.jsonl', audit);
    expect(writer.write({ ts: 1, type: 'test' })).toBeUndefined();
    const events = await readFailedAudit();
    expect(events).toHaveLength(1);
    expect(events[0].find(c => c.startsWith('path='))).toContain('agent-xyz');
  });

  it('caller convention 2: path 含 task identifier → audit emit path 字段含 task-id 子串', async () => {
    const writer = new PerResourceStreamWriter(fs, '/tmp/tasks/task-abc/stream.jsonl', audit);
    expect(writer.write({ ts: 1, type: 'test' })).toBeUndefined();
    const events = await readFailedAudit();
    expect(events).toHaveLength(1);
    expect(events[0].find(c => c.startsWith('path='))).toContain('task-abc');
  });

  it('caller convention 3 (gap anchor): cli/contract STREAM_FILE literal path → path 字段仅 file name 无 clawId', async () => {
    fs.ensureDirSync('stream.jsonl');
    const writer = new PerResourceStreamWriter(fs, 'stream.jsonl', audit);
    expect(writer.write({ ts: 1, type: 'system_notify' })).toBeUndefined();
    const events = await readFailedAudit();
    expect(events).toHaveLength(1);
    expect(events[0].find(c => c.startsWith('path='))).toBe('path=stream.jsonl');
  });
});
