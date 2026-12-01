import { makeTestAgentAccess } from '../helpers/agent-access.js';
/**
 * misc invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - tool-context-resolution.test.ts
 *  - llm-audit-sink.test.ts
 *  - motion-callerType.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import type { ToolPermissions } from '../../src/foundation/tools/types.js';
import { createLLMEventSink } from '../../src/assembly/llm-event-sink.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import * as fsNative from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { createNotifyClawTool } from '../../src/core/claw-topology/tools/notify-claw.js';
import { formatClawStatusHint } from '../../src/cli-protocol/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../helpers/audit.js';
import { makeClawNotifyTargetResolver } from '../../src/core/claw-topology/index.js';
import { createClawNotifier } from '../../src/foundation/messaging/index.js';

describe('StreamWriter assembly ownership (phase 2187)', () => {
  it('core-infrastructure 是唯一 open owner，且 open 先于 LLM sink 创建', () => {
    const coreSource = fsNative.readFileSync(
      new URL('../../src/assembly/core-infrastructure.ts', import.meta.url),
      'utf-8',
    );
    const runtimeSource = fsNative.readFileSync(
      new URL('../../src/assembly/runtime-assembly.ts', import.meta.url),
      'utf-8',
    );

    expect(coreSource.match(/\bstreamWriter\.open\(\)/g)).toHaveLength(1);
    expect(runtimeSource.match(/\bstreamWriter\.open\(\)/g) ?? []).toHaveLength(0);
    expect(coreSource.indexOf('streamWriter.open();'))
      .toBeLessThan(coreSource.indexOf('createLLMEventSink(auditWriter, streamWriter)'));
  });
});

describe('tool-context-resolution', () => {
  /**
   * @module Tests.Assembly
   * ToolContext resolution at assembly time (phase 1337 sub-2 / phase 807)
   */

  describe('ToolContext assembly resolution', () => {

    it('ExecContextImpl constructor does NOT accept callerLabel', () => {
      const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
        clawId: 'test-claw',
        clawDir: '/tmp/test',
        syncDir: '/tmp/test/sync',
        profile: 'subagent',
        fs: {} as import('../../src/foundation/fs/types.js').FileSystem,
        maxSteps: 10,
      });
      expect(ctx.clawId).toBe('test-claw');
      // @ts-expect-error callerLabel was removed in phase 807
      expect(ctx.callerLabel).toBeUndefined();
    });

    it('ToolPermissions no longer contains callerLabel', () => {
      const perm: ToolPermissions = { profile: 'full' };
      expect(perm).not.toHaveProperty('callerLabel');
    });
  });
});

describe('llm-event-sink', () => {
  /**
   * LLM composite event sink tests
   *
   * Tests: createLLMEventSink — audit.write throw 时的 console.error fallback + isolation 保
   * 历史：phase604 NEW (llm-audit-sink) → phase1176 Step B 升档为 composite sink
   */

  function makeStream() {
    return { write: vi.fn() };
  }

  describe('createLLMEventSink critical fallback (phase 1176 / B.llm-event-sink-recursion-boundary)', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it('audit.write throw → console.error [LLM EVENT SINK CRITICAL] + sink 不抛（isolation 保）', () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const audit: AuditLog = {
        write: vi.fn(() => { throw new Error('audit fs full'); }),
        preview: vi.fn((s: string) => s),
        message: vi.fn((s: string) => s),
        summary: vi.fn((s: string) => s),
      };
      const stream = makeStream();
      const sink = createLLMEventSink(audit, stream);

      // sink emit 不抛（isolation 保）
      expect(() => sink.emit({
        type: 'provider_attempt_failed',
        provider: 'openai',
        attempt: 1,
        maxAttempts: 3,
        error: 'mock',
        errorClass: 'permanent',
        userActionHint: 'rotate_api_key',
      })).not.toThrow();

      // console.error 真触发 + 含 [LLM EVENT SINK CRITICAL] audit prefix
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^\[LLM EVENT SINK CRITICAL\]\s*audit/),
      );

      // stream 分支仍执行；Phase 1968 Step B：审计写失败另写显式
      // call_audit_write_failed marker（stream 独立通道）→ 2 次写入。
      expect(stream.write).toHaveBeenCalledTimes(2);
      expect(stream.write.mock.calls[0][0]).toMatchObject({
        type: 'call_audit_write_failed',
        eventType: 'provider_attempt_failed',
      });

      consoleSpy.mockRestore();
    });

    it('audit.write success → console.error 0 调（无 fallback noise）', () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const audit: AuditLog = {
        write: vi.fn(),   // 成功,
        preview: vi.fn((s: string) => s),
        message: vi.fn((s: string) => s),
        summary: vi.fn((s: string) => s),
      };
      const stream = makeStream();
      const sink = createLLMEventSink(audit, stream);

      sink.emit({
        type: 'provider_attempt_failed',
        provider: 'openai',
        attempt: 1,
        maxAttempts: 3,
        error: 'mock',
        errorClass: 'permanent',
        userActionHint: 'rotate_api_key',
      });

      expect(consoleSpy).not.toHaveBeenCalled();
      expect(audit.write).toHaveBeenCalledTimes(1);
      expect(stream.write).toHaveBeenCalledTimes(1);

      consoleSpy.mockRestore();
    });
  });
});

