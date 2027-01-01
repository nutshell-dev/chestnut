import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import {
  LLMRecoveryControllerImpl,
  requestKeyForCall,
  type LLMOrchestratorOwner,
} from '../../../src/foundation/llm-orchestrator/recovery.js';
import { LLMRecoveryWaitRequiredError } from '../../../src/foundation/llm-orchestrator/errors.js';
import type { LLMRecoveryFacts } from '../../../src/foundation/llm-orchestrator/index.js';
import { DEFAULT_LLM_TIMEOUT_MS, DEFAULT_RESET_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/defaults.js';
import { createProviderInputFactory } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { providerEntryId } from './provider-test-fixtures.js';
import { internalsOf } from './test-internals.js';

const T0 = Date.parse('2026-09-10T00:00:00.000Z');
const OPTIONS = { messages: [{ role: 'user' as const, content: 'test' }] };
const providerFactory = createProviderInputFactory({});
const cleanupDirs: string[] = [];
const owners: LLMOrchestratorOwner[] = [];

function candidate(name: string) {
  const input: ProviderInput = {
    baseUrl: `https://${name}.test/v1`,
    model: 'gpt-4o-mini',
    protocol: 'openai-responses',
    authentication: { kind: 'api_key', value: `key-${name}` },
  };
  return {
    entryId: providerEntryId(name), input,
    callDefaults: { temperature: 0, timeoutMs: DEFAULT_LLM_TIMEOUT_MS },
    displayName: name,
  };
}

function success(): Response {
  const item = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'ok', annotations: [] }],
  };
  const frames = [
    { type: 'response.created', response: { id: 'r_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function httpError(status: number, message: string, retryAfterSeconds?: number): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }),
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of cleanupDirs.splice(0)) await cleanupTempDir(dir);
});

interface FixtureOpts {
  respond?: (url: string, count: number) => Response | Promise<Response>;
  fallback?: boolean;
  breaker?: boolean;
  maxAttempts?: number;
}

async function makeFixture(opts: FixtureOpts = {}) {
  const dir = await createTrackedTempDir('recovery-zk-');
  cleanupDirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  let count = 0;
  const respond = opts.respond ?? ((url: string) => {
    if (url.includes('fallback.test')) return success();
    throw new TypeError('offline');
  });
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    count++;
    return respond(String(input), count);
  }));
  const names = opts.fallback ? ['primary', 'fallback'] : ['primary'];
  const makeOwner = () => {
    const owner = createLLMOrchestrator({
      lifecycle: { mode: 'durable', fs },
      primary: candidate('primary'),
      fallbacks: opts.fallback ? [candidate('fallback')] : [],
      maxAttempts: opts.maxAttempts ?? 1,
      retryDelayMs: 0,
      events: { emit: () => {} },
      providerFactory,
      ...(opts.breaker ? { circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS } } : {}),
    });
    owners.push(owner);
    return owner;
  };
  const owner = makeOwner();
  return {
    owner,
    controller: () => internalsOf(owner).recoveryController as LLMRecoveryControllerImpl,
    calls: () => count,
    advance: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
    restart: async () => {
      await owner.close();
      return makeOwner();
    },
  };
}

async function failedCall(owner: LLMOrchestratorOwner, stream = false, recoveryFacts?: LLMRecoveryFacts): Promise<void> {
  try {
    if (stream) {
      for await (const chunk of owner.stream({ ...OPTIONS, ...(recoveryFacts ? { recoveryFacts } : {}) })) void chunk;
    } else {
      await owner.call({ ...OPTIONS, ...(recoveryFacts ? { recoveryFacts } : {}) });
    }
  } catch { /* silent: expected provider failure or typed recovery wait */ }
}

describe('Z1 deterministic errors and local retry budget', () => {
  // @verifies LLMOrchestrator-RETRY
  it.each(['stream', 'call'] as const)('real quota failure makes one %s request instead of exhausting retries', async mode => {
    const f = await makeFixture({ maxAttempts: 3, respond: () => httpError(402, 'AccountQuotaExceeded: weekly usage limit') });
    await failedCall(f.owner, mode === 'stream');
    expect(f.calls()).toBe(1);
  });

  // @verifies LLMOrchestrator-AFTER
  it('quota recovery admits after retryAt and makes only one real request', async () => {
    const f = await makeFixture({ respond: () => httpError(429, 'AccountQuotaExceeded: quota exhausted') });
    await failedCall(f.owner, true);
    expect(await f.owner.inspectRecoverySchedule()).toMatchObject({
      kind: 'at', resumeAt: new Date(T0 + 120_000).toISOString(),
    });
    await failedCall(f.owner, true);
    expect(f.calls()).toBe(1);
    f.advance(120_000);
    await failedCall(f.owner, true);
    expect(f.calls()).toBe(2);
  });

  // @verifies LLMOrchestrator-RETRY
  it('primary quota plus real fallback success makes two requests and derives ready', async () => {
    const f = await makeFixture({
      fallback: true,
      respond: url => url.includes('primary.test') ? httpError(402, 'AccountQuotaExceeded') : success(),
    });
    await expect(f.owner.call(OPTIONS)).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(f.calls()).toBe(2);
    expect((await f.owner.inspectRecoverySchedule()).kind).toBe('ready');
  });
});

