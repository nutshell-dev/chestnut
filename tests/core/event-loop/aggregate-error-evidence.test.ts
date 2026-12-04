import { describe, expect, it, vi } from 'vitest';
import { Runtime, type TurnResult } from '../../../src/core/runtime/index.js';
import { EventLoop } from '../../../src/core/event-loop/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { STATUS_SUBDIR } from '../../../src/foundation/process-manager/index.js';
import { LLM_REQUEST_BLOCKED_STATE_FILE } from '../../../src/core/event-loop/constants.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

interface RuntimeProbe {
  _settleFailedTurn(error: unknown): Promise<TurnResult>;
}
interface LoopProbe {
  _handleFailedTurn(result: TurnResult, handles: unknown[], fingerprint: string): Promise<void>;
  _loadLlmRequestBlockedState(): Promise<void>;
  llmRequestBlocked?: { detail: string; reason: string };
}

describe('Runtime aggregate failure reaches EventLoop recovery evidence', () => {
  it.each(['discard', 'rollback'] as const)('%s failure survives nack and blocked disk reload', async mode => {
    const dir = await createTrackedTempDir('aggregate-recovery-');
    try {
      const primary = new Error('model-failure');
      const secondary = new Error('storage-failure');
      const nack = vi.fn().mockResolvedValue(undefined);
      const audit = { write: vi.fn() };
      const runtime = Object.create(Runtime.prototype) as Runtime;
      Object.assign(runtime, {
        llm: { getFailureDisposition: () => 'unknown' },
        sessionManager: {
          turnRecovery: { hasActiveTurn: () => mode === 'discard', discardCurrentStep: async () => { throw secondary; } },
          rollbackTurn: async () => { throw secondary; },
        },
        inboxReader: { nack }, auditWriter: audit, execContext: {}, localOperations: new Map(),
        peekLlmGateFacts: undefined,
      });
      const result = await (runtime as unknown as RuntimeProbe)._settleFailedTurn(primary);
      expect(result.stepSettlement).toBe('recovery_required');
      expect(result.error).toBeInstanceOf(AggregateError);
      expect((result.error as AggregateError).errors).toEqual([primary, secondary]);
      const agentFs = new NodeFileSystem({ baseDir: dir });
      const loop = Object.create(EventLoop.prototype) as LoopProbe;
      Object.assign(loop, { runtime, agentFs, audit });
      const handle = { originalFileName: 'evidence.msg' };
      await loop._handleFailedTurn(result, [handle], 'aggregate-fingerprint');
      expect(nack).toHaveBeenCalledTimes(1);
      expect(nack.mock.calls[0]?.[0]).toBe(handle);
      const detail = nack.mock.calls[0]?.[1] as string;
      expect(detail).toContain('0: model-failure');
      expect(detail).toContain('1: storage-failure');
      const reopenedFs = new NodeFileSystem({ baseDir: dir });
      const disk = JSON.parse(reopenedFs.readSync(`${STATUS_SUBDIR}/${LLM_REQUEST_BLOCKED_STATE_FILE}`)) as { detail: string; reason: string };
      expect(disk).toMatchObject({ reason: 'recovery_required', detail });
      const reloaded = Object.create(EventLoop.prototype) as LoopProbe;
      Object.assign(reloaded, { agentFs: reopenedFs, audit });
      await reloaded._loadLlmRequestBlockedState();
      expect(reloaded.llmRequestBlocked).toMatchObject({ detail, reason: 'recovery_required' });
    } finally {
      await cleanupTempDir(dir);
    }
  });
});
