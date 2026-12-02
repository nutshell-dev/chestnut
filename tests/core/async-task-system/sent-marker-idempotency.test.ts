/**
 * Phase 789: SENT_MARKER idempotency tests (P0.19 + P0.20).
 * Phase 2292 Step D: marker writes and reads now require file+parent confirmation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  sendResult,
  sendFallbackResult,
  hasConfirmedSentMarker,
  persistSentMarker,
  SENT_MARKER,
} from '../../../src/core/async-task-system/result-delivery.js';
import { ExecutionRecordDurabilityError } from '../../../src/core/async-task-system/execution-durability.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { SubAgentTask, ToolTask } from '../../../src/core/async-task-system/types.js';
import { makeFullTaskId, makeShortTaskId } from '../../../src/core/async-task-system/types.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { SUBAGENT_SHORT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

function makeMockAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
  const events: Array<[string, ...(string | number)[]]> = [];
  const audit: AuditLog = {
    write: (type: string, ...cols: (string | number)[]) => {
      events.push([type, ...cols]);
    },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
  return { audit, events };
}

interface MapFs extends FileSystem {
  files: Map<string, string>;
  writes: Array<[string, string]>;
  syncCalls: string[];
  setReceipt(path: string, receipt: AtomicWriteResult | undefined): void;
  setWriteThrow(path: string, error: unknown): void;
  setSyncThrow(path: string, error: unknown): void;
  setExistsThrow(path: string, error: unknown): void;
}

function makeMapFs(): MapFs {
  const files = new Map<string, string>();
  const receipts = new Map<string, AtomicWriteResult | undefined>();
  const writeThrows = new Map<string, unknown>();
  const syncThrows = new Map<string, unknown>();
  const existsThrows = new Map<string, unknown>();
  const writes: Array<[string, string]> = [];
  const syncCalls: string[] = [];
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  const fs = {
    files,
    writes,
    syncCalls,
    ensureDir: vi.fn().mockResolvedValue(undefined),
    ensureDirSync: vi.fn(),
    writeAtomic: vi.fn(async (path: string, content: string) => {
      if (writeThrows.has(path)) throw writeThrows.get(path);
      writes.push([path, content]);
      files.set(path, content);
      if (receipts.has(path)) return receipts.get(path);
      return { kind: 'durable' } as AtomicWriteResult;
    }),
    writeAtomicSync: vi.fn((path: string, content: string) => {
      files.set(path, content);
      return { kind: 'durable' } as AtomicWriteResult;
    }),
    read: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) throw missing(path);
      return content;
    }),
    readSync: vi.fn((path: string) => {
      const content = files.get(path);
      if (content === undefined) throw missing(path);
      return content;
    }),
    exists: vi.fn(async (path: string) => {
      if (existsThrows.has(path)) throw existsThrows.get(path);
      return files.has(path);
    }),
    existsSync: vi.fn((path: string) => files.has(path)),
    syncSync: vi.fn((path: string) => {
      syncCalls.push(path);
      if (syncThrows.has(path)) throw syncThrows.get(path);
    }),
    delete: vi.fn(async (path: string) => { files.delete(path); }),
    deleteSync: vi.fn((path: string) => { files.delete(path); }),
    move: vi.fn(async (from: string, to: string) => {
      const content = files.get(from);
      files.delete(from);
      if (content !== undefined) files.set(to, content);
    }),
    list: vi.fn(async () => []),
    listSync: vi.fn(() => []),
    append: vi.fn(async (path: string, content: string) => {
      files.set(path, (files.get(path) ?? '') + content);
    }),
    appendSync: vi.fn(),
    stat: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) throw missing(path);
      return { size: content.length, mtime: new Date(0) };
    }),
    setReceipt(path: string, receipt: AtomicWriteResult | undefined) { receipts.set(path, receipt); },
    setWriteThrow(path: string, error: unknown) { writeThrows.set(path, error); },
    setSyncThrow(path: string, error: unknown) { syncThrows.set(path, error); },
    setExistsThrow(path: string, error: unknown) { existsThrows.set(path, error); },
  } as unknown as MapFs;
  return fs;
}

function makeSubagentTask(id = '550e8400-e29b-41d4-a716-446655440020'): SubAgentTask {
  return {
    kind: 'subagent',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    mode: 'standard',
    parentClawId: 'parent',
    intent: 'test',
    timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    maxSteps: 5,
    createdAt: new Date().toISOString(),
  };
}

function makeToolTask(): ToolTask {
  return {
    kind: 'tool',
    id: makeFullTaskId('550e8400-e29b-41d4-a716-446655440021'),
    shortId: makeShortTaskId('550e8400'),
    toolName: 'exec',
    args: {},
    parentClawDir: '/tmp',
    parentClawId: 'parent',
    createdAt: new Date().toISOString(),
    isIdempotent: true,
    maxRetries: 2,
    retryCount: 0,
  };
}

function receipt(
  kind: 'committed_platform_limited' | 'committed_durability_unknown',
  path: string,
): AtomicWriteResult {
  return { kind, error: Object.assign(new Error(`phase2292 marker ${kind}`), {
    code: kind === 'committed_platform_limited' ? 'EINVAL' : 'EIO',
    errno: kind === 'committed_platform_limited' ? -22 : -5,
    syscall: 'fsync',
    path,
  }) };
}

describe('SENT_MARKER idempotency (phase 789 / P0.19 + P0.20 / phase 2292 D)', () => {
  let fs: MapFs;
  let audit: ReturnType<typeof makeMockAudit>;

  beforeEach(() => {
    fs = makeMapFs();
    audit = makeMockAudit();
    vi.clearAllMocks();
  });

  it('sendResult success writes SENT_MARKER once with durable receipt (P0.19 fix)', async () => {
    const task = makeSubagentTask();
    const inbox = vi.fn().mockResolvedValue(undefined);
    await sendResult(fs, audit.audit, task, { schema_version: 1, content: 'result content', isError: false }, { writeInboxAsync: inbox });

    expect(inbox).toHaveBeenCalledTimes(1);
    expect(fs.writes.filter(([p]) => p === SENT_MARKER(task.id))).toEqual([[SENT_MARKER(task.id), '1']]);
    expect(fs.files.get(SENT_MARKER(task.id))).toBe('1');
  });

  it('sendFallbackResult on SubAgentTask writes SENT_MARKER (P0.20 fix)', async () => {
    const task = makeSubagentTask();
    await sendFallbackResult(fs, audit.audit, task, { schema_version: 1, content: 'fail msg', isError: true }, { writeInboxAsync: vi.fn().mockResolvedValue(undefined) });

    expect(fs.writes.filter(([p]) => p === SENT_MARKER(task.id))).toEqual([[SENT_MARKER(task.id), '1']]);
  });

  it('sendFallbackResult on ToolTask does NOT write SENT_MARKER', async () => {
    const task = makeToolTask();
    await sendFallbackResult(fs, audit.audit, task, { schema_version: 1, content: 'fail msg', isError: true }, { writeInboxAsync: vi.fn().mockResolvedValue(undefined) });

    expect(fs.writes.filter(([p]) => p.endsWith('.sent'))).toHaveLength(0);
  });

  it('M01: normal sendResult × W — inbox once, still delivered, marker failure is audited and never adds fallback', async () => {
    const cases: Array<{ name: string; receipt?: AtomicWriteResult; throwWrite?: boolean }> = [
      { name: 'durable' },
      { name: 'platform_limited', receipt: receipt('committed_platform_limited', SENT_MARKER(makeSubagentTask().id)) },
      { name: 'durability_unknown', receipt: receipt('committed_durability_unknown', SENT_MARKER(makeSubagentTask().id)) },
      { name: 'undefined_receipt', receipt: undefined },
      { name: 'throw', throwWrite: true },
    ];
    for (const item of cases) {
      const local = makeMapFs();
      const localAudit = makeMockAudit();
      const task = makeSubagentTask();
      const marker = SENT_MARKER(task.id);
      if (item.throwWrite) local.setWriteThrow(marker, Object.assign(new Error('phase2292 marker ENOSPC'), { code: 'ENOSPC' }));
      else if (item.name !== 'durable') local.setReceipt(marker, item.receipt);
      const inbox = vi.fn().mockResolvedValue(undefined);
      const evidence = await sendResult(local, localAudit.audit, task,
        { schema_version: 1, content: 'full body', isError: false, metadata: { k: 'v' } }, { writeInboxAsync: inbox });

      expect(evidence, item.name).toEqual({ kind: 'delivered', atLeastOnceWindow: true });
      expect(inbox, item.name).toHaveBeenCalledTimes(1);
      expect(local.files.has(marker), item.name).toBe(item.name === 'durable'
        || item.name === 'platform_limited'
        || item.name === 'durability_unknown'
        || item.name === 'undefined_receipt');
      if (item.name === 'durable') {
        expect(localAudit.events.filter(row => row[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED)).toHaveLength(0);
      } else {
        const rows = localAudit.events.filter(row => row[0] === TASK_AUDIT_EVENTS.RESULT_WRITE_FAILED
          && row.some(col => String(col).includes('sent_marker_persist_failed')));
        expect(rows, item.name).toHaveLength(1);
        if (item.throwWrite) {
          expect(rows[0].join(' ')).toContain('ENOSPC');
        } else if (item.receipt !== undefined) {
          expect(rows[0].join(' ')).toContain(`"receiptKind":"${item.receipt.kind}"`);
          expect(rows[0].join(' ')).toContain('"recordKind":"sent_marker"');
        } else {
          expect(rows[0].join(' ')).toContain('no AtomicWriteResult receipt');
        }
      }
    }
  });

  it('M02: ref inbox fails then inline succeeds × W — only a durable marker deletes resultRef; no third send', async () => {
    const cases: Array<{ name: string; receipt?: AtomicWriteResult; throwWrite?: boolean }> = [
      { name: 'durable' },
      { name: 'platform_limited', receipt: receipt('committed_platform_limited', 'marker') },
      { name: 'durability_unknown', receipt: receipt('committed_durability_unknown', 'marker') },
      { name: 'undefined_receipt', receipt: undefined },
      { name: 'throw', throwWrite: true },
    ];
    for (const item of cases) {
      const local = makeMapFs();
      const localAudit = makeMockAudit();
      const task = makeSubagentTask();
      const marker = SENT_MARKER(task.id);
      const resultPath = `tasks/queues/results/${task.id}/result.txt`;
      if (item.throwWrite) local.setWriteThrow(marker, Object.assign(new Error('phase2292 marker EIO'), { code: 'EIO' }));
      else if (item.name !== 'durable') local.setReceipt(marker, item.name === 'platform_limited' || item.name === 'durability_unknown'
        ? receipt(item.name, marker)
        : undefined);
      const messages: Array<Record<string, any>> = [];
      let calls = 0;
      const inbox = vi.fn(async (_fs: FileSystem, _dir: string, message: Record<string, any>) => {
        calls += 1;
        if (calls === 1) throw new Error('ref inbox failed');
        messages.push(message);
      });
      const evidence = await sendResult(local, localAudit.audit, task,
        { schema_version: 1, content: 'full body', isError: true, metadata: { m: '1' } }, { writeInboxAsync: inbox });

      expect(evidence, item.name).toEqual({ kind: 'delivered', atLeastOnceWindow: true });
      expect(calls, item.name).toBe(2);
      expect(messages, item.name).toHaveLength(1);
      const inline = JSON.parse(messages[0].content) as Record<string, any>;
      expect(inline, item.name).toMatchObject({ result: 'full body', is_error: true, metadata: { m: '1' } });
      expect(inline.resultRef, item.name).toBeUndefined();
      expect(inline.summary, item.name).toBeUndefined();
      expect(local.files.has(resultPath), item.name).toBe(item.name !== 'durable');
    }
  });

  it('M03: sendFallbackResult subagent × W writes/confirms marker; ToolTask never writes one', async () => {
    const cases: Array<{ name: string; receipt?: AtomicWriteResult; throwWrite?: boolean }> = [
      { name: 'durable' },
      { name: 'platform_limited', receipt: receipt('committed_platform_limited', 'marker') },
      { name: 'durability_unknown', receipt: receipt('committed_durability_unknown', 'marker') },
      { name: 'undefined_receipt', receipt: undefined },
      { name: 'throw', throwWrite: true },
    ];
    for (const item of cases) {
      const local = makeMapFs();
      const localAudit = makeMockAudit();
      const task = makeSubagentTask();
      const marker = SENT_MARKER(task.id);
      if (item.throwWrite) local.setWriteThrow(marker, Object.assign(new Error('phase2292 fallback marker EIO'), { code: 'EIO' }));
      else if (item.name !== 'durable') local.setReceipt(marker, item.name === 'platform_limited' || item.name === 'durability_unknown'
        ? receipt(item.name, marker)
        : undefined);
      const inbox = vi.fn().mockResolvedValue(undefined);
      const evidence = await sendFallbackResult(local, localAudit.audit, task,
        { schema_version: 1, content: 'fallback body', isError: true }, { writeInboxAsync: inbox });
      expect(evidence, item.name).toEqual({ kind: 'delivered', atLeastOnceWindow: true });
      expect(inbox, item.name).toHaveBeenCalledTimes(1);
      if (item.name !== 'durable') {
        const rows = localAudit.events.filter(row => row.some(col => String(col).includes('sent_marker_persist_failed')));
        expect(rows, item.name).toHaveLength(1);
      }
    }

    const toolFs = makeMapFs();
    const toolAudit = makeMockAudit();
    const tool = makeToolTask();
    const toolEvidence = await sendFallbackResult(toolFs, toolAudit.audit, tool,
      { schema_version: 1, content: 'tool fallback', isError: true }, { writeInboxAsync: vi.fn().mockResolvedValue(undefined) });
    expect(toolEvidence).toEqual({ kind: 'delivered', atLeastOnceWindow: false });
    expect(toolFs.writes.filter(([p]) => p.endsWith('.sent'))).toHaveLength(0);
  });

  it('M07: existing marker × S is confirmed, not rewritten; exists error and vanished file are not absence', async () => {
    const task = makeSubagentTask();
    const marker = SENT_MARKER(task.id);
    const markerDir = marker.slice(0, marker.lastIndexOf('/'));
    const legacy = 'legacy-compatible-flag';

    for (const stage of ['sync_file', 'sync_parent'] as const) {
      const local = makeMapFs();
      local.files.set(marker, legacy);
      const cause = Object.assign(new Error(`phase2292 ${stage} EIO`), {
        code: 'EIO', errno: -5, syscall: 'fsync',
        path: stage === 'sync_file' ? marker : markerDir,
      });
      local.setSyncThrow(stage === 'sync_file' ? marker : markerDir, cause);
      await expect(persistSentMarker(local, task.id)).rejects.toBeInstanceOf(ExecutionRecordDurabilityError);
      await expect(persistSentMarker(local, task.id)).rejects.toMatchObject({ stage });
      expect(local.files.get(marker)).toBe(legacy);
      expect(local.writes.filter(([p]) => p === marker)).toHaveLength(0);
    }

    const success = makeMapFs();
    success.files.set(marker, legacy);
    await expect(persistSentMarker(success, task.id)).resolves.toBeUndefined();
    expect(success.files.get(marker)).toBe(legacy);
    expect(success.writes.filter(([p]) => p === marker)).toHaveLength(0);
    expect(success.syncCalls).toEqual([marker, markerDir]);

    const existsError = makeMapFs();
    existsError.setExistsThrow(marker, Object.assign(new Error('phase2292 exists EIO'), { code: 'EIO' }));
    await expect(hasConfirmedSentMarker(existsError, task.id)).rejects.toThrow('exists EIO');
    await expect(persistSentMarker(existsError, task.id)).rejects.toThrow('exists EIO');
    expect(existsError.writes.filter(([p]) => p === marker)).toHaveLength(0);

    const vanished = makeMapFs();
    vanished.files.set(marker, '1');
    vanished.setSyncThrow(marker, Object.assign(new Error('phase2292 marker vanished'), { code: 'ENOENT', path: marker }));
    await expect(persistSentMarker(vanished, task.id)).rejects.toMatchObject({ stage: 'sync_file', cause: { code: 'ENOENT' } });
    expect(vanished.writes.filter(([p]) => p === marker)).toHaveLength(0);
  });

  it('M08: same task sendResult then sendFallback — both send, only the first writes; the second confirms', async () => {
    const task = makeSubagentTask();
    const marker = SENT_MARKER(task.id);
    const inbox = vi.fn().mockResolvedValue(undefined);
    await sendResult(fs, audit.audit, task, { schema_version: 1, content: 'result data', isError: false }, { writeInboxAsync: inbox });
    await sendFallbackResult(fs, audit.audit, task, { schema_version: 1, content: 'fallback msg', isError: true }, { writeInboxAsync: inbox });

    expect(inbox).toHaveBeenCalledTimes(2);
    expect(fs.writes.filter(([p]) => p === marker)).toHaveLength(1);
    expect(fs.files.get(marker)).toBe('1');
    expect(fs.syncCalls).toEqual([marker, marker.slice(0, marker.lastIndexOf('/'))]);
  });
});
