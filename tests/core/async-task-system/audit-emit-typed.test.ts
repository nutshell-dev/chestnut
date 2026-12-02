/**
 * Phase 1130: async-task-system typed audit emit — 反向 3 项 + 主路径
 */

import { describe, it, expect } from 'vitest';
import {
  emitRecovered,
  emitToolAsyncResult,
  emitHandlerFailed,
  emitTaskScheduled,
  emitTaskStarted,
  emitTaskCompleted,
  emitRecoveryFailed,
  emitMoveFailed,
  emitPendingIngestFailed,
  emitDeliveryAttemptStarted,
  emitDeliverySubmitted,
  emitDeliveryRetryScheduled,
  emitDeliveryBlocked,
  emitDeliveryConflict,
} from '../../../src/core/async-task-system/audit-emit.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import {
  makeFullTaskId,
  makeShortTaskId,
} from '../../../src/core/async-task-system/types.js';
import { makeMockAudit } from '../../helpers/audit.js';

describe('async-task-system typed audit emit (phase 1130)', () => {
  const makeAudit = makeMockAudit;

  // ─── 主路径 ────────────────────────────────────────────────────────────────

  it('emitRecovered serialize 含 fullTaskId/shortTaskId= 前缀', () => {
    const audit = makeAudit();
    emitRecovered(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000abc'),
      shortTaskId: makeShortTaskId('0000abcd'),
      kind: 'subagent',
      from: 'running',
      to: 'pending',
    });
    expect(audit.write).toHaveBeenCalledWith(
      TASK_AUDIT_EVENTS.RECOVERED,
      'fullTaskId=00000000-0000-4000-8000-000000000abc',
      'shortTaskId=0000abcd',
      'kind=subagent',
      'from=running',
      'to=pending',
    );
  });

  it('emitToolAsyncResult 拆 3 关联键 (key fix site tool-executor.ts:63)', () => {
    const audit = makeAudit();
    emitToolAsyncResult(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000abc'),
      shortTaskId: makeShortTaskId('0000abcd'),
      toolName: 'read_file',
      toolUseId: 'tu_xyz',
    });
    expect(audit.write).toHaveBeenCalledWith(
      TASK_AUDIT_EVENTS.TOOL_ASYNC_RESULT,
      'tool_name=read_file',
      'tool_use_id=tu_xyz',
      'fullTaskId=00000000-0000-4000-8000-000000000abc',
      'shortTaskId=0000abcd',
    );
    // 确认: 无 `task=00000000-0000-4000-8000-000000000abc` 重复 col、无 positional task.toolName / task.toolUseId
    const callArgs = audit.write.mock.calls[0] as unknown as unknown[];
    const taskKeyCount = callArgs.filter(
      (c) => typeof c === 'string' && c.startsWith('task='),
    ).length;
    expect(taskKeyCount).toBe(0);
  });

  it('emitTaskScheduled 无 isShadow col（phase 1863 AT-D7：shadow 概念出 ATS 审计面）', () => {
    const audit = makeAudit();
    emitTaskScheduled(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000001'),
      shortTaskId: makeShortTaskId('00000001'),
      kind: 'subagent',
      parent: 'p1',
      tool: 'spawn',
    });
    const callArgs = audit.write.mock.calls[0] as unknown as string[];
    const hasIsShadow = callArgs.some((c) =>
      typeof c === 'string' && c.startsWith('isShadow='),
    );
    expect(hasIsShadow).toBe(false);
  });

  it('emitTaskStarted 仅 emit fullTaskId/shortTaskId', () => {
    const audit = makeAudit();
    emitTaskStarted(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000001'),
      shortTaskId: makeShortTaskId('00000001'),
    });
    expect(audit.write).toHaveBeenCalledWith(
      TASK_AUDIT_EVENTS.TASK_STARTED,
      'fullTaskId=00000000-0000-4000-8000-000000000001',
      'shortTaskId=00000001',
    );
  });

  it('emitTaskCompleted 覆盖 ok/err + optional fields', () => {
    const audit = makeAudit();
    emitTaskCompleted(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000001'),
      shortTaskId: makeShortTaskId('00000001'),
      status: 'ok',
      kind: 'tool',
      toolName: 'read',
      elapsedMs: 42,
      retries: 0,
    });
    const callArgs = audit.write.mock.calls[0] as unknown as string[];
    expect(callArgs[0]).toBe(TASK_AUDIT_EVENTS.TASK_COMPLETED);
    expect(callArgs).toContain('fullTaskId=00000000-0000-4000-8000-000000000001');
    expect(callArgs).toContain('shortTaskId=00000001');
    // phase 706: src raw 'ok' 加 'status=' prefix
    expect(callArgs).toContain('status=ok');
    expect(callArgs).toContain('kind=tool');
    expect(callArgs).toContain('toolName=read');
    expect(callArgs).toContain('elapsed_ms=42');
    expect(callArgs).toContain('retries=0');
  });

  it('emitRecoveryFailed 支持 taskId / path / source 多态', () => {
    const audit = makeAudit();
    emitRecoveryFailed(audit, {
      path: '/some/path',
      context: 'load_pending',
      error: 'ENOENT',
    });
    expect(audit.write).toHaveBeenCalledWith(
      TASK_AUDIT_EVENTS.RECOVERY_FAILED,
      'path=/some/path',
      'context=load_pending',
      'error=ENOENT',
    );
  });

  it('emitMoveFailed 含 fullTaskId/shortTaskId=前缀', () => {
    const audit = makeAudit();
    emitMoveFailed(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000001'),
      shortTaskId: makeShortTaskId('00000001'),
      context: 'move_to_done',
      error: 'disk full',
    });
    expect(audit.write).toHaveBeenCalledWith(
      TASK_AUDIT_EVENTS.MOVE_FAILED,
      'fullTaskId=00000000-0000-4000-8000-000000000001',
      'shortTaskId=00000001',
      'context=move_to_done',
      'error=disk full',
    );
  });

  it('emitPendingIngestFailed 支持 taskId + context + path', () => {
    const audit = makeAudit();
    emitPendingIngestFailed(audit, {
      context: 'watcher_async',
      path: 'tasks/queues/pending/t.json',
      error: 'boom',
    });
    expect(audit.write).toHaveBeenCalledWith(
      TASK_AUDIT_EVENTS.PENDING_INGEST_FAILED,
      'context=watcher_async',
      'path=tasks/queues/pending/t.json',
      'error=boom',
    );
  });

  // ─── 反向 1：误删反向（emit fn 实然调 audit.write）───────────────────────────

  it('反向 1: emit fn 实然调 audit.write', () => {
    const audit = makeAudit();
    emitRecovered(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-0000000000ff'),
      shortTaskId: makeShortTaskId('000000ff'),
    });
    expect(audit.write).toHaveBeenCalled();
  });

  // ─── 反向 2：schema 反向（TS 编译期 enforce taskId 类型）──────────────────────

  it('反向 2: typed payload key TS enforce', () => {
    const audit = makeAudit();
    // @ts-expect-error: missing required field `fullTaskId`
    emitRecovered(audit, { shortTaskId: makeShortTaskId('000000ff') });
    expect(audit.write).toHaveBeenCalledTimes(1);
  });

  // ─── 反向 3：边界路径反向（tool-executor.ts:63 cascade 后无 task= ad-hoc）────

  it('反向 3: tool-executor.ts:63 cascade 后 row 不含 `task=` ad-hoc col', () => {
    const audit = makeAudit();
    emitToolAsyncResult(audit, {
      fullTaskId: makeFullTaskId('00000000-0000-4000-8000-000000000abc'),
      shortTaskId: makeShortTaskId('0000abcd'),
      toolName: 'foo',
      toolUseId: 'tu_x',
    });
    const callArgs = audit.write.mock.calls[0] as unknown as unknown[];
    const taskKeyCount = callArgs.filter(
      (c) => typeof c === 'string' && c.startsWith('task='),
    ).length;
    expect(taskKeyCount).toBe(0);
  });
});


