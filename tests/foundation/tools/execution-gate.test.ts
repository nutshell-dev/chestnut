import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { Tool } from '../../../src/foundation/tools/index.js';
import { createDoneTool } from '../../../src/core/subagent/tools/done.js';
import { createShadowTool } from '../../../src/core/shadow-system/tools/shadow.js';
import { SummonTool } from '../../../src/core/summon-system/tools/summon.js';
import { createNotifyClawTool } from '../../../src/core/claw-topology/tools/notify-claw.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditWriter,
  makeTraceId,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import type { AuditWriter } from '../../../src/foundation/audit/writer.js';
import { createAuditReader, type AuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

describe('tool execution gate', () => {
  let dataDir: string;
  let auditDir: string;
  let dataFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('exec-gate-data-');
    auditDir = await createTrackedTempDir('exec-gate-audit-');
    dataFs = new NodeFileSystem({ baseDir: dataDir });
    audit = createAuditWriter(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv', null);
    reader = createAuditReader(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dataDir);
    await cleanupTempDir(auditDir);
  });

  function context(execution?: ExecContextImpl['execution']) {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'caller',
      clawDir: dataDir,
      workspaceDir: path.join(dataDir, 'clawspace'),
      syncDir: path.join(dataDir, 'tasks', 'sync'),
      profile: 'full',
      fs: dataFs,
      auditWriter: audit,
      execution,
    });
  }

  async function gateDeniedRecords(): Promise<AuditRecord[]> {
    const rows: AuditRecord[] = [];
    for await (const record of reader.read()) {
      if (record.type === 'tool_gate_denied') rows.push(record);
    }
    return rows;
  }

  // @verifies Tools-EXECUTION-GATE
  // @verifies Tools-REJECT-AUDIT
  it('denies before schema validation and handler, with revision and caller audit', async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn();
    const tool: Tool = {
      name: 'restricted',
      description: 'restricted',
      schema: { type: 'object', properties: {}, required: ['missing'] },
      profiles: ['full'],
      readonly: false,
      idempotent: false,
      executionGate: () => ({ allowed: false, code: 'tool_profile_denied', reason: 'denied by test gate' }),
      execute,
    };
    registry.register(tool);
    const manifest = registry.freeze();
    const ctx = context({ callerKind: 'restricted-caller' });
    ctx.trace_id = makeTraceId('trace-gate-1');
    (audit as AuditWriter).traceId = makeTraceId('trace-gate-1');

    const result = await new ToolExecutorImpl(registry).execute({
      toolName: 'restricted', args: {}, ctx, toolUseId: 'tu-1' as any,
    });

    expect(result).toMatchObject({ success: false, error: 'tool_profile_denied', content: 'denied by test gate' });
    expect(execute).not.toHaveBeenCalled();

    const rows = await gateDeniedRecords();
    expect(rows).toHaveLength(1);
    expect(rows[0].trace_id).toBe('trace-gate-1');
    expect(rows[0].cols).toEqual(expect.arrayContaining([
      'toolName=restricted',
      'callerKind=restricted-caller',
      `manifestRevision=${manifest.revision}`,
      'code=tool_profile_denied',
      'toolUseId=tu-1',
      'trace_id=trace-gate-1',
    ]));
  });

  // @verifies Tools-EXECUTION-GATE
  it('keeps an allowed tool on the normal execution path', async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn().mockResolvedValue({ success: true, content: 'ok' });
    registry.register({
      name: 'read', description: 'read', schema: { type: 'object', properties: {} },
      profiles: ['full'], readonly: true, idempotent: true, execute,
    });
    const result = await new ToolExecutorImpl(registry).execute({ toolName: 'read', args: {}, ctx: context() });
    expect(result.success).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(await gateDeniedRecords()).toHaveLength(0);
  });

  // @verifies Tools-EXECUTION-GATE
  it('rejects parent done without requesting stop or capturing a result', async () => {
    const registry = new ToolRegistryImpl();
    registry.register(createDoneTool());
    registry.freeze();
    const ctx = context({ callerKind: 'main', allowDone: false });
    const requestStop = vi.spyOn(ctx, 'requestStop');

    const result = await new ToolExecutorImpl(registry).execute({
      toolName: 'done', args: { result: 'must not be captured' }, ctx,
    });
    expect(result).toMatchObject({ success: false, error: 'done_unavailable_in_context' });
    expect(requestStop).not.toHaveBeenCalled();
    expect(ctx.stopRequested).toBe(false);
  });

  // @verifies Tools-EXECUTION-GATE
  it('rejects shadow recursion and summon from a shadow context', async () => {
    const registry = new ToolRegistryImpl();
    registry.register(createShadowTool({ getTurnSnapshot: () => ({}) }));
    registry.register(new SummonTool());
    registry.freeze();
    const ctx = context({ callerKind: 'shadow', allowShadow: false, allowSummon: false });

    const executor = new ToolExecutorImpl(registry);
    const shadow = await executor.execute({ toolName: 'shadow', args: { task: 'nested' }, ctx });
    const summon = await executor.execute({ toolName: 'summon', args: { goal: 'nested' }, ctx });
    expect(shadow).toMatchObject({ success: false, error: 'shadow_recursion_rejected' });
    expect(summon).toMatchObject({ success: false, error: 'summon_unavailable_in_context' });
  });

  // @verifies Tools-EXECUTION-GATE
  it('rejects notify_claw outside motion without invoking external delivery', async () => {
    const registry = new ToolRegistryImpl();
    const notifyClaw = vi.fn();
    registry.register(createNotifyClawTool({
      notifyClaw,
      defaultSource: 'motion',
      authorized: true,
      sink: audit,
      clawLiveness: () => ({ kind: 'dead' }),
      formatClawStatusHint: () => undefined,
      clawExists: () => true,
      hasActiveContract: () => false,
    }));
    registry.freeze();

    const result = await new ToolExecutorImpl(registry).execute({
      toolName: 'notify_claw',
      args: { to: 'worker', body: 'must not send' },
      ctx: context({ callerKind: 'main', allowNotifyClaw: false }),
    });
    expect(result).toMatchObject({ success: false, error: 'notify_claw_motion_only' });
    expect(notifyClaw).not.toHaveBeenCalled();
  });
});
