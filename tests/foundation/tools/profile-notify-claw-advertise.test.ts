import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createNotifyClawTool } from '../../../src/core/claw-topology/tools/notify-claw.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

describe('notify_claw canonical advertise pipeline', () => {
  let auditDir: string;
  let audit: ConfirmedAuditLog;

  beforeEach(async () => {
    auditDir = await createTrackedTempDir('notify-advertise-audit-');
    audit = createAuditWriter(new NodeFileSystem({ baseDir: auditDir }), 'audit.tsv', null);
  });

  afterEach(async () => {
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(auditDir);
  });

  function registryWithNotify(): ToolRegistryImpl {
    const registry = new ToolRegistryImpl();
    registry.register(createNotifyClawTool({
      notifyClaw: async () => undefined,
      defaultSource: 'motion',
      authorized: true,
      sink: audit,
      clawLiveness: () => ({ kind: 'alive', pid: 123 }),
      formatClawStatusHint: () => undefined,
      clawExists: () => true,
      hasActiveContract: () => false,
    }));
    return registry;
  }

  it('motion runtime gets notify_claw in LLM tools array filtered by execution profile', () => {
    const registry = registryWithNotify();
    const executionTools = registry.getForProfile('full');
    expect(executionTools.map(t => t.name)).toEqual(['notify_claw']);
    const names = registry.formatForLLM(executionTools).map(t => t.name);
    expect(names).toContain('notify_claw');
  });

  // @verifies Tools-CANONICAL-VIEW
  it('canonical manifest advertises notify_claw independent of execution profile', () => {
    const registry = registryWithNotify();
    const manifest = registry.freeze();
    const names = registry.formatForLLM(manifest).map(t => t.name);
    expect(names).toEqual(['notify_claw']);
    expect(manifest.llmTools.map(t => t.name)).toEqual(['notify_claw']);
    expect(registry.formatForLLM(manifest)).toEqual(manifest.llmTools);
  });
});
