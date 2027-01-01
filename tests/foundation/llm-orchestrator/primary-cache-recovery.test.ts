import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createLLMOrchestrator, LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import {
  LLM_PROVIDER_SELECTION_TTL_MS,
  LLMRecoveryWaitRequiredError,
} from '../../../src/foundation/llm-orchestrator/index.js';
import { providerIdentity } from '../../../src/foundation/llm-orchestrator/provider-identity.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import type { LLMEvent, LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { descriptorFor, providerEntryId } from './provider-test-fixtures.js';
import { lastSuccessProviderOf } from './test-internals.js';
import { LLM_RECOVERY_RETRY_INITIAL_DELAY_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };
const RETRY_AFTER_SECONDS = 900;
const providerFactory = createProviderInputFactory({});
const dirs: string[] = [];
const owners: LLMOrchestratorImpl[] = [];

function candidate(name: string) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return { entryId: providerEntryId(name), input, callDefaults: {}, displayName: name };
}

function success(text = 'ok'): Response {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function httpError(status: number, message: string, retryAfter?: number): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
    },
  });
}

function requestName(input: string | URL | Request): string {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  return new URL(url).hostname.split('.')[0]!;
}

function stubFetch(behavior: (name: string) => Response) {
  const counts = new Map<string, number>();
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const name = requestName(input);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return behavior(name);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, count: (name: string) => counts.get(name) ?? 0 };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) { /* drain */ }
}

function track<T extends LLMOrchestratorImpl>(owner: T): T {
  owners.push(owner);
  return owner;
}

function configFor(names: string[], events?: LLMEvent[], resetTimeoutMs?: number): LLMOrchestratorConfig {
  return {
    lifecycle: { mode: 'ephemeral' },
    primary: candidate(names[0]!),
    fallbacks: names.slice(1).map(candidate),
    maxAttempts: 1,
    retryDelayMs: 0,
    events: { emit: event => { events?.push(event); } },
    ...(resetTimeoutMs !== undefined ? { circuitBreaker: { failureThreshold: 1, resetTimeoutMs } } : {}),
    providerFactory,
  };
}

function ephemeral(names: string[], resetTimeoutMs?: number, events?: LLMEvent[]) {
  return track(new LLMOrchestratorImpl(configFor(names, events, resetTimeoutMs)));
}

async function durable(names: string[]) {
  const dir = await createTrackedTempDir('primary-cache-recovery-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const makeConfig = (nextNames = names): LLMOrchestratorConfig => ({
    ...configFor(nextNames),
    lifecycle: { mode: 'durable', fs },
  });
  const makeOwner = (nextNames = names) => track(createLLMOrchestrator(makeConfig(nextNames)));
  return { dir, fs, makeConfig, makeOwner, owner: makeOwner() };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-11-04T00:00:00.000Z');
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

