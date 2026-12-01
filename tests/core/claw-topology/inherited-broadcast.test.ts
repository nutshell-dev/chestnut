import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  allowsBroadcast,
  issueBroadcastGrant,
} from '../../../src/core/claw-topology/agent-access.js';
import { createCrossClawSearchTool } from '../../../src/core/claw-topology/agent-tools.js';
import type { CrossTargetAccess } from '../../../src/core/claw-topology/agent-tools.js';
import { CLAW_TOPOLOGY_AUDIT_EVENTS } from '../../../src/core/claw-topology/audit-events.js';
import type { ClawTopology } from '../../../src/core/claw-topology/types.js';
import { makeClawId, type ClawId } from '../../../src/foundation/claw-identity/index.js';
import { searchTool } from '../../../src/foundation/file-tool/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { ExecContextImpl, type ExecContext } from '../../../src/foundation/tools/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { makeAudit, makeMockAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTempDir } from '../../utils/temp.js';

const MOTION_ACCESS = makeTestAgentAccess({ subject: 'motion' });
const MOTION_ONLY_MESSAGE =
  'Error: claw: "*" broadcast is Motion-only. Use claw: "<id>" for specific claw access.';

describe('Phase 2284 Step E: inherited broadcast access', () => {
  let tempDir: string;
  let root: string;
  let motionDir: string;
  let ordinaryDirs: Record<'alpha' | 'beta', string>;

  beforeEach(async () => {
    tempDir = await createTempDir('chestnut-phase2284-e-');
    root = path.join(tempDir, '.chestnut');
    motionDir = path.join(root, 'motion');
    ordinaryDirs = {
      alpha: path.join(root, 'claws', 'alpha'),
      beta: path.join(root, 'claws', 'beta'),
    };
    await fs.mkdir(path.join(motionDir, 'tasks', 'sync'), { recursive: true });
    await fs.writeFile(
      path.join(motionDir, 'root-note.txt'),
      'root content must not be broadcast',
    );
    for (const [clawId, clawDir] of Object.entries(ordinaryDirs)) {
      await fs.mkdir(path.join(clawDir, 'clawspace'), { recursive: true });
      await fs.writeFile(
        path.join(clawDir, 'clawspace', 'note.txt'),
        `needle from ordinary ${clawId}`,
      );
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tempDir);
  });

  function makeTopology(): ClawTopology {
    const locations: Record<string, string> = { motion: motionDir, ...ordinaryDirs };
    return {
      enumerate: () => Object.keys(locations).map(makeClawId),
      enumerateSnapshot: () => ({ valid: Object.keys(locations).map(makeClawId), invalid: [] }),
      resolve: (clawId: ClawId) => ({ kind: 'local', clawDir: locations[clawId]! }),
      read: async () => { throw new Error('not used'); },
      readJSON: async () => { throw new Error('not used'); },
    };
  }

  const crossTargetAccess: CrossTargetAccess = {
    grantedBy: 'phase2284-e-test',
    createChecker: ({ clawDir, fs: targetFs }) => createClawPermissionChecker({
      audit: makeMockAudit(),
      clawDir,
      strict: true,
      fs: targetFs,
    }),
  };

  function makeCtx(actorId: string, access = MOTION_ACCESS, auditWriter = makeMockAudit()): ExecContext {
    const callerFs = new NodeFileSystem({ baseDir: motionDir });
    return new ExecContextImpl({
      access,
      clawId: actorId,
      clawDir: motionDir,
      workspaceDir: path.join(motionDir, 'tasks', 'subagents', actorId),
      syncDir: path.join(motionDir, 'tasks', 'sync'),
      profile: 'full',
      fs: callerFs,
      fsFactory: (baseDir: string) => new NodeFileSystem({ baseDir }),
      permissionChecker: createClawPermissionChecker({
        audit: makeMockAudit(),
        clawDir: motionDir,
        strict: true,
        fs: callerFs,
      }),
      auditWriter,
    });
  }

  it('Topology issues only immutable Motion grants and rejects structurally forged grants', () => {
    const grant = issueBroadcastGrant(MOTION_ACCESS);

    expect(grant.access).toEqual(MOTION_ACCESS);
    expect(grant.access).not.toBe(MOTION_ACCESS);
    expect(Object.isFrozen(grant)).toBe(true);
    expect(Object.isFrozen(grant.access)).toBe(true);
    expect(allowsBroadcast(grant, MOTION_ACCESS)).toBe(true);
    expect(allowsBroadcast({ access: MOTION_ACCESS }, MOTION_ACCESS)).toBe(false);
    expect(() => issueBroadcastGrant(makeTestAgentAccess({ subject: 'ordinary' })))
      .toThrow(/is not Motion/);
  });

  it('V05: a Motion child actor really searches two ordinary claws with caller output and access intact', async () => {
    const search = createCrossClawSearchTool({
      topology: makeTopology(),
      broadcast: issueBroadcastGrant(MOTION_ACCESS),
      crossTargetAccess,
    });
    const ctx = makeCtx('motion-child-run');
    const callerToolOutput = {
      fs: ctx.fs,
      baseDir: ctx.clawDir,
      syncDir: ctx.syncDir,
      workspaceDir: ctx.workspaceDir,
    };
    Object.assign(ctx, { toolOutput: callerToolOutput });
    const targetContexts: ExecContext[] = [];
    const realExecute = searchTool.execute;
    const execute = vi.spyOn(searchTool, 'execute').mockImplementation(async (args, targetCtx) => {
      targetContexts.push(targetCtx);
      return realExecute(args, targetCtx);
    });

    const result = await search.execute({ text: 'needle', claw: '*' }, ctx);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.content).toContain('[alpha]');
    expect(result.content).toContain('needle from ordinary alpha');
    expect(result.content).toContain('[beta]');
    expect(result.content).toContain('needle from ordinary beta');
    expect(result.content).not.toContain('root content must not be broadcast');
    expect(targetContexts.map(target => path.basename(target.clawDir)).sort()).toEqual(['alpha', 'beta']);
    for (const targetCtx of targetContexts) {
      expect(targetCtx.clawId).toBe('motion-child-run');
      expect(targetCtx.access).toBe(MOTION_ACCESS);
      expect(targetCtx.toolOutput).toBe(callerToolOutput);
      expect(targetCtx.syncDir).toBe(ctx.syncDir);
      expect(targetCtx.fs).not.toBe(ctx.fs);
      expect(targetCtx.permissionChecker).not.toBe(ctx.permissionChecker);
    }
    expect(ctx.clawDir).toBe(motionDir);
    expect(ctx.access).toBe(MOTION_ACCESS);
  });

  it.each([
    ['ordinary subject', makeTestAgentAccess({ subject: 'ordinary' })],
    ['another instance scope', makeTestAgentAccess({ subject: 'motion', scope: 'c'.repeat(64) })],
    ['another policy', makeTestAgentAccess({ subject: 'motion', policyRevision: 'c'.repeat(64) })],
  ])('V06: borrowing the Motion registry/grant with %s is rejected and audited', async (_label, access) => {
    const { audit, events } = makeAudit();
    const search = createCrossClawSearchTool({
      topology: makeTopology(),
      broadcast: issueBroadcastGrant(MOTION_ACCESS),
      crossTargetAccess,
    });
    const ctx = makeCtx('borrowed-child-run', access, audit);
    const execute = vi.spyOn(searchTool, 'execute');

    const result = await search.execute({ text: 'needle', claw: '*' }, ctx);

    expect(result).toEqual({ success: false, content: MOTION_ONLY_MESSAGE });
    expect(execute).not.toHaveBeenCalled();
    expect(events).toContainEqual([
      CLAW_TOPOLOGY_AUDIT_EVENTS.CROSS_CLAW_BROADCAST_MOTION_ONLY_VIOLATION,
      'callerClawId=borrowed-child-run',
      `subject=${access.subject}`,
      `scope=${access.scope}`,
      'reason=runtime_access_mismatch',
    ]);
  });
});
