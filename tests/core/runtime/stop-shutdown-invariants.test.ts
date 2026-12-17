/**
 * stop shutdown invariants — active-work barriers, typed final outcomes,
 * inbox metadata, and regime-switch failure preservation.
 * Phase 2257 Step F removes the legacy timeout-as-completion and close-error-as-success cases.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Runtime } from '../../../src/core/runtime/runtime.js';
import type { DialogStore } from '../../../src/foundation/dialog-store/index.js';
import { makeAudit, makeMockAudit } from '../../helpers/audit.js';
import * as path from 'path';
import { promises as fs } from 'fs';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import {
  createTestRuntime,
  createMockLLMConfig,
  createMockLLM,
  createCompletedTaskShutdownHandle,
} from '../_runtime-test-helpers.js';
import { createTestEventLoop } from '../../helpers/test-event-loop.js';
import { DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/index.js';
import type { RuntimeOptions } from '../../../src/core/runtime/types.js';

type RuntimeDependencies = RuntimeOptions['dependencies'];

function makeTaskSystem(
  handle = createCompletedTaskShutdownHandle(),
): RuntimeDependencies['taskSystem'] {
  return {
    initialize: vi.fn(async () => {}),
    startDispatch: vi.fn(async () => {}),
    requestShutdown: vi.fn(() => handle),
    shutdown: vi.fn(async () => ({
      kind: 'converged' as const,
      aborted: 0,
      terminal: [],
      failures: [],
      recoveryRefs: [],
    })),
    abort: vi.fn(() => ({ kind: 'abort_requested' as const, taskIds: [] })),
  };
}

/** Type-checked access to the Runtime fields required by the stop scenarios. */
class StopTestRuntime extends Runtime {
  testSetInitialized(): void {
    this.initialized = true;
  }

  testSetActiveDialogOperation(operation: Promise<unknown> | null): void {
    this.activeDialogOperation = operation;
  }

  testSetTaskSystem(taskSystem: RuntimeDependencies['taskSystem']): void {
    this.taskSystem = taskSystem;
  }

  testGetTaskSystem(): RuntimeDependencies['taskSystem'] {
    return this.taskSystem;
  }

  testSetContractManager(contractManager: RuntimeDependencies['contractManager']): void {
    this.contractManager = contractManager;
  }

  testGetContractManager(): RuntimeDependencies['contractManager'] {
    return this.contractManager;
  }

  testSetLLM(llm: RuntimeDependencies['llm']): void {
    this.llm = llm;
  }

  testGetLLM(): RuntimeDependencies['llm'] {
    return this.llm;
  }

  testSetSessionManager(sessionManager: RuntimeDependencies['sessionManager']): void {
    this.sessionManager = sessionManager;
  }
}

