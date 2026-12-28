import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * phase 1406: Tool caller-snapshot access gate invariants
 *
 * Verifies:
 *   1. CallerSnapshot type lives in tool-protocol (L2b protocol layer)
 *   2. ExecContext.getCallerSnapshot is optional (M#8 minimal)
 *   3. Tool.accessesCaller is optional (default false)
 *   4. Tools without accessesCaller=true that call getCallerSnapshot() throw
 *      + emit 'tool_caller_access_violation' audit
 *   5. Tools with accessesCaller=true but ctx without provider also throw
 *      + emit 'tool_caller_access_violation' audit (reason=provider_not_bound)
 *   6. Tools with accessesCaller=true and ctx with provider succeed
 *   7. Lazy: undeclared tools never invoke the provider (0 cost)
 */

import { afterEach, describe, it, expect } from 'vitest';
import * as path from 'path';

import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditWriter,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import type { Tool, ExecContext } from '../../../src/foundation/tools/types.js';
import type { CallerSnapshot } from '../../../src/foundation/tool-protocol/index.js';
import type { ToolResult } from '../../../src/foundation/tool-protocol/index.js';
import type { llmProviderProtocol } from '../../../src/foundation/llm-provider/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
type JSONSchema7 = llmProviderProtocol.JSONSchema7;

function makeTool(opts: {
  name: string;
  accessesCaller?: boolean;
  execute: (args: Record<string, unknown>, ctx: ExecContext) => Promise<ToolResult>;
}): Tool {
  return {
    name: opts.name,
    description: 'test tool',
    schema: { type: 'object' } as JSONSchema7,
    readonly: false,
    idempotent: false,
    profiles: ['full'],
    accessesCaller: opts.accessesCaller,
    execute: opts.execute,
  };
}

let tempDirs: string[] = [];
let writers: ConfirmedAuditLog[] = [];
let readers: AuditReader[] = [];

async function setup(opts: { withProvider: boolean; snapshotData?: CallerSnapshot }) {
  const dataDir = await createTrackedTempDir('caller-snap-data-');
  const auditDir = await createTrackedTempDir('caller-snap-audit-');
  tempDirs.push(dataDir, auditDir);
  const dataFs = new NodeFileSystem({ baseDir: dataDir });
  const auditFs = new NodeFileSystem({ baseDir: auditDir });
  const audit = createAuditWriter(auditFs, 'audit.tsv', null);
  const reader = createAuditReader(auditFs, 'audit.tsv');
  writers.push(audit);
  readers.push(reader);

  const ctx = new ExecContextImpl({
    access: makeTestAgentAccess(),
    clawId: 'test-claw',
    clawDir: dataDir,
    workspaceDir: path.join(dataDir, 'clawspace'),
    syncDir: path.join(dataDir, 'tasks', 'sync'),
    profile: 'full',
    fs: dataFs,
    auditWriter: audit,
    getCallerSnapshot: opts.withProvider
      ? async () => opts.snapshotData ?? { systemPrompt: 's', tools: [], messages: [] }
      : undefined,
  });
  const registry = new ToolRegistryImpl();
  const executor = new ToolExecutorImpl(registry);
  return { ctx, registry, executor, reader };
}

async function recordsOfType(reader: AuditReader, type: string): Promise<AuditRecord[]> {
  const matches: AuditRecord[] = [];
  for await (const record of reader.read()) {
    if (record.type === type) matches.push(record);
  }
  return matches;
}

describe('phase 1406 caller-snapshot access gate', () => {
  afterEach(async () => {
    for (const reader of readers) reader.close();
    readers = [];
    for (const writer of writers) {
      const outcome = writer.disposeWithOutcome();
      expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    }
    writers = [];
    for (const dir of tempDirs) await cleanupTempDir(dir);
    tempDirs = [];
  });

  // @verifies Tools-CALLER-SNAPSHOT-GATE
  it('undeclared tool calling getCallerSnapshot() throws + emits violation audit', async () => {
    const { ctx, registry, executor, reader } = await setup({ withProvider: true });
    const tool = makeTool({
      name: 'undeclared',
      execute: async (_args, c) => {
        try {
          await c.getCallerSnapshot!();
          return { success: true, content: 'unreachable' };
        } catch (err) {
          return { success: false, content: 'caught', error: (err as Error).message };
        }
      },
    });
    registry.register(tool);

    const result = await executor.execute({ toolName: 'undeclared', args: {}, ctx });

    expect(result.success).toBe(false);
    expect(result.error).toContain('accessesCaller=true');
    const violations = await recordsOfType(reader, 'tool_caller_access_violation');
    expect(violations).toHaveLength(1);
    expect(violations[0].cols).toContain('reason=accessesCaller_not_declared');
    expect(violations[0].cols).toContain('undeclared');
    const invariants = await recordsOfType(reader, 'tools_invariant_violation');
    expect(invariants).toHaveLength(1);
    expect(invariants[0].cols).toContain('site=tools/executor:caller_snapshot_access_gate');
    expect(invariants[0].cols).toContain('kind=caller_access_not_declared');
    expect(invariants[0].cols).toContain('toolName=undeclared');
  });

  // @verifies Tools-CALLER-SNAPSHOT-GATE
  it('declared tool without bound provider throws + emits violation (provider_not_bound)', async () => {
    const { ctx, registry, executor, reader } = await setup({ withProvider: false });
    const tool = makeTool({
      name: 'declared-but-unbound',
      accessesCaller: true,
      execute: async (_args, c) => {
        try {
          await c.getCallerSnapshot!();
          return { success: true, content: 'unreachable' };
        } catch (err) {
          return { success: false, content: 'caught', error: (err as Error).message };
        }
      },
    });
    registry.register(tool);

    const result = await executor.execute({ toolName: 'declared-but-unbound', args: {}, ctx });

    expect(result.success).toBe(false);
    expect(result.error).toContain('getCallerSnapshot provider');
    const violations = await recordsOfType(reader, 'tool_caller_access_violation');
    expect(violations).toHaveLength(1);
    expect(violations[0].cols).toContain('reason=provider_not_bound');
    expect(violations[0].cols).toContain('declared-but-unbound');
    const invariants = await recordsOfType(reader, 'tools_invariant_violation');
    expect(invariants).toHaveLength(1);
    expect(invariants[0].cols).toContain('site=tools/executor:caller_snapshot_access_gate');
    expect(invariants[0].cols).toContain('kind=caller_access_provider_not_bound');
    expect(invariants[0].cols).toContain('toolName=declared-but-unbound');
  });

  // @verifies Tools-CALLER-SNAPSHOT-GATE
  it('declared tool with bound provider gets the snapshot', async () => {
    const snap: CallerSnapshot = {
      systemPrompt: 'sys-prompt',
      tools: [{ name: 'foo', description: 'd', input_schema: {} as JSONSchema7 }],
      messages: [{ role: 'user', content: 'hi' }],
    };
    const { ctx, registry, executor, reader } = await setup({
      withProvider: true,
      snapshotData: snap,
    });
    const tool = makeTool({
      name: 'declared-and-bound',
      accessesCaller: true,
      execute: async (_args, c) => {
        const got = await c.getCallerSnapshot!();
        return { success: true, content: `${got.systemPrompt}|${got.tools.length}|${got.messages.length}` };
      },
    });
    registry.register(tool);

    const result = await executor.execute({ toolName: 'declared-and-bound', args: {}, ctx });

    expect(result.success).toBe(true);
    expect(result.content).toBe('sys-prompt|1|1');
    expect(await recordsOfType(reader, 'tool_caller_access_violation')).toHaveLength(0);
    expect(await recordsOfType(reader, 'tools_invariant_violation')).toHaveLength(0);
  });

  // @verifies Tools-CALLER-SNAPSHOT-GATE
  it('lazy: undeclared tool not calling snapshot() incurs 0 audit emit + 0 provider invocations', async () => {
    let providerInvocations = 0;
    const { ctx, registry, executor, reader } = await setup({ withProvider: true });
    ctx.getCallerSnapshot = async () => {
      providerInvocations++;
      return { systemPrompt: 's', tools: [], messages: [] };
    };
    const tool = makeTool({
      name: 'noop',
      execute: async () => ({ success: true, content: 'no snapshot call' }),
    });
    registry.register(tool);

    const result = await executor.execute({ toolName: 'noop', args: {}, ctx });

    expect(result.success).toBe(true);
    expect(providerInvocations).toBe(0);
    expect(await recordsOfType(reader, 'tool_caller_access_violation')).toHaveLength(0);
    expect(await recordsOfType(reader, 'tools_invariant_violation')).toHaveLength(0);
  });
});
