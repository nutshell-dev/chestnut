/**
 * Phase 2289 Step D: real async result delivery and disk-recovery acceptance.
 *
 * These cases use the production Runtime -> Summon/Shadow/ATS -> default SubAgent
 * -> done -> result store -> real InboxReader chain. The only supplier replacement
 * is the fixed network response already owned by the inherited-access fixture.
 * D05-D07 are explicit disk-state recovery slices, not process-kill tests.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import {
  fixedText,
  fixedTool,
  InheritedAccessFixture,
  type RootHandle,
} from '../helpers/inherited-access-fixture.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { AtomicWriteResult, FileSystem } from '../../src/foundation/fs/index.js';
import { createInboxReader } from '../../src/foundation/messaging/index.js';
import { createSummonCreationClaimStore } from '../../src/core/summon-system/creation-claim-store.js';
import { createSummonContractExtractPostProcessor } from '../../src/core/summon-system/post-processors/contract-extract.js';
import { AsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../src/core/async-task-system/short-id-index.js';
import { makeTaskSystemDeps } from '../helpers/task-system.js';
import { recoverTasks } from '../../src/core/async-task-system/task-recovery.js';
import {
  writePostProcessInput,
} from '../../src/core/async-task-system/subagent-executor.js';
import {
  createProcessedResultStore,
} from '../../src/core/async-task-system/processed-result-store.js';
import {
  sendResult,
  SENT_MARKER,
} from '../../src/core/async-task-system/result-delivery.js';
import { ExecutionRecordDurabilityError } from '../../src/core/async-task-system/execution-durability.js';
import { TASKS_QUEUES_RESULTS_DIR } from '../../src/core/async-task-system/dirs.js';
import type { ProcessedTaskResult } from '../../src/core/async-task-system/result-delivery-types.js';
import { makeFullTaskId, type SubAgentTask } from '../../src/core/async-task-system/types.js';
import { makeAudit } from '../helpers/audit.js';
import { SUBAGENT_LONG_TIMEOUT_MS, WAIT_FOR_DEFAULT_BUDGET_MS, WAIT_FOR_DEFAULT_POLL_MS } from '../helpers/test-timeouts.js';

const D_RUNNER_TIMEOUT_MS = 60_000;
const D_INBOX_TIMEOUT_MS = 20_000;
const recoveredSystems: AsyncTaskSystem[] = [];

let suiteFixture: InheritedAccessFixture;
let sharedMotion: RootHandle;

beforeAll(async () => {
  suiteFixture = await InheritedAccessFixture.create({ ordinary: false, lifecycle: 'suite' });
  sharedMotion = await suiteFixture.root('motion');
}, D_RUNNER_TIMEOUT_MS);

afterAll(async () => {
  await suiteFixture?.disposeAndFinalize();
}, D_RUNNER_TIMEOUT_MS);

afterEach(async () => {
  await Promise.all(recoveredSystems.splice(0).map(system => system.shutdown(WAIT_FOR_DEFAULT_BUDGET_MS)));
  vi.restoreAllMocks();
}, D_RUNNER_TIMEOUT_MS);

function readJson(filename: string): Record<string, any> {
  return JSON.parse(readFileSync(filename, 'utf8')) as Record<string, any>;
}

function sha256(filename: string): string {
  return createHash('sha256').update(readFileSync(filename)).digest('hex');
}

async function waitForTaskResultAt(
  clawDir: string,
  auditWriter: RootHandle['instances']['auditWriter'],
  fullTaskId: string,
): Promise<{ message: Record<string, any>; parsed: Record<string, any> }> {
  const reader = createInboxReader(new NodeFileSystem({ baseDir: clawDir }), auditWriter, '.');
  expect(await reader.init()).toMatchObject({ kind: 'ready' });
  let found: Record<string, any> | undefined;
  await vi.waitFor(async () => {
    const inbox = await reader.drainAndDeliver();
    if (inbox.kind !== 'complete') throw new Error(`inbox ${inbox.kind}`);
    for (const entry of inbox.entries) {
      const message = entry.message;
      if (message.type !== 'task_result') continue;
      const parsed = JSON.parse(message.content) as Record<string, any>;
      if (parsed.fullTaskId === fullTaskId) {
        found = { message, parsed };
        return;
      }
    }
    throw new Error(`waiting for task_result ${fullTaskId}`);
  }, { timeout: D_INBOX_TIMEOUT_MS, interval: WAIT_FOR_DEFAULT_POLL_MS });
  return found as { message: Record<string, any>; parsed: Record<string, any> };
}

async function waitForTaskResult(
  root: RootHandle,
  fullTaskId: string,
): Promise<{ message: Record<string, any>; parsed: Record<string, any> }> {
  return waitForTaskResultAt(root.clawDir, root.instances.auditWriter, fullTaskId);
}

function expectedFailure(report: string, header: string): string {
  return report.length === 0 ? header : `${header}\n\nTask report:\n${report}`;
}

describe('Phase 2289 Step D: real SubAgent -> Summon -> ATS -> inbox delivery', () => {
  it('D01: a real summoned done refusal reaches postinput/envelope/result.txt/inbox verbatim', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const motion = sharedMotion;
    const childTag = 'd01-refusal-child';
    const report = 'Permission denied.\nNo files changed.';
    fixture.network.script(childTag, [fixedTool('done', { result: report })]);

    await fixture.runRootTurn(motion, 'd01-summon-root', fixedTool('summon', {
      goal: `E2E:${childTag}`,
    }));
    const summoned = await fixture.observation(motion, childTag);
    expect(summoned.outcome).toMatchObject({
      kind: 'completed',
      content: report,
      rawResult: { capturedResult: { result: report } },
    });
    const fullTaskId = summoned.actorId;
    const resultDir = summoned.resultPath;
    const envelopePath = path.join(resultDir, 'result-envelope.json');
    const resultTextPath = path.join(resultDir, 'result.txt');
    const postInputPath = path.join(resultDir, 'post-process-input.json');
    const failedPath = path.join(motion.clawDir, 'tasks', 'queues', 'failed', `${fullTaskId}.json`);

    const delivered = await waitForTaskResult(motion, fullTaskId);
    await vi.waitFor(() => expect(existsSync(failedPath)).toBe(true), {
      timeout: D_INBOX_TIMEOUT_MS, interval: WAIT_FOR_DEFAULT_POLL_MS,
    });

    const postInput = readJson(postInputPath);
    expect(postInput).toEqual({ schema_version: 1, content: report, source_is_error: false });
    const envelope = readJson(envelopePath);
    const expected = expectedFailure(report, 'Summon failed: no contract was created.');
    expect(envelope.schema_version).toBe(2);
    expect(envelope.result).toMatchObject({
      content: expected,
      is_error: true,
      metadata: {
        kind: 'creation_rejected',
        cause: 'no_contract_created',
        sourceError: 'false',
      },
    });
    expect(readFileSync(resultTextPath, 'utf8')).toBe(expected);
    expect(delivered.parsed).toMatchObject({
      fullTaskId,
      result: expected,
      is_error: true,
      metadata: envelope.result.metadata,
      schema_version: 2,
      task_state: 'failed',
    });
    expect(delivered.message.content).toContain('Task report:');
  }, D_RUNNER_TIMEOUT_MS);

  it('D02: a long report survives the summary window in envelope/result.txt/inbox.result', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const motion = sharedMotion;
    const childTag = 'd02-long-child';
    const report = '多行报告\n'.repeat(200) + 'END-2289';
    fixture.network.script(childTag, [fixedTool('done', { result: report })]);

    await fixture.runRootTurn(motion, 'd02-summon-root', fixedTool('summon', {
      goal: `E2E:${childTag}`,
    }));
    const summoned = await fixture.observation(motion, childTag);
    const fullTaskId = summoned.actorId;
    const delivered = await waitForTaskResult(motion, fullTaskId);
    const envelope = readJson(path.join(summoned.resultPath, 'result-envelope.json'));
    const expected = expectedFailure(report, 'Summon failed: no contract was created.');

    expect(envelope.result.content).toBe(expected);
    expect(envelope.result.content.endsWith('END-2289')).toBe(true);
    expect(readFileSync(path.join(summoned.resultPath, 'result.txt'), 'utf8')).toBe(expected);
    expect(delivered.parsed.result).toBe(expected);
    expect(delivered.parsed.result.endsWith('END-2289')).toBe(true);
    // This report fits the v2 inline byte budget: the complete result is delivered.
    expect(delivered.parsed.schema_version).toBe(2);
    expect(delivered.parsed).not.toHaveProperty('resultRef');
    expect(delivered.parsed.is_error).toBe(true);
  }, D_RUNNER_TIMEOUT_MS);

  it('D03: async spawn text and async shadow done are delivered without a Summon wrapper', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const motion = sharedMotion;

    const spawnTag = 'd03-spawn-child';
    const spawnText = 'spawn text result\nwith second line';
    fixture.network.script(spawnTag, [fixedText(spawnText)]);
    await fixture.runRootTurn(motion, 'd03-spawn-root', fixedTool('spawn', {
      intent: `E2E:${spawnTag}`, async: true,
      timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
    }));
    const spawned = await fixture.observation(motion, spawnTag);
    const spawnDelivery = await waitForTaskResult(motion, spawned.actorId);
    expect(spawnDelivery.parsed).toMatchObject({
      fullTaskId: spawned.actorId,
      result: spawnText,
      is_error: false,
    });
    expect(spawnDelivery.parsed.result).not.toContain('Task report:');

    const shadowTag = 'd03-shadow-child';
    const shadowText = 'shadow done result';
    fixture.network.script(shadowTag, [fixedTool('done', { result: shadowText })]);
    await fixture.runRootTurn(motion, 'd03-shadow-root', fixedTool('shadow', {
      task: `E2E:${shadowTag}`, async: true,
      timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
    }));
    const shadowed = await fixture.observation(motion, shadowTag);
    const shadowDelivery = await waitForTaskResult(motion, shadowed.actorId);
    expect(shadowDelivery.parsed).toMatchObject({
      fullTaskId: shadowed.actorId,
      result: shadowText,
      is_error: false,
    });
    expect(shadowDelivery.parsed.result).not.toContain('Task report:');
  }, D_RUNNER_TIMEOUT_MS);
});

async function runRefusalChain(
  fixture: InheritedAccessFixture,
  motion: RootHandle,
  tag: string,
  report: string,
): Promise<{ actorId: string; resultPath: string; outcomePath: string }> {
  fixture.network.script(tag, [fixedTool('done', { result: report })]);
  await fixture.runRootTurn(motion, `${tag}-root`, fixedTool('summon', { goal: `E2E:${tag}` }));
  const summoned = await fixture.observation(motion, tag);
  await waitForTaskResult(motion, summoned.actorId);
  const failedPath = path.join(motion.clawDir, 'tasks', 'queues', 'failed', `${summoned.actorId}.json`);
  await vi.waitFor(() => expect(existsSync(failedPath)).toBe(true), {
    timeout: D_INBOX_TIMEOUT_MS, interval: WAIT_FOR_DEFAULT_POLL_MS,
  });
  if (summoned.outcomePath === undefined) throw new Error('refusal chain has no outcome');
  return { actorId: summoned.actorId, resultPath: summoned.resultPath, outcomePath: summoned.outcomePath };
}

function makeRecoveryRoot(fixture: InheritedAccessFixture, label: string): string {
  const root = path.join(fixture.workspace, 'phase2289-recovery', label);
  for (const dir of ['running', 'pending', 'failed', 'done', 'results']) {
    mkdirSync(path.join(root, 'tasks', 'queues', dir), { recursive: true });
  }
  // A claw root has the Messaging inbox layout even before the first delivery;
  // recovery's "no new message" assertions need an observable empty directory.
  mkdirSync(path.join(root, 'inbox', 'pending'), { recursive: true });
  return root;
}

function copyTaskToRunning(root: string, sourceTaskPath: string, fullTaskId: string, protocol: 'legacy' | 'v2' = 'legacy'): string {
  const destination = path.join(root, 'tasks', 'queues', 'running', `${fullTaskId}.json`);
  const task = readJson(sourceTaskPath);
  if (protocol === 'legacy') { delete task.completionProtocol; delete task.deliveryMode; }
  writeFileSync(destination, JSON.stringify(task));
  return destination;
}

function copyResultFile(root: string, fullTaskId: string, name: string, sourcePath: string): string {
  const destination = path.join(root, 'tasks', 'queues', 'results', fullTaskId, name);
  mkdirSync(path.dirname(destination), { recursive: true });
  cpSync(sourcePath, destination);
  return destination;
}

function recoveryProcessor(fs: NodeFileSystem) {
  const claimStore = createSummonCreationClaimStore({ fs });
  const processor = vi.fn(createSummonContractExtractPostProcessor({
    claimStore,
    contractQuery: { exists: vi.fn(async () => false) },
  }));
  return { claimStore, processor, postProcessors: new Map([['summon-contract-extract', processor]]) };
}

describe('Phase 2289 Step D: empty result and disk-state recovery slices', () => {
  it('D04: empty public text without a capture reaches real ATS/inbox; Summon emits only the fixed header', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const motion = sharedMotion;

    // fixedText('') does not invoke done. This chain proves the public empty
    // content boundary; the legal empty-capture protocol is proven by B04, not
    // by pretending done accepted an empty result.
    const emptyTag = 'd04-empty-spawn';
    fixture.network.script(emptyTag, [fixedText('')]);
    await fixture.runRootTurn(motion, 'd04-empty-root', fixedTool('spawn', {
      intent: `E2E:${emptyTag}`, async: true,
      timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
    }));
    const emptySpawn = await fixture.observation(motion, emptyTag);
    expect(emptySpawn.outcome).toMatchObject({ kind: 'completed', content: '' });
    expect(emptySpawn.outcome!.rawResult).toEqual({ text: '' });

    const spawnResultDir = emptySpawn.resultPath;
    const spawnPostInputPath = path.join(spawnResultDir, 'post-process-input.json');
    const spawnEnvelopePath = path.join(spawnResultDir, 'result-envelope.json');
    const spawnResultTextPath = path.join(spawnResultDir, 'result.txt');
    const emptyDelivery = await waitForTaskResult(motion, emptySpawn.actorId);
    await vi.waitFor(() => expect(existsSync(spawnResultTextPath)).toBe(true), {
      timeout: D_INBOX_TIMEOUT_MS, interval: WAIT_FOR_DEFAULT_POLL_MS,
    });

    expect(readJson(spawnPostInputPath)).toEqual({
      schema_version: 1, content: '', source_is_error: false,
    });
    expect(readJson(spawnEnvelopePath)).toMatchObject({
      schema_version: 2, terminal: 'done', result: { content: '', is_error: false },
    });
    expect(statSync(spawnResultTextPath).size).toBe(0);
    expect(readFileSync(spawnResultTextPath, 'utf8')).toBe('');
    expect(emptyDelivery.parsed).toMatchObject({
      fullTaskId: emptySpawn.actorId, result: '', is_error: false,
    });
    expect(emptyDelivery.parsed.result).toBe('');

    const summonTag = 'd04-empty-summon';
    fixture.network.script(summonTag, [fixedText('')]);
    await fixture.runRootTurn(motion, 'd04-summon-root', fixedTool('summon', { goal: `E2E:${summonTag}` }));
    const summoned = await fixture.observation(motion, summonTag);
    expect(summoned.outcome).toMatchObject({ kind: 'completed', content: '' });
    expect(summoned.outcome!.rawResult).toEqual({ text: '' });

    const summonedDelivery = await waitForTaskResult(motion, summoned.actorId);
    const summonResultTextPath = path.join(summoned.resultPath, 'result.txt');
    await vi.waitFor(() => expect(existsSync(summonResultTextPath)).toBe(true), {
      timeout: D_INBOX_TIMEOUT_MS, interval: WAIT_FOR_DEFAULT_POLL_MS,
    });
    expect(readJson(path.join(summoned.resultPath, 'post-process-input.json'))).toEqual({
      schema_version: 1, content: '', source_is_error: false,
    });
    const header = 'Summon failed: no contract was created.';
    const envelope = readJson(path.join(summoned.resultPath, 'result-envelope.json'));
    expect(envelope.schema_version).toBe(2);
    expect(envelope.result).toEqual({
      content: header,
      is_error: true,
      metadata: { kind: 'creation_rejected', cause: 'no_contract_created', sourceError: 'false' },
    });
    expect(readFileSync(summonResultTextPath, 'utf8')).toBe(header);
    expect(summonedDelivery.parsed).toMatchObject({
      fullTaskId: summoned.actorId,
      result: header,
      is_error: true,
      metadata: { kind: 'creation_rejected', cause: 'no_contract_created', sourceError: 'false' },
    });
    expect(summonedDelivery.parsed.result).not.toContain('Task report');
  }, D_RUNNER_TIMEOUT_MS);
});

describe('Phase 2289/2292 shared real refusal-chain recovery slices', () => {
  const SHARED_RECOVERY_REPORT = 'shared recovery refusal report\nsecond line';
  let sharedSource: { actorId: string; resultPath: string; outcomePath: string };
  let sharedFailedTaskPath: string;

  beforeAll(async () => {
    sharedSource = await runRefusalChain(
      suiteFixture, sharedMotion, 'shared-recovery-source', SHARED_RECOVERY_REPORT,
    );
    sharedFailedTaskPath = path.join(
      sharedMotion.clawDir, 'tasks', 'queues', 'failed', `${sharedSource.actorId}.json`,
    );
  }, D_RUNNER_TIMEOUT_MS);

  it('D05: input-only recovery replays the real processor once, then a sent terminal state never re-runs it', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const report = SHARED_RECOVERY_REPORT;
    const source = sharedSource;
    const failedTaskPath = sharedFailedTaskPath;
    const root = makeRecoveryRoot(fixture, 'd05');
    copyTaskToRunning(root, failedTaskPath, source.actorId);
    copyResultFile(root, source.actorId, 'post-process-input.json',
      path.join(source.resultPath, 'post-process-input.json'));

    const fs = new NodeFileSystem({ baseDir: root });
    const audit = makeAudit();
    const first = recoveryProcessor(fs);
    await recoverTasks({ fs, auditWriter: audit.audit, postProcessors: first.postProcessors });

    const envelopePath = path.join(root, 'tasks', 'queues', 'results', source.actorId, 'result-envelope.json');
    const expected = expectedFailure(report, 'Summon failed: no contract was created.');
    const envelope = readJson(envelopePath);
    expect(envelope).toMatchObject({ content: expected, is_error: true });
    expect(readFileSync(path.join(root, 'tasks', 'queues', 'results', source.actorId, 'result.txt'), 'utf8'))
      .toBe(expected);
    expect(first.processor).toHaveBeenCalledTimes(1);
    const delivered = await waitForTaskResultAt(root, audit.audit, source.actorId);
    expect(delivered.parsed.result).toBe(expected);
    expect(existsSync(path.join(root, 'tasks', 'queues', 'failed', `${source.actorId}.json`))).toBe(true);

    // A second restart sees the sent marker/terminal evidence. Even if the task
    // queue file is present again (crash before move), the processor must not run.
    const envelopeHash = sha256(envelopePath);
    copyTaskToRunning(root, failedTaskPath, source.actorId);
    const secondFs = new NodeFileSystem({ baseDir: root });
    const secondAudit = makeAudit();
    const second = recoveryProcessor(secondFs);
    await recoverTasks({ fs: secondFs, auditWriter: secondAudit.audit, postProcessors: second.postProcessors });
    expect(second.processor).not.toHaveBeenCalled();
    expect(sha256(envelopePath)).toBe(envelopeHash);
    const pendingAfterSecond = await secondFs.list('inbox/pending', { includeDirs: false });
    expect(pendingAfterSecond).toHaveLength(0);
  }, D_RUNNER_TIMEOUT_MS);

  it('D06: a committed envelope without a marker resends byte-identically and never invokes the processor', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const source = sharedSource;
    const failedTaskPath = sharedFailedTaskPath;
    const root = makeRecoveryRoot(fixture, 'd06');
    copyTaskToRunning(root, failedTaskPath, source.actorId, 'v2');
    copyResultFile(root, source.actorId, 'post-process-input.json',
      path.join(source.resultPath, 'post-process-input.json'));
    const envelopePath = copyResultFile(root, source.actorId, 'result-envelope.json',
      path.join(source.resultPath, 'result-envelope.json'));
    const before = sha256(envelopePath);
    expect(existsSync(path.join(root, 'tasks', 'queues', 'results', source.actorId, 'result.txt.sent'))).toBe(false);

    const fs = new NodeFileSystem({ baseDir: root });
    const audit = makeAudit();
    const { processor, postProcessors } = recoveryProcessor(fs);
    const system = new AsyncTaskSystem(root, fs, { ...makeTaskSystemDeps(undefined, fs, root),
      auditWriter: audit.audit, shortIdIndex: new InMemoryShortIdIndex() });
    for (const [name, handler] of postProcessors) system.addPostProcessor(name, handler);
    recoveredSystems.push(system);
    await system.initialize();

    expect(processor).not.toHaveBeenCalled();
    expect(sha256(envelopePath)).toBe(before);
    const envelope = readJson(envelopePath);
    const delivered = await waitForTaskResultAt(root, audit.audit, source.actorId);
    expect(delivered.parsed.result).toBe(envelope.result.content);
    expect(delivered.parsed.is_error).toBe(envelope.result.is_error);
    expect(existsSync(path.join(root, 'tasks', 'queues', 'failed', `${source.actorId}.json`))).toBe(true);

    // A fresh ATS consumes packet submission evidence without repeating execution.
    await system.shutdown(WAIT_FOR_DEFAULT_BUDGET_MS);
    const secondFs = new NodeFileSystem({ baseDir: root });
    const secondAudit = makeAudit();
    const second = recoveryProcessor(secondFs);
    const restarted = new AsyncTaskSystem(root, secondFs, { ...makeTaskSystemDeps(undefined, secondFs, root),
      auditWriter: secondAudit.audit, shortIdIndex: new InMemoryShortIdIndex() });
    for (const [name, handler] of second.postProcessors) restarted.addPostProcessor(name, handler);
    recoveredSystems.push(restarted);
    await restarted.initialize();
    await restarted.shutdown(WAIT_FOR_DEFAULT_BUDGET_MS);
    expect(second.processor).not.toHaveBeenCalled();
    expect(sha256(envelopePath)).toBe(before);
    expect(await secondFs.list('inbox/pending', { includeDirs: false })).toHaveLength(0);
  }, D_RUNNER_TIMEOUT_MS);

  it('D07: an old envelope is replayed byte-identically; input-only uses the current C rule and never reads raw capture', async () => {
    onTestFailed(() => suiteFixture.markFailed());
    const fixture = suiteFixture;
    const report = SHARED_RECOVERY_REPORT;
    const source = sharedSource;
    const failedTaskPath = sharedFailedTaskPath;
    const oldHeader = 'Summon failed: no contract was created.';

    // (a) old envelope + old raw capture companion: replay old bytes only.
    const oldRoot = makeRecoveryRoot(fixture, 'd07-old-envelope');
    copyTaskToRunning(oldRoot, failedTaskPath, source.actorId);
    const oldEnvelope = {
      schema_version: 1,
      content: oldHeader,
      is_error: true,
      metadata: { kind: 'creation_rejected', cause: 'no_contract_created', sourceError: 'false' },
    };
    const oldEnvelopePath = path.join(oldRoot, 'tasks', 'queues', 'results', source.actorId, 'result-envelope.json');
    mkdirSync(path.dirname(oldEnvelopePath), { recursive: true });
    writeFileSync(oldEnvelopePath, JSON.stringify(oldEnvelope));
    const rawOutcomePath = copyResultFile(oldRoot, source.actorId, 'execution/attempts/1/outcome.json', source.outcomePath);
    const oldBytes = sha256(oldEnvelopePath);
    const rawBytes = sha256(rawOutcomePath);
    const oldFs = new NodeFileSystem({ baseDir: oldRoot });
    const oldAudit = makeAudit();
    const oldProcessor = recoveryProcessor(oldFs);
    await recoverTasks({ fs: oldFs, auditWriter: oldAudit.audit, postProcessors: oldProcessor.postProcessors });
    expect(oldProcessor.processor).not.toHaveBeenCalled();
    expect(sha256(oldEnvelopePath)).toBe(oldBytes);
    expect(sha256(rawOutcomePath)).toBe(rawBytes);
    const oldDelivery = await waitForTaskResultAt(oldRoot, oldAudit.audit, source.actorId);
    expect(oldDelivery.parsed.result).toBe(oldHeader);
    expect(oldDelivery.parsed.result).not.toContain(report);

    // (b) input-only non-empty content takes the current C first-processing rule.
    const inputRoot = makeRecoveryRoot(fixture, 'd07-input-nonempty');
    copyTaskToRunning(inputRoot, failedTaskPath, source.actorId);
    copyResultFile(inputRoot, source.actorId, 'post-process-input.json',
      path.join(source.resultPath, 'post-process-input.json'));
    const inputFs = new NodeFileSystem({ baseDir: inputRoot });
    const inputAudit = makeAudit();
    const inputProcessor = recoveryProcessor(inputFs);
    await recoverTasks({ fs: inputFs, auditWriter: inputAudit.audit, postProcessors: inputProcessor.postProcessors });
    const expected = expectedFailure(report, oldHeader);
    expect(readJson(path.join(inputRoot, 'tasks', 'queues', 'results', source.actorId, 'result-envelope.json')).content)
      .toBe(expected);
    const inputDelivery = await waitForTaskResultAt(inputRoot, inputAudit.audit, source.actorId);
    expect(inputDelivery.parsed.result).toBe(expected);

    // (c) input-only empty content keeps only the fixed header.
    const emptyRoot = makeRecoveryRoot(fixture, 'd07-input-empty');
    copyTaskToRunning(emptyRoot, failedTaskPath, source.actorId);
    const emptyInputPath = path.join(emptyRoot, 'tasks', 'queues', 'results', source.actorId, 'post-process-input.json');
    mkdirSync(path.dirname(emptyInputPath), { recursive: true });
    writeFileSync(emptyInputPath, JSON.stringify({ schema_version: 1, content: '', source_is_error: false }));
    const emptyFs = new NodeFileSystem({ baseDir: emptyRoot });
    const emptyAudit = makeAudit();
    const emptyProcessor = recoveryProcessor(emptyFs);
    await recoverTasks({ fs: emptyFs, auditWriter: emptyAudit.audit, postProcessors: emptyProcessor.postProcessors });
    expect(readJson(path.join(emptyRoot, 'tasks', 'queues', 'results', source.actorId, 'result-envelope.json')).content)
      .toBe(oldHeader);
    const emptyDelivery = await waitForTaskResultAt(emptyRoot, emptyAudit.audit, source.actorId);
    expect(emptyDelivery.parsed.result).toBe(oldHeader);
    expect(emptyDelivery.parsed.result).not.toContain('Task report');
  }, D_RUNNER_TIMEOUT_MS);

  /**
   * Phase 2292 Step E: real-disk, real-inbox composition of the three durability
   * gates. Non-durable receipts are injected only AFTER the real write committed
   * the file; sync failures are exact-path errors on a fresh NodeFileSystem.
   * These are disk-state recovery slices, not power-loss or process-kill tests.
   */
  type StepEResource = 'I' | 'E' | 'M';
  type StepEReceiptKind = 'limited' | 'unknown';

  const STEP_E_RECEIPT_KINDS: StepEReceiptKind[] = ['limited', 'unknown'];

  function stepEReceipt(kind: StepEReceiptKind, path: string): AtomicWriteResult {
    return {
      kind: kind === 'limited' ? 'committed_platform_limited' : 'committed_durability_unknown',
      error: Object.assign(new Error(`phase2292 ${kind} receipt for ${path}`), {
        code: kind === 'limited' ? 'EINVAL' : 'EIO',
        errno: kind === 'limited' ? -22 : -5,
        syscall: 'fsync',
        path,
        dest: path,
      }),
    };
  }

  function stepESyncError(kind: StepEReceiptKind, path: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`phase2292 ${kind} sync failure at ${path}`), {
      code: 'EIO',
      errno: -5,
      syscall: 'fsync',
      path,
    });
  }

  function injectStepEReceipt(fs: NodeFileSystem, target: string, receipt: AtomicWriteResult): void {
    const realWrite = fs.writeAtomic.bind(fs);
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (filePath: string, content: string) => {
      const result = await realWrite(filePath, content);
      return filePath === target ? receipt : result;
    });
  }

  function injectStepESyncFailure(fs: NodeFileSystem, target: string, error: NodeJS.ErrnoException): void {
    const realSync = fs.syncSync.bind(fs);
    vi.spyOn(fs, 'syncSync').mockImplementation((filePath: string) => {
      if (filePath === target) throw error;
      realSync(filePath);
    });
  }

  function historicalEnvelopeFromSource(resultPath: string): ProcessedTaskResult {
    const authority = readJson(path.join(resultPath, 'result-envelope.json'));
    expect(authority.schema_version).toBe(2);
    const disk = authority.result;
    expect(disk.content).toEqual(expect.any(String));
    expect(disk.is_error).toEqual(expect.any(Boolean));
    // Explicit historical fixture: only the payload is encoded as the old v1 contract.
    return {
      schema_version: 1,
      content: disk.content as string,
      isError: disk.is_error as boolean,
      ...(disk.metadata !== undefined ? { metadata: disk.metadata as Record<string, string> } : {}),
    };
  }

  function readRunningTask(root: string, fullTaskId: string): SubAgentTask {
    return readJson(path.join(root, 'tasks', 'queues', 'running', `${fullTaskId}.json`)) as unknown as SubAgentTask;
  }

  async function drainRealInbox(root: string, auditWriter: RootHandle['instances']['auditWriter']) {
    const reader = createInboxReader(new NodeFileSystem({ baseDir: root }), auditWriter, '.');
    const initialized = await reader.init();
    expect(initialized).toMatchObject({ kind: 'ready' });
    const drained = await reader.drainAndDeliver();
    expect(drained.kind).toBe('complete');
    return drained.kind === 'complete' ? drained.entries : [];
  }

  for (const kind of STEP_E_RECEIPT_KINDS) {
    it(`P2292-I ${kind}: real input write is non-durable, next-FS file sync fails, third FS processes once`, async () => {
      onTestFailed(() => suiteFixture.markFailed());
      const fixture = suiteFixture;
      const report = SHARED_RECOVERY_REPORT;
      const source = sharedSource;
      const failedTaskPath = sharedFailedTaskPath;
      const root = makeRecoveryRoot(fixture, `p2292-i-${kind}`);
      copyTaskToRunning(root, failedTaskPath, source.actorId);

      const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${source.actorId}`;
      const inputPath = `${resultDir}/post-process-input.json`;
      const firstFs = new NodeFileSystem({ baseDir: root });
      const firstAudit = makeAudit();
      injectStepEReceipt(firstFs, inputPath, stepEReceipt(kind, inputPath));
      let typed: unknown;
      try {
        await writePostProcessInput(firstFs, resultDir, report, false);
      } catch (err) {
        typed = err;
      }
      expect(typed).toBeInstanceOf(ExecutionRecordDurabilityError);
      expect(typed).toMatchObject({
        location: { kind: 'post_process_input', path: inputPath },
        stage: 'write_receipt',
        receipt: { kind: kind === 'limited' ? 'committed_platform_limited' : 'committed_durability_unknown' },
      });
      expect(firstAudit.events).toHaveLength(0);
      const inputBytes = readFileSync(path.join(root, inputPath), 'utf8');
      expect(JSON.parse(inputBytes)).toEqual({ schema_version: 1, content: report, source_is_error: false });

      const secondFs = new NodeFileSystem({ baseDir: root });
      const secondAudit = makeAudit();
      injectStepESyncFailure(secondFs, inputPath, stepESyncError(kind, inputPath));
      const secondProcessor = recoveryProcessor(secondFs);
      await recoverTasks({ fs: secondFs, auditWriter: secondAudit.audit, postProcessors: secondProcessor.postProcessors });
      expect(secondProcessor.processor).not.toHaveBeenCalled();
      expect(await secondFs.list('inbox/pending', { includeDirs: false })).toHaveLength(0);
      expect(existsSync(path.join(root, 'tasks', 'queues', 'running', `${source.actorId}.json`))).toBe(true);
      expect(readFileSync(path.join(root, inputPath), 'utf8')).toBe(inputBytes);
      expect(secondAudit.events.some(row => row.some(col => String(col).includes('post_process_input_durability_failed')))).toBe(true);

      const thirdFs = new NodeFileSystem({ baseDir: root });
      const thirdAudit = makeAudit();
      const thirdProcessor = recoveryProcessor(thirdFs);
      await recoverTasks({ fs: thirdFs, auditWriter: thirdAudit.audit, postProcessors: thirdProcessor.postProcessors });
      expect(thirdProcessor.processor).toHaveBeenCalledTimes(1);
      expect(readFileSync(path.join(root, inputPath), 'utf8')).toBe(inputBytes);
      const delivered = await waitForTaskResultAt(root, thirdAudit.audit, source.actorId);
      const expected = expectedFailure(report, 'Summon failed: no contract was created.');
      expect(delivered.parsed).toMatchObject({
        fullTaskId: source.actorId,
        result: expected,
        is_error: true,
        metadata: { kind: 'creation_rejected', cause: 'no_contract_created', sourceError: 'false' },
      });
      expect(existsSync(path.join(root, 'tasks', 'queues', 'failed', `${source.actorId}.json`))).toBe(true);
    }, D_RUNNER_TIMEOUT_MS);

    it(`P2292-E ${kind}: real envelope write is non-durable, next-FS parent sync fails, third FS reuses bytes`, async () => {
      onTestFailed(() => suiteFixture.markFailed());
      const fixture = suiteFixture;
      const source = sharedSource;
      const failedTaskPath = sharedFailedTaskPath;
      const root = makeRecoveryRoot(fixture, `p2292-e-${kind}`);
      copyTaskToRunning(root, failedTaskPath, source.actorId);
      copyResultFile(root, source.actorId, 'post-process-input.json',
        path.join(source.resultPath, 'post-process-input.json'));
      const envelope = historicalEnvelopeFromSource(source.resultPath);
      const taskId = makeFullTaskId(source.actorId);
      const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${source.actorId}`;
      const envelopePath = `${resultDir}/result-envelope.json`;

      const firstFs = new NodeFileSystem({ baseDir: root });
      const firstAudit = makeAudit();
      injectStepEReceipt(firstFs, envelopePath, stepEReceipt(kind, envelopePath));
      const store = createProcessedResultStore(firstFs);
      let typed: unknown;
      try {
        await store.commit(taskId, envelope);
      } catch (err) {
        typed = err;
      }
      expect(typed).toBeInstanceOf(ExecutionRecordDurabilityError);
      expect(typed).toMatchObject({
        location: { kind: 'result_envelope', path: envelopePath },
        stage: 'write_receipt',
        receipt: { kind: kind === 'limited' ? 'committed_platform_limited' : 'committed_durability_unknown' },
      });
      expect(existsSync(path.join(root, envelopePath))).toBe(true);
      const envelopeBytes = readFileSync(path.join(root, envelopePath), 'utf8');
      const envelopeMtime = statSync(path.join(root, envelopePath)).mtimeMs;

      const secondFs = new NodeFileSystem({ baseDir: root });
      const secondAudit = makeAudit();
      injectStepESyncFailure(secondFs, resultDir, stepESyncError(kind, resultDir));
      const secondProcessor = recoveryProcessor(secondFs);
      await recoverTasks({ fs: secondFs, auditWriter: secondAudit.audit, postProcessors: secondProcessor.postProcessors });
      expect(secondProcessor.processor).not.toHaveBeenCalled();
      expect(await secondFs.list('inbox/pending', { includeDirs: false })).toHaveLength(0);
      expect(existsSync(path.join(root, 'tasks', 'queues', 'running', `${source.actorId}.json`))).toBe(true);
      expect(readFileSync(path.join(root, envelopePath), 'utf8')).toBe(envelopeBytes);
      expect(statSync(path.join(root, envelopePath)).mtimeMs).toBe(envelopeMtime);
      expect(secondAudit.events.some(row => row.some(col => String(col).includes('envelope_read_failed')))).toBe(true);

      const thirdFs = new NodeFileSystem({ baseDir: root });
      const thirdAudit = makeAudit();
      const thirdWrite = vi.spyOn(thirdFs, 'writeAtomic');
      const thirdProcessor = recoveryProcessor(thirdFs);
      await recoverTasks({ fs: thirdFs, auditWriter: thirdAudit.audit, postProcessors: thirdProcessor.postProcessors });
      expect(thirdProcessor.processor).not.toHaveBeenCalled();
      expect(thirdWrite.mock.calls.filter(([p]) => p === envelopePath)).toHaveLength(0);
      expect(readFileSync(path.join(root, envelopePath), 'utf8')).toBe(envelopeBytes);
      expect(statSync(path.join(root, envelopePath)).mtimeMs).toBe(envelopeMtime);
      const delivered = await waitForTaskResultAt(root, thirdAudit.audit, source.actorId);
      expect(delivered.parsed.result).toBe(envelope.content);
      expect(delivered.parsed.is_error).toBe(envelope.isError);
      expect(existsSync(path.join(root, 'tasks', 'queues', 'failed', `${source.actorId}.json`))).toBe(true);
    }, D_RUNNER_TIMEOUT_MS);

    it(`P2292-M ${kind}: real inbox succeeds, real marker write is non-durable, next-FS marker sync fails, third FS only settles`, async () => {
      onTestFailed(() => suiteFixture.markFailed());
      const fixture = suiteFixture;
      const source = sharedSource;
      const failedTaskPath = sharedFailedTaskPath;
      const root = makeRecoveryRoot(fixture, `p2292-m-${kind}`);
      copyTaskToRunning(root, failedTaskPath, source.actorId);
      copyResultFile(root, source.actorId, 'post-process-input.json',
        path.join(source.resultPath, 'post-process-input.json'));
      const envelope = historicalEnvelopeFromSource(source.resultPath);
      const historicalPath = path.join(root, TASKS_QUEUES_RESULTS_DIR, source.actorId, 'result-envelope.json');
      writeFileSync(historicalPath, JSON.stringify({ schema_version: 1, content: envelope.content,
        is_error: envelope.isError, metadata: envelope.metadata }));
      const task = readRunningTask(root, source.actorId);
      const taskId = makeFullTaskId(source.actorId);
      const resultDir = `${TASKS_QUEUES_RESULTS_DIR}/${source.actorId}`;
      const markerPath = SENT_MARKER(taskId);
      const envelopePath = `${resultDir}/result-envelope.json`;
      expect(markerPath).toBe(`${resultDir}/result.txt.sent`);

      const firstFs = new NodeFileSystem({ baseDir: root });
      const firstAudit = makeAudit();
      injectStepEReceipt(firstFs, markerPath, stepEReceipt(kind, markerPath));
      const evidence = await sendResult(firstFs, firstAudit.audit, task, envelope);
      expect(evidence).toEqual({ kind: 'delivered', atLeastOnceWindow: true });
      expect(existsSync(path.join(root, markerPath))).toBe(true);
      expect(firstAudit.events.some(row => row.some(col => String(col).includes('sent_marker_persist_failed')))).toBe(true);
      const firstInbox = await drainRealInbox(root, firstAudit.audit);
      expect(firstInbox.filter(entry => entry.message.type === 'task_result')).toHaveLength(1);
      const envelopeBytes = readFileSync(path.join(root, envelopePath), 'utf8');
      const markerBytes = readFileSync(path.join(root, markerPath), 'utf8');
      const envelopeMtime = statSync(path.join(root, envelopePath)).mtimeMs;
      const markerMtime = statSync(path.join(root, markerPath)).mtimeMs;

      const secondFs = new NodeFileSystem({ baseDir: root });
      const secondAudit = makeAudit();
      injectStepESyncFailure(secondFs, markerPath, stepESyncError(kind, markerPath));
      const secondProcessor = recoveryProcessor(secondFs);
      await recoverTasks({ fs: secondFs, auditWriter: secondAudit.audit, postProcessors: secondProcessor.postProcessors });
      expect(secondProcessor.processor).not.toHaveBeenCalled();
      expect(await secondFs.list('inbox/pending', { includeDirs: false })).toHaveLength(0);
      expect(existsSync(path.join(root, 'tasks', 'queues', 'running', `${source.actorId}.json`))).toBe(true);
      expect(readFileSync(path.join(root, envelopePath), 'utf8')).toBe(envelopeBytes);
      expect(readFileSync(path.join(root, markerPath), 'utf8')).toBe(markerBytes);
      expect(statSync(path.join(root, envelopePath)).mtimeMs).toBe(envelopeMtime);
      expect(statSync(path.join(root, markerPath)).mtimeMs).toBe(markerMtime);
      expect(secondAudit.events.some(row => row.some(col => String(col).includes('sent_marker_durability_failed')))).toBe(true);

      const thirdFs = new NodeFileSystem({ baseDir: root });
      const thirdAudit = makeAudit();
      const thirdProcessor = recoveryProcessor(thirdFs);
      await recoverTasks({ fs: thirdFs, auditWriter: thirdAudit.audit, postProcessors: thirdProcessor.postProcessors });
      expect(thirdProcessor.processor).not.toHaveBeenCalled();
      expect(await thirdFs.list('inbox/pending', { includeDirs: false })).toHaveLength(0);
      expect(readFileSync(path.join(root, envelopePath), 'utf8')).toBe(envelopeBytes);
      expect(readFileSync(path.join(root, markerPath), 'utf8')).toBe(markerBytes);
      expect(statSync(path.join(root, envelopePath)).mtimeMs).toBe(envelopeMtime);
      expect(statSync(path.join(root, markerPath)).mtimeMs).toBe(markerMtime);
      expect(existsSync(path.join(root, 'tasks', 'queues', 'failed', `${source.actorId}.json`))).toBe(true);
      expect(existsSync(path.join(root, 'tasks', 'queues', 'running', `${source.actorId}.json`))).toBe(false);
    }, D_RUNNER_TIMEOUT_MS);
  }
});
