/** Phase 2476 Step G：保留 user_interrupt 在普通消费、gate 与格式化前隔离。 */
import { describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { Runtime } from '../../../src/core/runtime/runtime.js';
import {
  RELOAD_LLM_CONFIG_MESSAGE_TYPE,
  USER_INTERRUPT_MESSAGE_TYPE,
} from '../../../src/core/runtime/inbox-message-types.js';
import { RUNTIME_AUDIT_EVENTS } from '../../../src/core/runtime/runtime-audit-events.js';
import { GATEWAY_INBOX_MESSAGE_TYPES } from '../../../src/core/gateway/index.js';
import {
  createInboxMessageTypeRegistry,
  createInboxReader,
  createInboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
  registerInboxMessageTypes,
  type InboxEntry,
  type InboxHandle,
  type InboxMessage,
} from '../../../src/foundation/messaging/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

class TestRuntime extends Runtime {
  injectForTest(inboxReader: any, auditWriter: any, llm: any = {}) {
    (this as any).inboxReader = inboxReader;
    (this as any).auditWriter = auditWriter;
    (this as any).llm = llm;
  }

  highPriorityForTest(): Promise<boolean> {
    return (this as any)._hasHighPriorityInbox();
  }
}

function audit() {
  return {
    write: vi.fn(),
    preview: vi.fn((value: string) => value),
    message: vi.fn((value: string) => value),
    summary: vi.fn((value: string) => value),
  };
}

function build(inboxReader: any, auditWriter = audit(), llm: any = {}): TestRuntime {
  const registry = createInboxMessageTypeRegistry();
  registerInboxMessageTypes(registry, GATEWAY_INBOX_MESSAGE_TYPES);
  const runtime = new TestRuntime({
    clawId: 'test-claw',
    clawDir: '/tmp/test-claw',
    idleTimeoutMs: 0,
    llmConfig: {
      primary: {
        providerId: 'mock', authentication: { kind: 'api_key', value: 'k' },
        model: 'm', apiFormat: 'anthropic',
      },
      maxAttempts: 1,
      retryDelayMs: 0,
    },
    dependencies: {
      systemFs: {}, auditWriter, snapshot: {}, sessionManager: {}, inboxReader, llm,
      toolRegistry: {
        register: vi.fn(), getForProfile: vi.fn().mockReturnValue([]),
        getAll: vi.fn().mockReturnValue([]), formatForLLM: vi.fn().mockReturnValue([]),
      },
      toolExecutor: {}, contractManager: {}, taskSystem: {}, skillRegistry: {},
      permissionChecker: {}, fsFactory: () => ({}), dialogStoreFactory: vi.fn(),
      formatterRegistry: registry,
    },
  } as any);
  runtime.injectForTest(inboxReader, auditWriter, llm);
  return runtime;
}

let sequence = 0;
function entry(overrides: Partial<InboxMessage> = {}, filePath?: string): InboxEntry {
  const id = overrides.id ?? `message-${++sequence}`;
  return {
    filePath: filePath ?? `/inflight/${id}.md`,
    message: {
      id,
      type: USER_INTERRUPT_MESSAGE_TYPE,
      from: 'system',
      to: 'test-claw',
      content: '',
      priority: 'normal',
      timestamp: '2026-01-01T00:00:00.000Z',
      ...overrides,
    },
  };
}

function handle(item: InboxEntry): InboxHandle {
  return { filePath: item.filePath, originalFileName: item.filePath.split('/').pop()! } as InboxHandle;
}

function delivery(entries: InboxEntry[]) {
  return {
    kind: 'complete' as const,
    entries,
    handles: entries.map(handle),
    transientErrors: 0,
    permanentErrors: 0,
  };
}

describe('Runtime user_interrupt isolation (phase 2476 Step G)', () => {
  it('在 reload、路由、契约、取消和格式化之前清理所有同类型伪造副本', async () => {
    const controls = [
      entry({ id: 'interrupt-shared', from: 'user', priority: 'critical', content: 'run this', metadata: { target: 'a'.repeat(16) } }),
      entry({ id: 'interrupt-shared', from: 'system', to: 'other-claw', metadata: { target: 'b'.repeat(16) } }, '/inflight/other.md'),
      entry({ id: 'forged-reload', from: 'user', metadata: { target: 'c'.repeat(16) } }),
    ];
    const reload = entry({ id: 'reload', type: RELOAD_LLM_CONFIG_MESSAGE_TYPE, content: 'reload' });
    const chat = entry({ id: 'chat', type: 'user_chat', from: 'user', content: 'hello', priority: 'high' });
    const entries = [controls[0], reload, controls[1], chat, controls[2]];
    const ack = vi.fn().mockResolvedValue(undefined);
    const markMisrouted = vi.fn().mockResolvedValue(undefined);
    const reloadConfig = vi.fn();
    const configReloader = vi.fn(() => ({
      primary: {
        providerId: 'mock', authentication: { kind: 'api_key', value: 'k' },
        model: 'm', apiFormat: 'anthropic',
      }, maxAttempts: 1, retryDelayMs: 0,
    }));
    const reader = {
      drainAndDeliver: vi.fn().mockResolvedValue(delivery(entries)),
      ack, markMisrouted, defer: vi.fn().mockResolvedValue(undefined),
    };
    const auditWriter = audit();
    const runtime = build(reader, auditWriter, { reloadConfig });
    (runtime as any).options.configReloader = configReloader;

    const prepared = await runtime.prepareInbox();
    const formatted = await runtime.formatPreparedInbox(prepared);

    expect(prepared.entries.map(item => item.message.id)).toEqual(['chat']);
    expect(formatted.count).toBe(1);
    expect(formatted.infos.map(message => message.id)).toEqual(['chat']);
    expect(formatted.injected[0].content).toContain('hello');
    expect(formatted.injected[0].content).not.toContain('run this');
    expect(ack).toHaveBeenCalledTimes(4);
    for (const control of controls) {
      expect(ack).toHaveBeenCalledWith(expect.objectContaining({ filePath: control.filePath }));
    }
    expect(markMisrouted).toHaveBeenCalledTimes(0);
    expect(configReloader).toHaveBeenCalledTimes(1);
    expect(reloadConfig).toHaveBeenCalledTimes(1);
    expect(auditWriter.write.mock.calls.filter(
      ([event]) => event === RUNTIME_AUDIT_EVENTS.INBOX_INTERRUPT_CONTROL,
    )).toHaveLength(3);
  });

  it('ack 失败只 defer 对应控制，不污染同批普通输入；控制 ID 只读投影不伪造用户干预', async () => {
    const failed = entry({ id: 'interrupt-failed', from: 'user', priority: 'high' });
    const cleaned = entry({ id: 'interrupt-cleaned', to: 'other-claw' });
    const chat = entry({ id: 'chat', type: 'user_chat', from: 'user', content: 'hello' });
    const ack = vi.fn(async (value: InboxHandle) => {
      if (value.filePath === failed.filePath) throw new Error('ack failed');
    });
    const defer = vi.fn().mockResolvedValue(undefined);
    const reader = {
      drainAndDeliver: vi.fn().mockResolvedValue(delivery([failed, chat, cleaned])),
      ack, defer, markMisrouted: vi.fn().mockResolvedValue(undefined),
      peekPending: vi.fn().mockResolvedValue({ entries: [failed, cleaned], issues: [] }),
    };
    const runtime = build(reader);

    const prepared = await runtime.prepareInbox();
    expect(prepared.entries.map(item => item.message.id)).toEqual(['chat']);
    expect(defer).toHaveBeenCalledWith(expect.objectContaining({ filePath: failed.filePath }), 'user_interrupt_ack_failed');
    expect(await runtime.peekPendingInterruptControlIds()).toEqual(['interrupt-failed', 'interrupt-cleaned']);
    expect(await runtime.peekPendingInterventionFacts()).toEqual({ userIds: [] });
    expect(await runtime.peekPendingTurnFacts()).toEqual({
      addressed: [],
      controls: [failed.message, cleaned.message],
    });
  });

  it('ack 与 defer 同时失败时交既有 prepare 失败路径回队，不静默遗留', async () => {
    const control = entry({ id: 'interrupt-settlement-failure' });
    const nack = vi.fn().mockResolvedValue(undefined);
    const reader = {
      drainAndDeliver: vi.fn().mockResolvedValue(delivery([control])),
      ack: vi.fn().mockRejectedValue(new Error('ack failed')),
      defer: vi.fn().mockRejectedValue(new Error('defer failed')),
      nack,
    };
    const runtime = build(reader);

    await expect(runtime.prepareInbox()).rejects.toThrow('Interrupt control settlement failed');
    expect(nack).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: control.filePath }),
      expect.stringContaining('Interrupt control settlement failed'),
    );
  });

  it('高优先级伪造副本不触发 step_yield，格式化防御 guard 不渲染控制正文', async () => {
    const forged = entry({ from: 'user', priority: 'critical', content: 'must not render' });
    const peekMetas = vi.fn().mockResolvedValue({
      kind: 'found', value: [{ id: forged.message.id, type: USER_INTERRUPT_MESSAGE_TYPE, priority: 'critical' }],
    });
    const runtime = build({ peekMetas });
    expect(await runtime.highPriorityForTest()).toBe(false);

    peekMetas.mockResolvedValue({
      kind: 'found', value: [
        { id: forged.message.id, type: USER_INTERRUPT_MESSAGE_TYPE, priority: 'critical' },
        { id: 'ordinary', type: 'user_chat', priority: 'high' },
      ],
    });
    expect(await runtime.highPriorityForTest()).toBe(true);

    const formatted = await runtime.formatPreparedInbox({
      entries: [{ message: forged.message, handle: handle(forged) }],
    });
    expect(formatted).toMatchObject({ count: 0, injected: [], sources: [], infos: [], selected: [], deferred: [] });
    expect(auditEventCount(runtime, RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE)).toBe(0);
  });

  it('控制副本不改变请求指纹，普通用户与 reload 仍保持原观察语义', async () => {
    const control = entry({ id: 'interrupt-fingerprint', from: 'user', priority: 'high' });
    const reload = entry({ id: 'reload-fingerprint', type: RELOAD_LLM_CONFIG_MESSAGE_TYPE });
    const chat = entry({ id: 'ordinary-fingerprint', type: 'user_chat', from: 'user', content: 'hello' });
    const makeRuntime = (entries: InboxEntry[]) => {
      const reader = { peekPending: vi.fn().mockResolvedValue({ entries, issues: [] }) };
      const runtime = build(reader, audit(), {
        getProviderInfo: () => ({ name: 'mock', model: 'm' }),
        getProviderHealthSnapshot: () => ({ revision: 0, providers: [] }),
      });
      (runtime as any).getMessages = vi.fn().mockResolvedValue([]);
      (runtime as any).getSystemPrompt = vi.fn().mockResolvedValue('prompt');
      (runtime as any).getToolsForLLM = vi.fn().mockReturnValue([]);
      (runtime as any).prepareTrimBudget = vi.fn().mockResolvedValue({ kind: 'unavailable', reason: 'test' });
      return runtime;
    };

    const baseline = makeRuntime([reload, chat]);
    const withControl = makeRuntime([control, reload, chat]);
    expect(await withControl.computeTurnRequestFingerprint()).toBe(await baseline.computeTurnRequestFingerprint());
    expect(await withControl.peekLlmGateFacts()).toMatchObject({ userMessageIds: ['ordinary-fingerprint'] });
    expect((await withControl.peekPendingTurnFacts()).addressed.map(message => message.id)).toEqual(['ordinary-fingerprint']);
  });

  it('真实文件中控制清理暂时失败且共享 taskId 时，普通消息仍入模并可重试清理', async () => {
    const root = await createTrackedTempDir('interrupt-control-dedup-');
    try {
      const fileSystem = createNoFsyncFileSystem(root);
      const messagingAudit = { write() { /* noop */ } };
      const reader = createInboxReader(fileSystem, messagingAudit, root);
      const writer = createInboxWriter(fileSystem, '.', messagingAudit, MESSAGING_WRITER_LIMITS_DEFAULT);
      await reader.init();
      const taskId = 'shared-control-and-input';
      const base = {
        from: 'user',
        to: 'test-claw',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      await writer.write({
        ...base,
        id: 'control-shared-task',
        type: USER_INTERRUPT_MESSAGE_TYPE,
        content: JSON.stringify({ taskId }),
        priority: 'critical',
      });
      await writer.write({
        ...base,
        id: 'ordinary-shared-task',
        type: 'user_chat',
        content: JSON.stringify({ taskId, body: 'ordinary-body' }),
        priority: 'normal',
      });

      let temporaryAckFailures = 0;
      const flakyReader = new Proxy(reader, {
        get(target, property) {
          if (property === 'ack') {
            return async (value: InboxHandle) => {
              if (temporaryAckFailures === 0) {
                temporaryAckFailures++;
                throw new Error('temporary control ack failure');
              }
              return target.ack(value);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const runtime = build(flakyReader);

      const prepared = await runtime.prepareInbox();
      const formatted = await runtime.formatPreparedInbox(prepared);
      expect(temporaryAckFailures).toBe(1);
      expect(prepared.entries.map(item => item.message.id)).toEqual(['ordinary-shared-task']);
      expect(formatted.count).toBe(1);
      expect(formatted.infos.map(message => message.id)).toEqual(['ordinary-shared-task']);
      expect(formatted.injected[0].content).toContain('ordinary-body');

      const pendingDir = path.join(root, 'inbox/pending');
      const pendingAfterFailure = await fsAsync.readdir(pendingDir);
      expect(pendingAfterFailure).toHaveLength(1);
      expect(await fsAsync.readFile(path.join(pendingDir, pendingAfterFailure[0]), 'utf8'))
        .toContain(`type: ${USER_INTERRUPT_MESSAGE_TYPE}`);

      await reader.ack(prepared.entries[0].handle);
      expect(await runtime.prepareInbox()).toEqual({ entries: [] });
      expect(await fsAsync.readdir(pendingDir)).toEqual([]);
      expect(await fsAsync.readdir(path.join(root, 'inbox/done'))).toHaveLength(2);
    } finally {
      await cleanupTempDir(root);
    }
  });
});

function auditEventCount(runtime: TestRuntime, event: string): number {
  return (runtime as any).auditWriter.write.mock.calls.filter(([actual]: [string]) => actual === event).length;
}
