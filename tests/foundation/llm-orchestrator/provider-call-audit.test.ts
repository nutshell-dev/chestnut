import { legacyProviderFactory } from './provider-test-fixtures.js';
/**
 * Phase 1968 Step C：provider 调用路径审计（LLM-CALL-SUCCESS-PROVENANCE-NOT-AUDITABLE）。
 *
 * 纪律：
 * - 断言一律从磁盘 audit.tsv（生产 AuditWriter → 生产 AuditReader）重建，
 *   不以内存事件回调替代持久化事实；
 * - 审计写失败用注入式 writer error（throw / pending_fallback outcome），不填真实磁盘；
 * - attempt 顺序以实际执行为准（attempt_index 单调），不从配置数组推断；
 * - 审计记录不得包含明文 API key（全文件字节级断言）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { promises as fsNative } from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import type { AuditRecord } from '../../../src/foundation/audit/reader.js';
import { createLLMEventSink } from '../../../src/assembly/llm-event-sink.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLMAllProvidersFailedError } from '../../../src/foundation/llm-orchestrator/errors.js';
import { LLMAuthError, LLMNetworkError } from '../../../src/foundation/llm-provider/errors.js';
import { LLM_INSTANCE_STATE_FILE } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import type {
  LLMEvent,
  LLMEventSink,
  LLMResponse,
  InvocationProviderObservation,
} from '../../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
import type { llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';
type InputMeasurementObservation = llmProviderModelMeasurement.InputMeasurementObservation;
import type { ProviderConnection } from './provider-test-fixtures.js';
import type { StreamEvent, StreamLog } from '../../../src/foundation/stream/index.js';
import { providerStatesOf, replaceProviderStates } from './test-internals.js';
import { DEFAULT_RESET_TIMEOUT_MS } from '../../../src/foundation/llm-orchestrator/index.js';

const OK_RESPONSE: LLMResponse = {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
};

const CALL = { messages: [{ role: 'user' as const, content: 'hi' }] };

/** Explicit request fixture asserted identically at the provider and audit boundaries. */
const BOUND_AUDIT_REQUEST_TIMEOUT_MS = 2_000;

function okProvider(name: string): ProviderAdapter {
  return {
    name,
    model: 'model-x',
    call: async () => OK_RESPONSE,
    stream: async function* () { throw new Error('stream not enabled in this test'); },
  };
}

function streamOkProvider(name: string): ProviderAdapter {
  return {
    name,
    model: 'model-x',
    call: async () => OK_RESPONSE,
    stream: async function* () {
      yield { type: 'text_delta' as const, delta: 'ok' };
      yield { type: 'done' as const, stopReason: 'end_turn' };
    },
  };
}

function failProvider(name: string, error: Error): ProviderAdapter {
  return {
    name,
    model: 'model-x',
    call: async () => { throw error; },
    stream: async function* () { throw new Error('stream not enabled in this test'); },
  };
}

function observingProvider(name: string): ProviderAdapter {
  return {
    name,
    model: 'model-x',
    call: async (options) => {
      const prepared: InputMeasurementObservation = {
        kind: 'prepared',
        requestId: 'req-observed',
        provider: name,
        model: 'model-x',
        descriptor: {
          revision: 'rev-observed', provider: name, model: 'model-x', api: 'openai',
          contextWindow: 1_000_000, profile: 'test-meter',
        },
        measurement: { kind: 'estimated', tokens: 12, method: 'deepseek-v41-text', reason: 'test' },
        inputHash: 'hash-observed',
        inputSource: 'unlinked',
      };
      options.onInputMeasurement?.(prepared);
      options.onInputMeasurement?.({
        kind: 'completed',
        requestId: prepared.requestId,
        provider: name,
        model: 'model-x',
        inputSource: 'unlinked',
        usage: { unCachedInputTokens: 12, outputTokens: 2, totalTokens: 14 },
        effectiveInputTokens: 12,
        normalizedUsageInputTokens: 12,
        measuredInputTokens: 12,
        deltaTokens: 0,
        reconciliation: 'matched',
        descriptorRevision: 'rev-observed',
        inputHash: 'hash-observed',
        measurement: { kind: 'estimated', tokens: 12, method: 'deepseek-v41-text', reason: 'test' },
      });
      return OK_RESPONSE;
    },
    stream: async function* () { throw new Error('stream not enabled in this test'); },
  };
}

function artifactObservingProvider(name: string, requestId: string, error?: Error): ProviderAdapter {
  const artifactRef = {
    artifactId: `input-artifact-${requestId}`, schemaVersion: 1 as const,
    status: 'unavailable' as const, hashAlgorithm: 'sha256' as const, reason: 'test_capture_unavailable',
  };
  return {
    name,
    model: 'model-x',
    call: async (options) => {
      const measurement = { kind: 'estimated' as const, tokens: 12, method: 'deepseek-v41-text' as const, reason: 'test' };
      options.onInputMeasurement?.({
        kind: 'prepared', requestId, provider: name, model: 'model-x',
        descriptor: {
          revision: 'rev-artifact', provider: name, model: 'model-x', api: 'openai',
          contextWindow: 1_000_000, profile: 'test-meter',
        },
        measurement, inputHash: `hash-${requestId}`, inputSource: 'unlinked', artifactRef,
      });
      options.onInputMeasurement?.(error
        ? {
            kind: 'failed', requestId, provider: name, model: 'model-x', inputSource: 'unlinked',
            reason: error.message, measurement, measuredInputTokens: 12, artifactRef,
          }
        : {
            kind: 'completed', requestId, provider: name, model: 'model-x', inputSource: 'unlinked',
            reconciliation: 'matched', measurement, measuredInputTokens: 12,
            usage: { unCachedInputTokens: 12, outputTokens: 2, totalTokens: 14 },
            effectiveInputTokens: 12, normalizedUsageInputTokens: 12, artifactRef,
          });
      if (error) throw error;
      return OK_RESPONSE;
    },
  };
}