describe('stop-flush-barrier', () => {
  /**
   * runtime.stop() awaits active dialog mutation before final LLM release;
   * ATS and Contract stop requests are independent and immediate.
   */

  describe('runtime.stop active operation barrier (Phase 1218 Step A)', () => {
    let operationResolved: boolean;
    let llmCloseCalled: boolean;

    beforeEach(() => {
      operationResolved = false;
      llmCloseCalled = false;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function makeRuntime(mockDialogStore: DialogStore): StopTestRuntime {
      const { audit } = makeAudit();
      const runtime = new StopTestRuntime({
        clawId: 'test-claw',
        clawDir: '/tmp/test',
        llmConfig: {} as any,
        idleTimeoutMs: 0,
        dependencies: {
          systemFs: {} as any,
          auditWriter: audit,
          snapshot: { commit: vi.fn().mockResolvedValue({ ok: true }) } as any,
          sessionManager: mockDialogStore,
          inboxReader: {} as any,
          llm: {
            close: vi.fn().mockImplementation(async () => {
              llmCloseCalled = true;
            }),
          } as any,
          toolRegistry: {} as any,
          toolExecutor: {} as any,
          contractManager: { loadPaused: vi.fn().mockResolvedValue(null), close: vi.fn().mockResolvedValue({ alreadyClosed: false, failures: [] }) } as any,
          taskSystem: makeTaskSystem(),
          contextInjector: {} as any,
          execContext: {} as any,
          dialogStoreFactory: vi.fn().mockReturnValue(mockDialogStore),
        },
      });

      // Inject internal fields that initialize() would normally set.
      runtime.testSetTaskSystem(makeTaskSystem());
      runtime.testSetLLM({
        close: vi.fn().mockImplementation(async () => {
          llmCloseCalled = true;
        }),
      } as RuntimeDependencies['llm']);
      runtime.testSetSessionManager(mockDialogStore);
      // phase 324 H5: Runtime.stop 现 await contractManager.close()，测试需注入 mock
      runtime.testSetContractManager({
        close: vi.fn().mockResolvedValue({ alreadyClosed: false, failures: [] }),
      } as RuntimeDependencies['contractManager']);

      return runtime;
    }

    it('awaits active dialog operation before final LLM close', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();

      const taskSystemShutdown = vi.spyOn(runtime.testGetTaskSystem(), 'requestShutdown');
      const contractClose = vi.spyOn(runtime.testGetContractManager(), 'close');
      const llmClose = vi.spyOn(runtime.testGetLLM(), 'close');

      // Simulate an active operation still in flight when stop() is called.
      let resolveActiveOp!: () => void;
      const activeOp = new Promise<void>(resolve => { resolveActiveOp = resolve; });
      runtime.testSetActiveDialogOperation(activeOp);

      const stopPromise = runtime.stop();
      try {
        // Drain microtasks so immediate ATS/Contract shutdown requests complete while activeOp stays pending.
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(taskSystemShutdown).toHaveBeenCalledTimes(1);
        expect(contractClose).toHaveBeenCalledTimes(1);
        expect(llmClose).not.toHaveBeenCalled();
      } finally {
        operationResolved = true;
        resolveActiveOp();
      }

      await stopPromise;

      expect(operationResolved).toBe(true);
      expect(llmClose).toHaveBeenCalledTimes(1);
      // Stop requests are immediate and independent; only final LLM release waits for dialog settle.
      expect(taskSystemShutdown.mock.invocationCallOrder[0]).toBeLessThan(contractClose.mock.invocationCallOrder[0]);
      expect(contractClose.mock.invocationCallOrder[0]).toBeLessThan(llmClose.mock.invocationCallOrder[0]);
    });

    it('does not throw when active operation rejects (barrier is best-effort)', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();

      // Simulate a rejecting active operation.
      runtime.testSetActiveDialogOperation(Promise.reject(new Error('disk full')));

      const outcome = await runtime.stop();
      expect(llmCloseCalled).toBe(true);
      // phase 1860 (RT-D4)：typed stop outcome——join 失败证据经 outcome 交付（audit 保持原样）。
      expect(outcome.kind).toBe('partial_failure');
      expect(outcome.dialogJoin).toBe('failed');
      expect(outcome.tasks).toMatchObject({ work: 'quiesced', pending: [] });
      expect(outcome.failures).toEqual([
        expect.objectContaining({ stage: 'dialog_join', error: expect.stringContaining('disk full') }),
      ]);
      expect(outcome.contractClose).toEqual({ alreadyClosed: false, failures: [] });
    });

    it('stop() 幂等重入返回首调缓存的同一份 typed outcome (phase 1860 RT-D4)', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();

      const first = await runtime.stop();
      const second = await runtime.stop();
      expect(second).toBe(first);
      expect(second.kind).toBe('complete');
      expect(second.dialogJoin).toBe('none');
    });

    it('ATS unknown 保留 pending identity，最终 blocked 且 LLM held', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();
      runtime.testSetTaskSystem(makeTaskSystem(createCompletedTaskShutdownHandle({
        phase: 'unknown',
        work: 'unknown',
        pending: ['claw:task-1'],
      })));

      const outcome = await runtime.stop();
      expect(outcome.kind).toBe('blocked');
      expect(outcome.tasks).toMatchObject({ work: 'unknown', pending: ['claw:task-1'] });
      expect('work' in outcome.tasks && outcome.tasks.pending).toContain('claw:task-1');
      expect(outcome.llm).toEqual({ resource: 'llm', state: 'held' });
      expect(llmCloseCalled).toBe(false);
    });

    it('contract close 失败证据经 outcome.contractClose.failures 交付（不吞）', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();
      runtime.testSetContractManager({
        close: vi.fn().mockResolvedValue({ alreadyClosed: false, failures: ['auditor boom'] }),
      } as RuntimeDependencies['contractManager']);

      const outcome = await runtime.stop();
      expect(outcome.kind).toBe('partial_failure');
      expect(outcome.contractClose).toEqual({ alreadyClosed: false, failures: ['auditor boom'] });
      expect(outcome.failures).toEqual([
        expect.objectContaining({ stage: 'contract_close', error: 'auditor boom' }),
      ]);
    });

    it('contract close 抛出时保留显式 unknown，并阻断 LLM 释放', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();
      runtime.testSetContractManager({
        close: vi.fn().mockRejectedValue(new Error('close crashed')),
      } as RuntimeDependencies['contractManager']);

      const outcome = await runtime.stop();
      expect(outcome.kind).toBe('blocked');
      expect(outcome.contractClose).toEqual({
        kind: 'unknown',
        error: expect.stringContaining('close crashed'),
      });
      expect(outcome.failures).toEqual([
        expect.objectContaining({ stage: 'contract_close', error: expect.stringContaining('close crashed') }),
      ]);
      expect(llmCloseCalled).toBe(false);
    });

    it('llm.close 失败交付 partial_failure，重入保留同一失败且不重复关闭', async () => {
      const mockDialogStore = {
        load: vi.fn().mockResolvedValue({ session: { version: 2, messages: [], toolsForLLM: [] }, source: 'empty' }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;

      const runtime = makeRuntime(mockDialogStore);
      runtime.testSetInitialized();
      runtime.testSetLLM({
        close: vi.fn().mockRejectedValue(new Error('llm boom')),
      } as RuntimeDependencies['llm']);

      const close = runtime.testGetLLM().close;
      const first = await runtime.stop();
      const outcome = await runtime.stop();
      expect(outcome).toBe(first);
      expect(outcome.kind).toBe('partial_failure');
      expect(outcome.dialogJoin).toBe('none');
      expect(outcome.llm).toEqual({
        resource: 'llm',
        state: 'failed',
        error: expect.stringContaining('llm boom'),
      });
      expect(outcome.failures).toEqual([
        expect.objectContaining({ stage: 'llm_close', error: expect.stringContaining('llm boom') }),
      ]);
      expect(close).toHaveBeenCalledTimes(1);
    });
  });
});

