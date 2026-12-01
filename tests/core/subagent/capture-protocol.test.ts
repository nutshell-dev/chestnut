/**
 * phase 1858 Step H (SA-D7): typed capture 显示协议与边界验证。
 *
 * 根因：getDisplayResult 把 unknown 强转 `{ result?: string }` —— 畸形/异构协议被
 * 静默折叠成 text（`?? text` 兜底掩盖）。
 *
 * 矩阵：
 * ① parseCapturedResult 协议判定（ok / 非对象 / null / 缺 result / result 非 string）
 * ② getDisplayResult 三态（合协议 → 显示值；无 capture → text；畸形 → text 回退、不折叠）
 * ③ run 边界：自定义 resultTool 返回不合协议值 → 登记 audit（不静默）；合协议 → 零登记
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeSubagentRunFs } from '../../helpers/subagent-run-fs.js';
import {
  makeTestAgentAccess,
  makeTestPermissionChecker,
  makeTestPreparedSubagentInput,
} from '../../helpers/agent-access.js';

vi.mock('../../../src/core/agent-executor/loop.js', () => ({
  runReact: vi.fn(),
}));

vi.mock('../../../src/foundation/audit/index.js', () => ({
  createAuditWriter: vi.fn().mockReturnValue({ write: vi.fn(), summary: (s: string) => s, message: (s: string) => s, preview: (s: string) => s }),
  makeTraceId: vi.fn((value: string) => value),
}));

vi.mock('../../../src/foundation/dialog-store/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/foundation/dialog-store/index.js')>()),
  createDialogStore: vi.fn().mockReturnValue({
    save: vi.fn().mockResolvedValue({ blockIndexPersisted: true, assignedBlockIds: [] }),
    load: vi.fn().mockResolvedValue({ source: 'current', session: { messages: [] } }),
  }),
}));

import {
  createDefaultSubagentExecutionRunner,
  getDisplayResult,
  projectSubagentResult,
  runSubagent,
  startSubagent,
} from '../../../src/core/subagent/run.js';
import { createSubagentExecutionStore } from '../../../src/core/subagent/execution-store.js';
import {
  createDoneTool,
  createResultCaptureChannel,
  parseCapturedResult,
} from '../../../src/core/subagent/tools/done.js';
import { SUBAGENT_AUDIT_EVENTS } from '../../../src/core/subagent/audit-events.js';
import { runReact } from '../../../src/core/agent-executor/loop.js';

const runReactMock = vi.mocked(runReact);

describe('phase 1858 Step H: parseCapturedResult 协议判定（SA-D7）', () => {
  it('合协议 { result: string } → ok（附加字段不干扰）', () => {
    expect(parseCapturedResult({ result: 'hello' })).toEqual({ kind: 'ok', value: { result: 'hello' } });
    expect(parseCapturedResult({ result: 'hi', extra: 1 })).toEqual({ kind: 'ok', value: { result: 'hi' } });
  });

  it('非对象（string/number/boolean）→ malformed', () => {
    expect(parseCapturedResult('plain').kind).toBe('malformed');
    expect(parseCapturedResult(42).kind).toBe('malformed');
    expect(parseCapturedResult(true).kind).toBe('malformed');
  });

  it('null / undefined → malformed', () => {
    expect(parseCapturedResult(null).kind).toBe('malformed');
    expect(parseCapturedResult(undefined).kind).toBe('malformed');
  });

  it('缺 result 字段 → malformed（reason 含字段语义）', () => {
    const parsed = parseCapturedResult({ passed: true });
    expect(parsed.kind).toBe('malformed');
    expect((parsed as { reason: string }).reason).toContain('result field must be string');
  });

  it('result 非 string → malformed（不静默当 string 用）', () => {
    expect(parseCapturedResult({ result: 42 }).kind).toBe('malformed');
    expect(parseCapturedResult({ result: null }).kind).toBe('malformed');
    expect(parseCapturedResult({ result: { nested: true } }).kind).toBe('malformed');
  });
});

describe('phase 1858 Step H: getDisplayResult 三态（SA-D7）', () => {
  it('合协议 → 显示 capturedResult.result', () => {
    expect(getDisplayResult('fallback text', { result: 'structured' })).toBe('structured');
  });

  it('无 capture（undefined）→ text', () => {
    expect(getDisplayResult('fallback text', undefined)).toBe('fallback text');
  });

  it('畸形 capture → text 回退（不折叠、不显示畸形值）', () => {
    expect(getDisplayResult('fallback text', { result: 42 })).toBe('fallback text');
    expect(getDisplayResult('fallback text', { passed: true })).toBe('fallback text');
    expect(getDisplayResult('fallback text', 'plain string')).toBe('fallback text');
    expect(getDisplayResult('fallback text', null)).toBe('fallback text');
  });
});

function makeFs() {
  return makeSubagentRunFs();
}

describe('phase 1858 Step H: run 边界登记（SA-D7）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeOptsWithForeignResultTool(foreignCaptured: unknown) {
    const registry = {
      getAll: vi.fn().mockReturnValue([]),
      formatForLLM: vi.fn().mockReturnValue([]),
      has: vi.fn().mockReturnValue(false),
      get: vi.fn((name: string) => (name === 'custom_result' ? { name, capturedResult: foreignCaptured } : undefined)),
    };
    return {
      parentActorId: 'test-parent',
      boundAccess: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      agentId: 'capture-agent',
      clawDir: '/tmp/test',
      fs: makeFs(),
      llm: {} as any,
      registry: registry as any,
      prompt: 'do something',
      systemPrompt: 'system',
      resultDir: '/tmp/test/result-capture',
      syncDir: '/tmp/test/tasks/sync',
      resultTool: 'custom_result',
    };
  }

  it('自定义 resultTool 返回畸形值 → outcome 原样携带 + audit 登记（不静默）', async () => {
    const { createAuditWriter } = await import('../../../src/foundation/audit/index.js');
    const auditRows: unknown[][] = [];
    (createAuditWriter as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      write: vi.fn((event: string, ...cols: unknown[]) => { auditRows.push([event, ...cols]); }),
      summary: (s: string) => s,
      message: (s: string) => s,
      preview: (s: string) => s,
    });
    runReactMock.mockResolvedValue({ finalText: 'text result', stopReason: 'end_turn' });

    const result = await runSubagent(makeOptsWithForeignResultTool({ result: 42 }) as any);

    // 原值保留在 outcome（不丢弃）、显示层回退 text
    expect(result.capturedResult).toEqual({ result: 42 });
    expect(getDisplayResult(result.text, result.capturedResult)).toBe('text result');

    const malformedRows = auditRows.filter((r) => r[0] === SUBAGENT_AUDIT_EVENTS.CAPTURE_PROTOCOL_MALFORMED);
    expect(malformedRows).toHaveLength(1);
    expect(malformedRows[0]).toContain('tool=custom_result');
    expect(String(malformedRows[0].join(' '))).toContain('result field must be string');
  });

  it('自定义 resultTool 返回合协议值 → 零登记 + 显示层用 capturedResult', async () => {
    const { createAuditWriter } = await import('../../../src/foundation/audit/index.js');
    const auditRows: unknown[][] = [];
    (createAuditWriter as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      write: vi.fn((event: string, ...cols: unknown[]) => { auditRows.push([event, ...cols]); }),
      summary: (s: string) => s,
      message: (s: string) => s,
      preview: (s: string) => s,
    });
    runReactMock.mockResolvedValue({ finalText: 'text result', stopReason: 'end_turn' });

    const result = await runSubagent(makeOptsWithForeignResultTool({ result: 'structured' }) as any);

    expect(result.capturedResult).toEqual({ result: 'structured' });
    expect(getDisplayResult(result.text, result.capturedResult)).toBe('structured');
    expect(auditRows.filter((r) => r[0] === SUBAGENT_AUDIT_EVENTS.CAPTURE_PROTOCOL_MALFORMED)).toHaveLength(0);
  });
});

/**
 * Phase 2289 Step B: the public result of a normally completed default driver is
 * the valid captured result (B01-B09). These cases go through the real default
 * runner start/completion boundary; only the LLM loop, audit sink and dialog store
 * remain the pre-existing vi.mock seams.
 */