function retryingObservingProvider(name: string): ProviderAdapter {
  let calls = 0;
  return {
    name,
    model: 'model-x',
    call: async (options) => {
      calls++;
      const requestId = `req-retry-${calls}`;
      const prepared: InputMeasurementObservation = {
        kind: 'prepared', requestId, provider: name, model: 'model-x',
        descriptor: {
          revision: 'rev-retry', provider: name, model: 'model-x', api: 'openai',
          contextWindow: 1_000_000, profile: 'test-meter',
        },
        measurement: { kind: 'estimated', tokens: 12, method: 'deepseek-v41-text', reason: 'test' },
        inputHash: `hash-${requestId}`, inputSource: 'unlinked',
      };
      options.onInputMeasurement?.(prepared);
      if (calls === 1) {
        options.onInputMeasurement?.({
          kind: 'failed', requestId, provider: name, model: 'model-x',
          inputSource: 'unlinked', descriptorRevision: 'rev-retry', inputHash: `hash-${requestId}`,
          measurement: prepared.measurement, measuredInputTokens: 12, reason: 'transient retry',
        });
        throw new LLMNetworkError(name, new Error('ECONNRESET'));
      }
      options.onInputMeasurement?.({
        kind: 'completed', requestId, provider: name, model: 'model-x', inputSource: 'unlinked',
        usage: { unCachedInputTokens: 10, outputTokens: 2, cacheReadInputTokens: 2, totalTokens: 14 },
        effectiveInputTokens: 12, normalizedUsageInputTokens: 12,
        measuredInputTokens: 12, deltaTokens: 0, reconciliation: 'matched',
        descriptorRevision: 'rev-retry', inputHash: `hash-${requestId}`, measurement: prepared.measurement,
      });
      return OK_RESPONSE;
    },
  };
}

// ---------------------------------------------------------------------------
// 磁盘审计 harness：生产 writer → 生产 reader（不从内存回调断言）
// ---------------------------------------------------------------------------

async function readAuditRows(dir: string): Promise<AuditRecord[]> {
  const nfs = new NodeFileSystem({ baseDir: dir });
  const reader = createAuditReader(nfs, 'audit.tsv');
  const rows: AuditRecord[] = [];
  try {
    for await (const rec of reader.read()) {
      rows.push(rec);
    }
  } finally {
    reader.close();
  }
  return rows;
}

function colMap(row: AuditRecord): Record<string, string> {
  const m: Record<string, string> = {};
  for (const c of row.cols) {
    const i = c.indexOf('=');
    if (i > 0) m[c.slice(0, i)] = c.slice(i + 1);
  }
  return m;
}

/** 按 invocation 关联键过滤（同一调用的全部路径事实）。 */
function invocationRows(rows: AuditRecord[], invocationId: string): AuditRecord[] {
  return rows.filter(r => r.cols.includes(`invocation=${invocationId}`));
}

function attemptRows(rows: AuditRecord[], invocationId: string) {
  return invocationRows(rows, invocationId)
    .filter(r => r.type === 'llm_call_attempt_result')
    .map(r => colMap(r));
}

function selectionRows(rows: AuditRecord[], invocationId: string) {
  return invocationRows(rows, invocationId)
    .filter(r => r.type === 'llm_call_selection')
    .map(r => colMap(r));
}

/** 最近一次 invocation 的关联键（started 事件顺序即调用顺序）。 */
function lastInvocationId(rows: AuditRecord[]): string {
  const started = rows.filter(r => r.type === 'llm_call_invocation_started');
  expect(started.length).toBeGreaterThan(0);
  return colMap(started[started.length - 1]).invocation;
}

/** Minimal nonzero retry fixture; audit scenarios must not incur production waits. */
const TEST_RETRY_DELAY_MS = 1;

interface HarnessOpts {
  providers: Record<string, ProviderAdapter>;
  primaryName: string;
  fallbackNames?: string[];
  /** 同 endpoint 不同 label 等场景显式给定 baseUrl。 */
  baseUrl?: Record<string, string>;
  apiKey?: Record<string, string>;
  /** 注入式审计写失败（ENOSPC/IO），缺省用生产 writer 落盘。 */
  audit?: AuditLog;
  circuitBreaker?: { failureThreshold: number; resetTimeoutMs: number };
  maxAttempts?: number;
}

interface Harness {
  service: LLMOrchestratorImpl;
  streamEvents: StreamEvent[];
  readRows: () => Promise<AuditRecord[]>;
}