describe('motion-callerType', () => {
  describe('motion callerType assemble fix (phase 1160 P0-1 / phase 807 DI)', () => {
    let tempDir: string;
    let chestnutDir: string;
    let audit: ReturnType<typeof makeAudit>;

    beforeEach(() => {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      tempDir = path.join(os.tmpdir(), `motion-callerType-${randomUUID()}`);
      chestnutDir = path.join(tempDir, '.chestnut');
      fsNative.mkdirSync(chestnutDir, { recursive: true });
      audit = makeAudit();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fsNative.rmSync(tempDir, { recursive: true, force: true });
    });

    function makeDeps(fs: NodeFileSystem) {
      // phase 1864 Step C（CT-D2）：发送归 Messaging（notifier）+ 拓扑位置 resolver。
      const notifier = createClawNotifier({
        fs,
        audit: audit.audit,
        resolveTarget: makeClawNotifyTargetResolver(chestnutDir),
      });
      return {
        clawLiveness: () => ({ kind: 'alive', pid: 123 }),
        formatClawStatusHint,
        clawExists: () => true,
        hasActiveContract: () => false,
        defaultSource: 'motion',
        notifyClaw: (targetClawId: string, intent: any) => notifier.notifyIntentAsync(targetClawId, intent),
        // phase 1864 Step I（CT-D12）：notify 工具消费最小 sink。
        sink: audit.audit,
      };
    }

    // 反向 1: authorized DI flag=true → notify-claw guard passes (end-to-end)
    it('反向 1: authorized=true → notify-claw guard passes', async () => {
      const fs = new NodeFileSystem({ baseDir: chestnutDir });
      await fs.ensureDir('claws/target-claw');

      const tool = createNotifyClawTool({ ...makeDeps(fs), authorized: true });

      const result = await tool.execute(
        { to: 'target-claw', body: 'hello' },
        { clawId: 'motion' } as any,
      );

      expect(result.success).toBe(true);
      const sentRows = audit.events.filter(
        r => r[0] === 'notify_claw_sent',
      );
      expect(sentRows.length).toBe(1);
    });

    // 反向 2: restricted instance authorized=false → notify-claw guard rejects (regression)
    it('反向 2: restricted instance authorized=false → notify-claw guard rejects', async () => {
      const fs = new NodeFileSystem({ baseDir: chestnutDir });
      await fs.ensureDir('claws/target-claw');

      const mainTool = createNotifyClawTool({ ...makeDeps(fs), authorized: true });
      const restrictedTool = { ...mainTool, authorized: false };

      const result = await restrictedTool.execute(
        { to: 'target-claw', body: 'hello' },
        { clawId: 'motion' } as any,
      );

      expect(result.success).toBe(false);
      expect(result.content).toBe('notify_claw is motion-only');
    });
  });
});
