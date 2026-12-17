/**
 * Runtime Init integration tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';
import { Runtime } from '../../src/core/runtime/index.js';
import { makeRuntimeDeps } from '../helpers/runtime-deps.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createTempDir, cleanupTempDir } from '../utils/temp.js';
import { createTestRuntime, createMockLLMConfig, createMockLLM } from './_runtime-test-helpers.js';
import { processRuntimeMessage } from '../helpers/process-runtime-message.js';


describe('Runtime Init', () => {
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

  describe('initialization', () => {
    it('should be initialized after initialize()', async () => {
      const runtime = trackRuntime(await createTestRuntime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
      }));

      expect(runtime.getStatus().initialized).toBe(false);
      await runtime.initialize();
      expect(runtime.getStatus().initialized).toBe(true);
    });

    // phase 1260 Step B: contractNotifyCallback 中转已删除；notification sink 由 Assembly
    // 直接 attach 到 contractManager（正向 coverage 见 tests/assembly/assemble.test.ts），
    // Runtime 不再知 notification（静态边界见 contract-notification-boundary ratchet）。
  });

  describe('Runtime AsyncTaskSystem business actions (phase155C)', () => {
    it('taskSystem.initialize() 失败 → audit task_system_init_failed + throw', async () => {
      const deps = await makeRuntimeDeps({ clawDir, clawId: 'test-claw', fsFactory: createNoFsyncFileSystem });
      const runtime = trackRuntime(new Runtime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
        dependencies: deps,
      }));
      const audit: string[] = [];
      vi.spyOn(deps.taskSystem, 'initialize').mockRejectedValue(new Error('injected'));
      vi.spyOn(deps.auditWriter, 'write').mockImplementation((type: string, ...args: string[]) => {
        audit.push([type, ...args].join('\t'));
        return { kind: 'durable' as const };
      });

      await expect(runtime.initialize()).rejects.toThrow(/AsyncTaskSystem\.initialize failed/);
      expect(audit.some(e => /^task_system_init_failed\treason=injected/.test(e))).toBe(true);
    });

    it('taskSystem.startDispatch() 失败 → audit task_system_start_dispatch_failed + throw', async () => {
      const deps = await makeRuntimeDeps({ clawDir, clawId: 'test-claw', fsFactory: createNoFsyncFileSystem });
      const runtime = trackRuntime(new Runtime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
        dependencies: deps,
      }));
      const audit: string[] = [];
      vi.spyOn(deps.taskSystem, 'startDispatch').mockImplementation(() => {
        throw new Error('injected');
      });
      vi.spyOn(deps.auditWriter, 'write').mockImplementation((type: string, ...args: string[]) => {
        audit.push([type, ...args].join('\t'));
        return { kind: 'durable' as const };
      });

      await expect(runtime.initialize()).rejects.toThrow(/AsyncTaskSystem\.startDispatch failed/);
      expect(audit.some(e => /^task_system_start_dispatch_failed\treason=injected/.test(e))).toBe(true);
    });

    it('顺序门控：initialize() 抛错时 startDispatch() 不被调用', async () => {
      const deps = await makeRuntimeDeps({ clawDir, clawId: 'test-claw', fsFactory: createNoFsyncFileSystem });
      const runtime = trackRuntime(new Runtime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
        dependencies: deps,
      }));
      vi.spyOn(deps.taskSystem, 'initialize').mockRejectedValue(new Error('injected'));
      const startSpy = vi.spyOn(deps.taskSystem, 'startDispatch');

      await expect(runtime.initialize()).rejects.toThrow();
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('Runtime 调序：initialize → prepareTaskExecutionInputs → startDispatch', async () => {
      const deps = await makeRuntimeDeps({ clawDir, clawId: 'test-claw', fsFactory: createNoFsyncFileSystem });
      const runtime = trackRuntime(new Runtime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
        dependencies: deps,
      }));
      const methodOrder: string[] = [];
      vi.spyOn(deps.taskSystem, 'initialize').mockImplementation(async () => {
        methodOrder.push('initialize');
      });
      const prepare = vi.spyOn(deps, 'prepareTaskExecutionInputs').mockImplementation(async () => {
        methodOrder.push('prepareTaskExecutionInputs');
      });
      vi.spyOn(deps.taskSystem, 'startDispatch').mockImplementation(() => {
        methodOrder.push('startDispatch');
      });

      await runtime.initialize();
      expect(prepare).toHaveBeenCalledOnce();
      expect(methodOrder).toEqual(['initialize', 'prepareTaskExecutionInputs', 'startDispatch']);
    });

    it('audit 写发生在 throw 之前（时机契约）', async () => {
      const deps = await makeRuntimeDeps({ clawDir, clawId: 'test-claw', fsFactory: createNoFsyncFileSystem });
      const runtime = trackRuntime(new Runtime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
        dependencies: deps,
      }));
      const injected = new Error('injected');
      const order: string[] = [];
      const write = deps.auditWriter.write.bind(deps.auditWriter);
      const init = vi.spyOn(deps.taskSystem, 'initialize').mockRejectedValue(injected);
      const observed = vi.spyOn(deps.auditWriter, 'write').mockImplementation((event, ...args) => {
        const result = write(event, ...args);
        if (event === 'task_system_init_failed') order.push('audit');
        return result;
      });
      try {
        const rejection = await runtime.initialize().then(
          () => { throw new Error('unexpected initialization success'); },
          (error: unknown) => { order.push('rejected'); return error; },
        );
        expect(init).toHaveBeenCalledTimes(1);
        expect(rejection).toBeInstanceOf(Error);
        expect((rejection as Error).cause).toBe(injected);
        expect(order).toEqual(['audit', 'rejected']);
      } finally {
        observed.mockRestore();
        init.mockRestore();
      }
    });
  });

  describe('chat()', () => {
    it('should maintain conversation history across calls', async () => {
      const runtime = trackRuntime(await createTestRuntime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
      }));

      const mockLLM = createMockLLM([
        { content: [{ type: 'text', text: 'First' }], stop_reason: 'end_turn' },
        { content: [{ type: 'text', text: 'Second' }], stop_reason: 'end_turn' },
      ]);

      await runtime.initialize();
      (runtime as unknown as { llm: typeof mockLLM }).llm = mockLLM;

      await processRuntimeMessage(runtime, { role: 'user', content: 'Message 1' });
      await processRuntimeMessage(runtime, { role: 'user', content: 'Message 2' });

      // LLM should have been called twice
      expect(mockLLM.call).toHaveBeenCalledTimes(2);

      // Second call should include history from first
      const secondCallArgs = mockLLM.call.mock.calls[1][0];
      expect(secondCallArgs.messages.length).toBeGreaterThan(1);
    });

    it('should save session after chat', async () => {
      const runtime = trackRuntime(await createTestRuntime({
        clawId: 'test-claw',
        clawDir,
        llmConfig: createMockLLMConfig(),
      }));

      const mockLLM = createMockLLM([{
        content: [{ type: 'text', text: 'Saved!' }],
        stop_reason: 'end_turn',
      }]);

      await runtime.initialize();
      (runtime as unknown as { llm: typeof mockLLM }).llm = mockLLM;

      await processRuntimeMessage(runtime, { role: 'user', content: 'Save this' });

      // Check current.json exists
      const currentPath = path.join(clawDir, 'dialog', 'current.json');
      const exists = await fs.stat(currentPath).then(() => true).catch(() => false);
      expect(exists).toBe(true);

      // Check content
      const content = await fs.readFile(currentPath, 'utf-8');
      const session = JSON.parse(content);
      expect(session.clawId).toBe('test-claw');
      expect(session.messages.length).toBeGreaterThan(0);
    });
  });

  describe('status', () => {
    it('should return correct clawId', async () => {
      const runtime = trackRuntime(await createTestRuntime({
        clawId: 'my-claw-123',
        clawDir,
        llmConfig: createMockLLMConfig(),
      }));

      expect(runtime.getStatus().clawId).toBe('my-claw-123');
    });
  });
});
