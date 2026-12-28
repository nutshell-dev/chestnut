import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import type { Tool } from '../../../src/foundation/tools/index.js';
import { ExecContextImpl, cloneExecContext } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';

function tool(name: string, description = name, profiles: Tool['profiles'] = ['full']): Tool {
  return {
    name,
    description,
    schema: { type: 'object', properties: { value: { type: 'string' } } },
    profiles,
    readonly: true,
    idempotent: true,
    execute: async () => ({ success: true, content: name }),
  };
}

describe('canonical tool manifest', () => {
  let tempDirs: string[] = [];
  let audits: ConfirmedAuditLog[] = [];

  afterEach(async () => {
    for (const audit of audits) {
      const outcome = audit.disposeWithOutcome();
      expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    }
    audits = [];
    for (const dir of tempDirs) await cleanupTempDir(dir);
    tempDirs = [];
  });

  // @verifies Tools-MANIFEST-FREEZE
  it('freezes registration order and returns the same revision idempotently', () => {
    const registry = new ToolRegistryImpl();
    registry.register(tool('read'));
    registry.register(tool('exec'));

    const first = registry.freeze();
    const second = registry.freeze();

    expect(second).toBe(first);
    expect(first.definitions.map((item) => item.name)).toEqual(['read', 'exec']);
    expect(first.llmTools.map((item) => item.name)).toEqual(['read', 'exec']);
    expect(first.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(first.llmTools)).toBe(true);
  });

  // @verifies Tools-MANIFEST-REVISION
  it('allows a same-descriptor handler replacement without changing the revision', () => {
    const syncRegistry = new ToolRegistryImpl();
    const asyncRegistry = new ToolRegistryImpl();
    const syncExec = tool('exec');
    const asyncExec = { ...tool('exec'), execute: vi.fn() };
    syncRegistry.register(syncExec);
    asyncRegistry.register(asyncExec);

    const syncManifest = syncRegistry.freeze();
    const asyncManifest = asyncRegistry.freeze();
    expect(asyncManifest.revision).toBe(syncManifest.revision);
    expect(asyncRegistry.get('exec')).toBe(asyncExec);
    expect(asyncManifest.definitions).toHaveLength(1);
  });

  it('rejects conflicting duplicate descriptors and mutation after freeze', () => {
    const registry = new ToolRegistryImpl();
    registry.register(tool('read'));
    expect(() => registry.register(tool('read', 'different'))).toThrow('Tool descriptor conflict');

    registry.freeze();
    expect(() => registry.register(tool('late'))).toThrow('frozen');
    expect(() => registry.unregister('read')).toThrow('frozen');
    expect(() => registry.replace(tool('read', 'replacement'))).toThrow('frozen');
  });

  it('fails clearly before freeze and formats only the frozen provider view', () => {
    const registry = new ToolRegistryImpl();
    registry.register(tool('read'));
    expect(() => registry.getManifest()).toThrow('before freeze');
    const manifest = registry.freeze();

    const filtered = vi.spyOn(registry, 'getForProfile').mockImplementation(() => {
      throw new Error('provider path must not filter profiles');
    });
    const serialized = registry.formatForLLM(manifest);
    expect(serialized).toEqual(manifest.llmTools);
    expect(serialized).not.toBe(manifest.llmTools);
    expect(filtered).not.toHaveBeenCalled();
  });

  // @verifies Tools-CANONICAL-VIEW
  it('parent, subagent and shadow derive identical canonical LLM views from one frozen manifest', async () => {
    const dataDir = await createTrackedTempDir('canonical-view-data-');
    const auditDir = await createTrackedTempDir('canonical-view-audit-');
    tempDirs.push(dataDir, auditDir);
    const dataFs = new NodeFileSystem({ baseDir: dataDir });
    const audit = createAuditWriter(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv', null);
    audits.push(audit);

    const registry = new ToolRegistryImpl();
    registry.register(tool('full-only', 'Full only description', ['full']));
    registry.register(tool('sub-only', 'Sub only description', ['subagent']));
    registry.register(tool('shared', 'Shared description', ['full', 'subagent']));
    const manifest = registry.freeze();

    const makeCtx = (clawId: string, profile: 'full' | 'subagent') => new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId,
      clawDir: dataDir,
      workspaceDir: path.join(dataDir, 'clawspace'),
      syncDir: path.join(dataDir, 'tasks', 'sync'),
      profile,
      fs: dataFs,
      auditWriter: audit,
    });
    const parentCtx = makeCtx('parent', 'full');
    const subCtx = cloneExecContext(parentCtx, { clawId: 'sub', profile: 'subagent' });
    const shadowCtx = cloneExecContext(parentCtx, {
      clawId: 'shadow-1',
      profile: 'subagent',
      execution: { callerKind: 'shadow' },
    });
    const contexts = [parentCtx, subCtx, shadowCtx];
    expect(contexts.map(c => c.profile)).toEqual(['full', 'subagent', 'subagent']);
    expect(shadowCtx.execution?.callerKind).toBe('shadow');

    const expectedNames = ['full-only', 'sub-only', 'shared'];
    const baselineView = registry.formatForLLM(manifest);
    expect(baselineView.map(item => item.name)).toEqual(expectedNames);
    for (const ctx of contexts) {
      const executionFilteredNames = registry.getForProfile(ctx.profile).map(item => item.name);
      expect(executionFilteredNames).toEqual(
        ctx.profile === 'full' ? ['full-only', 'shared'] : ['sub-only', 'shared'],
      );
      const view = registry.formatForLLM(manifest);
      expect(view).toEqual(baselineView);
      expect(view.map(item => item.description)).toEqual(baselineView.map(item => item.description));
      expect(view.map(item => item.input_schema)).toEqual(baselineView.map(item => item.input_schema));
    }

    // A later independent registration in another registry and a later clone do not perturb the frozen view.
    const otherRegistry = new ToolRegistryImpl();
    otherRegistry.register(tool('later-extra'));
    otherRegistry.freeze();
    const laterShadow = cloneExecContext(shadowCtx, { profile: 'full' });
    expect(laterShadow.profile).toBe('full');
    expect(registry.formatForLLM(manifest)).toEqual(baselineView);
    expect(registry.getManifest()).toBe(manifest);
    expect(registry.getManifest().revision).toBe(manifest.revision);
    expect(manifest.llmTools.map(item => item.name)).toEqual(expectedNames);
  });
});
