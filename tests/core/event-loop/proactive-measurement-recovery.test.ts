import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventLoop } from '../../../src/core/event-loop/event-loop.js';
import { LLM_REQUEST_BLOCKED_STATE_FILE } from '../../../src/core/event-loop/constants.js';
import type { LLMRequestBlockedState } from '../../../src/core/event-loop/types.js';
import { ContextInputMeasurementError } from '../../../src/core/context_manager/errors.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

let agentDir: string;

beforeEach(async () => {
  agentDir = await createTrackedTempDir('phase2326-proactive-measurement-');
});

afterEach(async () => {
  await cleanupTempDir(agentDir);
});

function makeHarness(overrides: Partial<FileSystem> = {}, directory = agentDir) {
  const audit: unknown[][] = [];
  const events: Record<string, unknown>[] = [];
  const facts = { configurationRevision: 'config-1', userMessageIds: ['pending-1'], providerHealth: [] };
  let fingerprint = 'fingerprint-1';
  const entry = {
    message: { id: 'pending-1' },
    handle: { filePath: 'inflight/pending-1', originalFileName: 'pending-1' },
  };
  const injected = { role: 'user', content: 'pending', inboxId: 'pending-1' };
  const runtime = {
    abort: vi.fn(),
    consumePendingControls: vi.fn(async () => ({ consumed: 0 })),
    getCurrentTraceId: () => undefined,
    formatPreparedInbox: vi.fn(async () => ({
      selected: [entry], deferred: [], injected: [injected], sources: [], infos: [], count: 1,
    })),
    getSystemPrompt: vi.fn(async () => 'system'),
    getToolsForLLM: vi.fn(() => []),
    getMessages: vi.fn(async () => [{ role: 'user', content: 'history' }]),
    proactiveTrimIfNeeded: vi.fn(async () => {
      throw new ContextInputMeasurementError('asset_missing');
    }),
    reactiveTrim: vi.fn(async () => {
      throw new ContextInputMeasurementError('reactive_asset_missing');
    }),
    nackHandles: vi.fn(async () => undefined),
    getLLMFailureDisposition: vi.fn(() => undefined),
    processTurn: vi.fn(),
    peekLlmGateFacts: vi.fn(async () => facts),
    computeTurnRequestFingerprint: vi.fn(async () => fingerprint),
  };
  const baseFs = new NodeFileSystem({ baseDir: directory });
  const agentFs = new Proxy(baseFs, {
    get(target, property) {
      if (property in overrides) return (overrides as Record<string | symbol, unknown>)[property];
      const value = (target as unknown as Record<string | symbol, unknown>)[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as FileSystem;
  const loop = new EventLoop({
    runtime: runtime as never,
    fsFactory: baseDir => path.resolve(baseDir) === path.resolve(directory)
      ? agentFs : new NodeFileSystem({ baseDir }),
    agentDir: directory,
    clawId: 'phase2326',
    audit: { write: (...args: unknown[]) => audit.push(args) } as unknown as AuditLog,
    inbox: { clawRoot: directory, fallbackTimeoutMs: 1 },
    streamWriter: { write: (event: Record<string, unknown>) => events.push(event) } as never,
  });
  const internals = loop as unknown as {
    _processDrainedBatch(args: unknown): Promise<'continue' | 'break' | 'failed'>;
    _handleContextExceeded(error: unknown, fingerprint: string): Promise<void>;
    _checkLlmRequestGate(): Promise<{ kind: string }>;
  };
  return {
    loop, internals, runtime, audit, events, facts, entry,
    statePath: path.join(directory, 'status', LLM_REQUEST_BLOCKED_STATE_FILE),
    setFingerprint(value: string) { fingerprint = value; },
    processBatch: () => internals._processDrainedBatch({
      prepared: { entries: [entry] }, turnFingerprint: fingerprint, recoveryFacts: {},
    }),
  };
}

describe('proactive input measurement recovery', () => {
  it('R15 nacks once, persists the original reason, and blocks the unchanged fact', async () => {
    const harness = makeHarness();

    await expect(harness.processBatch()).resolves.toBe('failed');

    expect(harness.runtime.nackHandles).toHaveBeenCalledTimes(1);
    expect(harness.runtime.processTurn).not.toHaveBeenCalled();
    expect(harness.runtime.getLLMFailureDisposition).not.toHaveBeenCalled();
    const persisted = JSON.parse(fs.readFileSync(harness.statePath, 'utf8')) as LLMRequestBlockedState;
    expect(persisted).toMatchObject({
      version: 2,
      reason: 'recovery_required',
      requestFingerprint: 'fingerprint-1',
      detail: 'context input measurement unavailable: asset_missing',
      releaseBaseline: harness.facts,
    });
    expect(harness.events).toContainEqual(expect.objectContaining({
      type: 'context_trim_blocked', reason: 'recovery_required', detail: 'asset_missing',
    }));
    expect(harness.audit.filter(args => args[0] === 'eventloop_post_drain_failure_recovered')).toHaveLength(1);
    expect(harness.audit.filter(args => args[0] === 'eventloop_context_blocked')).toHaveLength(1);

    await expect(harness.internals._checkLlmRequestGate()).resolves.toMatchObject({ kind: 'blocked' });
    expect(harness.runtime.proactiveTrimIfNeeded).toHaveBeenCalledTimes(1);
    expect(harness.runtime.nackHandles).toHaveBeenCalledTimes(1);
  });

  it('R18 releases a fresh user fact once and does not replay it', async () => {
    const harness = makeHarness();
    await harness.processBatch();
    harness.facts.userMessageIds.push('new-user-2');
    harness.setFingerprint('fingerprint-2');

    await expect(harness.internals._checkLlmRequestGate()).resolves.toMatchObject({
      kind: 'released', releaseFact: { kind: 'new_user_message', messageId: 'new-user-2' },
    });
    expect(fs.existsSync(harness.statePath)).toBe(false);
    await expect(harness.internals._checkLlmRequestGate()).resolves.toMatchObject({ kind: 'open' });
  });

  it('R15 propagates gate persistence failure without a success event', async () => {
    const harness = makeHarness({
      writeAtomicSync: () => { throw new Error('EACCES: synthetic gate failure'); },
    });

    await expect(harness.processBatch()).rejects.toThrow('EACCES: synthetic gate failure');

    expect(harness.runtime.nackHandles).toHaveBeenCalledTimes(1);
    expect(harness.runtime.processTurn).not.toHaveBeenCalled();
    expect(harness.events.filter(event => event.type === 'context_trim_blocked')).toHaveLength(0);
    expect(harness.audit.filter(args => args[0] === 'eventloop_post_drain_failure_recovered')).toHaveLength(1);
    expect(harness.audit.filter(args => args[0] === 'eventloop_context_blocked')).toHaveLength(0);
    expect(fs.existsSync(harness.statePath)).toBe(false);
  });

  it('R15 uses the same persistent route for reactive measurement failure', async () => {
    const harness = makeHarness();

    await harness.internals._handleContextExceeded(
      new ContextInputMeasurementError('reactive_asset_missing'), 'fingerprint-reactive',
    );

    const persisted = JSON.parse(fs.readFileSync(harness.statePath, 'utf8')) as LLMRequestBlockedState;
    expect(persisted).toMatchObject({
      reason: 'recovery_required', requestFingerprint: 'fingerprint-reactive',
      detail: 'context input measurement unavailable: reactive_asset_missing',
    });
    expect(harness.events).toContainEqual(expect.objectContaining({
      type: 'context_trim_blocked', detail: 'reactive_asset_missing',
    }));
  });
});
