import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../../src/core/runtime/index.js';
import { CACHE_TTL_MS } from '../../../src/core/context_manager/constants.js';
import { LLM_REQUEST_BLOCKED_STATE_FILE } from '../../../src/core/event-loop/constants.js';
import { makeRuntimeDeps, TEST_LLM_RETRY_DELAY_MS } from '../../helpers/runtime-deps.js';
import { TEST_LLM_TIMEOUT_MS } from '../../helpers/test-timeouts.js';
import { testProviderConnection } from '../../helpers/llm-provider.js';
import { createTestEventLoop } from '../../helpers/test-event-loop.js';
import { writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import { AuditWriter } from '../../../src/foundation/audit/writer.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createLLMEventSink } from '../../../src/assembly/llm-event-sink.js';
import { createProviderFromInput } from '../../../src/foundation/llm-provider/provider-factory.js';
import { manyMessages, offlineAnthropicResponse } from '../../helpers/input-resource-fixtures.js';
import { withInputResourceEvidence } from '../../helpers/input-resource-evidence.js';
import {
  trimAndPersist,
  type DialogStoreMutationCapability,
} from '../../../src/core/context_manager/trim-and-persist.js';
import { buildProactiveTrimPolicy } from '../../../src/core/context_manager/trim-v2.js';
import {
  DialogStore,
  type Message,
} from '../../../src/foundation/dialog-store/index.js';
import { createDeepseekV41Meter } from '../../../src/foundation/llm-provider/deepseek-v41-meter.js';
import { estimateMessagesTokens } from '../../../src/foundation/llm-provider/token-estimator.js';

function markdownFiles(directory: string): string[] {
  return readdirSync(directory).filter(name => name.endsWith('.md')).sort();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('input resource continuity through the production runtime', () => {
  it('R14 completes 4103 historical messages and three claimed inbox entries after real measurement', async () => {
    await withInputResourceEvidence({
      id: 'R14', caseName: 'offline-runtime-success',
      expected: { requests: 1, done: 3, pending: 0, inflight: 0, historyMessages: 4103 },
    }, async clawDir => {
      const fixtureFs = createNoFsyncFileSystem(clawDir);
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
          create: (input: Parameters<typeof createProviderFromInput>[0]) =>
            createProviderFromInput(input, { auditLog: auditWriter }),
        },
      };
      let releaseResponse: (() => void) | undefined;
      const responseBarrier = new Promise<void>(resolve => { releaseResponse = resolve; });
      let markRequestEntered: (() => void) | undefined;
      const requestEntered = new Promise<void>(resolve => { markRequestEntered = resolve; });
      let requests = 0;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        expect(url.hostname).toBe('fixture.invalid');
        requests += 1;
        const body = input instanceof Request ? await input.clone().text() : undefined;
        writeFileSync(path.join(clawDir, 'request-capture.json'), JSON.stringify({ url: String(url), body }, null, 2));
        markRequestEntered?.();
        await responseBarrier;
        return offlineAnthropicResponse();
      });

      let runtime: Runtime | undefined;
      try {
        const deps = await makeRuntimeDeps({
          clawId: 'phase2326', clawDir, llmConfig, auditOverride: auditWriter,
          fsFactory: createNoFsyncFileSystem,
        });
        const history = manyMessages(4_101);
        history.push(
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'fixture-call', name: 'lookup', input: { query: 'synthetic' } }],
            addedAt: '2026-01-01T00:00:00.000Z',
          } as never,
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'fixture-call', content: 'synthetic result' }],
            addedAt: '2026-01-01T00:00:00.000Z',
          } as never,
        );
        expect(history).toHaveLength(4_103);
        await deps.sessionManager.save({ systemPrompt: 'fixture', messages: history, toolsForLLM: [] });
        runtime = new Runtime({
          clawId: 'phase2326', clawDir, llmConfig, dependencies: deps,
          contextTrimmingEnabled: true, idleTimeoutMs: 0,
        });
        await runtime.initialize();
        (runtime as unknown as { lastLLMCallAt: number }).lastLLMCallAt = Date.now() - CACHE_TTL_MS - 1;

        const timestamp = new Date().toISOString();
        await writeInboxAsync(deps.systemFs, '.', {
          id: 'fixture-user-1', type: 'user_chat', from: 'user', to: 'phase2326',
          content: 'new message one', priority: 'normal', timestamp,
        }, deps.auditWriter);
        await writeInboxAsync(deps.systemFs, '.', {
          id: 'fixture-user-2', type: 'user_chat', from: 'user', to: 'phase2326',
          content: 'new message two', priority: 'normal', timestamp,
        }, deps.auditWriter);
        await writeInboxAsync(deps.systemFs, '.', {
          id: 'fixture-task-result', type: 'task_result', from: 'fixture-task', to: 'phase2326',
          content: 'completed synthetic task', priority: 'normal', timestamp,
        }, deps.auditWriter);

        const loop = createTestEventLoop({
          runtime, clawDir, clawId: 'phase2326',
          streamWriter: streamLog as never,
        });
        const running = loop.run();
        await requestEntered;

        expect(markdownFiles(path.join(clawDir, 'inbox', 'done'))).toHaveLength(0);
        expect(markdownFiles(path.join(clawDir, 'inbox', 'inflight'))).toHaveLength(3);
        releaseResponse?.();
        await running;

        expect(requests).toBe(1);
        const done = markdownFiles(path.join(clawDir, 'inbox', 'done'));
        const pending = markdownFiles(path.join(clawDir, 'inbox', 'pending'));
        const inflight = markdownFiles(path.join(clawDir, 'inbox', 'inflight'));
        expect(done).toHaveLength(3);
        const doneContent = done.map(name =>
          readFileSync(path.join(clawDir, 'inbox', 'done', name), 'utf8')).join('\n');
        expect(doneContent).toContain('id: fixture-user-1');
        expect(doneContent).toContain('id: fixture-user-2');
        expect(doneContent).toContain('id: fixture-task-result');
        expect(pending).toHaveLength(0);
        expect(inflight).toHaveLength(0);
        expect(existsSync(path.join(clawDir, 'status', LLM_REQUEST_BLOCKED_STATE_FILE))).toBe(false);

        const current = JSON.parse(readFileSync(path.join(clawDir, 'dialog', 'current.json'), 'utf8')) as {
          messages: Array<Record<string, unknown>>;
        };
        const serialized = JSON.stringify(current.messages);
        for (const id of ['fixture-user-1', 'fixture-user-2', 'fixture-task-result']) {
          expect(current.messages.filter(message => message.inboxId === id)).toHaveLength(1);
        }
        expect(serialized).toContain('history-0');
        expect(serialized).toContain('history-4100');
        expect(serialized).toContain('synthetic result');
        const audit = readFileSync(path.join(clawDir, 'audit.tsv'), 'utf8');
        expect(audit).toContain('llm_response_evidence');
        const measurementLines = audit.split('\n').filter(line => line.includes('llm_input_measurement'));
        const prepared = measurementLines.find(line => line.includes('phase=prepared'));
        const completed = measurementLines.find(line => line.includes('phase=completed'));
        expect(prepared).toContain('measurement_kind=estimated');
        expect(completed).toContain('measurement_kind=estimated');
        const preparedRevision = prepared?.match(/\trevision=([^\t]+)/u)?.[1];
        expect(preparedRevision).toMatch(/^[a-f0-9]{64}$/u);
        expect(completed).toContain(`revision=${preparedRevision}`);
        expect(completed).toContain('effective_input_tokens=15');
        expect(completed).not.toContain('measured_input_tokens=15\t');
        expect(audit).toContain('"unCachedInputTokens":15');
        const lifecycleBegin = audit.split('\n').find(line => line.includes('layer=lifecycle') && line.includes('kind=begin'));
        const dynamicTimeout = Number(lifecycleBegin?.match(/"timeoutMs":(\d+)/u)?.[1]);
        expect(dynamicTimeout).toBeGreaterThan(5_000);
        expect(events.some(event => event.type === 'context_trim_blocked')).toBe(false);

        return {
          requests, done, pending, inflight, historyMessages: history.length,
          currentMessages: current.messages.length,
          responseEvidence: true,
        };
      } finally {
        releaseResponse?.();
        await runtime?.stop();
        auditWriter.dispose();
      }
    });
  });

  it('R16 archives complete original text and tool pairs after real family-meter trimming', async () => {
    await withInputResourceEvidence({
      id: 'R16', caseName: 'real-meter-archive',
      expected: { archived: true, originalMessages: 4, latestUserPreserved: true },
    }, async directory => {
      const nodeFs = createNoFsyncFileSystem(directory);
      const auditWriter = new AuditWriter(nodeFs, 'audit.tsv', null);
      const store = new DialogStore(nodeFs, 'dialog', auditWriter, 'current.json', 'phase2326-r16');
      const meter = createDeepseekV41Meter({
        revision: 'phase2326-r16', provider: 'fixture', model: 'deepseek-flash[1m]',
        api: 'anthropic', contextWindow: 1_000, profile: 'deepseek-v41-text-v1',
      });
      const now = Date.now();
      const old = new Date(now - 86_400_001).toISOString();
      const messages: Message[] = [
        { role: 'user', origin: 'user', content: 'old request', addedAt: old },
        { role: 'assistant', content: [
          { type: 'text', text: '测'.repeat(1_200) },
          { type: 'tool_use', id: 'archive-call', name: 'lookup', input: { query: 'original' } },
        ], addedAt: old },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'archive-call', content: '完整原文'.repeat(300) },
        ], addedAt: old },
        { role: 'user', origin: 'user', content: 'latest protected user', addedAt: new Date(now).toISOString() },
      ];
      const original = structuredClone(messages);
      try {
        const result = await trimAndPersist({
          messages, systemPrompt: 'sys', toolsForLLM: [], contextWindow: 1_000,
          recentWindowMs: 86_400_000, previewBytes: 100, dialogStore: store, audit: auditWriter,
          triggerKind: 'proactive_cache_idle', policy: buildProactiveTrimPolicy(1_000),
          measureComplete: candidate => meter.measure({ messages: candidate, system: 'sys', tools: [] }),
          measurementCapability: meter.capability,
          measurementDescriptor: meter.descriptor,
          now,
        });
        expect(result.archived).toBe(true);
        expect(result.before).toBeGreaterThan(750);
        expect(result.after).toBeLessThan(result.before);

        const reopened = new DialogStore(nodeFs, 'dialog', auditWriter, 'current.json', 'phase2326-r16');
        const archives = await reopened.listArchives();
        expect(archives).toHaveLength(1);
        const archived = await reopened.readArchive(archives[0]);
        const withoutBlockIds = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, item) =>
          key === 'blockId' ? undefined : item));
        expect(withoutBlockIds(archived.messages)).toEqual(withoutBlockIds(original));

        const loaded = await reopened.load();
        expect(loaded.source).toBe('current');
        if (loaded.source !== 'current') throw new Error('current snapshot required');
        expect(loaded.session.messages.some(message => message.content === 'latest protected user')).toBe(true);
        expect(JSON.stringify(loaded.session.messages)).not.toContain('latest protected user'.repeat(2));
        const currentText = JSON.stringify(loaded.session.messages);
        expect(currentText).not.toContain('测'.repeat(1_200));
        const toolUses = new Set(loaded.session.messages.flatMap(message => Array.isArray(message.content)
          ? message.content.flatMap(block => block.type === 'tool_use' ? [block.id] : []) : []));
        const danglingResults = loaded.session.messages.flatMap(message => Array.isArray(message.content)
          ? message.content.filter(block => block.type === 'tool_result' && !toolUses.has(block.tool_use_id)) : []);
        expect(danglingResults).toEqual([]);
        return {
          archived: result.archived, originalMessages: archived.messages.length,
          latestUserPreserved: true, before: result.before, after: result.after,
        };
      } finally {
        auditWriter.dispose();
      }
    });
  });
});