describe('drain-inbox-metadata', () => {
  describe('Runtime DrainInbox metadata (phase 436)', () => {
    let tempDir: string;
    let clawDir: string;
    const runtimesToStop: Runtime[] = [];

    function trackRuntime(r: Runtime): Runtime {
      runtimesToStop.push(r);
      return r;
    }

    beforeEach(async () => {
      vi.restoreAllMocks();
      tempDir = await createTempDir();
      clawDir = path.join(tempDir, 'claws', 'test-claw');
    });

    afterEach(async () => {
      for (const r of runtimesToStop.splice(0)) {
        await r.stop().catch(() => { /* silent: shutdown */ });
      }
      await cleanupTempDir(tempDir);
    });

    function writePending(filename: string, type: string, body: string) {
      const content = `---
id: ${filename}
type: ${type}
from: motion
priority: normal
timestamp: ${new Date().toISOString()}
---

${body}
`;
      return fs.writeFile(path.join(clawDir, 'inbox', 'pending', filename), content);
    }

    it('splits inbox batch into one Message per entry with metadata', async () => {
      const runtime = trackRuntime(await createTestRuntime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
      }));
      await runtime.initialize();

      await writePending('uc.md', 'user_chat', 'chat from user');
      await writePending('uim.md', 'user_inbox_message', 'inbox from user');
      await writePending('hb.md', 'heartbeat', 'heartbeat body');

      const mockLLM = createMockLLM([{
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
      }]);
      (runtime as unknown as { llm: typeof mockLLM }).llm = mockLLM;

      // Step H: EventLoop 单 owner 驱动一轮；旧 processBatch count 返回值的
      // 现行等价面 = 3 条消息全部 ack 结算到 done/。
      await createTestEventLoop({ runtime, clawDir, clawId: 'test-claw' }).run();
      const doneFiles = await fs.readdir(path.join(clawDir, 'inbox', 'done'));
      expect(doneFiles.filter(f => f.endsWith('.md'))).toHaveLength(3);

      const callArgs = mockLLM.call.mock.calls[0][0];
      const userMessages = callArgs.messages.filter((m: { role: string }) => m.role === 'user');
      expect(userMessages.length).toBe(3);

      const chat = userMessages.find((m: { content: string }) =>
        typeof m.content === 'string' && m.content.includes('chat from user'));
      const inbox = userMessages.find((m: { content: string }) =>
        typeof m.content === 'string' && m.content.includes('inbox from user'));
      const heartbeat = userMessages.find((m: { systemSubtype?: string }) =>
        m.systemSubtype === 'heartbeat');

      expect(chat).toBeDefined();
      expect(chat.origin).toBe('user');
      expect(chat.systemSubtype).toBeUndefined();
      expect(typeof chat.addedAt).toBe('string');

      expect(inbox).toBeDefined();
      expect(inbox.origin).toBe('user');
      expect(inbox.systemSubtype).toBeUndefined();
      expect(typeof inbox.addedAt).toBe('string');

      expect(heartbeat).toBeDefined();
      expect(heartbeat.origin).toBe('system');
      expect(heartbeat.systemSubtype).toBe('heartbeat');
      expect(typeof heartbeat.addedAt).toBe('string');
    });

    it('orders injected messages by inbox priority/timestamp order', async () => {
      const runtime = trackRuntime(await createTestRuntime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
      }));
      await runtime.initialize();

      await writePending('a.md', 'contract_created', 'contract A');
      await writePending('b.md', 'task_result', 'task B');

      const mockLLM = createMockLLM([{
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
      }]);
      (runtime as unknown as { llm: typeof mockLLM }).llm = mockLLM;

      await createTestEventLoop({ runtime, clawDir, clawId: 'test-claw' }).run();

      const callArgs = mockLLM.call.mock.calls[0][0];
      const userMessages = callArgs.messages.filter((m: { role: string }) => m.role === 'user');
      expect(userMessages.length).toBe(2);
      expect(userMessages[0].systemSubtype).toBe('contract_created');
      expect(userMessages[1].systemSubtype).toBe('task_result');
    });
  });
});

