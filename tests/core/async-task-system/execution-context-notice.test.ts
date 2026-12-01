import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import {
  createInboxMessageTypeRegistry,
  createInboxReader,
  createInboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
  registerInboxMessageTypes,
  renderStandardInboxMessage,
  type InboxMessage,
  type InboxReader,
  type InboxWriter,
} from '../../../src/foundation/messaging/index.js';
import { createTempDir } from '../../utils/temp.js';
import {
  deliverExecutionContextNotice,
  EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR,
  EXECUTION_CONTEXT_NOTICE_FILE,
  executionContextNoticeMessageId,
  type ExecutionContextBlockedNotice,
  type ExecutionContextNoticeInbox,
} from '../../../src/core/async-task-system/execution-context-notice.js';
import { ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES } from '../../../src/core/async-task-system/inbox-formatter.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import {
  makeFullTaskId,
  makeShortTaskId,
  type SubAgentTask,
  type TaskExecutionPort,
  type TaskExecutionRef,
  type TaskSourceOutcome,
} from '../../../src/core/async-task-system/types.js';
import { executeSubAgentTask } from '../../../src/core/async-task-system/subagent-executor.js';
import { createExecutionInputStore } from '../../../src/core/async-task-system/execution-input-store.js';
import { recoverTasks } from '../../../src/core/async-task-system/task-recovery.js';
import { SUBAGENT_DEFAULT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

const M02 = 'The accepted subagent task could not start because the system could not verify its inherited permissions. The task and diagnostic records have been preserved.';
const M03 = 'Subagent recovery is blocked because the system could not restore its inherited permissions. Its recorded progress has been preserved.';
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function makeAudit(): { audit: AuditLog; events: Array<[string, ...unknown[]]> } {
  const events: Array<[string, ...unknown[]]> = [];
  return {
    audit: {
      write: (event: string, ...columns: unknown[]) => { events.push([event, ...columns]); },
      preview: String,
      message: String,
      summary: String,
    },
    events,
  };
}

function makeTask(): SubAgentTask {
  const id = '550e8400-e29b-41d4-a716-446655440000';
  return {
    kind: 'subagent',
    id: makeFullTaskId(id),
    shortId: makeShortTaskId(id.slice(0, 8)),
    intent: 'preserve accepted work',
    timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
    parentClawId: 'parent-claw',
    createdAt: '2026-01-01T00:00:00.000Z',
    executionInput: { schema_version: 1, input: { schema_version: 2 } },
  };
}

interface Harness {
  readonly root: string;
  readonly fs: NodeFileSystem;
  readonly task: SubAgentTask;
  readonly resultDir: string;
  readonly noticePath: string;
  readonly audit: AuditLog;
  readonly events: Array<[string, ...unknown[]]>;
  readonly writer: InboxWriter;
  readonly reader: InboxReader;
}

async function harness(): Promise<Harness> {
  const root = await createTempDir('ats-execution-notice-');
  roots.push(root);
  const fs = new NodeFileSystem({ baseDir: root });
  const task = makeTask();
  const resultDir = `tasks/queues/results/${task.id}`;
  const { audit, events } = makeAudit();
  await Promise.all([
    fs.ensureDir(resultDir),
    fs.ensureDir('tasks/queues/running'),
    fs.ensureDir('tasks/queues/pending'),
    fs.ensureDir('tasks/queues/done'),
    fs.ensureDir('tasks/queues/failed'),
  ]);
  const writer = createInboxWriter(fs, root, audit, MESSAGING_WRITER_LIMITS_DEFAULT);
  const reader = createInboxReader(fs, audit, root);
  expect(await reader.init()).toMatchObject({ kind: 'ready' });
  return {
    root, fs, task, resultDir, audit, events, writer, reader,
    noticePath: `${resultDir}/${EXECUTION_CONTEXT_NOTICE_FILE}`,
  };
}

function blocked(h: Harness, overrides: Partial<ExecutionContextBlockedNotice> = {}): ExecutionContextBlockedNotice {
  return {
    code: 'scope_mismatch',
    content: M02,
    evidenceRef: `${h.resultDir}/execution/attempts/1/outcome.json`,
    execution: { runId: String(h.task.id), resultDir: h.resultDir, attemptId: 'attempt-1' },
    ...overrides,
  };
}

function deliver(h: Harness, notice = blocked(h), selfInbox: ExecutionContextNoticeInbox = h.writer) {
  return deliverExecutionContextNotice({ fs: h.fs, auditWriter: h.audit, selfInbox }, h.task, notice);
}

async function drain(h: Harness, ack = false): Promise<InboxMessage[]> {
  const batch = await h.reader.drainAndDeliver();
  expect(batch.kind).toBe('complete');
  if (ack) for (const handle of batch.handles) await h.reader.ack(handle);
  return batch.entries.map(entry => entry.message);
}

async function pendingCount(h: Harness): Promise<number> {
  return (await h.fs.list('inbox/pending', { includeDirs: false }))
    .filter(entry => entry.name.endsWith('.md')).length;
}

function render(message: InboxMessage): string {
  const registry = createInboxMessageTypeRegistry();
  registerInboxMessageTypes(registry, ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES);
  const rendering = registry.resolve(message.type);
  expect(rendering).toEqual({ kind: 'standard', presentation: 'system' });
  return renderStandardInboxMessage({
    from: message.from,
    body: message.content,
    timestampSec: '',
    metadata: message.metadata,
  }, 'system');
}

function expectedMessageId(h: Harness, attemptId: string, code: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([String(h.task.id), attemptId, code]))
    .digest('hex');
  return `execution-context-${digest}`;
}