function makeHarness(dir: string, opts: HarnessOpts): Harness {
  const nfs = new NodeFileSystem({ baseDir: dir });
  const audit = opts.audit ?? createAuditWriter(nfs, 'audit.tsv');
  const streamEvents: StreamEvent[] = [];
  const stream: StreamLog = { write: (e) => { streamEvents.push(e); } };
  const sink = createLLMEventSink(audit, stream);
  const findAdapter = (cfg: ProviderConnection) => {
    const adapter = opts.providers[cfg.providerId ?? ''];
    if (!adapter) throw new Error(`no mock adapter for ${cfg.providerId}`);
    return adapter;
  };
  const providerConfig = (name: string): ProviderConnection => ({ providerId: name, authentication: { kind: 'api_key' as const, value: opts.apiKey?.[name] ?? 'test-key', identity: opts.apiKey?.[name] ?? 'test-key' }, model: 'model-x', apiFormat: 'anthropic' as const, ...(opts.baseUrl?.[name] ? { baseUrl: opts.baseUrl[name] } : {}) });
  const service = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
    primary: providerConfig(opts.primaryName),
    fallbacks: (opts.fallbackNames ?? []).map(providerConfig),
    maxAttempts: opts.maxAttempts ?? 1,
    retryDelayMs: TEST_RETRY_DELAY_MS,
    events: sink,
    ...(opts.circuitBreaker ? { circuitBreaker: opts.circuitBreaker } : {}),
    providerFactory: legacyProviderFactory(findAdapter),
  });
  return {
    service,
    streamEvents,
    readRows: () => readAuditRows(dir),
  };
}

