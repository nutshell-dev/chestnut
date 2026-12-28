import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DialogStore } from '../../../src/foundation/dialog-store/store.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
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

function readCurrentBytes(fs: NodeFileSystem, filename: string): Buffer {
  const size = fs.statSync(filename).size;
  return Buffer.from(fs.readBytesSync(filename, 0, size));
}

describe('phase 1184 loadStableTurnBoundary', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  const filename = 'current.json';
  const clawId = 'test-claw';

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('chestnut-dialog-data-');
    auditDir = await createTrackedTempDir('chestnut-dialog-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });
  afterEach(async () => {
    const outcome = await audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dataDir);
    await cleanupTempDir(auditDir);
  });

  // ─── 主路径 ─────────────────────────────────────────────────────────
  it('已 paired snapshot 0 truncate 行为差', async () => {
    // @verifies DialogStore-TURN-PROJECTION
    const store = new DialogStore(fs, '', audit, filename, clawId);
    await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_1', name: 'foo', input: {} },
        ]},
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
        ]},
      ],
      toolsForLLM: [],
    });
    const diskBefore = readCurrentBytes(fs, filename);
    const loadResult = await store.loadStableTurnBoundary();
    // phase 1816: StableLoadResult 需 narrow——本组用例均为稳定读取成功路径
    if (loadResult.source === 'io_error' || loadResult.source === 'unstable') {
      throw new Error(`unexpected load result: ${loadResult.source}`);
    }
    const { session } = loadResult;
    expect(session.messages.length).toBe(3);  // 0 truncate
    expect(readCurrentBytes(fs, filename).equals(diskBefore)).toBe(true);
    const events = await readAuditTuples(auditFs);
    expect(events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BOUNDARY_TRUNCATED).length).toBe(0);
  });

  // ─── 反向 3 项 ───────────────────────────────────────────────────────
  it('反向 1：末条 unpaired tool_use → 截断 + emit TURN_BOUNDARY_TRUNCATED，磁盘字节不变', async () => {
    // @verifies DialogStore-TURN-PROJECTION
    const store = new DialogStore(fs, '', audit, filename, clawId);
    await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_1', name: 'foo', input: {} },
        ]},
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
        ]},
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_2', name: 'bar', input: {} },  // unpaired
        ]},
      ],
      toolsForLLM: [],
    });
    const diskBefore = readCurrentBytes(fs, filename);
    const loadResult = await store.loadStableTurnBoundary();
    // phase 1816: StableLoadResult 需 narrow——本组用例均为稳定读取成功路径
    if (loadResult.source === 'io_error' || loadResult.source === 'unstable') {
      throw new Error(`unexpected load result: ${loadResult.source}`);
    }
    const { session } = loadResult;
    expect(session.messages.length).toBe(3);  // last assistant truncated in memory
    expect(readCurrentBytes(fs, filename).equals(diskBefore)).toBe(true);
    const events = await readAuditTuples(auditFs);
    const evt = events.find(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BOUNDARY_TRUNCATED);
    expect(evt).toBeDefined();
    expect(evt!).toContain('truncated_count=1');
    expect(evt!).toContain('unpaired_tool_use_id=tu_2');
  });

  it('反向 2：mid-message unpaired tool_use → 截断 + emit，磁盘字节不变', async () => {
    // @verifies DialogStore-TURN-PROJECTION
    const store = new DialogStore(fs, '', audit, filename, clawId);
    await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_unpaired', name: 'foo', input: {} },
        ]},
        // No tool_result follow-up — Motion would save here mid-turn between LLM call and tool exec
      ],
      toolsForLLM: [],
    });
    const diskBefore = readCurrentBytes(fs, filename);
    const loadResult = await store.loadStableTurnBoundary();
    // phase 1816: StableLoadResult 需 narrow——本组用例均为稳定读取成功路径
    if (loadResult.source === 'io_error' || loadResult.source === 'unstable') {
      throw new Error(`unexpected load result: ${loadResult.source}`);
    }
    const { session } = loadResult;
    expect(session.messages.length).toBe(1);  // truncate to before unpaired tool_use
    expect(readCurrentBytes(fs, filename).equals(diskBefore)).toBe(true);
    const events = await readAuditTuples(auditFs);
    const evt = events.find(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BOUNDARY_TRUNCATED);
    expect(evt).toBeDefined();
  });

  it('反向 3：所有 tool_use 已配对 (mixed paired/text) → 0 truncate，磁盘字节不变', async () => {
    // @verifies DialogStore-TURN-PROJECTION
    const store = new DialogStore(fs, '', audit, filename, clawId);
    await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [
          { type: 'text', text: 'thinking' },
          { type: 'tool_use', id: 'tu_a', name: 'foo', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'bar', input: {} },
        ]},
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: 'a-ok' },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'b-ok' },
        ]},
        { role: 'assistant', content: [{ type: 'text', text: 'final' }] },
      ],
      toolsForLLM: [],
    });
    const diskBefore = readCurrentBytes(fs, filename);
    const loadResult = await store.loadStableTurnBoundary();
    // phase 1816: StableLoadResult 需 narrow——本组用例均为稳定读取成功路径
    if (loadResult.source === 'io_error' || loadResult.source === 'unstable') {
      throw new Error(`unexpected load result: ${loadResult.source}`);
    }
    const { session } = loadResult;
    expect(session.messages.length).toBe(4);  // 0 truncate
    expect(readCurrentBytes(fs, filename).equals(diskBefore)).toBe(true);
    const events = await readAuditTuples(auditFs);
    expect(events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BOUNDARY_TRUNCATED).length).toBe(0);
  });

  it('phase 919: tool_result 出现在对应 tool_use 之前不视为配对，末条 tool_use 应截断且磁盘字节不变', async () => {
    // @verifies DialogStore-TURN-PROJECTION
    const store = new DialogStore(fs, '', audit, filename, clawId);
    await store.save({
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'premature' }] },
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_1', name: 'foo', input: {} },
        ]},
      ],
      toolsForLLM: [],
    });
    const diskBefore = readCurrentBytes(fs, filename);
    const loadResult = await store.loadStableTurnBoundary();
    // phase 1816: StableLoadResult 需 narrow——本组用例均为稳定读取成功路径
    if (loadResult.source === 'io_error' || loadResult.source === 'unstable') {
      throw new Error(`unexpected load result: ${loadResult.source}`);
    }
    const { session } = loadResult;
    expect(session.messages.length).toBe(1);
    expect(readCurrentBytes(fs, filename).equals(diskBefore)).toBe(true);
    const events = await readAuditTuples(auditFs);
    const evt = events.find(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BOUNDARY_TRUNCATED);
    expect(evt).toBeDefined();
    expect(evt!).toContain('unpaired_tool_use_id=tu_1');
  });
});