describe('regime-switch-archive-fail', () => {
  /**
   * regime switch archive fail-fast (phase 1373 sub-2)
   */

  describe('regime switch archive hard fail (phase 1373 sub-2)', () => {
    let mockDialogStore: DialogStore;
    let mockAudit: ReturnType<typeof makeMockAudit>;

    beforeEach(() => {
      mockAudit = makeMockAudit();
      mockDialogStore = {
        load: vi.fn().mockResolvedValue({
          session: {
            version: 2,
            messages: [{ role: 'user', content: 'hi' }],
            toolsForLLM: [],
          },
          source: 'current',
        }),
        save: vi.fn().mockResolvedValue(undefined),
        archive: vi.fn().mockResolvedValue(undefined),
        beginTurn: vi.fn().mockResolvedValue(undefined),
        commitTurn: vi.fn().mockResolvedValue(undefined),
        rollbackTurn: vi.fn().mockResolvedValue(undefined),
      } as unknown as DialogStore;
    });

    function makeRuntime(): StopTestRuntime {
      return new StopTestRuntime({
        clawId: 'test-claw',
        clawDir: '/tmp/test',
        llmConfig: {} as any,
        idleTimeoutMs: 0,
        dependencies: {
          systemFs: {} as any,
          auditWriter: mockAudit,
          snapshot: { commit: vi.fn().mockResolvedValue({ ok: true }) } as any,
          sessionManager: mockDialogStore,
          inboxReader: {} as any,
          llm: { close: vi.fn().mockResolvedValue(undefined) } as any,
          toolRegistry: {
            formatForLLM: vi.fn().mockReturnValue([]),
            getForProfile: vi.fn().mockReturnValue([]),
            getAll: vi.fn().mockReturnValue([]),
            register: vi.fn(),
          } as any,
          toolExecutor: {} as any,
          contractManager: { loadPaused: vi.fn().mockResolvedValue(null) } as any,
          taskSystem: {
            shutdown: vi.fn().mockResolvedValue({ kind: 'converged', aborted: 0, terminal: [] }),
            initialize: vi.fn().mockResolvedValue(undefined),
            startDispatch: vi.fn(),
          } as any,
          contextInjector: {
            buildSystemPrompt: vi.fn().mockResolvedValue(''),
            buildSystemPromptForRegime: vi.fn().mockResolvedValue({ full: '', identityContent: 'hash-a' }),
          } as any,
          execContext: {} as any,
          dialogStoreFactory: vi.fn().mockReturnValue(mockDialogStore),
        },
      });
    }

    it('archive throw 时应 audit REGIME_SWITCH_HARD_FAIL 并 throw upstream', async () => {
      const runtime = makeRuntime();
      // Inject internal fields so _checkRegimeSwitch can run
      runtime.testSetInitialized();
      runtime.testSetSessionManager(mockDialogStore);
      (runtime as any).toolRegistry = (runtime as any).options.dependencies.toolRegistry;
      runtime.testSetLLM({ close: vi.fn().mockResolvedValue(undefined) } as RuntimeDependencies['llm']);
      runtime.testSetTaskSystem(makeTaskSystem());

      mockDialogStore.archive.mockRejectedValue(new Error('disk full'));

      // Force identity hash mismatch to trigger regime switch
      (runtime as any).lastIdentityHash = 'old-hash';

      await expect(
        (runtime as any)._performRegimeSwitch('new system prompt'),
      ).rejects.toThrow('disk full');

      // phase 595: emit 顺序变为 phase + reason、test 改全 arg 匹配
      expect(mockAudit.write).toHaveBeenCalledWith(
        DIALOG_AUDIT_EVENTS.REGIME_SWITCH_HARD_FAIL,
        'phase=archive',
        expect.stringContaining('disk full'),
      );
    });

    it('archive 成功后不应 audit REGIME_SWITCH_HARD_FAIL', async () => {
      const runtime = makeRuntime();
      runtime.testSetInitialized();
      runtime.testSetSessionManager(mockDialogStore);
      (runtime as any).toolRegistry = (runtime as any).options.dependencies.toolRegistry;
      runtime.testSetLLM({ close: vi.fn().mockResolvedValue(undefined) } as RuntimeDependencies['llm']);
      runtime.testSetTaskSystem(makeTaskSystem());
      (runtime as any).lastIdentityHash = 'old-hash';

      mockDialogStore.archive.mockResolvedValue(undefined);

      await (runtime as any)._performRegimeSwitch('new system prompt');

      const hardFailCalls = (mockAudit.write as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: any) => c[0] === DIALOG_AUDIT_EVENTS.REGIME_SWITCH_HARD_FAIL,
      );
      expect(hardFailCalls).toHaveLength(0);
    });
  });
});