describe('Z2 explicit intervention grants a one-call breaker probe', () => {
  // @verifies LLMOrchestrator-RETRY
  it('network failure establishes waiting and only a fresh intervention performs one request', async () => {
    const f = await makeFixture({ breaker: true });
    await failedCall(f.owner);
    expect(f.calls()).toBe(1);
    await expect(f.owner.call(OPTIONS)).rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(f.calls()).toBe(1);
    await failedCall(f.owner, false, { interventionIds: ['new-user'] });
    expect(f.calls()).toBe(2);
  });

  // @verifies LLMOrchestrator-RETRY
  it('replaying the same intervention does not admit another real request', async () => {
    const f = await makeFixture({ breaker: true });
    await failedCall(f.owner);
    await failedCall(f.owner, false, { interventionIds: ['new-user'] });
    await expect(f.owner.call({ ...OPTIONS, recoveryFacts: { interventionIds: ['new-user'] } }))
      .rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
    expect(f.calls()).toBe(2);
  });
});

describe('Z3 Retry-After is a cross-call lower bound', () => {
  // @verifies LLMOrchestrator-AFTER
  it.each([2, 3600])('real Retry-After %ss persists exactly after one request', async seconds => {
    const f = await makeFixture({ respond: () => httpError(429, 'rate limited', seconds) });
    await failedCall(f.owner);
    expect(f.calls()).toBe(1);
    expect(await f.owner.inspectRecoverySchedule()).toMatchObject({
      kind: 'at', resumeAt: new Date(T0 + seconds * 1_000).toISOString(),
    });
  });
});

describe('Z4 invocation persistence across restart', () => {
  // @verifies LLMOrchestrator-RESTART
  it('an unstarted admitted invocation resumes with the same invocation and attempt', async () => {
    const f = await makeFixture();
    await failedCall(f.owner);
    const granted = await f.controller().begin({ requestKey: 'y', facts: { interventionIds: ['new-user'] } });
    if (granted.kind !== 'admitted') throw new Error('expected admitted');

    const restored = await f.restart();
    const resumed = await internalsOf(restored).recoveryController.begin({
      requestKey: 'y', facts: { interventionIds: ['new-user'] },
    });
    expect(resumed).toMatchObject({
      kind: 'admitted',
      bound: { invocationId: granted.bound.invocationId, attemptId: granted.bound.attemptId },
    });
  });

  // @verifies LLMOrchestrator-RESTART
  it('public call reuses an unstarted invocation, consumes intervention and rejects replay', async () => {
    const f = await makeFixture({ breaker: true });
    await failedCall(f.owner);
    const granted = await f.controller().begin({
      requestKey: requestKeyForCall(OPTIONS), facts: { interventionIds: ['new-user'] },
    });
    if (granted.kind !== 'admitted') throw new Error('expected admitted');

    const restored = await f.restart();
    await failedCall(restored, false, { interventionIds: ['new-user'] });
    expect(f.calls()).toBe(2);
    await expect(restored.call({ ...OPTIONS, recoveryFacts: { interventionIds: ['new-user'] } }))
      .rejects.toBeInstanceOf(LLMRecoveryWaitRequiredError);
  });

  // @verifies LLMOrchestrator-RESTART
  it('started invocation is settled unknown, recorded and never resumed with its old attempt', async () => {
    const f = await makeFixture();
    const started = await f.controller().begin({ requestKey: 'x', facts: { interventionIds: [] } });
    if (started.kind !== 'admitted') throw new Error('expected admitted');
    f.controller().noteAttemptStarted(started.bound);

    const restored = await f.restart();
    const recovered = internalsOf(restored).recoveryController.snapshot().recovery;
    expect(recovered.invocations).toEqual([]);
    expect(recovered.failures.at(-1)).toMatchObject({
      invocationId: started.bound.invocationId,
      message: expect.stringContaining('result unknown after restart'),
    });
    const next = await internalsOf(restored).recoveryController.begin({ requestKey: 'x', facts: { interventionIds: [] } });
    expect(next.kind).toBe('admitted');
    if (next.kind === 'admitted') {
      expect(next.bound.invocationId).not.toBe(started.bound.invocationId);
      expect(next.bound.attemptId).not.toBe(started.bound.attemptId);
    }
  });
});