describe('TTL selection cache and primary recovery', () => {
  // @verifies LLMOrchestrator-STICKY
  it('keeps a valid fallback cache after primary probe recovery and refreshes it only on business success', async () => {
    let primaryFails = true;
    const http = stubFetch(name => name === 'primary' && primaryFails
      ? httpError(503, 'primary offline')
      : success());
    const owner = ephemeral(['primary', 'fallback']);
    await owner.call(CALL);
    const before = {
      providerId: lastSuccessProviderOf(owner).providerId,
      lastUsedAt: lastSuccessProviderOf(owner).lastUsedAt,
      cacheValidUntil: lastSuccessProviderOf(owner).cacheValidUntil,
    };

    primaryFails = false;
    vi.setSystemTime(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'primary' });
    expect(lastSuccessProviderOf(owner)).toMatchObject(before);
    expect(owner.getProviderInfo()).toMatchObject({ name: 'fallback', isFallback: true });

    await owner.call(CALL);
    expect(http.count('primary')).toBe(2);
    expect(http.count('fallback')).toBe(2);
    expect(lastSuccessProviderOf(owner)).toMatchObject({
      lastUsedAt: Date.now(),
      cacheValidUntil: Date.now() + LLM_PROVIDER_SELECTION_TTL_MS,
    });
  });

  // @verifies LLMOrchestrator-STICKY
  it('re-evaluates primary on the first call after TTL and switches back when usable', async () => {
    let primaryFails = true;
    const http = stubFetch(name => name === 'primary' && primaryFails
      ? httpError(503, 'primary offline')
      : success());
    const owner = ephemeral(['primary', 'fallback']);
    await owner.call(CALL);
    primaryFails = false;

    vi.setSystemTime(Date.now() + LLM_PROVIDER_SELECTION_TTL_MS);
    await owner.call(CALL);
    expect(http.count('primary')).toBe(2);
    expect(http.count('fallback')).toBe(1);
    expect(owner.getProviderInfo()).toMatchObject({ name: 'primary', isFallback: false });
  });

  // @verifies LLMOrchestrator-STICKY
  it('continues with a usable fallback after expiry when primary is still unavailable', async () => {
    const http = stubFetch(name => name === 'primary' ? httpError(503, 'primary offline') : success());
    const owner = ephemeral(['primary', 'fallback']);
    await owner.call(CALL);

    vi.setSystemTime(Date.now() + LLM_PROVIDER_SELECTION_TTL_MS);
    await owner.call(CALL);
    expect(http.count('primary')).toBe(2);
    expect(http.count('fallback')).toBe(2);
  });

  // @verifies LLMOrchestrator-STICKY
  it('a cached fallback failure within TTL re-evaluates primary without repeating the sticky candidate', async () => {
    let primaryFails = true;
    let firstFails = false;
    const http = stubFetch(name => {
      if (name === 'primary' && primaryFails) return httpError(503, 'primary offline');
      if (name === 'first' && firstFails) return httpError(503, 'first offline');
      return success();
    });
    const owner = ephemeral(['primary', 'first', 'second']);
    await owner.call(CALL);

    firstFails = true;
    primaryFails = false;
    vi.setSystemTime(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await owner.probe();
    await owner.call(CALL);
    expect(http.count('primary')).toBe(3);
    expect(http.count('first')).toBe(2);
    expect(http.count('second')).toBe(0);
    firstFails = true;
    primaryFails = true;
    await owner.call(CALL);
    expect(http.count('second')).toBe(1);
  });

  // @verifies LLMOrchestrator-STICKY
  it('restart honors the remaining persisted cache TTL instead of renewing it', async () => {
    const startedAt = Date.now();
    const http = stubFetch(name => name === 'primary' ? httpError(503, 'primary offline') : success());
    const f = await durable(['primary', 'fallback']);
    await f.owner.call(CALL);
    await f.owner.close();

    vi.setSystemTime(startedAt + LLM_PROVIDER_SELECTION_TTL_MS - 1);
    const restarted = f.makeOwner();
    expect(lastSuccessProviderOf(restarted)).toMatchObject({
      lastUsedAt: startedAt,
      cacheValidUntil: startedAt + LLM_PROVIDER_SELECTION_TTL_MS,
    });
    await restarted.call(CALL);
    expect(http.count('primary')).toBe(1);
    expect(http.count('fallback')).toBe(2);

    vi.setSystemTime(Date.now() + LLM_PROVIDER_SELECTION_TTL_MS);
    await restarted.call(CALL);
    expect(http.count('primary')).toBe(2);
  });

  // @verifies LLMOrchestrator-STICKY
  it('cache expiry cannot bypass a persisted Retry-After floor', async () => {
    const http = stubFetch(name => name === 'primary'
      ? httpError(429, 'primary limited', RETRY_AFTER_SECONDS)
      : success());
    const f = await durable(['primary', 'fallback']);
    await f.owner.call(CALL);
    await f.owner.close();

    const restarted = f.makeOwner();
    vi.setSystemTime(Date.now() + LLM_PROVIDER_SELECTION_TTL_MS);
    await restarted.call(CALL);
    expect(http.count('primary')).toBe(1);
    expect(http.count('fallback')).toBe(2);
  });

  it('V1 lastSuccess without timestamps is not guessed into a fresh fallback cache', async () => {
    const http = stubFetch(() => success());
    const f = await durable(['primary', 'fallback']);
    await f.owner.close();
    const statePath = path.join(f.dir, 'status', LLM_INSTANCE_STATE_FILE);
    const now = new Date().toISOString();
    fsNative.writeFileSync(statePath, JSON.stringify({
      schema_version: 1,
      revision: 1,
      updatedAt: now,
      providers: ['primary', 'fallback'].map(name => ({
        providerId: providerIdentity(descriptorFor(candidate(name).input)),
        breaker: { state: 'closed', consecutiveFailures: 0, lastFailureClass: null },
      })),
      lastSuccess: { providerId: providerIdentity(descriptorFor(candidate('fallback').input)) },
    }));

    const restarted = f.makeOwner();
    expect(lastSuccessProviderOf(restarted)).toBeNull();
    await restarted.call(CALL);
    expect(http.count('primary')).toBe(1);
    expect(http.count('fallback')).toBe(0);
  });

  // @verifies LLMOrchestrator-STICKY
  it('clears a removed sticky hint without clearing retained primary health', async () => {
    const http = stubFetch(name => name === 'primary' ? httpError(503, 'primary offline') : success());
    const f = await durable(['primary', 'fallback']);
    await f.owner.call(CALL);
    expect(lastSuccessProviderOf(f.owner)).toMatchObject({ providerId: f.owner.getProviderIdentities()[1] });
    const primaryBefore = providerHealth(f.owner, 0);
    const requestsBefore = http.fetchMock.mock.calls.length;

    f.owner.reloadConfig(f.makeConfig(['primary']));

    expect(lastSuccessProviderOf(f.owner)).toBeNull();
    expect(f.owner.getProviderInfo()).toMatchObject({ name: 'primary', isFallback: false });
    expect(providerHealth(f.owner, 0)).toEqual(primaryBefore);
    await expect(f.owner.call(CALL)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(http.fetchMock).toHaveBeenCalledTimes(requestsBefore);
    expect(providerHealth(f.owner, 0)).toEqual(primaryBefore);
  });
});

function providerHealth(owner: LLMOrchestratorImpl, index: number) {
  return owner.snapshot().providers[index];
}

describe('stream TTL selection cache and primary recovery', () => {
  // @verifies LLMOrchestrator-STICKY
  it('keeps a valid fallback cache after primary probe recovery and refreshes it on stream success', async () => {
    let primaryFails = true;
    const http = stubFetch(name => name === 'primary' && primaryFails
      ? httpError(503, 'primary offline')
      : success());
    const owner = ephemeral(['primary', 'fallback']);
    await drain(owner.stream(CALL));
    const before = lastSuccessProviderOf(owner);

    primaryFails = false;
    vi.setSystemTime(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await expect(owner.probe()).resolves.toMatchObject({ ok: true, provider: 'primary' });
    expect(lastSuccessProviderOf(owner)).toMatchObject(before);

    await drain(owner.stream(CALL));
    expect(http.count('primary')).toBe(2);
    expect(http.count('fallback')).toBe(2);
    expect(lastSuccessProviderOf(owner)).toMatchObject({
      lastUsedAt: Date.now(),
      cacheValidUntil: Date.now() + LLM_PROVIDER_SELECTION_TTL_MS,
    });
  });

  // @verifies LLMOrchestrator-STICKY
  it('re-evaluates primary at the exact stream cache expiry boundary', async () => {
    const startedAt = Date.now();
    let primaryFails = true;
    const http = stubFetch(name => name === 'primary' && primaryFails
      ? httpError(503, 'primary offline')
      : success());
    const owner = ephemeral(['primary', 'fallback']);
    await drain(owner.stream(CALL));

    primaryFails = false;
    vi.setSystemTime(startedAt + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await owner.probe();
    vi.setSystemTime(startedAt + LLM_PROVIDER_SELECTION_TTL_MS);
    await drain(owner.stream(CALL));
    expect(http.count('primary')).toBe(3);
    expect(http.count('fallback')).toBe(1);
  });

  // @verifies LLMOrchestrator-STICKY
  it('reselects after a sticky stream failure without repeating the failed candidate', async () => {
    let primaryFails = true;
    let firstFails = false;
    const http = stubFetch(name => {
      if (name === 'primary' && primaryFails) return httpError(503, 'primary offline');
      if (name === 'first' && firstFails) return httpError(503, 'first offline');
      return success();
    });
    const owner = ephemeral(['primary', 'first', 'second']);
    await drain(owner.stream(CALL));

    firstFails = true;
    primaryFails = false;
    vi.setSystemTime(Date.now() + LLM_RECOVERY_RETRY_INITIAL_DELAY_MS);
    await owner.probe();
    await drain(owner.stream(CALL));
    expect(http.count('primary')).toBe(3);
    expect(http.count('first')).toBe(2);
    expect(http.count('second')).toBe(0);

    primaryFails = true;
    await drain(owner.stream(CALL));
    expect(http.count('first')).toBe(2);
    expect(http.count('second')).toBe(1);
  });

  // @verifies LLMOrchestrator-STICKY
  it('stream cache expiry cannot bypass a persisted Retry-After floor', async () => {
    const http = stubFetch(name => name === 'primary'
      ? httpError(429, 'primary limited', RETRY_AFTER_SECONDS)
      : success());
    const f = await durable(['primary', 'fallback']);
    await drain(f.owner.stream(CALL));
    await f.owner.close();

    const restarted = f.makeOwner();
    vi.setSystemTime(Date.now() + LLM_PROVIDER_SELECTION_TTL_MS);
    await drain(restarted.stream(CALL));
    expect(http.count('primary')).toBe(1);
    expect(http.count('fallback')).toBe(2);
  });

  // @verifies LLMOrchestrator-STICKY
  it('stream restart honors the remaining persisted cache TTL instead of renewing it', async () => {
    const startedAt = Date.now();
    let primaryFails = true;
    const http = stubFetch(name => name === 'primary' && primaryFails ? httpError(503, 'primary offline') : success());
    const f = await durable(['primary', 'fallback']);
    await drain(f.owner.stream(CALL));
    await f.owner.close();

    vi.setSystemTime(startedAt + LLM_PROVIDER_SELECTION_TTL_MS - 1);
    const restarted = f.makeOwner();
    expect(lastSuccessProviderOf(restarted)).toMatchObject({
      lastUsedAt: startedAt,
      cacheValidUntil: startedAt + LLM_PROVIDER_SELECTION_TTL_MS,
    });
    await drain(restarted.stream(CALL));
    expect(http.count('primary')).toBe(1);
    expect(http.count('fallback')).toBe(2);

    primaryFails = false;
    await restarted.probe();
    vi.setSystemTime(Date.now() + LLM_PROVIDER_SELECTION_TTL_MS);
    await drain(restarted.stream(CALL));
    expect(http.count('primary')).toBe(3);
    expect(http.count('fallback')).toBe(2);
  });
});
