/**
 * Phase 2332 Step C: persisted call defaults through the real production chain.
 * Only fetch and the explicitly side-effect-free tool/recovery deliveries are fixtures.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createLLMEventSink } from '../../src/assembly/llm-event-sink.js';
import { toOrchestratorConfig } from '../../src/assembly/llm-orchestrator-config.js';
import { llmOrchestratorConfigSchema } from '../../src/core/llm-configuration/config-schema.js';
import {
  resolveLLMConfig,
  type LLMResolvedConfiguration,
} from '../../src/core/llm-configuration/selection.js';
import { executeStep } from '../../src/core/step-executor/step-executor.js';
import type {
  CompleteLLMResponse,
  RecoveryDelivery,
  ToolResultFact,
  ToolStartedFact,
} from '../../src/core/step-executor/recovery-delivery.js';
import type { StepInput } from '../../src/core/step-executor/types.js';
import { createAuditWriter } from '../../src/foundation/audit/factory.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  createDurableLLMOrchestrator,
  createLLMOrchestrator,
  type DurableOrchestratorConfig,
  type LLMOrchestratorOwner,
} from '../../src/foundation/llm-orchestrator/index.js';
import type { ConfigurationEvidence } from '../../src/foundation/llm-orchestrator/instance-state.js';
import { createProviderInputFactory } from '../../src/foundation/llm-provider/provider-factory.js';
import type { IToolExecutor } from '../../src/foundation/tools/index.js';
import { evidenceResponse } from '../helpers/response-evidence-wire.js';
import { makeExecContext } from '../helpers/exec-context.js';
import { internalsOf } from '../foundation/llm-orchestrator/test-internals.js';
import { createTrackedTempDirSync } from '../utils/temp.js';

const ENTRY_ID = '23320000-0000-4000-8000-000000000001';
const CALL_TEXT = 'P2332-C01-CALL';
const STREAM_TEXT = 'P2332-C01-STREAM';
const FINAL_TEXT = 'P2332-C02-FINAL';
const BEFORE_REOPEN_TEXT = 'P2332-C04-BEFORE';
const AFTER_REOPEN_TEXT = 'P2332-C04-AFTER';

type CaseId = 'C01' | 'C02' | 'C03' | 'C04';
type Writer = ReturnType<typeof createAuditWriter>;
type WireBody = {
  reasoning?: { effort?: unknown };
  input?: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

interface StepObservation {
  label: string;
  outcome: 'returned' | 'threw';
  result?: unknown;
  error?: unknown;
}

interface Observations {
  toolExecutionCount: number;
  responseCommitOrder: string[];
  responseCommits: CompleteLLMResponse[];
  toolStarted: ToolStartedFact[];
  toolResults: ToolResultFact[];
  steps: StepObservation[];
  calls: unknown[];
  [key: string]: unknown;
}

interface CaseContext {
  readonly caseId: CaseId;
  readonly dir: string;
  readonly fs: NodeFileSystem;
  readonly writer: Writer;
  readonly requests: WireBody[];
  readonly observations: Observations;
  readonly extraFiles: Record<string, unknown>;
  readonly owners: Set<LLMOrchestratorOwner>;
  writerDisposed: boolean;
  track<T extends LLMOrchestratorOwner>(owner: T): T;
}

const activeContexts = new Set<CaseContext>();

function makeContext(caseId: CaseId): CaseContext {
  const dir = createTrackedTempDirSync(`chestnut-p2332-${caseId.toLowerCase()}-`);
  const fs = new NodeFileSystem({ baseDir: dir });
  const writer = createAuditWriter(fs, 'audit.tsv');
  const owners = new Set<LLMOrchestratorOwner>();
  const context: CaseContext = {
    caseId,
    dir,
    fs,
    writer,
    owners,
    requests: [],
    observations: {
      toolExecutionCount: 0,
      responseCommitOrder: [],
      responseCommits: [],
      toolStarted: [],
      toolResults: [],
      steps: [],
      calls: [],
    },
    extraFiles: {},
    writerDisposed: false,
    track<T extends LLMOrchestratorOwner>(owner: T): T {
      owners.add(owner);
      return owner;
    },
  };
  activeContexts.add(context);
  return context;
}

async function closeOwner(context: CaseContext, owner: LLMOrchestratorOwner): Promise<void> {
  try {
    await owner.close();
  } finally {
    context.owners.delete(owner);
  }
}

async function cleanupContext(context: CaseContext): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const owner of [...context.owners]) {
    try { await closeOwner(context, owner); } catch (error) { errors.push(error); }
  }
  if (!context.writerDisposed) {
    try { context.writer.dispose?.(); } catch (error) { errors.push(error); }
    context.writerDisposed = true;
  }
  return errors;
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const context of [...activeContexts]) {
    errors.push(...await cleanupContext(context));
    activeContexts.delete(context);
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'P2332 fixture cleanup failed');
});

function writeJson(dir: string, name: string, value: unknown): void {
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
}

function archiveCase(context: CaseContext): void {
  const root = process.env.CHESTNUT_P2332_EVIDENCE_DIR;
  if (!root) return;
  const entries = readdirSync(context.dir);
  mkdirSync(root, { recursive: true });
  const target = join(root, context.caseId);
  mkdirSync(target); // EEXIST is intentional: never overwrite a prior evidence run.
  for (const entry of entries) {
    cpSync(join(context.dir, entry), join(target, entry), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
}

function errorEvidence(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
      ...('code' in error ? { code: (error as Error & { code?: unknown }).code } : {}),
    };
  }
  return { message: String(error) };
}

async function runCase(
  caseId: CaseId,
  body: (context: CaseContext) => Promise<void>,
): Promise<void> {
  const context = makeContext(caseId);
  let failed = false;
  let failure: unknown;
  const recordFailure = (error: unknown) => {
    if (!failed) {
      failed = true;
      failure = error;
    }
  };
  try {
    await body(context);
  } catch (error) {
    recordFailure(error);
  } finally {
    try {
      for (const error of await cleanupContext(context)) recordFailure(error);
      let rows: AuditRecord[] = [];
      try {
        rows = await readRows(context.fs);
      } catch (error) {
        recordFailure(error);
      }
      context.observations.auditRowCount = rows.length;
      writeJson(context.dir, 'audit-rows.json', rows);
      writeJson(context.dir, 'requests.json', context.requests);
      writeJson(context.dir, 'observations.json', context.observations);
      for (const [name, value] of Object.entries(context.extraFiles)) {
        writeJson(context.dir, name, value);
      }
      writeJson(context.dir, 'result.json', {
        caseId,
        passed: !failed,
        ...(failed ? { error: errorEvidence(failure) } : {}),
      });
      archiveCase(context);
    } finally {
      activeContexts.delete(context);
    }
  }
  if (failed) throw failure;
}

function resolvedConfig(caseId: CaseId): LLMResolvedConfiguration {
  const llm = llmOrchestratorConfigSchema.parse({
    primary: {
      entry_id: ENTRY_ID,
      provider_id: 'custom:p2332',
      api_format: 'openai-responses',
      auth_profile: 'api_key',
      api_key: 'p2332-synthetic-key',
      base_url: `https://p2332-${caseId.toLowerCase()}.invalid/v1`,
      model: 'p2332-uncatalogued-model',
      reasoning_effort: 'max',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  });
  const resolved = resolveLLMConfig({ llm });
  expect(resolved.primary.entryId).toBe(ENTRY_ID);
  expect(resolved.primary.callDefaults.reasoningEffort).toBe('max');
  expect(resolved.fallbacks).toEqual([]);
  return resolved;
}

function ephemeralOwner(
  context: CaseContext,
  resolved: LLMResolvedConfiguration,
): LLMOrchestratorOwner {
  const config = toOrchestratorConfig(resolved, {
    events: createLLMEventSink(context.writer, { write: () => undefined }),
    providerFactory: createProviderInputFactory({}, { auditLog: context.writer }),
    lifecycle: { mode: 'ephemeral' },
  });
  expect(config.primary).toMatchObject({
    entryId: ENTRY_ID,
    callDefaults: { reasoningEffort: 'max' },
  });
  return context.track(createLLMOrchestrator(config));
}

function durableConfig(
  context: CaseContext,
  resolved: LLMResolvedConfiguration,
): DurableOrchestratorConfig {
  const entryId = resolved.primary.entryId;
  if (typeof entryId !== 'string') {
    throw new Error('P2332 durable primary requires a persistent entryId');
  }
  const lifecycle = { mode: 'durable', fs: context.fs, stateDir: 'status' } as const;
  const assembled = toOrchestratorConfig(resolved, {
    events: createLLMEventSink(context.writer, { write: () => undefined }),
    providerFactory: createProviderInputFactory({}, { auditLog: context.writer }),
    lifecycle,
  });
  return {
    ...assembled,
    primary: { ...resolved.primary, entryId },
    fallbacks: [],
    lifecycle,
  };
}

function installFetch(
  context: CaseContext,
  respond: (callIndex: number) => Response,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const body = await new Request(input, init).json() as WireBody;
    context.requests.push(body);
    return respond(context.requests.length);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function emptyResponse(): Response {
  const frames = [
    { type: 'response.created', response: { id: 'p2332_empty' } },
    {
      type: 'response.completed',
      response: {
        id: 'p2332_empty',
        status: 'completed',
        output: [],
        usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 },
      },
    },
  ];
  const wire = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(wire, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function readRows(fs: NodeFileSystem): Promise<AuditRecord[]> {
  const reader = createAuditReader(fs, 'audit.tsv');
  const rows: AuditRecord[] = [];
  try {
    for await (const row of reader.read()) rows.push(row);
  } finally {
    reader.close();
  }
  return rows;
}

function col(row: AuditRecord, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function requiredCol(row: AuditRecord, name: string): string {
  const value = col(row, name);
  expect(value, `required audit column ${name}`).toBeTruthy();
  return value!;
}

function payloadOf(row: AuditRecord): Record<string, unknown> {
  return (JSON.parse(requiredCol(row, 'payload')) as { value: Record<string, unknown> }).value;
}

function typeRows(rows: AuditRecord[], type: string): AuditRecord[] {
  return rows.filter(row => row.type === type);
}

function only<T>(values: T[], description: string): T {
  expect(values, description).toHaveLength(1);
  return values[0]!;
}

function requestGroups(rows: AuditRecord[]): Map<string, AuditRecord[]> {
  const groups = new Map<string, AuditRecord[]>();
  for (const row of rows) {
    if (row.type !== 'llm_response_evidence') continue;
    const requestId = requiredCol(row, 'request');
    const group = groups.get(requestId) ?? [];
    group.push(row);
    groups.set(requestId, group);
  }
  return groups;
}

function closeOf(rows: AuditRecord[]): Record<string, unknown> {
  return payloadOf(only(rows.filter(row =>
    col(row, 'layer') === 'lifecycle' && col(row, 'kind') === 'request_closed'), 'request_closed'));
}

function sdkDoneText(rows: AuditRecord[]): string {
  const done = rows.find(row => col(row, 'layer') === 'sdk' && col(row, 'kind') === 'done');
  if (!done) return '';
  const message = payloadOf(done).message as { content?: Array<{ text?: string }> };
  return (message.content ?? []).map(block => block.text ?? '').join('');
}

function bodyBytes(rows: AuditRecord[]): Buffer {
  return Buffer.concat(rows
    .filter(row => col(row, 'layer') === 'transport' && col(row, 'kind') === 'body_chunk')
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

function requestIds(row: AuditRecord): string[] {
  const parsed = JSON.parse(requiredCol(row, 'request_ids')) as unknown;
  expect(Array.isArray(parsed) && parsed.every(value => typeof value === 'string')).toBe(true);
  return parsed as string[];
}

function attemptFor(attempts: AuditRecord[], requestId: string): AuditRecord {
  return only(attempts.filter(row => requestIds(row).includes(requestId)),
    `call_attempt_result for ${requestId}`);
}

interface SuccessfulAudit {
  requestId: string;
  attempt: AuditRecord;
  preparedRevision: string;
  completedRevision: string;
}

function expectSuccessfulAudit(rows: AuditRecord[], text: string): SuccessfulAudit {
  const entry = only([...requestGroups(rows).entries()]
    .map(([requestId, requestRows]) => ({ requestId, requestRows }))
    .filter(candidate => sdkDoneText(candidate.requestRows) === text), `request containing ${text}`);
  expect(closeOf(entry.requestRows)).toMatchObject({ outcome: 'completed', sdkTerminal: true });
  expect(bodyBytes(entry.requestRows).toString('utf8')).toContain(text);

  const attempt = attemptFor(typeRows(rows, 'llm_call_attempt_result'), entry.requestId);
  expect(requiredCol(attempt, 'outcome')).toBe('success');
  expect(requestIds(attempt)).toEqual([entry.requestId]);
  const invocation = requiredCol(attempt, 'invocation');
  const attemptId = requiredCol(attempt, 'attempt');
  const selection = only(typeRows(rows, 'llm_call_selection').filter(row =>
    col(row, 'invocation') === invocation), `selection for ${invocation}`);
  expect(requiredCol(selection, 'outcome')).toBe('selected');
  expect(requiredCol(selection, 'provider_attempt')).toBe(requiredCol(attempt, 'provider_attempt'));

  const measurements = typeRows(rows, 'llm_input_measurement')
    .filter(row => col(row, 'request') === entry.requestId);
  const prepared = only(measurements.filter(row => col(row, 'phase') === 'prepared'), 'prepared meter');
  const completed = only(measurements.filter(row => col(row, 'phase') === 'completed'), 'completed meter');
  for (const measurement of [prepared, completed]) {
    expect(requiredCol(measurement, 'invocation')).toBe(invocation);
    expect(requiredCol(measurement, 'attempt')).toBe(`${attemptId}:request:${entry.requestId}`);
  }
  const preparedRevision = requiredCol(prepared, 'revision');
  const completedRevision = requiredCol(completed, 'revision');
  expect(preparedRevision).not.toBe('none');
  expect(completedRevision).toBe(preparedRevision);
  return { requestId: entry.requestId, attempt, preparedRevision, completedRevision };
}

function primaryRecordedCandidate(evidence: ConfigurationEvidence) {
  expect(evidence.activeViewId).toBeTruthy();
  const view = only(evidence.views.filter(candidate => candidate.viewId === evidence.activeViewId),
    'active configuration view');
  return only(view.candidates.filter(candidate => candidate.role === 'primary'), 'primary candidate');
}

function expectDurableTerminal(
  evidence: ConfigurationEvidence,
  audit: SuccessfulAudit,
): void {
  const prepared = only(evidence.facts.filter(fact =>
    fact.kind === 'request_prepared' && fact.requestIds?.includes(audit.requestId)), 'durable prepared fact');
  expect(prepared.payload?.descriptorRevision).toBe(audit.preparedRevision);
  const success = only(evidence.facts.filter(fact =>
    fact.kind === 'success' && fact.requestIds?.includes(audit.requestId)), 'durable success fact');
  const invocation = only(evidence.invocations.filter(candidate =>
    candidate.invocationId === success.invocationId), 'durable invocation');
  expect(invocation.terminal?.outcome).toBe('completed');
}

function toolDefinitions(): StepInput['tools'] {
  return [{
    name: 'lookup',
    description: 'P2332 synthetic lookup',
    input_schema: { type: 'object', properties: { q: { type: 'string' } } },
  }];
}

async function exerciseToolFlow(
  context: CaseContext,
  owner: LLMOrchestratorOwner,
): Promise<void> {
  const observations = context.observations;
  const execute = vi.fn(async () => {
    observations.toolExecutionCount += 1;
    observations.responseCommitOrder.push('executor');
    return { success: true, content: 'lookup-result' };
  });
  const recovery: RecoveryDelivery = {
    async llmResponseCommitted(fact) {
      observations.responseCommitOrder.push('response');
      observations.responseCommits.push(fact);
    },
    async toolStarted(fact) {
      observations.responseCommitOrder.push('toolStarted');
      observations.toolStarted.push(fact);
    },
    async toolResultCommitted(fact) {
      observations.responseCommitOrder.push('toolResultCommitted');
      observations.toolResults.push(fact);
    },
  };
  const messages: StepInput['messages'] = [{ role: 'user', content: 'perform lookup then answer' }];
  const input: StepInput = {
    messages,
    systemPrompt: '',
    llm: owner,
    tools: toolDefinitions(),
    executor: { execute } as unknown as IToolExecutor,
    ctx: makeExecContext(),
    recovery,
  };
  const step = async (label: string) => {
    try {
      const result = await executeStep(input);
      observations.steps.push({ label, outcome: 'returned', result });
      return result;
    } catch (error) {
      observations.steps.push({ label, outcome: 'threw', error: errorEvidence(error) });
      throw error;
    }
  };

  const first = await step('tool-only');
  expect(first.kind).toBe('continue');
  expect(execute).toHaveBeenCalledTimes(1);
  expect(observations.responseCommits).toHaveLength(1);
  expect(observations.responseCommits[0]!.response.content).toEqual([
    expect.objectContaining({ type: 'tool_use', id: 'call_1|fc_1', name: 'lookup' }),
  ]);
  expect(observations.responseCommits[0]!.response.content
    .some(block => block.type === 'text')).toBe(false);

  if (context.caseId === 'C02') {
    await expect(step('final-text')).resolves.toMatchObject({ kind: 'final', finalText: FINAL_TEXT });
    expect(observations.responseCommitOrder).toEqual([
      'response', 'toolStarted', 'executor', 'toolResultCommitted', 'response',
    ]);
    expect(observations.responseCommits).toHaveLength(2);
  } else {
    await expect(step('empty-after-tool')).rejects.toMatchObject({ code: 'LLM_ALL_PROVIDERS_FAILED' });
    expect(observations.responseCommitOrder).toEqual([
      'response', 'toolStarted', 'executor', 'toolResultCommitted',
    ]);
    expect(observations.responseCommits).toHaveLength(1);
  }
  expect(execute).toHaveBeenCalledTimes(1);
  expect(observations.toolStarted).toHaveLength(1);
  expect(observations.toolResults).toHaveLength(1);
  expect(observations.toolResults[0]!.result).toEqual({ success: true, content: 'lookup-result' });

  const output = context.requests[1]?.input?.find(item =>
    item.type === 'function_call_output' && item.call_id === 'call_1');
  expect(output).toMatchObject({ type: 'function_call_output', call_id: 'call_1', output: 'lookup-result' });
}

describe('Phase 2332 Step C — real call defaults and completion composition', () => {
  it('C01: resolved max reaches call/stream wire and request-linked audit on disk', async () => {
    await runCase('C01', async context => {
      installFetch(context, index => evidenceResponse(
        'openai-responses', 'text', index === 1 ? CALL_TEXT : STREAM_TEXT));
      const resolved = resolvedConfig(context.caseId);
      const owner = ephemeralOwner(context, resolved);

      const called = await owner.call({ messages: [{ role: 'user', content: 'C01 call' }] });
      expect(called.content).toEqual([{ type: 'text', text: CALL_TEXT }]);
      context.observations.calls.push({ kind: 'call', response: called });
      let streamed = '';
      for await (const chunk of owner.stream({ messages: [{ role: 'user', content: 'C01 stream' }] })) {
        if (chunk.type === 'text_delta') streamed += chunk.delta;
      }
      expect(streamed).toBe(STREAM_TEXT);
      context.observations.calls.push({ kind: 'stream', text: streamed });
      expect(context.requests).toHaveLength(2);
      for (const body of context.requests) expect(body.reasoning?.effort).toBe('high');
      await closeOwner(context, owner);

      const rows = await readRows(context.fs);
      expect(requestGroups(rows).size).toBe(2);
      expectSuccessfulAudit(rows, CALL_TEXT);
      expectSuccessfulAudit(rows, STREAM_TEXT);
      expect(typeRows(rows, 'llm_call_attempt_result')).toHaveLength(2);
      expect(typeRows(rows, 'llm_call_selection')).toHaveLength(2);
    });
  });

  it('C02: one tool result is committed and returned through the second real SDK request', async () => {
    await runCase('C02', async context => {
      installFetch(context, index => evidenceResponse(
        'openai-responses', index === 1 ? 'tool' : 'text', index === 1 ? 'lookup-query' : FINAL_TEXT));
      const owner = ephemeralOwner(context, resolvedConfig(context.caseId));
      await exerciseToolFlow(context, owner);
      expect(context.requests).toHaveLength(2);
      for (const body of context.requests) expect(body.reasoning?.effort).toBe('high');
      await closeOwner(context, owner);

      const rows = await readRows(context.fs);
      expect(requestGroups(rows).size).toBe(2);
      const attempts = typeRows(rows, 'llm_call_attempt_result');
      expect(attempts).toHaveLength(2);
      expect(attempts.map(row => col(row, 'outcome'))).toEqual(['success', 'success']);
      const selections = typeRows(rows, 'llm_call_selection');
      expect(selections).toHaveLength(2);
      expect(selections.map(row => col(row, 'outcome'))).toEqual(['selected', 'selected']);
      expectSuccessfulAudit(rows, FINAL_TEXT);
    });
  });

  it('C03: pure empty continuation fails without a second commit, final, or tool execution', async () => {
    await runCase('C03', async context => {
      installFetch(context, index => index === 1
        ? evidenceResponse('openai-responses', 'tool', 'lookup-query')
        : emptyResponse());
      const owner = ephemeralOwner(context, resolvedConfig(context.caseId));
      await exerciseToolFlow(context, owner);
      expect(context.observations.steps.map(step => step.outcome)).toEqual(['returned', 'threw']);
      expect(context.requests).toHaveLength(2);
      await closeOwner(context, owner);

      const rows = await readRows(context.fs);
      const groups = requestGroups(rows);
      expect(groups.size).toBe(2);
      const requestEntries = [...groups.values()];
      expect(closeOf(requestEntries[0]!)).toMatchObject({ outcome: 'completed', sdkTerminal: true });
      // StepExecutor consumes stream(): L1 records the empty terminal, while L2 rejects it.
      expect(closeOf(requestEntries[1]!)).toMatchObject({ outcome: 'completed', sdkTerminal: true });
      expect(sdkDoneText(requestEntries[1]!)).toBe('');
      const attempts = typeRows(rows, 'llm_call_attempt_result');
      expect(attempts).toHaveLength(2);
      expect(attempts.map(row => col(row, 'outcome'))).toEqual(['success', 'failure']);
      const selections = typeRows(rows, 'llm_call_selection');
      expect(selections).toHaveLength(2);
      expect(selections.map(row => col(row, 'outcome'))).toEqual(['selected', 'exhausted']);
      expect(requiredCol(selections[1]!, 'invocation')).toBe(requiredCol(attempts[1]!, 'invocation'));
      expect(requestIds(attempts[1]!)).toEqual([[...groups.keys()][1]!]);
    });
  });

  it('C04: durable reopen retains actual defaults, meter revision, response evidence, and terminals', async () => {
    await runCase('C04', async context => {
      installFetch(context, index => evidenceResponse(
        'openai-responses', 'text', index === 1 ? BEFORE_REOPEN_TEXT : AFTER_REOPEN_TEXT));
      const resolved = resolvedConfig(context.caseId);
      const config = durableConfig(context, resolved);
      expect(config.primary.entryId).toBe(ENTRY_ID);
      const first = context.track(createDurableLLMOrchestrator(config));
      const beforeResponse = await first.call({
        messages: [{ role: 'user', content: 'C04 before reopen' }],
      });
      expect(beforeResponse.content).toEqual([{ type: 'text', text: BEFORE_REOPEN_TEXT }]);
      context.observations.calls.push({ owner: 'before-reopen', response: beforeResponse });

      const beforeSnapshot = internalsOf(first).recoveryController.snapshot();
      const beforeDefaults = primaryRecordedCandidate(beforeSnapshot.configurationEvidence).callDefaults;
      expect(beforeDefaults.reasoningEffort).toBe('max');
      const reopen: Record<string, unknown> = {
        beforeClose: { defaults: beforeDefaults, revision: beforeSnapshot.revision },
      };
      context.extraFiles['reopen.json'] = reopen;
      await closeOwner(context, first);

      const rowsBeforeReopen = await readRows(context.fs);
      const oldAudit = expectSuccessfulAudit(rowsBeforeReopen, BEFORE_REOPEN_TEXT);
      const reopened = context.track(createDurableLLMOrchestrator(config));
      const reopenedSnapshot = internalsOf(reopened).recoveryController.snapshot();
      const reopenedDefaults = primaryRecordedCandidate(reopenedSnapshot.configurationEvidence).callDefaults;
      expect(reopenedDefaults).toEqual(beforeDefaults);
      expect(reopenedDefaults.reasoningEffort).toBe('max');
      reopen.afterReopen = {
        defaults: reopenedDefaults,
        revision: reopenedSnapshot.revision,
        oldRequestId: oldAudit.requestId,
        oldMeterRevision: oldAudit.preparedRevision,
      };

      const afterResponse = await reopened.call({
        messages: [{ role: 'user', content: 'C04 after reopen' }],
      });
      expect(afterResponse.content).toEqual([{ type: 'text', text: AFTER_REOPEN_TEXT }]);
      context.observations.calls.push({ owner: 'after-reopen', response: afterResponse });
      const finalSnapshot = internalsOf(reopened).recoveryController.snapshot();
      await closeOwner(context, reopened);

      expect(context.requests).toHaveLength(2);
      for (const body of context.requests) expect(body.reasoning?.effort).toBe('high');
      const rows = await readRows(context.fs);
      expect(requestGroups(rows).size).toBe(2);
      const oldAfterReopen = expectSuccessfulAudit(rows, BEFORE_REOPEN_TEXT);
      const newAudit = expectSuccessfulAudit(rows, AFTER_REOPEN_TEXT);
      expect(oldAfterReopen.requestId).toBe(oldAudit.requestId);
      expect(oldAfterReopen.attempt).toEqual(oldAudit.attempt);
      expect(newAudit.requestId).not.toBe(oldAudit.requestId);
      expect(newAudit.preparedRevision).toBe(oldAudit.preparedRevision);
      expect(newAudit.completedRevision).toBe(oldAudit.completedRevision);

      const finalEvidence = finalSnapshot.configurationEvidence;
      expect(primaryRecordedCandidate(finalEvidence).callDefaults).toEqual(beforeDefaults);
      expectDurableTerminal(finalEvidence, oldAfterReopen);
      expectDurableTerminal(finalEvidence, newAudit);
      reopen.afterSecondCall = {
        defaults: primaryRecordedCandidate(finalEvidence).callDefaults,
        revision: finalSnapshot.revision,
        newRequestId: newAudit.requestId,
        newMeterRevision: newAudit.preparedRevision,
      };
      context.observations.reopen = reopen;
    });
  });
});