const cleanupDirs: string[] = [];
async function makeDir(): Promise<string> {
  const dir = await createTrackedTempDir('provider-call-audit-');
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    try { await cleanupTempDir(dir); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------

describe('provider 调用路径审计（磁盘重建）', () => {
  it('input measurement phases retain the request id and invocation attempt correlation', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: { observed: observingProvider('observed') },
      primaryName: 'observed',
    });

    const observations: InputMeasurementObservation[] = [];
    await h.service.call({ ...CALL, onInputMeasurement: fact => observations.push(fact) });

    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    const started = invocationRows(rows, inv).find(row => row.type === 'llm_call_invocation_started');
    const attemptId = colMap(started!).attempt;
    const measurements = invocationRows(rows, inv)
      .filter(row => row.type === 'llm_input_measurement')
      .map(colMap);
    expect(measurements).toHaveLength(2);
    expect(measurements.map(row => row.phase)).toEqual(['prepared', 'completed']);
    expect(measurements.every(row => row.request === 'req-observed')).toBe(true);
    const providerAttemptId = `${attemptId}:request:req-observed`;
    expect(measurements.every(row => row.attempt === providerAttemptId)).toBe(true);
    expect(measurements[0]).toEqual(expect.objectContaining({
      provider: 'observed', model: 'model-x', method: 'deepseek-v41-text', measurement_reason: 'test', input_tokens: '12', input_source: 'unlinked',
    }));
    expect(measurements[1]).toEqual(expect.objectContaining({
      reconciliation: 'matched', measured_input_tokens: '12', usage_input_tokens: 'none', delta_tokens: '0',
      effective_input_tokens: '12', normalized_usage_input_tokens: '12', revision: 'rev-observed', input_hash: 'hash-observed',
      input_source: 'unlinked', measurement_kind: 'estimated', raw_usage: '{"unCachedInputTokens":12,"outputTokens":2,"totalTokens":14}',
    }));
    expect(observations).toHaveLength(2);
    expect(observations.every(fact => fact.invocationId === inv && fact.attemptId === providerAttemptId)).toBe(true);
  });

  it('keeps retry request facts distinct within one invocation and links the unique selection to success', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: { observed: retryingObservingProvider('observed') },
      primaryName: 'observed', maxAttempts: 2,
    });
    const observations: InputMeasurementObservation[] = [];

    await expect(h.service.call({
      ...CALL, onInputMeasurement: fact => observations.push(fact),
    })).resolves.toBe(OK_RESPONSE);

    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    const started = invocationRows(rows, inv).find(row => row.type === 'llm_call_invocation_started');
    const recoveryAttemptId = colMap(started!).attempt;
    const measurements = invocationRows(rows, inv)
      .filter(row => row.type === 'llm_input_measurement')
      .map(colMap);
    expect(measurements.map(row => [row.request, row.phase])).toEqual([
      ['req-retry-1', 'prepared'], ['req-retry-1', 'failed'],
      ['req-retry-2', 'prepared'], ['req-retry-2', 'completed'],
    ]);
    expect(measurements.map(row => row.attempt)).toEqual([
      `${recoveryAttemptId}:request:req-retry-1`, `${recoveryAttemptId}:request:req-retry-1`,
      `${recoveryAttemptId}:request:req-retry-2`, `${recoveryAttemptId}:request:req-retry-2`,
    ]);
    expect(measurements.every(row => row.input_source === 'unlinked')).toBe(true);
    expect(measurements[1]).toEqual(expect.objectContaining({ reason: 'transient retry', measurement_kind: 'estimated' }));
    expect(measurements[3]).toEqual(expect.objectContaining({
      raw_usage: '{"unCachedInputTokens":10,"outputTokens":2,"cacheReadInputTokens":2,"totalTokens":14}',
      effective_input_tokens: '12', normalized_usage_input_tokens: '12', reconciliation: 'matched',
    }));
    expect(observations).toHaveLength(4);
    expect(observations.every(fact => fact.invocationId === inv)).toBe(true);
    expect(new Set(observations.map(fact => fact.attemptId)).size).toBe(2);

    const selectedRows = selectionRows(rows, inv);
    expect(selectedRows).toHaveLength(1);
    expect(selectedRows[0]).toMatchObject({ outcome: 'selected', provider: 'observed' });
    expect(selectedRows[0]!.provider_attempt).toMatch(/^.+$/);
    const matching = attemptRows(rows, inv).filter(row =>
      row.provider_attempt === selectedRows[0]!.provider_attempt);
    expect(matching).toHaveLength(1);
    expect(matching[0]).toMatchObject({
      provider: 'observed', outcome: 'success',
      request_ids: JSON.stringify(['req-retry-1', 'req-retry-2']),
    });
  });

  it('keeps fallback request artifact ids distinct within one invocation', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: {
        primary: artifactObservingProvider('primary', 'req-primary', new LLMAuthError('primary', 401)),
        fallback: artifactObservingProvider('fallback', 'req-fallback'),
      },
      primaryName: 'primary',
      fallbackNames: ['fallback'],
    });
    const observations: InputMeasurementObservation[] = [];

    await expect(h.service.call({
      ...CALL, onInputMeasurement: fact => observations.push(fact),
    })).resolves.toBe(OK_RESPONSE);

    expect(observations.map(fact => [fact.requestId, fact.kind])).toEqual([
      ['req-primary', 'prepared'], ['req-primary', 'failed'],
      ['req-fallback', 'prepared'], ['req-fallback', 'completed'],
    ]);
    expect(new Set(observations.map(fact => fact.artifactRef?.artifactId))).toEqual(new Set([
      'input-artifact-req-primary', 'input-artifact-req-fallback',
    ]));
    expect(new Set(observations.map(fact => fact.invocationId)).size).toBe(1);
    const rows = await h.readRows();
    const measurements = invocationRows(rows, lastInvocationId(rows))
      .filter(row => row.type === 'llm_input_measurement')
      .map(colMap);
    expect(measurements.map(row => row.artifact_id)).toEqual([
      'input-artifact-req-primary', 'input-artifact-req-primary',
      'input-artifact-req-fallback', 'input-artifact-req-fallback',
    ]);

    const inv = lastInvocationId(rows);
    const selectedRows = selectionRows(rows, inv);
    expect(selectedRows).toHaveLength(1);
    expect(selectedRows[0]).toMatchObject({ outcome: 'selected', provider: 'fallback' });
    expect(selectedRows[0]!.provider_attempt).toMatch(/^.+$/);
    const selectedAttempts = attemptRows(rows, inv).filter(row =>
      row.provider_attempt === selectedRows[0]!.provider_attempt);
    expect(selectedAttempts).toHaveLength(1);
    expect(selectedAttempts[0]).toMatchObject({
      provider: 'fallback', outcome: 'success',
      request_ids: JSON.stringify(['req-fallback']),
    });
    const primaryRows = attemptRows(rows, inv).filter(row => row.provider === 'primary');
    expect(primaryRows).toHaveLength(1);
    expect(primaryRows[0]).toMatchObject({
      outcome: 'failure', request_ids: JSON.stringify(['req-primary']),
    });
    expect(primaryRows[0]!.provider_attempt).toMatch(/^.+$/);
    expect(primaryRows[0]!.provider_attempt).not.toBe(selectedRows[0]!.provider_attempt);
  });

  it('isolates observer failure while preserving the result, audit facts and CRITICAL signal', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: { observed: observingProvider('observed') },
      primaryName: 'observed',
    });
    const critical = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(h.service.call({
      ...CALL,
      onInputMeasurement: () => { throw new Error('observer unavailable'); },
    })).resolves.toBe(OK_RESPONSE);

    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    expect(invocationRows(rows, inv).filter(row => row.type === 'llm_input_measurement')).toHaveLength(2);
    expect(critical).toHaveBeenCalledWith(expect.stringContaining('[LLM INPUT MEASUREMENT CRITICAL]'));
    critical.mockRestore();
  });

  it('primary 成功：started/attempt/selection 关联同一 invocation，最终 provider 明确', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: { 'kimi-year': okProvider('kimi-year'), 'kimi-year2': okProvider('kimi-year2') },
      primaryName: 'kimi-year',
      fallbackNames: ['kimi-year2'],
      apiKey: { 'kimi-year': 'SECRET-KEY-A', 'kimi-year2': 'SECRET-KEY-B' },
    });

    await h.service.call(CALL);

    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    const started = invocationRows(rows, inv).find(r => r.type === 'llm_call_invocation_started');
    expect(started).toBeDefined();
    const startedCols = colMap(started!);
    expect(startedCols.kind).toBe('call');
    expect(startedCols.config_rev).toBe('0');
    expect(startedCols.instance).toEqual(expect.any(String));
    expect(startedCols.attempt).toMatch(/^att-/);
    const attemptId = startedCols.attempt;
    // 候选清单同时携带 label 与不可逆身份指纹
    expect(startedCols.candidates).toContain('kimi-year:');
    expect(startedCols.candidates).toContain('kimi-year2:');

    expect(attemptRows(rows, inv)).toEqual([
      expect.objectContaining({
        attempt_index: '0', provider: 'kimi-year', outcome: 'success',
      }),
    ]);
    expect(attemptRows(rows, inv)[0].attempt).toBe(attemptId);
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({
        outcome: 'selected', provider: 'kimi-year', attempt_index: '0', attempt: attemptId,
      }),
    ]);
    // selection 的 provider_id 与 started 候选清单中的身份一致
    const selected = selectionRows(rows, inv)[0];
    expect(startedCols.candidates).toContain(`kimi-year:${selected.provider_id}`);

    // 审计记录不含明文 API key（字节级）
    const raw = await fsNative.readFile(path.join(dir, 'audit.tsv'), 'utf-8');
    expect(raw).not.toContain('SECRET-KEY-A');
    expect(raw).not.toContain('SECRET-KEY-B');
  });

  it('primary 权限失败 + fallback 成功：实际参数、尝试顺序与最终命中可直接读取', async () => {
    const dir = await makeDir();
    const received: Record<string, llmProviderCall.LLMCallOptions[]> = { 'kimi-year': [], 'kimi-year2': [] };
    const primary = failProvider('kimi-year', new LLMAuthError('kimi-year', 401, 'invalid api key'));
    const fallback = okProvider('kimi-year2');
    const h = makeHarness(dir, {
      providers: {
        'kimi-year': {
          ...primary,
          call: async options => {
            received['kimi-year']!.push(options);
            return primary.call(options);
          },
        },
        'kimi-year2': {
          ...fallback,
          call: async options => {
            received['kimi-year2']!.push(options);
            return fallback.call(options);
          },
        },
      },
      primaryName: 'kimi-year',
      fallbackNames: ['kimi-year2'],
    });

    await h.service.call({
      ...CALL, temperature: 0, maxTokens: 456, model: 'bound-request-model',
      timeoutMs: BOUND_AUDIT_REQUEST_TIMEOUT_MS,
    });

    expect(received['kimi-year']).toHaveLength(1);
    expect(received['kimi-year2']).toHaveLength(1);
    for (const options of [received['kimi-year']![0]!, received['kimi-year2']![0]!]) {
      expect(options).toMatchObject({
        temperature: 0, maxTokens: 456, model: 'bound-request-model',
        timeoutMs: BOUND_AUDIT_REQUEST_TIMEOUT_MS,
      });
    }
    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    expect(attemptRows(rows, inv)).toEqual([
      expect.objectContaining({
        attempt_index: '0', provider: 'kimi-year', outcome: 'failure', error_class: 'permanent',
      }),
      expect.objectContaining({
        attempt_index: '1', provider: 'kimi-year2', outcome: 'success',
      }),
    ]);
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({ outcome: 'selected', provider: 'kimi-year2', attempt_index: '1' }),
    ]);
  });

  it('fallback1 被恢复下界跳过 + fallback2 成功：跳过原因持久化', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: {
        'kimi-year': failProvider('kimi-year', new LLMAuthError('kimi-year', 401)),
        fb1: okProvider('fb1'),
        fb2: okProvider('fb2'),
      },
      primaryName: 'kimi-year',
      fallbackNames: ['fb1', 'fb2'],
      circuitBreaker: { failureThreshold: 1, resetTimeoutMs: DEFAULT_RESET_TIMEOUT_MS },
    });
    // fb1 waiting（index 1 = 第一个 fallback）
    replaceProviderStates(h.service, providerStatesOf(h.service).map((provider, index) => index === 1 ? {
      ...provider,
      status: 'waiting' as const,
      retryAt: Date.now() + 60_000,
      consecutiveFailures: 1,
      lastError: { class: 'transient' as const, at: Date.now(), message: 'offline' },
    } : provider));

    await h.service.call(CALL);

    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    expect(attemptRows(rows, inv)).toEqual([
      expect.objectContaining({ attempt_index: '0', provider: 'kimi-year', outcome: 'failure', error_class: 'permanent' }),
      expect.objectContaining({ attempt_index: '1', provider: 'fb1', outcome: 'skipped', reason: 'provider_recovery_floor' }),
      expect.objectContaining({ attempt_index: '2', provider: 'fb2', outcome: 'success' }),
    ]);
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({ outcome: 'selected', provider: 'fb2', attempt_index: '2' }),
    ]);
  });

  it('所有 provider 失败：每个候选各有终态，聚合错误与审计逐项对应', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: {
        'kimi-year': failProvider('kimi-year', new LLMAuthError('kimi-year', 401)),
        fb1: failProvider('fb1', new LLMNetworkError('fb1', new Error('ECONNREFUSED'))),
        fb2: failProvider('fb2', new LLMAuthError('fb2', 403)),
      },
      primaryName: 'kimi-year',
      fallbackNames: ['fb1', 'fb2'],
    });

    const err = await h.service.call(CALL).catch(e => e);
    expect(err).toBeInstanceOf(LLMAllProvidersFailedError);

    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    const attempts = attemptRows(rows, inv);
    expect(attempts).toEqual([
      expect.objectContaining({ attempt_index: '0', provider: 'kimi-year', outcome: 'failure', error_class: 'permanent' }),
      expect.objectContaining({ attempt_index: '1', provider: 'fb1', outcome: 'failure', error_class: 'transient' }),
      expect.objectContaining({ attempt_index: '2', provider: 'fb2', outcome: 'failure', error_class: 'permanent' }),
    ]);
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({ outcome: 'exhausted' }),
    ]);

    // 聚合错误与审计逐 provider 对应（身份指纹 + 执行序）
    const failures = (err as LLMAllProvidersFailedError).failures;
    expect(failures.map(f => f.provider)).toEqual(['kimi-year', 'fb1', 'fb2']);
    for (let i = 0; i < failures.length; i++) {
      expect(failures[i].attemptIndex).toBe(i);
      expect(attempts[i].provider_id).toBe(failures[i].providerId);
    }

    const selectionFacts = selectionRows(rows, inv);
    expect(selectionFacts).toHaveLength(1);
    expect(selectionFacts[0]).toMatchObject({ outcome: 'exhausted' });
    expect(selectionFacts.filter(row => row.outcome === 'selected')).toEqual([]);
    expect(attempts).toHaveLength(3);
    expect(attempts.map(row => row.outcome)).toEqual(['failure', 'failure', 'failure']);
  });

  it('同 endpoint 不同 label：technical identity、label、config revision 关系可重建', async () => {
    const dir = await makeDir();
    // kimi-year / kimi-year2：同 endpoint、同 model、同 key，仅显示名不同
    const h = makeHarness(dir, {
      providers: {
        'kimi-year': failProvider('kimi-year', new LLMAuthError('kimi-year', 401)),
        'kimi-year2': okProvider('kimi-year2'),
      },
      primaryName: 'kimi-year',
      fallbackNames: ['kimi-year2'],
      baseUrl: { 'kimi-year': 'https://api.example.com', 'kimi-year2': 'https://api.example.com' },
      apiKey: { 'kimi-year': 'SHARED-KEY', 'kimi-year2': 'SHARED-KEY' },
    });

    await h.service.call(CALL);
    await h.service.call(CALL); // 第二次调用：身份稳定、config_rev 稳定

    const rows = await h.readRows();
    const started = rows.filter(r => r.type === 'llm_call_invocation_started');
    expect(started).toHaveLength(2);
    const c1 = colMap(started[0]);
    const c2 = colMap(started[1]);
    // 同配置代次 → 候选身份指纹逐字稳定（身份不随调用漂移）
    expect(c1.candidates).toBe(c2.candidates);
    expect(c1.config_rev).toBe('0');
    expect(c2.config_rev).toBe('0');
    // 同 endpoint 不同 label → 不同 technical identity，且 label 直接可读
    const parts = c1.candidates.split(',');
    const idYear = parts.find(p => p.startsWith('kimi-year:'))!.slice('kimi-year:'.length);
    const idYear2 = parts.find(p => p.startsWith('kimi-year2:'))!.slice('kimi-year2:'.length);
    expect(idYear).not.toBe(idYear2);
    expect(idYear).not.toBe(`unknown:kimi-year`);
    // 命中的是 kimi-year2（label + identity 双双落盘）
    const inv = colMap(started[0]).invocation;
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({ outcome: 'selected', provider: 'kimi-year2', provider_id: idYear2 }),
    ]);
  });

  it('成功前进程中断（abort）：重启读取不得伪造已持久化成功', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: { 'kimi-year': okProvider('kimi-year') },
      primaryName: 'kimi-year',
    });

    // 调用前即 abort：invocation 已开始（started 落盘），无任何候选终态、无 selection——
    // 与「成功返回前进程被杀」同形：磁盘上只有未完成路径。
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(h.service.call({ ...CALL, signal: ctrl.signal })).rejects.toThrow();

    // 「重启」= 新进程视角重新读磁盘（新 reader、同一文件）
    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    // 无 selection、无 success attempt —— 不存在被伪造的成功事实
    expect(selectionRows(rows, inv)).toEqual([]);
    expect(attemptRows(rows, inv).filter(a => a.outcome === 'success')).toEqual([]);
  });

  it('审计写失败（注入 ENOSPC throw）：调用状态显式暴露审计失败，不静默丢弃', async () => {
    const dir = await makeDir();
    const failingAudit: AuditLog = {
      __brand: 'AuditLog',
      write: () => { throw new Error('ENOSPC: no space left on device'); },
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
      artifact: () => [],
      loss: () => [],
    };
    const h = makeHarness(dir, {
      providers: { observed: observingProvider('observed') },
      primaryName: 'observed',
      audit: failingAudit,
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // 调用本身成功（错误隔离），但审计失败必须成为显式事实
    await expect(h.service.call(CALL)).resolves.toBe(OK_RESPONSE);
    const sawCritical = consoleSpy.mock.calls.some(args =>
      typeof args[0] === 'string' && args[0].includes('[LLM EVENT SINK CRITICAL]'));
    consoleSpy.mockRestore();
    expect(sawCritical).toBe(true);

    // stream.jsonl 独立通道：原事件 + 每个失败事件的 llm_call_audit_write_failed marker
    const measurements = h.streamEvents.filter(e => e.type === 'input_measurement');
    expect(measurements).toHaveLength(2);
    const markers = h.streamEvents.filter(e => e.type === 'call_audit_write_failed');
    expect(markers.filter(m => (m as { eventType?: string }).eventType === 'input_measurement')).toHaveLength(2);
    expect(markers.length).toBeGreaterThan(0);
    const started = h.streamEvents.find(e => e.type === 'call_invocation_started') as { invocationId: string };
    const selection = h.streamEvents.find(e => e.type === 'call_selection') as { invocationId: string };
    expect(selection).toBeDefined();
    // selection 事件的审计失败 marker 携带同一 invocation —— “成功但审计未持久化”显式可关联
    const selectionMarker = markers.find(m => (m as { eventType?: string }).eventType === 'call_selection');
    expect(selectionMarker).toBeDefined();
    expect((selectionMarker as { invocationId?: string }).invocationId).toBe(started.invocationId);
    expect((selectionMarker as { reason?: string }).reason).toContain('ENOSPC');
  });

  it('审计写降级（pending_fallback outcome）：非 durable 落盘显式标记', async () => {
    const dir = await makeDir();
    const degradedAudit: AuditLog = {
      __brand: 'AuditLog',
      write: () => ({
        kind: 'pending_fallback',
        path: '/x/audit.tsv',
        row: 'row',
        error: new Error('ENOSPC: no space left on device'),
      }),
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
      artifact: () => [],
      loss: () => [],
    };
    const h = makeHarness(dir, {
      providers: { 'kimi-year': okProvider('kimi-year') },
      primaryName: 'kimi-year',
      audit: degradedAudit,
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await h.service.call(CALL);
    } finally {
      consoleSpy.mockRestore();
    }

    const markers = h.streamEvents.filter(e => e.type === 'call_audit_write_failed');
    expect(markers.length).toBeGreaterThan(0);
    for (const m of markers) {
      expect((m as { reason?: string }).reason).toContain('pending_fallback');
    }
  });

  it('owner.call 恢复失败事实：label/invocation/attemptIndex/configRevision 随实例状态落盘', async () => {
    const dir = await makeDir();
    const nfs = new NodeFileSystem({ baseDir: dir });
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = { emit: (e) => { emitted.push(e); } };
    const adapter = failProvider('kimi-year', new LLMNetworkError('kimi-year', new Error('ECONNREFUSED')));
    const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'durable', fs: nfs },
      primary: {
        entryId: '94c2d0cb-02fa-4d63-95b3-4ea0eb92b12d',
        input: { providerId: 'kimi-year', authentication: { kind: 'api_key' as const, value: 'test-key', identity: 'test-key' }, model: 'model-x', apiFormat: 'anthropic' as const },
        callDefaults: {},
      },
      maxAttempts: 1,
      retryDelayMs: TEST_RETRY_DELAY_MS,
      events: sink,
      providerFactory: legacyProviderFactory((_connection) => adapter),
    });

    await expect(orchestrator.call(CALL)).rejects.toBeInstanceOf(LLMAllProvidersFailedError);

    const started = emitted.find(e => e.type === 'call_invocation_started');
    expect(started).toBeDefined();
    if (started?.type !== 'call_invocation_started') throw new Error('expected invocation started');

    // 实例恢复状态磁盘证据：providerLabel + invocationId/attemptId + attemptIndex + configRevision
    const state = JSON.parse(
      await fsNative.readFile(path.join(dir, 'status', LLM_INSTANCE_STATE_FILE), 'utf-8'),
    );
    expect(started.orchestratorInstance).toBe(state.instanceId);
    expect(state.recovery.failures).toHaveLength(1);
    const ev = state.recovery.failures[0];
    expect(ev.providerLabel).toBe('kimi-year');
    expect(typeof ev.invocationId).toBe('string');
    expect(ev.attemptId).toBe(started.attemptId);
    expect(ev.attemptIndex).toBe(0);
    expect(ev.configRevision).toBe(0);
    // 唯一 provider state 同步携带 label（身份↔名称关系可见）
    expect(state.providers[0].lastError.providerLabel).toBe('kimi-year');
    // invocationId 与审计事件的 invocation 关联键同源
    expect(ev.invocationId).toBe(started.invocationId);
    const correlated = emitted.filter(e =>
      e.type === 'call_invocation_started'
      || e.type === 'call_attempt_result'
      || e.type === 'call_selection');
    expect(correlated).toHaveLength(3);
    expect(correlated.every(e => e.attemptId === started.attemptId)).toBe(true);
    expect(correlated.find(e => e.type === 'call_attempt_result')).toMatchObject({ attemptIndex: 0 });
    await orchestrator.close();
  });

  it('owner.stream carries the same attemptId through started, result and selection', async () => {
    const emitted: LLMEvent[] = [];
    const sink: LLMEventSink = { emit: (e) => { emitted.push(e); } };
    const adapter = streamOkProvider('kimi-year');
    const orchestrator = new LLMOrchestratorImpl({
      lifecycle: { mode: 'ephemeral' },
      primary: { providerId: 'kimi-year', authentication: { kind: 'api_key' as const, value: 'test-key', identity: 'test-key' }, model: 'model-x', apiFormat: 'anthropic' as const },
      maxAttempts: 1,
      retryDelayMs: TEST_RETRY_DELAY_MS,
      events: sink,
      providerFactory: legacyProviderFactory((_connection) => adapter),
    });
    for await (const _chunk of orchestrator.stream(CALL)) { /* drain */ }

    const started = emitted.find(e => e.type === 'call_invocation_started');
    expect(started).toBeDefined();
    if (started?.type !== 'call_invocation_started') throw new Error('expected invocation started');

    const correlated = emitted.filter(e =>
      e.type === 'call_invocation_started'
      || e.type === 'call_attempt_result'
      || e.type === 'call_selection');
    expect(correlated).toHaveLength(3);
    expect(correlated.every(e => e.attemptId === started.attemptId)).toBe(true);
    expect(new Set(correlated.map(e => e.invocationId)).size).toBe(1);
    expect(correlated.find(e => e.type === 'call_attempt_result')).toMatchObject({ attemptIndex: 0 });
    await orchestrator.close();
  });

  it('call observes only the selected attempt and isolates observer failure', async () => {
    const dir = await makeDir();
    const h = makeHarness(dir, {
      providers: {
        primary: failProvider('primary', new LLMAuthError('primary', 401)),
        fallback: okProvider('fallback'),
      },
      primaryName: 'primary',
      fallbackNames: ['fallback'],
    });
    const observations: InvocationProviderObservation[] = [];
    const critical = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const observed = h.service.withProviderObserver(fact => {
        observations.push(fact);
        throw new Error('provider observer unavailable');
      });
      await expect(observed.call(CALL)).resolves.toBe(OK_RESPONSE);
      expect(critical).toHaveBeenCalledWith(expect.stringContaining('[LLM PROVIDER OBSERVATION CRITICAL]'));
    } finally {
      critical.mockRestore();
    }

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ name: 'fallback', model: 'model-x', isFallback: true });
    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    expect(observations[0].invocationId).toBe(inv);
    expect(attemptRows(rows, inv).map(row => [row.provider, row.outcome])).toEqual([
      ['primary', 'failure'], ['fallback', 'success'],
    ]);
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({ provider: 'fallback', outcome: 'selected' }),
    ]);
    expect(h.service.getProviderInfo()).toMatchObject({ name: 'fallback', isFallback: true });
  });

  it('stream reset and failover update observations within the same invocation', async () => {
    const dir = await makeDir();
    const primary: ProviderAdapter = {
      name: 'primary', model: 'model-x',
      call: async () => OK_RESPONSE,
      stream: async function* () {
        yield { type: 'text_delta' as const, delta: 'partial' };
        throw new LLMNetworkError('primary', new Error('connection lost'));
      },
    };
    const h = makeHarness(dir, {
      providers: { primary, fallback: streamOkProvider('fallback') },
      primaryName: 'primary',
      fallbackNames: ['fallback'],
    });
    const observations: InvocationProviderObservation[] = [];
    const chunks = [];
    const observed = h.service.withProviderObserver(fact => observations.push(fact));
    for await (const chunk of observed.stream(CALL)) chunks.push(chunk);

    expect(chunks.map(chunk => chunk.type)).toEqual([
      'text_delta', 'reset', 'provider_failed', 'text_delta', 'done',
    ]);
    expect(observations.map(fact => [fact.name, fact.isFallback])).toEqual([
      ['primary', false], ['fallback', true],
    ]);
    expect(new Set(observations.map(fact => fact.invocationId)).size).toBe(1);
    const rows = await h.readRows();
    const inv = lastInvocationId(rows);
    expect(observations[0].invocationId).toBe(inv);
    expect(selectionRows(rows, inv)).toEqual([
      expect.objectContaining({ provider: 'fallback', outcome: 'selected' }),
    ]);
  });

  it('keeps overlapping stream observations independent when the other invocation is cancelled', async () => {
    const dir = await makeDir();
    const primary: ProviderAdapter = {
      name: 'primary', model: 'model-x',
      call: async () => OK_RESPONSE,
      stream: async function* (options) {
        if (options.messages[0]?.content === 'B') {
          throw new LLMNetworkError('primary', new Error('B primary unavailable'));
        }
        yield { type: 'text_delta' as const, delta: 'A output' };
        yield { type: 'done' as const, stopReason: 'end_turn' };
      },
    };
    const h = makeHarness(dir, {
      providers: { primary, fallback: streamOkProvider('fallback') },
      primaryName: 'primary',
      fallbackNames: ['fallback'],
    });
    const aFacts: InvocationProviderObservation[] = [];
    const bFacts: InvocationProviderObservation[] = [];
    const a = h.service.withProviderObserver(fact => aFacts.push(fact))
      .stream({ messages: [{ role: 'user', content: 'A' }] });
    expect((await a.next()).value).toMatchObject({ type: 'text_delta', delta: 'A output' });

    const b = h.service.withProviderObserver(fact => bFacts.push(fact))
      .stream({ messages: [{ role: 'user', content: 'B' }] });
    expect((await b.next()).value).toMatchObject({ type: 'provider_failed', provider: 'primary' });
    expect((await b.next()).value).toMatchObject({ type: 'text_delta', delta: 'ok' });
    expect(aFacts).toHaveLength(1);
    expect(bFacts).toHaveLength(1);
    expect(aFacts[0]).toMatchObject({ name: 'primary', isFallback: false });
    expect(bFacts[0]).toMatchObject({ name: 'fallback', isFallback: true });
    expect(aFacts[0].invocationId).not.toBe(bFacts[0].invocationId);
    // 全局查询仅保留实例摘要，不再跟随 B 的进行中 fallback。
    expect(h.service.getProviderInfo()).toEqual({ name: 'primary', model: 'model-x', isFallback: false });

    await a.return!();
    expect(bFacts).toHaveLength(1);
    expect(bFacts[0]).toMatchObject({ name: 'fallback', isFallback: true });
    const bRest = [];
    for await (const chunk of b) bRest.push(chunk);
    expect(bRest.map(chunk => chunk.type)).toEqual(['done']);

    const rows = await h.readRows();
    expect(selectionRows(rows, aFacts[0].invocationId)).toEqual([]);
    expect(selectionRows(rows, bFacts[0].invocationId)).toEqual([
      expect.objectContaining({ provider: 'fallback', outcome: 'selected' }),
    ]);
    expect(h.service.getProviderInfo()).toEqual({ name: 'fallback', model: 'model-x', isFallback: true });
  });
});
