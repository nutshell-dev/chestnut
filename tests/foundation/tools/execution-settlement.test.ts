import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import type { ToolResult } from '../../../src/foundation/tool-protocol/index.js';
import { DEFAULT_TOOL_TIMEOUT_MS, TOOL_EXEC_CLEANUP_BUDGET_MS } from '../../../src/foundation/tools/constants.js';
import { cloneExecContext, ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import type { ExecContext, Tool } from '../../../src/foundation/tools/types.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const BOUNDED_TIMEOUT_MS = 20;
const EXECUTE_PROJECTION_TIMEOUT_MS = 10;
const ABORT_RACE_TIMEOUT_MS = 50;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function tool(name: string, execute: Tool['execute'], outputBounds?: Tool['outputBounds']): Tool {
  return {
    name,
    description: `${name} fixture`,
    schema: { type: 'object', properties: { value: { type: 'string' } } },
    readonly: true,
    idempotent: true,
    profiles: ['full'],
    ...(outputBounds ? { outputBounds } : {}),
    execute,
  };
}

const tempDirs: string[] = [];
const audits: ConfirmedAuditLog[] = [];

async function createRealToolFixture(prefix = 'tools-execution-settlement-') {
  const tempDir = await createTrackedTempDir(prefix);
  tempDirs.push(tempDir);
  const fs = new NodeFileSystem({ baseDir: tempDir });
  const workspaceDir = path.join(tempDir, 'clawspace');
  const syncDir = path.join(tempDir, 'tasks/sync');
  await fs.ensureDir('clawspace');
  await fs.ensureDir('tasks/sync');
  await fs.ensureDir('_audit');
  const auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
  const audit = createAuditWriter(auditFs, 'audit.tsv');
  audits.push(audit);
  const auditReader = createAuditReader(auditFs, 'audit.tsv');
  const ctx = new ExecContextImpl({
    access: makeTestAgentAccess(),
    clawId: 'test',
    clawDir: tempDir,
    workspaceDir,
    syncDir,
    profile: 'full',
    fs,
    auditWriter: audit,
  });
  return { tempDir, fs, workspaceDir, syncDir, audit, auditReader, ctx };
}

async function readAudit(reader: ReturnType<typeof createAuditReader>): Promise<AuditRecord[]> {
  const records: AuditRecord[] = [];
  try {
    for await (const record of reader.read()) records.push(record);
  } finally {
    reader.close();
  }
  return records;
}

function failOnlyWrite(fs: NodeFileSystem, shouldFail: (path: string) => boolean, message: string): FileSystem {
  return new Proxy(fs, {
    get(target, property, receiver) {
      if (property === 'writeAtomic') {
        return async (writePath: string, content: string) => {
          if (shouldFail(writePath)) throw new Error(message);
          return target.writeAtomic(writePath, content);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  }) as FileSystem;
}

function artifactDiskPath(ctx: ExecContext, result: ToolResult): string {
  const displayPath = result.metadata?.output?.artifact?.path;
  expect(displayPath).toBeDefined();
  return path.relative(ctx.clawDir, path.resolve(ctx.workspaceDir, displayPath!));
}

afterEach(async () => {
  vi.useRealTimers();
  for (const audit of audits.splice(0)) audit.disposeWithOutcome();
  for (const tempDir of tempDirs.splice(0)) await cleanupTempDir(tempDir);
});

describe('Tools real execution settlement', () => {
  // @verifies Tools-PENDING-SETTLEMENT
  // @verifies Tools-LATE-SETTLEMENT-PERSIST
  // @verifies Tools-EXEC-AUDIT
  it('keeps completion pending through cleanup timeout, then retains the complete late result and timeout cause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const gate = deferred<ToolResult>();
    const raw = `late-body-${'🙂'.repeat(400)}`;
    const registry = new ToolRegistryImpl();
    registry.register(tool('noncooperative', () => gate.promise, {
      maxBytes: 512,
      maxLines: 8,
      artifactKind: 'late',
    }));
    const { fs, auditReader, ctx } = await createRealToolFixture();
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const ref = await executor.begin({ toolName: 'noncooperative', args: {}, ctx, timeoutMs: BOUNDED_TIMEOUT_MS });
    const views: string[] = [];
    ref.observe((view) => views.push(`${view.seq}:${view.state}:${view.cleanup ?? '-'}`));
    let completed = false;
    void ref.completion.then(() => { completed = true; });

    await vi.advanceTimersByTimeAsync(BOUNDED_TIMEOUT_MS + TOOL_EXEC_CLEANUP_BUDGET_MS);
    expect(completed).toBe(false);
    expect(views).toContain('1:stopping:-');
    expect(views.at(-1)).toBe('2:stopping:pending');

    gate.resolve({ success: true, content: raw });
    const final = await ref.completion;
    expect(completed).toBe(true);
    expect(final.actualResult?.content).toBe(raw);
    expect(final.boundedActualResult?.content).toContain('full output saved at');
    expect(final.boundedActualResult?.content).not.toBe(raw);
    expect(final.presentedResult.success).toBe(false);
    expect(final.presentedResult.content).toContain('execution limit');
    expect(final.presentation).toEqual({ kind: 'timeout', reason: { type: 'tool_timeout', ms: BOUNDED_TIMEOUT_MS } });
    expect(final.stopReason).toEqual({ type: 'tool_timeout', ms: BOUNDED_TIMEOUT_MS });
    expect(final.persistence.final).toMatchObject({ kind: 'durable', persisted: true, durable: true });

    const startedPath = `${final.persistence.journalPath}/started.json`;
    const stopPath = `${final.persistence.journalPath}/stop-1.json`;
    expect(new Set([startedPath, stopPath, final.persistence.final.path]).size).toBe(3);
    const started = JSON.parse(await fs.read(startedPath));
    const stopped = JSON.parse(await fs.read(stopPath));
    const journal = JSON.parse(await fs.read(final.persistence.final.path));
    expect(started).toMatchObject({ kind: 'started', toolName: 'noncooperative' });
    expect(stopped).toMatchObject({ kind: 'stop_requested', reason: { type: 'tool_timeout', ms: BOUNDED_TIMEOUT_MS } });
    expect(journal.actualResult.content).toBe(raw);
    expect(journal.boundedActualResult.metadata.output.artifact.path).toBe(
      final.boundedActualResult?.metadata?.output?.artifact?.path,
    );
    expect(journal.presentedResult.content).toContain('execution limit');
    expect(journal.presentedResult).not.toBe('[Circular]');
    expect(await fs.read(artifactDiskPath(ctx, final.boundedActualResult!))).toBe(raw);

    const records = await readAudit(auditReader);
    expect(records.some((record) => record.type === 'tool_execution_cleanup_pending')).toBe(true);
    expect(records.some((record) => record.type === 'tool_exec_race_loser'
      && record.cols.includes('late_result_retained'))).toBe(true);
    const toolExec = records.filter((record) => record.type === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0]?.cols).toContain('cleanup=pending');
  });

  // @verifies Tools-PENDING-SETTLEMENT
  it('keeps the legacy execute projection pending until a noncooperative handler really settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const gate = deferred<ToolResult>();
    const handlerStarted = deferred<void>();
    const registry = new ToolRegistryImpl();
    registry.register(tool('legacy-projection', () => {
      handlerStarted.resolve();
      return gate.promise;
    }));
    const { ctx } = await createRealToolFixture();
    const pending = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS).execute({
      toolName: 'legacy-projection', args: {}, ctx, timeoutMs: EXECUTE_PROJECTION_TIMEOUT_MS,
    });
    let completed = false;
    void pending.then(() => { completed = true; });
    await handlerStarted.promise;

    await vi.advanceTimersByTimeAsync(EXECUTE_PROJECTION_TIMEOUT_MS + TOOL_EXEC_CLEANUP_BUDGET_MS);
    expect(completed).toBe(false);

    gate.resolve({ success: true, content: 'late execute body' });
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');
    expect(completed).toBe(true);
  });

  // @verifies Tools-OUTPUT-DOMAIN-DISK
  it('uses the caller output domain for journals and late/full-output artifacts during a cross-claw read', async () => {
    const caller = await createRealToolFixture('tools-execution-caller-');
    const target = await createRealToolFixture('tools-execution-target-');
    const raw = 'caller-owned-output-'.repeat(100);
    const registry = new ToolRegistryImpl();
    registry.register(tool('cross-read', async () => ({ success: true, content: raw }), {
      maxBytes: 256,
      maxLines: 4,
      artifactKind: 'cross',
    }));
    const ctx = cloneExecContext(caller.ctx, {
      fs: target.fs,
      clawDir: target.tempDir,
      workspaceDir: target.workspaceDir,
      syncDir: target.syncDir,
      toolOutput: {
        fs: caller.fs,
        baseDir: caller.tempDir,
        syncDir: caller.syncDir,
        workspaceDir: caller.workspaceDir,
      },
    });

    const final = await new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS).begin({
      toolName: 'cross-read', args: {}, ctx,
    }).then((ref) => ref.completion);

    expect(await target.fs.list('tasks/sync', { recursive: true })).toEqual([]);
    const callerFiles = await caller.fs.list('tasks/sync', { recursive: true });
    expect(callerFiles.some((entry) => entry.path.includes('tool-executions') && entry.path.endsWith('final.json'))).toBe(true);
    const artifactFiles = callerFiles.filter((entry) => entry.isFile && entry.path.includes('tasks/sync/cross/'));
    expect(artifactFiles).toHaveLength(1);
    expect(final.persistence.journalPath).toContain('tasks/sync/tool-executions/');
    expect(final.boundedActualResult?.metadata?.output?.artifact).toMatchObject({ kind: 'durable' });
    expect(await caller.fs.read(artifactFiles[0]!.path)).toBe(raw);
    expect(JSON.parse(await caller.fs.read(final.persistence.final.path)).actualResult.content).toBe(raw);
  });

  // @verifies Tools-LATE-SETTLEMENT-PERSIST
  // @verifies Tools-EXEC-AUDIT
  it('settles normal, admission-rejected, and thrown executions without confusing their causes', async () => {
    const registry = new ToolRegistryImpl();
    registry.register(tool('normal', async () => ({ success: true, content: 'ordinary body' })));
    registry.register(tool('throws', async () => {
      throw new Error('original boom', { cause: new Error('original root cause') });
    }));
    const { fs, auditReader, ctx } = await createRealToolFixture();
    const executor = new ToolExecutorImpl(registry, WAIT_FOR_DEFAULT_BUDGET_MS);

    const normal = await executor.begin({ toolName: 'normal', args: {}, ctx }).then((ref) => ref.completion);
    expect(normal).toMatchObject({
      outcome: 'completed',
      actualResult: { success: true, content: 'ordinary body' },
      presentedResult: { success: true, content: 'ordinary body' },
      presentation: { kind: 'actual' },
    });
    const normalJournal = JSON.parse(await fs.read(normal.persistence.final.path));
    expect(normalJournal.actualResult).toEqual({ success: true, content: 'ordinary body' });
    expect(normalJournal.actualError).toBeUndefined();
    expect(normalJournal.stopReason).toBeUndefined();

    const rejected = await executor.begin({ toolName: 'normal', args: { value: 3 }, ctx }).then((ref) => ref.completion);
    expect(rejected.outcome).toBe('rejected');
    expect(rejected.presentation).toEqual({ kind: 'rejected', reason: 'invalid_input' });
    expect(rejected.actualResult).toBeUndefined();
    const rejectedJournal = JSON.parse(await fs.read(rejected.persistence.final.path));
    expect(rejectedJournal.presentation).toEqual({ kind: 'rejected', reason: 'invalid_input' });
    expect(rejectedJournal.actualResult).toBeUndefined();
    expect(rejectedJournal.actualError).toBeUndefined();

    const failed = await executor.begin({ toolName: 'throws', args: {}, ctx }).then((ref) => ref.completion);
    expect(failed.outcome).toBe('failed');
    expect(failed.actualError).toMatchObject({
      name: 'Error',
      message: 'original boom',
      cause: 'original root cause',
    });
    expect(failed.presentedResult.content).toContain('original boom');
    expect(failed.presentedResult.content).toContain('original root cause');
    const failedJournal = JSON.parse(await fs.read(failed.persistence.final.path));
    expect(failedJournal.actualError).toMatchObject({ message: 'original boom', cause: 'original root cause' });
    expect(failedJournal.actualResult).toBeUndefined();
    expect(failedJournal.stopReason).toBeUndefined();

    const records = await readAudit(auditReader);
    const toolExec = records.filter((record) => record.type === 'tool_exec');
    expect(toolExec).toHaveLength(2);
    expect(toolExec.find((record) => record.cols.includes('normal'))?.cols).toContain('ok');
    expect(toolExec.find((record) => record.cols.includes('throws'))?.cols).toContain('err');
  });

  it('does not run a tool when the required started journal cannot be persisted', async () => {
    const execute = vi.fn(async () => ({ success: true, content: 'must not run' }));
    const registry = new ToolRegistryImpl();
    registry.register(tool('disk-blocked', execute));
    const fixture = await createRealToolFixture();
    const fs = failOnlyWrite(fixture.fs, (writePath) => writePath.endsWith('/started.json'), 'injected read-only filesystem');
    const ctx = cloneExecContext(fixture.ctx, { fs });

    const ref = await new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS).begin({ toolName: 'disk-blocked', args: {}, ctx });
    const final = await ref.completion;

    expect(execute).not.toHaveBeenCalled();
    expect(final.outcome).toBe('rejected');
    expect(final.presentation.kind).toBe('journal_failed');
    expect(final.presentedResult).toMatchObject({
      success: false,
      error: 'tool_execution_journal_persist_failed',
    });
    expect(final.persistence.started).toMatchObject({ kind: 'failed', persisted: false });
    expect(final.persistence.started?.error).toContain('injected read-only filesystem');
    expect(final.persistence.final).toMatchObject({ kind: 'durable', persisted: true });
  });

  it('returns real output with typed evidence when only the final journal write fails', async () => {
    const registry = new ToolRegistryImpl();
    registry.register(tool('final-write-fails', async () => ({ success: true, content: 'real body' })));
    const fixture = await createRealToolFixture();
    const fs = failOnlyWrite(fixture.fs, (writePath) => writePath.endsWith('/final.json'), 'injected final write failure');
    const ctx = cloneExecContext(fixture.ctx, { fs });

    const final = await new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS).begin({
      toolName: 'final-write-fails', args: {}, ctx,
    }).then((ref) => ref.completion);

    expect(final.actualResult?.content).toBe('real body');
    expect(final.presentedResult).toEqual({ success: true, content: 'real body' });
    expect(final.persistence.final).toMatchObject({ kind: 'failed', persisted: false, durable: false });
    expect(final.persistence.final.error).toContain('injected final write failure');
    expect(JSON.parse(await fixture.fs.read(`${final.persistence.journalPath}/started.json`)).kind).toBe('started');
  });

  // @verifies Tools-LATE-SETTLEMENT-PERSIST
  // @verifies Tools-PENDING-SETTLEMENT
  it('returns a non-durable stop receipt without completing a noncooperative handler', async () => {
    const gate = deferred<ToolResult>();
    const registry = new ToolRegistryImpl();
    registry.register(tool('stop-evidence', () => gate.promise));
    const fixture = await createRealToolFixture();
    const fs = failOnlyWrite(fixture.fs, (writePath) => writePath.includes('/stop-'), 'injected stop journal failure');
    const ctx = cloneExecContext(fixture.ctx, { fs });
    const ref = await new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS).begin({ toolName: 'stop-evidence', args: {}, ctx });
    let completed = false;
    void ref.completion.then(() => { completed = true; });

    const receipt = await ref.requestStop({ type: 'user_abort', cause: 'caller cancelled' });
    expect(receipt).toMatchObject({ accepted: true, state: 'stopping', persisted: false });
    expect(receipt.persistence?.error).toContain('injected stop journal failure');
    expect(completed).toBe(false);

    gate.resolve({ success: true, content: 'finished after stop' });
    const final = await ref.completion;
    expect(final.stopReason).toEqual({ type: 'user_abort', cause: 'caller cancelled' });
    expect(final.persistence.stops[0]).toMatchObject({ persisted: false, durable: false });
    expect(final.actualResult?.content).toBe('finished after stop');
    const journal = JSON.parse(await fixture.fs.read(final.persistence.final.path));
    expect(journal.stopReason).toEqual({ type: 'user_abort', cause: 'caller cancelled' });
    expect(journal.actualResult.content).toBe('finished after stop');
    expect(journal.persistence.stops[0]).toMatchObject({ persisted: false, durable: false });
  });

  // @verifies Tools-ABORT-MERGE
  // @verifies Tools-LATE-SETTLEMENT-PERSIST
  it('retains the first stop cause in both upstream-abort and timeout race orders', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const { fs, ctx } = await createRealToolFixture();

    async function runRace(order: 'upstream-first' | 'timeout-first', toolName: string) {
      const gate = deferred<ToolResult>();
      const abortSeen = deferred<void>();
      const upstream = new AbortController();
      const registry = new ToolRegistryImpl();
      registry.register(tool(toolName, (_args, toolCtx) => {
        toolCtx.signal?.addEventListener('abort', () => abortSeen.resolve(), { once: true });
        return gate.promise;
      }));
      const raceCtx = cloneExecContext(ctx, { signal: upstream.signal });
      const ref = await new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS).begin({
        toolName, args: {}, ctx: raceCtx, timeoutMs: ABORT_RACE_TIMEOUT_MS,
      });
      let completed = false;
      void ref.completion.then(() => { completed = true; });
      const upstreamReason = { type: 'user_abort', message: `stop ${order}` };

      if (order === 'upstream-first') {
        upstream.abort(upstreamReason);
        await abortSeen.promise;
        expect(completed).toBe(false);
        await vi.advanceTimersByTimeAsync(ABORT_RACE_TIMEOUT_MS);
      } else {
        await vi.advanceTimersByTimeAsync(ABORT_RACE_TIMEOUT_MS);
        await abortSeen.promise;
        expect(completed).toBe(false);
        upstream.abort(upstreamReason);
      }
      expect(completed).toBe(false);
      gate.resolve({ success: true, content: `eventual ${order}` });
      const final = await ref.completion;
      expect(final.presentation).toEqual({ kind: 'timeout', reason: { type: 'tool_timeout', ms: ABORT_RACE_TIMEOUT_MS } });
      expect(final.actualResult?.content).toBe(`eventual ${order}`);
      expect(final.presentedResult.content).toContain('execution limit');
      return final;
    }

    const upstreamFirst = await runRace('upstream-first', 'abort-then-timeout');
    expect(upstreamFirst.stopReason).toEqual({ type: 'user_abort', message: 'stop upstream-first' });
    expect(JSON.parse(await fs.read(upstreamFirst.persistence.final.path)).stopReason).toEqual(upstreamFirst.stopReason);

    const timeoutFirst = await runRace('timeout-first', 'timeout-then-abort');
    expect(timeoutFirst.stopReason).toEqual({ type: 'tool_timeout', ms: ABORT_RACE_TIMEOUT_MS });
    expect(JSON.parse(await fs.read(timeoutFirst.persistence.final.path)).stopReason).toEqual(timeoutFirst.stopReason);
  });
});