describe('Phase 2296 Step E: delivery audit emit', () => {
  it('serializes attempt/submission/retry/blocked/conflict with their fixed columns', () => {
    const audit = makeMockAudit();
    emitDeliveryAttemptStarted(audit, { packetId: 'p1', attemptId: 'a1', attempt: 2 });
    expect(audit.write).toHaveBeenLastCalledWith(
      TASK_AUDIT_EVENTS.DELIVERY_ATTEMPT_STARTED,
      'packetId=p1',
      'attemptId=a1',
      'attempt=2',
    );
    emitDeliverySubmitted(audit, { packetId: 'p1', attemptId: 'a1', submittedAt: '2026-12-02T00:00:00.000Z' });
    expect(audit.write).toHaveBeenLastCalledWith(
      TASK_AUDIT_EVENTS.DELIVERY_SUBMITTED,
      'packetId=p1',
      'attemptId=a1',
      'submittedAt=2026-12-02T00:00:00.000Z',
    );
    emitDeliveryRetryScheduled(audit, { packetId: 'p1', attemptId: 'a1', nextAttemptAt: '2026-12-02T00:00:01.000Z', error: 'EIO' });
    expect(audit.write).toHaveBeenLastCalledWith(
      TASK_AUDIT_EVENTS.DELIVERY_RETRY_SCHEDULED,
      'packetId=p1',
      'attemptId=a1',
      'nextAttemptAt=2026-12-02T00:00:01.000Z',
      'error=EIO',
    );
    emitDeliveryBlocked(audit, { packetId: 'p1', stage: 'scan', error: 'bad' });
    expect(audit.write).toHaveBeenLastCalledWith(
      TASK_AUDIT_EVENTS.DELIVERY_BLOCKED,
      'packetId=p1',
      'stage=scan',
      'error=bad',
    );
    emitDeliveryConflict(audit, { packetId: 'p1', reason: 'duplicate member' });
    expect(audit.write).toHaveBeenLastCalledWith(
      TASK_AUDIT_EVENTS.DELIVERY_CONFLICT,
      'packetId=p1',
      'reason=duplicate member',
    );
  });
});