describe('input resource persistence failures', () => {
  it.each(['before_save', 'archive', 'save', 'second_measurement'] as const)(
    'R17 preserves real disk recovery facts for %s', async stage => {
      await withInputResourceEvidence({
        id: 'R17', caseName: `persist-${stage}`,
        expected: { stage, submitted: false, originalRecoverable: true },
      }, async directory => {
        const nodeFs = createNoFsyncFileSystem(directory);
        const auditWriter = new AuditWriter(nodeFs, 'audit.tsv', null);
        const store = new DialogStore(nodeFs, 'dialog', auditWriter, 'current.json', `phase2326-${stage}`);
        const now = 1_700_000_000_000;
        const oldSystem: Message = {
          role: 'assistant',
          content: [{ type: 'text', text: '原文'.repeat(600) }],
          addedAt: new Date(now - 86_400_001).toISOString(),
        };
        const recent: Message = { role: 'user', content: 'recent', addedAt: new Date(now).toISOString() };
        const injected: Message = { role: 'user', content: 'not yet persisted', addedAt: new Date(now).toISOString() };
        const messages = [oldSystem, recent, injected];
        await store.save({ systemPrompt: 'sys', messages: [oldSystem], toolsForLLM: [] });
        let saveCalls = 0;
        let preSaveCompleted = false;
        const failingStore: DialogStoreMutationCapability = {
          archive: async () => {
            if (stage === 'archive') throw new Error('archive disk failure');
            return store.archive();
          },
          save: async snapshot => {
            saveCalls += 1;
            if (stage === 'before_save' || (stage === 'save' && saveCalls === 2)) {
              throw new Error(`${stage} disk failure`);
            }
            const saved = await store.save(snapshot);
            if (saveCalls === 1) preSaveCompleted = true;
            return saved;
          },
        };
        const measurementCapability = stage === 'second_measurement' ? {
          kind: 'message_additive' as const,
          measureFixed: () => ({ kind: 'estimated' as const, tokens: 0, method: 'legacy-cl100k' as const, reason: 'fixture' }),
          measureMessage: (message: Message) => preSaveCompleted && !Array.isArray(message.content)
            ? { kind: 'estimated' as const, tokens: estimateMessagesTokens([message]), method: 'legacy-cl100k' as const, reason: 'fixture' }
            : preSaveCompleted && Array.isArray(message.content) && message.content.some(block => block.blockId)
              ? { kind: 'unavailable' as const, reason: 'second_candidate_unavailable' }
              : { kind: 'estimated' as const, tokens: estimateMessagesTokens([message]), method: 'legacy-cl100k' as const, reason: 'fixture' },
        } : undefined;

        try {
          const promise = trimAndPersist({
            messages, systemPrompt: 'sys', toolsForLLM: [], contextWindow: 1_000,
            recentWindowMs: 86_400_000, previewBytes: 100, dialogStore: failingStore,
            audit: auditWriter, triggerKind: 'proactive_cache_idle', policy: buildProactiveTrimPolicy(1_000),
            ...(measurementCapability ? { measurementCapability } : {}),
            now,
          });
          if (stage === 'second_measurement') {
            await expect(promise).rejects.toMatchObject({
              name: 'ContextInputMeasurementError', reason: 'second_candidate_unavailable',
            });
          } else {
            await expect(promise).rejects.toMatchObject({
              name: 'ContextTrimPersistError', stage,
            });
          }

          const reopened = new DialogStore(nodeFs, 'dialog', auditWriter, 'current.json', `phase2326-${stage}`);
          const reloaded = await reopened.load();
          if (stage === 'before_save') {
            expect(reloaded.source).toBe('current');
            expect(reloaded.session?.messages).toHaveLength(1);
          } else if (stage === 'save') {
            expect(reloaded.source).toBe('archive');
          } else {
            expect(reloaded.source).toBe('current');
          }
          if (stage !== 'before_save') {
            expect(reloaded.session?.messages.map(message => message.content)).toHaveLength(3);
            expect(reloaded.session?.messages.some(message => message.content === 'not yet persisted')).toBe(true);
          }
          expect(reloaded.session?.messages.some(message => message.systemSubtype === 'context_trim_summary')).toBe(false);
          const archives = await reopened.listArchives();
          if (stage === 'save') expect(archives).toHaveLength(1);
          else expect(archives).toHaveLength(0);
          expect(readFileSync(path.join(directory, 'audit.tsv'), 'utf8')).not.toContain('submitted=true');
          return {
            stage, submitted: false, originalRecoverable: true,
            source: reloaded.source, saveCalls, archives: archives.length,
          };
        } finally {
          auditWriter.dispose();
        }
      });
    },
  );
});
