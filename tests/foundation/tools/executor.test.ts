import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  PROCESS_EXEC_GROUP_KILL_CONFIRM_MS,
  PROCESS_EXEC_SIGKILL_GRACE_MS,
} from '../../../src/foundation/process-exec/constants.js';
import type { Tool } from '../../../src/foundation/tool-protocol/index.js';
import { DEFAULT_TOOL_TIMEOUT_MS, TOOL_EXEC_CLEANUP_BUDGET_MS } from '../../../src/foundation/tools/constants.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { SUBAGENT_SHORT_TIMEOUT_MS, WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const HALF_CLEANUP_BUDGET_MS = Math.floor(TOOL_EXEC_CLEANUP_BUDGET_MS / 2);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('ToolExecutor timeout cleanup barrier (phase 1269 Step D)', () => {
  let registry: ToolRegistryImpl;
  let tempDir: string;
  let fs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let auditReader: ReturnType<typeof createAuditReader>;
  let ctx: ExecContextImpl;

  beforeEach(async () => {
    registry = new ToolRegistryImpl();
    tempDir = await createTrackedTempDir('tools-executor-settlement-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    await fs.ensureDir('clawspace');
    await fs.ensureDir('tasks/sync');
    await fs.ensureDir('_audit');
    const auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
    auditReader = createAuditReader(auditFs, 'audit.tsv');
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks/sync'),
      profile: 'full',
      fs,
      auditWriter: audit,
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  async function readAudit(): Promise<AuditRecord[]> {
    const records: AuditRecord[] = [];
    try {
      for await (const record of auditReader.read()) records.push(record);
    } finally {
      auditReader.close();
    }
    return records;
  }

  it('cleanup budget covers L1 worst-case exec termination (constant relationship lock)', () => {
    expect(TOOL_EXEC_CLEANUP_BUDGET_MS).toBeGreaterThanOrEqual(
      PROCESS_EXEC_SIGKILL_GRACE_MS + PROCESS_EXEC_GROUP_KILL_CONFIRM_MS,
    );
  });

  // @verifies Tools-PENDING-SETTLEMENT
  // @verifies Tools-EXEC-AUDIT
  // @verifies Tools-TIMEOUT-PRIORITY
  it('timeout → abort → real settlement: order preserved, timeout result kept (反向 1/4)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const abortSeen = deferred();
    const allowCleanup = deferred();
    const events: string[] = [];
    const tool: Tool = {
      name: 'exec-like',
      description: 'settles after the cleanup gate opens',
      schema: { type: 'object' },
      readonly: false,
      idempotent: false,
      execute: async (_args, toolCtx) => {
        await new Promise<void>((resolve) => {
          toolCtx.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        events.push('abort_received');
        abortSeen.resolve();
        await allowCleanup.promise;
        events.push('cleanup_done');
        return { success: true, content: 'late success' };
      },
    };
    registry.register(tool);
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const ref = await executor.begin({
      toolName: 'exec-like', args: {}, ctx, timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    });
    let settled = false;
    void ref.completion.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(SUBAGENT_SHORT_TIMEOUT_MS);
    await abortSeen.promise;
    await vi.advanceTimersByTimeAsync(HALF_CLEANUP_BUDGET_MS);

    expect(settled).toBe(false);
    expect(events).toEqual(['abort_received']);

    allowCleanup.resolve();
    const final = await ref.completion;
    expect(events).toEqual(['abort_received', 'cleanup_done']);
    expect(final.presentedResult.success).toBe(false);
    expect(final.presentedResult.content).toContain('execution limit');
    expect(final.presentedResult.content).not.toContain('late success');

    const records = await readAudit();
    const toolExec = records.filter((record) => record.type === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0]?.cols).toContain('exec-like');
    expect(toolExec[0]?.cols).toContain('cleanup=settled');
    expect(toolExec[0]?.cols).toContain(`elapsed_ms=${SUBAGENT_SHORT_TIMEOUT_MS + HALF_CLEANUP_BUDGET_MS}`);
    expect(toolExec[0]?.cols).toContain(`summary=${audit.message(final.presentedResult.content)}`);
    const losers = records.filter((record) => record.type === 'tool_exec_race_loser');
    expect(losers).toHaveLength(1);
    expect(losers[0]?.cols).toContain('ok');
    expect(losers[0]?.cols).toContain('context=execution_after_timeout');
    expect(losers[0]?.cols).toContain('late_result_retained');
  });

  // @verifies Tools-PENDING-SETTLEMENT
  // @verifies Tools-EXEC-AUDIT
  it('abort-ignoring tool stays stopping after cleanup budget until its real late settlement (反向 3)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const release = deferred();
    const tool: Tool = {
      name: 'stubborn',
      description: 'ignores abort until the test gate opens',
      schema: { type: 'object' },
      readonly: true,
      idempotent: true,
      execute: async () => {
        await release.promise;
        return { success: true, content: 'eventual real output' };
      },
    };
    registry.register(tool);
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const start = Date.now();
    const ref = await executor.begin({
      toolName: 'stubborn', args: {}, ctx, timeoutMs: SUBAGENT_SHORT_TIMEOUT_MS,
    });
    let settled = false;
    void ref.completion.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(SUBAGENT_SHORT_TIMEOUT_MS + TOOL_EXEC_CLEANUP_BUDGET_MS);

    expect(settled).toBe(false);
    const pendingRecords = await readAudit();
    expect(pendingRecords.some((record) => record.type === 'tool_execution_cleanup_pending')).toBe(true);
    expect(pendingRecords.filter((record) => record.type === 'tool_exec')).toHaveLength(0);

    release.resolve();
    const final = await ref.completion;
    expect(Date.now() - start).toBe(SUBAGENT_SHORT_TIMEOUT_MS + TOOL_EXEC_CLEANUP_BUDGET_MS);
    expect(final.actualResult?.content).toBe('eventual real output');
    expect(final.presentedResult.success).toBe(false);
    expect(final.presentedResult.content).toContain('execution limit');
    const records = await readAudit();
    const toolExec = records.filter((record) => record.type === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0]?.cols).toContain('cleanup=pending');
    expect(records.filter((record) => record.type === 'tool_exec_race_loser')).toHaveLength(1);
  });

  // @verifies Tools-EXEC-AUDIT
  it('fast normal tool: no cleanup wait, no cleanup field, success audit unchanged (反向 5)', async () => {
    const tool: Tool = {
      name: 'fast',
      description: 'resolves immediately',
      schema: { type: 'object' },
      readonly: true,
      idempotent: true,
      execute: async () => ({ success: true, content: 'done' }),
    };
    registry.register(tool);
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const result = await executor.execute({
      toolName: 'fast', args: {}, ctx, timeoutMs: WAIT_FOR_DEFAULT_BUDGET_MS,
    });

    expect(result.success).toBe(true);
    const records = await readAudit();
    const toolExec = records.filter((record) => record.type === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0]?.cols.some((col) => col.startsWith('cleanup='))).toBe(false);
    expect(toolExec[0]?.cols).toContain('ok');
  });

  // @verifies Tools-EXEC-AUDIT
  it('execution failure before timeout: no cleanup wait, error surfaced as before', async () => {
    const tool: Tool = {
      name: 'failing',
      description: 'rejects quickly',
      schema: { type: 'object' },
      readonly: false,
      idempotent: false,
      execute: async () => {
        throw new Error('boom');
      },
    };
    registry.register(tool);
    const executor = new ToolExecutorImpl(registry, DEFAULT_TOOL_TIMEOUT_MS);

    const result = await executor.execute({
      toolName: 'failing', args: {}, ctx, timeoutMs: WAIT_FOR_DEFAULT_BUDGET_MS,
    });

    expect(result.success).toBe(false);
    expect(result.content).toContain('boom');
    const records = await readAudit();
    const toolExec = records.filter((record) => record.type === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0]?.cols).toContain('err');
    expect(toolExec[0]?.cols.some((col) => col.startsWith('cleanup='))).toBe(false);
  });
});