describe('Phase 2289 Step B: public result projection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeRegistry(customCapture?: unknown) {
    return {
      getAll: vi.fn().mockReturnValue([]),
      formatForLLM: vi.fn().mockReturnValue([]),
      getForProfile: vi.fn().mockReturnValue([]),
      has: vi.fn((name: string) => name === 'done'),
      // bindRunCapture substitutes 'done'; the custom result tool is read directly
      // from the caller registry by the compatibility projection.
      get: vi.fn((name: string) => (
        name === 'custom_result' ? { name, capturedResult: customCapture } : undefined
      )),
      register: vi.fn(),
      replace: vi.fn(),
      unregister: vi.fn(),
      freeze: vi.fn(),
    } as any;
  }

  function makeRunOpts(agentId: string, options?: { customCapture?: unknown; resultTool?: string }) {
    return {
      parentActorId: 'test-parent',
      boundAccess: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      agentId,
      clawDir: '/tmp/test',
      fs: makeFs(),
      llm: {} as any,
      registry: makeRegistry(options?.customCapture),
      prompt: 'do something',
      systemPrompt: 'system',
      resultDir: `/tmp/test/result-${agentId}`,
      syncDir: '/tmp/test/tasks/sync',
      toolsForLLM: [],
      ...(options?.resultTool !== undefined ? { resultTool: options.resultTool } : {}),
    };
  }

  async function runWithDone(agentId: string, text: string, captured: string) {
    runReactMock.mockImplementation(async (input: any) => {
      const done = input.registry.get('done');
      const result = await done.execute({ result: captured }, { requestStop: vi.fn() });
      expect(result.success).toBe(true);
      return { finalText: text, stopReason: 'end_turn' };
    });
    const ref = await startSubagent(makeRunOpts(agentId));
    return ref.completion;
  }

  async function runWithText(agentId: string, text: string) {
    runReactMock.mockResolvedValue({ finalText: text, stopReason: 'end_turn' });
    const ref = await startSubagent(makeRunOpts(agentId));
    return ref.completion;
  }

  async function runWithCustomCapture(agentId: string, text: string, capture: unknown) {
    runReactMock.mockResolvedValue({ finalText: text, stopReason: 'end_turn' });
    const ref = await startSubagent(makeRunOpts(agentId, {
      customCapture: capture,
      resultTool: 'custom_result',
    }));
    return ref.completion;
  }

  async function runWithCustomCaptureDetailed(agentId: string, text: string, capture: unknown) {
    runReactMock.mockResolvedValue({ finalText: text, stopReason: 'end_turn' });
    const opts = makeRunOpts(agentId, {
      customCapture: capture,
      resultTool: 'custom_result',
    });
    const ref = await startSubagent(opts);
    return { outcome: await ref.completion, opts, ref };
  }

  it('B01: a valid default done result becomes the public and persisted outcome content', async () => {
    const fs = makeFs();
    runReactMock.mockImplementation(async (input: any) => {
      const done = input.registry.get('done');
      await done.execute({ result: 'captured reason' }, { requestStop: vi.fn() });
      return { finalText: '', stopReason: 'end_turn' };
    });
    const opts = { ...makeRunOpts('b01'), fs };
    const ref = await startSubagent(opts);
    const outcome = await ref.completion;

    expect(outcome.kind).toBe('completed');
    expect(outcome.content).toBe('captured reason');
    expect(outcome.rawResult).toEqual({ text: '', capturedResult: { result: 'captured reason' } });

    const persisted = JSON.parse(await fs.read('result-b01/execution/attempts/1/outcome.json'));
    expect(persisted).toMatchObject({
      kind: 'completed',
      content: 'captured reason',
      rawResult: { text: '', capturedResult: { result: 'captured reason' } },
    });
  });

  it('B02: capture wins while raw text and projectSubagentResult.text keep the original text', async () => {
    const outcome = await runWithDone('b02', 'supplemental text', 'captured reason');

    expect(outcome.content).toBe('captured reason');
    expect(outcome.rawResult).toMatchObject({ text: 'supplemental text' });
    expect(projectSubagentResult(outcome)).toMatchObject({
      text: 'supplemental text',
      capturedResult: { result: 'captured reason' },
    });
  });

  it('B03: no capture returns the original text verbatim (non-empty and empty)', async () => {
    await expect(runWithText('b03-nonempty', 'plain final text')).resolves.toMatchObject({
      content: 'plain final text',
      rawResult: { text: 'plain final text' },
    });
    await expect(runWithText('b03-empty', '')).resolves.toMatchObject({
      content: '',
      rawResult: { text: '' },
    });
  });

  it('B04: a legal empty or whitespace capture wins over non-empty text without trim/truthy fallback', async () => {
    for (const [agentId, capturedText] of [
      ['b04-empty', ''],
      ['b04-whitespace', ' \n\t '],
    ] as const) {
      const { outcome, opts, ref } = await runWithCustomCaptureDetailed(
        agentId, 'non-empty fallback', { result: capturedText },
      );

      expect(outcome.kind).toBe('completed');
      expect(outcome.content).toBe(capturedText);
      expect(outcome.rawResult).toEqual({
        text: 'non-empty fallback',
        capturedResult: { result: capturedText },
      });

      const persistedPath = `${ref.identity.resultDir}/execution/attempts/1/outcome.json`;
      const persisted = JSON.parse(await opts.fs.read(persistedPath)) as Record<string, any>;
      expect(persisted.kind).toBe('completed');
      expect(persisted.content).toBe(capturedText);
      expect(persisted.rawResult).toEqual({
        text: 'non-empty fallback',
        capturedResult: { result: capturedText },
      });
    }
  });

  it('B04: the default done entry rejects an empty result without writing a capture or requesting stop', async () => {
    const channel = createResultCaptureChannel<{ result: string }>();
    const tool = createDoneTool(channel);
    const requestStop = vi.fn();

    const result = await tool.execute({ result: '' }, { requestStop } as never);

    expect(result).toEqual({
      success: false,
      content: 'done: result is required',
      error: 'missing result',
    });
    expect(channel.get()).toBeUndefined();
    expect(requestStop).not.toHaveBeenCalled();
  });

  it('B05: malformed captures fall back to text, are audited once, and keep the original value', async () => {
    const { createAuditWriter } = await import('../../../src/foundation/audit/index.js');
    const auditRows: unknown[][] = [];
    (createAuditWriter as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      write: vi.fn((event: string, ...cols: unknown[]) => { auditRows.push([event, ...cols]); }),
      summary: (s: string) => s,
      message: (s: string) => s,
      preview: (s: string) => s,
    });

    for (const [label, capture] of [
      ['null', null],
      ['string', 'plain string'],
      ['missing result', { passed: true }],
      ['non-string result', { result: 42 }],
    ] as const) {
      auditRows.length = 0;
      const outcome = await runWithCustomCapture(`b05-${label.replaceAll(' ', '-')}`, 'text fallback', capture);
      expect(outcome.content, label).toBe('text fallback');
      expect(outcome.rawResult, label).toMatchObject({ text: 'text fallback' });
      const malformed = auditRows.filter(row => row[0] === SUBAGENT_AUDIT_EVENTS.CAPTURE_PROTOCOL_MALFORMED);
      expect(malformed, label).toHaveLength(1);
    }

    const legal = await runWithCustomCapture('b05-extra-key', 'text fallback', {
      result: 'structured', extra: { keep: true },
    });
    expect(legal.content).toBe('structured');
    expect(legal.rawResult).toMatchObject({
      capturedResult: { result: 'structured', extra: { keep: true } },
    });
  });

  it('B05: an unserializable capture keeps the owner error path instead of pretending completion', async () => {
    runReactMock.mockResolvedValue({ finalText: 'text', stopReason: 'end_turn' });
    const ref = await startSubagent(makeRunOpts('b05-bigint', {
      customCapture: { result: 10n },
      resultTool: 'custom_result',
    }));
    const outcome = await ref.completion;
    expect(outcome.kind).toBe('failed');
    expect(outcome.content).toContain('serialize a BigInt');
    expect(outcome.cause).toBeInstanceOf(TypeError);
  });

  it('B06: multi-line Unicode and long captures are preserved byte-for-byte', async () => {
    const capture = '第一行\n第二行 ✓\n' + 'x'.repeat(20_000) + '\nEND-2289';
    const outcome = await runWithDone('b06', 'ignored', capture);
    expect(outcome.content).toBe(capture);
    expect(outcome.content.endsWith('\nEND-2289')).toBe(true);
  });

  it('B07: existing custom resultTool follows the same projection', async () => {
    const outcome = await runWithCustomCapture('b07-custom', 'text fallback', { result: 'custom structured' });
    expect(outcome.content).toBe('custom structured');
    expect(outcome.rawResult).toMatchObject({ text: 'text fallback' });
  });

  it('B07: two concurrent default done runs keep independent capture channels', async () => {
    runReactMock.mockImplementation(async (input: any) => {
      const done = input.registry.get('done');
      await done.execute({ result: `result-${input.ctx.clawId}` }, { requestStop: vi.fn() });
      return { finalText: `text-${input.ctx.clawId}`, stopReason: 'end_turn' };
    });

    const [left, right] = await Promise.all([
      startSubagent(makeRunOpts('b07-left')),
      startSubagent(makeRunOpts('b07-right')),
    ]);
    const [leftOutcome, rightOutcome] = await Promise.all([left.completion, right.completion]);

    expect(leftOutcome).toMatchObject({ content: 'result-b07-left', rawResult: { text: 'text-b07-left' } });
    expect(rightOutcome).toMatchObject({ content: 'result-b07-right', rawResult: { text: 'text-b07-right' } });
  });

  it('B09: a new outcome is readable through a new reference without overriding the original text', async () => {
    const opts = makeRunOpts('b09');
    runReactMock.mockResolvedValue({ finalText: 'original text', stopReason: 'end_turn' });
    const ref = await startSubagent(opts);
    const outcome = await ref.completion;
    expect(outcome.content).toBe('original text');

    const store = createSubagentExecutionStore({ fs: opts.fs, resultDir: 'result-b09' });
    const read = await store.read('b09');
    expect(read.kind).toBe('found');
    if (read.kind !== 'found') throw new Error('expected readable outcome');
    expect(read.view.outcome).toMatchObject({
      content: 'original text',
      rawResult: { text: 'original text' },
    });

    const outcomePath = 'result-b09/execution/attempts/1/outcome.json';
    const before = await opts.fs.read(outcomePath);
    const runner = createDefaultSubagentExecutionRunner({
      clawDir: opts.clawDir,
      syncDir: opts.syncDir,
      fs: opts.fs,
      llm: opts.llm,
      registry: opts.registry,
      boundAccess: opts.boundAccess,
      permissionChecker: opts.permissionChecker,
    });
    const opened = await runner.open({ runId: 'b09', resultDir: 'result-b09' });
    expect(opened.kind).toBe('found');
    if (opened.kind !== 'found') throw new Error('expected openable execution');
    expect(opened.view.outcome?.content).toBe('original text');
    expect(await opts.fs.read(outcomePath)).toBe(before);
    const attempts = await opts.fs.list('result-b09/execution/attempts');
    expect(attempts.map(entry => entry.name)).toEqual(['1']);
  });

  it('B09: an already committed legacy outcome keeps its content/raw/hash and is not retried', async () => {
    const fs = makeFs();
    const store = createSubagentExecutionStore({ fs, resultDir: 'result-b09-legacy' });
    const location = { runId: 'b09-legacy', resultDir: 'result-b09-legacy' };
    const prepared = await store.prepareInput(location, makeTestPreparedSubagentInput('legacy run'));
    const claimed = await store.claimAttempt({
      location,
      inputDigest: prepared.document.inputDigest,
      ordinal: 1,
      parentAttemptId: null,
      startBasis: 'start',
    });
    if (claimed.kind !== 'claimed') throw new Error('expected legacy claim');
    await claimed.writer.transition({ state: 'prepared' });
    await claimed.writer.transition({ state: 'running' });
    await claimed.writer.settle({
      kind: 'completed',
      content: '',
      rawResult: { text: '', capturedResult: { result: 'old reason kept as evidence' } },
    });

    const outcomePath = 'result-b09-legacy/execution/attempts/1/outcome.json';
    const before = await fs.read(outcomePath);
    const runner = createDefaultSubagentExecutionRunner({
      clawDir: '/tmp/test',
      syncDir: '/tmp/test/tasks/sync',
      fs,
      llm: {} as never,
      registry: makeRegistry(),
      boundAccess: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
    });
    const opened = await runner.open(location);
    expect(opened.kind).toBe('found');
    if (opened.kind !== 'found') throw new Error('expected legacy execution to open');
    expect(opened.view.outcome).toMatchObject({
      content: '',
      rawResult: { text: '', capturedResult: { result: 'old reason kept as evidence' } },
    });
    expect(await fs.read(outcomePath)).toBe(before);
    const attempts = await fs.list('result-b09-legacy/execution/attempts');
    expect(attempts.map(entry => entry.name)).toEqual(['1']);
    expect(runReactMock).not.toHaveBeenCalled();
  });
});
