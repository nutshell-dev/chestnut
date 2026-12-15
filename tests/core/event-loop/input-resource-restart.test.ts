import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../../src/core/runtime/index.js';
import { CACHE_TTL_MS } from '../../../src/core/context_manager/constants.js';
import { LLM_REQUEST_BLOCKED_STATE_FILE } from '../../../src/core/event-loop/constants.js';
import type { LLMRequestBlockedState } from '../../../src/core/event-loop/types.js';
import { makeRuntimeDeps, TEST_LLM_RETRY_DELAY_MS } from '../../helpers/runtime-deps.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { TEST_LLM_TIMEOUT_MS } from '../../helpers/test-timeouts.js';
import { testProviderConnection } from '../../helpers/llm-provider.js';
import { createTestEventLoop } from '../../helpers/test-event-loop.js';
import { writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import { AuditWriter } from '../../../src/foundation/audit/writer.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createLLMEventSink } from '../../../src/assembly/llm-event-sink.js';
import { createProviderFromInput } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { CompleteInput } from '../../../src/foundation/llm-provider/input-meter-types.js';
import { manyMessages } from '../../helpers/input-resource-fixtures.js';
import { withInputResourceEvidence } from '../../helpers/input-resource-evidence.js';

const ASSET_REASON = 'deepseek_v41_text_estimate_unavailable:asset_initialization_failed';

function markdownFiles(directory: string): string[] {
  return readdirSync(directory).filter(name => name.endsWith('.md')).sort();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('input resource recovery across a real runtime restart', () => {
  it('R18 releases one fresh user fact at a time and persists the failed startup probe', async () => {
    await withInputResourceEvidence({
      id: 'R18', caseName: 'offline-runtime-restart',
      expected: { measurements: 3, fetches: 0, processTurns: 0, pending: 2, inflight: 0, startupProbes: 1 },
    }, async clawDir => {
      const fixtureFs = new NodeFileSystem({ baseDir: clawDir });
      const auditWriter = new AuditWriter(fixtureFs, 'audit.tsv', null);
      const streamPath = path.join(clawDir, 'stream.jsonl');
      writeFileSync(streamPath, '');
      const events: Record<string, unknown>[] = [];
      const streamLog = {
        write(event: Record<string, unknown>) {
          events.push(event);
          appendFileSync(streamPath, `${JSON.stringify(event)}\n`);
        },
      };
      const eventSink = createLLMEventSink(auditWriter, streamLog as never);
      const measure = vi.fn((_input: CompleteInput) => ({ kind: 'unavailable' as const, reason: ASSET_REASON }));
      const prepared: Array<{ revision: string; profile: string; capability: string }> = [];
      const llmConfig = {
        primary: testProviderConnection({
          name: 'deepseek', model: 'deepseek-flash[1m]', apiFormat: 'anthropic',
          baseUrl: 'https://fixture.invalid/anthropic', apiKey: 'synthetic-only',
          temperature: 0, timeoutMs: TEST_LLM_TIMEOUT_MS,
        }),
        maxAttempts: 1,
        retryDelayMs: TEST_LLM_RETRY_DELAY_MS,
        events: eventSink,
        providerFactory: {
          create: (input: Parameters<typeof createProviderFromInput>[0]) => {
            const real = createProviderFromInput(input, { auditLog: auditWriter });
            const realPrepare = real.provider.prepareInputMeter.bind(real.provider);
            return {
              ...real,
              provider: {
                name: real.provider.name,
                model: real.provider.model,
                prepareInputMeter: async (options: Parameters<typeof realPrepare>[0]) => {
                  const meter = await realPrepare(options);
                  prepared.push({
                    revision: meter.descriptor.revision,
                    profile: meter.descriptor.profile,
                    capability: meter.capability.kind,
                  });
                  return { descriptor: meter.descriptor, capability: meter.capability, measure };
                },
                call: real.provider.call.bind(real.provider),
                ...(real.provider.stream ? { stream: real.provider.stream.bind(real.provider) } : {}),
              },
            };
          },
        },
      };
      const fetchStub = vi.fn(() => {
        throw new Error('R18 unexpected network fetch');
      });
      vi.stubGlobal('fetch', fetchStub);

      const runtimes: Runtime[] = [];
      try {
        const deps = await makeRuntimeDeps({
          clawId: 'phase2326', clawDir, llmConfig, auditOverride: auditWriter,
          fsFactory: createNoFsyncFileSystem,
        });
        await deps.sessionManager.save({
          systemPrompt: 'fixture', messages: manyMessages(4), toolsForLLM: [],
        });
        const runtime = new Runtime({
          clawId: 'phase2326', clawDir, llmConfig, dependencies: deps,
          contextTrimmingEnabled: true, idleTimeoutMs: 0,
        });
        runtimes.push(runtime);
        await runtime.initialize();
        (runtime as unknown as { lastLLMCallAt: number }).lastLLMCallAt = Date.now() - CACHE_TTL_MS - 1;
        const processTurn = vi.spyOn(runtime, 'processTurn');
        const timestamp = new Date().toISOString();
        await writeInboxAsync(deps.systemFs, '.', {
          id: 'fixture-user-1', type: 'user_chat', from: 'user', to: 'phase2326',
          content: 'new message one', priority: 'normal', timestamp,
        }, deps.auditWriter);

        const loop = createTestEventLoop({
          runtime, clawDir, clawId: 'phase2326', streamWriter: streamLog as never,
        });
        await loop.initialize();
        await loop.run();

        expect(measure).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(measure.mock.calls[0]?.[0])).toContain('history-0');
        expect(JSON.stringify(measure.mock.calls[0]?.[0])).toContain('new message one');
        expect(fetchStub).not.toHaveBeenCalled();
        expect(processTurn).not.toHaveBeenCalled();
        const firstPending = markdownFiles(path.join(clawDir, 'inbox', 'pending'));
        expect(firstPending).toHaveLength(1);
        expect(readFileSync(path.join(clawDir, 'inbox', 'pending', firstPending[0]!), 'utf8'))
          .toContain('id: fixture-user-1');
        expect(markdownFiles(path.join(clawDir, 'inbox', 'inflight'))).toHaveLength(0);
        expect(markdownFiles(path.join(clawDir, 'inbox', 'done'))).toHaveLength(0);
        const statePath = path.join(clawDir, 'status', LLM_REQUEST_BLOCKED_STATE_FILE);
        const firstBlocked = JSON.parse(readFileSync(statePath, 'utf8')) as LLMRequestBlockedState;
        expect(firstBlocked).toMatchObject({
          version: 2, reason: 'recovery_required', detail: expect.stringContaining(ASSET_REASON),
        });
        expect(events).toContainEqual(expect.objectContaining({
          type: 'context_trim_blocked', reason: 'recovery_required', detail: ASSET_REASON,
        }));

        await loop.run();
        expect(measure).toHaveBeenCalledTimes(1);
        expect(processTurn).not.toHaveBeenCalled();
        expect(fetchStub).not.toHaveBeenCalled();

        await writeInboxAsync(deps.systemFs, '.', {
          id: 'fixture-user-2', type: 'user_chat', from: 'user', to: 'phase2326',
          content: 'new message two', priority: 'normal', timestamp,
        }, deps.auditWriter);
        await loop.run();
        expect(measure).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(measure.mock.calls[1]?.[0])).toContain('new message two');
        expect(processTurn).not.toHaveBeenCalled();
        expect(fetchStub).not.toHaveBeenCalled();
        const releasedPending = markdownFiles(path.join(clawDir, 'inbox', 'pending'));
        expect(releasedPending).toHaveLength(2);
        const releasedPendingContent = releasedPending.map(name =>
          readFileSync(path.join(clawDir, 'inbox', 'pending', name), 'utf8')).join('\n');
        expect(releasedPendingContent).toContain('id: fixture-user-1');
        expect(releasedPendingContent).toContain('id: fixture-user-2');

        await loop.run();
        expect(measure).toHaveBeenCalledTimes(2);
        expect(processTurn).not.toHaveBeenCalled();
        expect(fetchStub).not.toHaveBeenCalled();

        const beforeRestart = JSON.parse(readFileSync(statePath, 'utf8')) as LLMRequestBlockedState;
        expect(beforeRestart).toMatchObject({ version: 2, reason: 'recovery_required' });
        await runtime.stop();

        const restartedDeps = await makeRuntimeDeps({
          clawId: 'phase2326', clawDir, llmConfig, auditOverride: auditWriter,
          fsFactory: createNoFsyncFileSystem,
        });
        const restarted = new Runtime({
          clawId: 'phase2326', clawDir, llmConfig, dependencies: restartedDeps,
          contextTrimmingEnabled: true, idleTimeoutMs: 0,
        });
        runtimes.push(restarted);
        await restarted.initialize();
        (restarted as unknown as { lastLLMCallAt: number }).lastLLMCallAt = Date.now() - CACHE_TTL_MS - 1;
        const restartedProcessTurn = vi.spyOn(restarted, 'processTurn');
        const restartedLoop = createTestEventLoop({
          runtime: restarted, clawDir, clawId: 'phase2326', streamWriter: streamLog as never,
        });
        await restartedLoop.initialize();
        expect(existsSync(statePath)).toBe(false);
        expect(readFileSync(path.join(clawDir, 'audit.tsv'), 'utf8'))
          .toContain('eventloop_context_blocked_startup_probe');

        await restartedLoop.run();
        expect(measure).toHaveBeenCalledTimes(3);
        expect(restartedProcessTurn).not.toHaveBeenCalled();
        expect(fetchStub).not.toHaveBeenCalled();
        const restartedBlocked = JSON.parse(readFileSync(statePath, 'utf8')) as LLMRequestBlockedState;
        expect(restartedBlocked).toMatchObject({
          version: 2, reason: 'recovery_required', detail: expect.stringContaining(ASSET_REASON),
        });

        await restartedLoop.run();
        expect(measure).toHaveBeenCalledTimes(3);
        expect(restartedProcessTurn).not.toHaveBeenCalled();
        expect(fetchStub).not.toHaveBeenCalled();
        expect(prepared.length).toBeGreaterThan(0);
        expect(prepared[0]).toMatchObject({ profile: 'deepseek-v41-text-v1', capability: 'complete_only' });
        expect(prepared[0]?.revision).toEqual(expect.any(String));
        const audit = readFileSync(path.join(clawDir, 'audit.tsv'), 'utf8');
        const startupProbes = audit.split('eventloop_context_blocked_startup_probe').length - 1;
        expect(startupProbes).toBe(1);

        return {
          measurements: measure.mock.calls.length,
          fetches: fetchStub.mock.calls.length,
          processTurns: processTurn.mock.calls.length + restartedProcessTurn.mock.calls.length,
          pending: markdownFiles(path.join(clawDir, 'inbox', 'pending')),
          inflight: markdownFiles(path.join(clawDir, 'inbox', 'inflight')),
          startupProbes,
          meter: prepared[0],
        };
      } finally {
        for (const runtime of [...runtimes].reverse()) await runtime.stop();
        auditWriter.dispose();
      }
    });
  });
});