describe('Phase 2284 F2 real inbox delivery and message contracts', () => {
  it('persists M02 intent before the real write, reads it back, formats it as system, and stops after receipt', async () => {
    const h = await harness();
    let writes = 0;
    let firstTimestamp = '';
    const observingInbox: ExecutionContextNoticeInbox = {
      write: async (message, extraFields, options) => {
        writes += 1;
        const intent = JSON.parse(await h.fs.read(h.noticePath)) as Record<string, unknown>;
        expect(intent.receipt).toBeUndefined();
        expect(intent.messageId).toBe(message.id);
        expect(message.timestamp).toBe(intent.timestamp);
        firstTimestamp = message.timestamp;
        expect(options).toEqual({ dedupeByMessageId: true });
        await h.writer.write(message, extraFields, options);
      },
    };

    await expect(deliver(h, blocked(h), observingInbox)).resolves.toBe('accepted');
    const record = JSON.parse(await h.fs.read(h.noticePath)) as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual([
      'attemptId', 'code', 'content', 'evidenceRef', 'messageId', 'receipt',
      'schema_version', 'taskId', 'timestamp',
    ].sort());
    expect(record).toMatchObject({
      schema_version: 1,
      taskId: h.task.id,
      attemptId: 'attempt-1',
      code: 'scope_mismatch',
      content: M02,
      messageId: expectedMessageId(h, 'attempt-1', 'scope_mismatch'),
      receipt: { kind: 'accepted' },
    });
    expect(record.messageId).toBe(executionContextNoticeMessageId(String(h.task.id), 'attempt-1', 'scope_mismatch'));

    const messages = await drain(h);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: record.messageId,
      type: 'task_execution_blocked',
      from: 'system',
      to: 'parent-claw',
      content: M02,
      timestamp: firstTimestamp,
      metadata: {
        taskId: h.task.id,
        attemptId: 'attempt-1',
        evidenceRef: blocked(h).evidenceRef,
        status: 'blocked',
      },
    });
    expect(messages[0].content).not.toContain(M03);
    expect(render(messages[0])).toBe(`[system message] ${M02}`);

    await expect(deliver(h, blocked(h), observingInbox)).resolves.toBe('already_accepted');
    expect(writes).toBe(1);
    expect(h.events.some(event => event[0] === TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_RECEIPT_PERSISTED)).toBe(true);
  });

  it('delivers M03 without mixing in M02 or terminal task_result guidance', async () => {
    const h = await harness();
    const recovery = blocked(h, {
      code: 'missing_binding',
      content: M03,
      execution: { runId: String(h.task.id), resultDir: h.resultDir, attemptId: 'attempt-legacy' },
    });
    await expect(deliver(h, recovery)).resolves.toBe('accepted');
    const messages = await drain(h);
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe('task_execution_blocked');
    expect(messages[0].content).toBe(M03);
    expect(messages[0].content).not.toContain(M02);
    expect(render(messages[0])).toBe(`[system message] ${M03}`);
    expect(messages.some(message => message.type === 'task_result')).toBe(false);
  });
});

describe('Phase 2284 F2 per-write failures and restart recovery', () => {
  it('does not call inbox when intent persistence fails, then retries the same identity', async () => {
    const h = await harness();
    let writes = 0;
    const inbox: ExecutionContextNoticeInbox = {
      write: async (message, extraFields, options) => {
        writes += 1;
        await h.writer.write(message, extraFields, options);
      },
    };
    const originalWrite = h.fs.writeAtomic.bind(h.fs);
    let failIntent = true;
    vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (path, content) => {
      if (failIntent && path === h.noticePath) {
        failIntent = false;
        throw new Error('injected intent write failure');
      }
      return originalWrite(path, content);
    });

    await expect(deliver(h, blocked(h), inbox)).resolves.toBe('failed');
    expect(writes).toBe(0);
    expect(await h.fs.exists(h.noticePath)).toBe(false);
    expect(h.events.some(event => event[0] === TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_INTENT_FAILED)).toBe(true);

    await expect(deliver(h, blocked(h), inbox)).resolves.toBe('accepted');
    expect(writes).toBe(1);
    const record = JSON.parse(await h.fs.read(h.noticePath)) as { messageId: string; receipt?: unknown };
    expect(record.messageId).toBe(expectedMessageId(h, 'attempt-1', 'scope_mismatch'));
    expect(record.receipt).toMatchObject({ kind: 'accepted' });
  });

  it('retains inbox failure and the first timestamp, then succeeds on restart without changing identity', async () => {
    const h = await harness();
    let fail = true;
    const restartedWriter = createInboxWriter(h.fs, h.root, h.audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    const inbox: ExecutionContextNoticeInbox = {
      write: async (message, extraFields, options) => {
        if (fail) {
          fail = false;
          throw new Error('injected inbox failure');
        }
        await restartedWriter.write(message, extraFields, options);
      },
    };

    await expect(deliver(h, blocked(h), inbox)).resolves.toBe('failed');
    const failed = JSON.parse(await h.fs.read(h.noticePath)) as {
      messageId: string;
      timestamp: string;
      receipt?: unknown;
      lastFailure?: unknown;
    };
    expect(failed.receipt).toBeUndefined();
    expect(failed.lastFailure).toMatchObject({ stage: 'inbox', error: expect.stringContaining('injected inbox failure') });
    expect(await pendingCount(h)).toBe(0);

    await expect(deliver(h, blocked(h), inbox)).resolves.toBe('accepted');
    const accepted = JSON.parse(await h.fs.read(h.noticePath)) as Record<string, unknown>;
    expect(accepted.messageId).toBe(failed.messageId);
    expect(accepted.timestamp).toBe(failed.timestamp);
    expect(accepted.lastFailure).toEqual(failed.lastFailure);
    expect(accepted.receipt).toMatchObject({ kind: 'accepted' });
    const messages = await drain(h);
    expect(messages).toHaveLength(1);
    expect(messages[0].timestamp).toBe(failed.timestamp);
  });

  it('uses real pending dedupe after receipt failure and never writes again once receipt is visible', async () => {
    const h = await harness();
    const originalWrite = h.fs.writeAtomic.bind(h.fs);
    let failReceipt = true;
    vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (path, content) => {
      if (failReceipt && path === h.noticePath && content.includes('"receipt"')) {
        failReceipt = false;
        throw new Error('injected receipt write failure');
      }
      return originalWrite(path, content);
    });

    await expect(deliver(h)).resolves.toBe('failed');
    expect(await pendingCount(h)).toBe(1);
    const failed = JSON.parse(await h.fs.read(h.noticePath)) as { messageId: string; lastFailure?: unknown };
    expect(failed.lastFailure).toMatchObject({ stage: 'receipt' });

    const restartedWriter = createInboxWriter(h.fs, h.root, h.audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    let restartWrites = 0;
    const inbox: ExecutionContextNoticeInbox = {
      write: async (message, extraFields, options) => {
        restartWrites += 1;
        await restartedWriter.write(message, extraFields, options);
      },
    };
    await expect(deliver(h, blocked(h), inbox)).resolves.toBe('accepted');
    expect(restartWrites).toBe(1);
    expect(await pendingCount(h)).toBe(1);
    await expect(deliver(h, blocked(h), inbox)).resolves.toBe('already_accepted');
    expect(restartWrites).toBe(1);

    const messages = await drain(h);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe(failed.messageId);
    expect(h.events.some(event => event[0] === TASK_AUDIT_EVENTS.TASK_EXECUTION_CONTEXT_NOTICE_RECEIPT_FAILED)).toBe(true);
  });

  it('re-delivers the same id after a consumed message crashes before receipt (at least once)', async () => {
    const h = await harness();
    const originalWrite = h.fs.writeAtomic.bind(h.fs);
    let failReceipt = true;
    vi.spyOn(h.fs, 'writeAtomic').mockImplementation(async (path, content) => {
      if (failReceipt && path === h.noticePath && content.includes('"receipt"')) {
        failReceipt = false;
        throw new Error('crash before receipt');
      }
      return originalWrite(path, content);
    });
    await expect(deliver(h)).resolves.toBe('failed');
    const first = await drain(h, true);
    expect(first).toHaveLength(1);
    expect(await pendingCount(h)).toBe(0);

    const restartedWriter = createInboxWriter(h.fs, h.root, h.audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    await expect(deliver(h, blocked(h), restartedWriter)).resolves.toBe('accepted');
    expect(await pendingCount(h)).toBe(1);
    const second = await drain(h);
    expect(second).toHaveLength(1);
    expect(second[0].id).toBe(first[0].id);
    expect(second[0].timestamp).toBe(first[0].timestamp);
  });
});

describe('Phase 2284 F2 notice history and strict schema', () => {
  it('archives a previous attempt and preserves both sides of a same-attempt conflict', async () => {
    const h = await harness();
    let writes = 0;
    const inbox: ExecutionContextNoticeInbox = {
      write: async (message, extraFields, options) => {
        writes += 1;
        await h.writer.write(message, extraFields, options);
      },
    };
    const first = blocked(h);
    await expect(deliver(h, first, inbox)).resolves.toBe('accepted');
    const firstRaw = await h.fs.read(h.noticePath);
    const firstId = JSON.parse(firstRaw) as { messageId: string };

    const second = blocked(h, {
      content: M03,
      execution: { runId: String(h.task.id), resultDir: h.resultDir, attemptId: 'attempt-2' },
      evidenceRef: `${h.resultDir}/execution/attempts/2/outcome.json`,
    });
    await expect(deliver(h, second, inbox)).resolves.toBe('accepted');
    expect(writes).toBe(2);
    const archivePath = `${h.resultDir}/${EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR}/${firstId.messageId}.json`;
    expect(await h.fs.read(archivePath)).toBe(firstRaw);
    const secondRaw = await h.fs.read(h.noticePath);
    expect(JSON.parse(secondRaw)).toMatchObject({ attemptId: 'attempt-2', content: M03, receipt: { kind: 'accepted' } });

    // A delayed retry for the archived attempt sees its archived receipt and
    // neither replaces the current attempt nor writes another inbox message.
    await expect(deliver(h, first, inbox)).resolves.toBe('already_accepted');
    expect(writes).toBe(2);
    expect(await h.fs.read(h.noticePath)).toBe(secondRaw);

    const conflicting = { ...second, content: M02 };
    await expect(deliver(h, conflicting, inbox)).resolves.toBe('failed');
    expect(writes).toBe(2);
    expect(await h.fs.read(h.noticePath)).toBe(secondRaw);
    expect(await h.fs.read(archivePath)).toBe(firstRaw);
    const archived = await h.fs.list(`${h.resultDir}/${EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR}`, { includeDirs: false });
    expect(archived.filter(entry => entry.name.startsWith('conflict-'))).toHaveLength(1);
    const conflict = archived.find(entry => entry.name.startsWith('conflict-'))!;
    expect(JSON.parse(await h.fs.read(conflict.path))).toMatchObject({ attemptId: 'attempt-2', content: M02 });
  });

  it('rejects unknown schema fields without replacing the malformed active evidence', async () => {
    const h = await harness();
    const malformed = JSON.stringify({
      ...blocked(h),
      schema_version: 1,
      taskId: h.task.id,
      attemptId: 'attempt-1',
      messageId: expectedMessageId(h, 'attempt-1', 'scope_mismatch'),
      timestamp: new Date().toISOString(),
      unexpected: true,
    });
    await h.fs.writeAtomic(h.noticePath, malformed);

    await expect(deliver(h)).resolves.toBe('failed');
    expect(await h.fs.read(h.noticePath)).toBe(malformed);
    expect(await pendingCount(h)).toBe(0);
    const archived = await h.fs.list(`${h.resultDir}/${EXECUTION_CONTEXT_NOTICE_ARCHIVE_DIR}`, { includeDirs: false });
    expect(archived.filter(entry => entry.name.startsWith('conflict-'))).toHaveLength(1);
  });
});

function ownerOutcome(h: Harness): TaskSourceOutcome {
  return {
    identity: blocked(h).execution,
    kind: 'failed',
    content: M02,
    evidenceRef: blocked(h).evidenceRef,
    cause: { code: 'scope_mismatch' },
    recovery: 'execution_context',
  };
}

function ownerReference(h: Harness): TaskExecutionRef {
  const outcome = ownerOutcome(h);
  const view = {
    identity: outcome.identity,
    sequence: 1,
    state: 'settled' as const,
    outcome,
  };
  return {
    identity: outcome.identity,
    completion: Promise.resolve(outcome),
    read: async () => view,
    observe: () => () => {},
    requestStop: async () => ({ accepted: false, state: 'settled', persisted: false, durable: false }),
  };
}

describe('Phase 2284 F2 executor and startup wiring', () => {
  it('notifies a blocked accepted task and startup retry without resume, postprocess, final delivery, or terminal move', async () => {
    const h = await harness();
    const runningPath = `tasks/queues/running/${h.task.id}.json`;
    h.task.postProcessor = 'must-not-run';
    await h.fs.writeAtomic(runningPath, JSON.stringify(h.task));
    const postProcessor = vi.fn();
    const moveDone = vi.fn();
    const moveFailed = vi.fn();
    const finalDelivery = vi.fn();
    const ref = ownerReference(h);
    const execution: TaskExecutionPort = {
      start: vi.fn(async () => ref),
      open: vi.fn(async () => ({
        kind: 'found' as const,
        identity: ref.identity,
        view: await ref.read(),
        ref,
        owner: 'gone' as const,
      })),
      resume: vi.fn(async () => { throw new Error('resume must not be called'); }),
      inspectRecoveryReadiness: vi.fn(async () => ({
        kind: 'blocked' as const,
        reason: 'scope_mismatch',
        evidenceRef: blocked(h).evidenceRef,
      })),
    };

    // No live inbox: the owner fact and complete intent are still retained.
    await executeSubAgentTask(h.task, new AbortController().signal, {
      fs: h.fs,
      auditWriter: h.audit,
      postProcessors: new Map([['must-not-run', postProcessor]]),
      moveTaskToDone: moveDone,
      moveTaskToFailed: moveFailed,
      execution,
      inputStore: createExecutionInputStore(h.fs),
      deliverySink: { deliver: finalDelivery },
    });
    expect(JSON.parse(await h.fs.read(h.noticePath))).toMatchObject({
      content: M02,
      code: 'scope_mismatch',
      lastFailure: { stage: 'inbox' },
    });
    expect(await pendingCount(h)).toBe(0);

    await recoverTasks({ fs: h.fs, auditWriter: h.audit, execution, selfInbox: h.writer });
    expect(execution.start).toHaveBeenCalledTimes(1);
    expect(execution.resume).not.toHaveBeenCalled();
    expect(postProcessor).not.toHaveBeenCalled();
    expect(finalDelivery).not.toHaveBeenCalled();
    expect(moveDone).not.toHaveBeenCalled();
    expect(moveFailed).not.toHaveBeenCalled();
    expect(await h.fs.exists(runningPath)).toBe(true);
    expect(await h.fs.exists(`tasks/queues/pending/${h.task.id}.json`)).toBe(false);
    expect(await h.fs.exists(`${h.resultDir}/post-process-input.json`)).toBe(false);
    expect(JSON.parse(await h.fs.read(h.noticePath))).toMatchObject({ receipt: { kind: 'accepted' } });
    const messages = await drain(h);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ type: 'task_execution_blocked', content: M02 });

    await recoverTasks({ fs: h.fs, auditWriter: h.audit, execution, selfInbox: h.writer });
    expect(execution.start).toHaveBeenCalledTimes(1);
    expect(execution.resume).not.toHaveBeenCalled();
    expect(postProcessor).not.toHaveBeenCalled();
    expect(await pendingCount(h)).toBe(0);
  });
});
