import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { ExecContextImpl, cloneExecContext } from '../../../src/foundation/tools/context.js';
import { resolveToolOutputWriteSide } from '../../../src/foundation/tools/output-cap.js';
import type { ExecContext } from '../../../src/foundation/tools/types.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

describe('ExecContextImpl', () => {
  let callerDir: string;
  let targetDir: string;
  let callerFs: NodeFileSystem;
  let targetFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let callerWorkspace: string;
  let callerSync: string;
  let targetWorkspace: string;
  let targetSync: string;

  beforeEach(async () => {
    vi.restoreAllMocks();
    callerDir = await createTrackedTempDir('tools-context-caller-');
    targetDir = await createTrackedTempDir('tools-context-target-');
    callerFs = new NodeFileSystem({ baseDir: callerDir });
    targetFs = new NodeFileSystem({ baseDir: targetDir });
    callerWorkspace = path.join(callerDir, 'clawspace');
    callerSync = path.join(callerDir, 'tasks/sync');
    targetWorkspace = path.join(targetDir, 'clawspace');
    targetSync = path.join(targetDir, 'tasks/sync');
    await callerFs.ensureDir('clawspace');
    await callerFs.ensureDir('tasks/sync');
    await callerFs.ensureDir('_audit');
    await targetFs.ensureDir('clawspace');
    await targetFs.ensureDir('tasks/sync');
    audit = createAuditWriter(new NodeFileSystem({ baseDir: path.join(callerDir, '_audit') }), 'audit.tsv');
  });

  afterEach(async () => {
    audit.disposeWithOutcome();
    await cleanupTempDir(callerDir);
    await cleanupTempDir(targetDir);
  });

  function makeParent(profile: ExecContext['profile'] = 'claw') {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'p',
      clawDir: callerDir,
      workspaceDir: callerWorkspace,
      syncDir: callerSync,
      profile,
      fs: callerFs,
      auditWriter: audit,
    });
  }

  it('ctor uses caller-owned workspaceDir without deriving claw layout', () => {
    const injectedWorkspace = path.join(callerDir, 'injected-workspace');
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test',
      clawDir: callerDir,
      workspaceDir: injectedWorkspace,
      syncDir: callerSync,
      profile: 'full',
      fs: callerFs,
    });
    expect(ctx.workspaceDir).toBe(injectedWorkspace);
  });

  it('ctor 显式 workspaceDir 覆盖 default', () => {
    const subagentWorkspace = path.join(callerDir, 'tasks/subagents/abc');
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test',
      clawDir: callerDir,
      workspaceDir: subagentWorkspace,
      syncDir: callerSync,
      profile: 'subagent',
      fs: callerFs,
    });
    expect(ctx.workspaceDir).toBe(subagentWorkspace);
  });

  it('cloneExecContext 继承 workspaceDir', () => {
    const parent = makeParent();
    const cloned = cloneExecContext(parent, { profile: 'subagent' });
    expect(cloned.workspaceDir).toBe(callerWorkspace);
    expect(cloned.profile).toBe('subagent');
  });

  describe('cloneExecContext stopRequested delegation (phase 778 / P0.11)', () => {
    it('clone.stopRequested setter writes back to parent ctx', () => {
      const parent = makeParent();
      expect(parent.stopRequested).toBe(false);

      const clone = cloneExecContext(parent, { signal: undefined });
      expect(clone.stopRequested).toBe(false);
      clone.stopRequested = true;
      expect(parent.stopRequested).toBe(true);
    });

    it('clone.requestStop closure invokes parent ctx.requestStop', () => {
      const parent = makeParent();
      const requestStopSpy = vi.spyOn(parent, 'requestStop');

      const clone = cloneExecContext(parent, { signal: undefined });
      clone.requestStop();

      expect(requestStopSpy).toHaveBeenCalledTimes(1);
      expect(parent.stopRequested).toBe(true);
    });
  });

  describe('cloneExecContext.requestStop fixture defense (phase 815 / P1.32)', () => {
    it('clone.requestStop is noop when fixture lacks requestStop method', () => {
      const fixture = {
        clawId: 'test',
        clawDir: callerDir,
        stopRequested: false,
      } as unknown as ExecContext;

      const clone = cloneExecContext(fixture, { profile: 'subagent' });
      expect(() => clone.requestStop()).not.toThrow();
      clone.stopRequested = true;
      expect(fixture.stopRequested).toBe(true);
    });

    it('clone.requestStop forwards to parent when fixture defines method', () => {
      const fixture = {
        clawId: 'test',
        clawDir: callerDir,
        stopRequested: false,
        requestStop: vi.fn(),
      } as unknown as ExecContext;

      const clone = cloneExecContext(fixture, { profile: 'subagent' });
      clone.requestStop();
      expect(fixture.requestStop).toHaveBeenCalledTimes(1);
    });
  });

  describe('phase 2092 B: cloneExecContext.toolOutput 透传', () => {
    // @verifies Tools-OUTPUT-DOMAIN-CLONE
    it('保留 toolOutput 同一对象，且既有字段与引用不变', () => {
      const parent = makeParent();
      const callerOutput = {
        fs: callerFs,
        baseDir: callerDir,
        syncDir: callerSync,
        workspaceDir: callerWorkspace,
      };
      const withOutput = cloneExecContext(parent, { toolOutput: callerOutput });
      const readFileState = withOutput.readFileState;

      const cloned = cloneExecContext(withOutput, { profile: 'subagent' });

      expect(cloned.toolOutput).toBe(callerOutput);
      expect(cloned.clawId).toBe('p');
      expect(cloned.clawDir).toBe(callerDir);
      expect(cloned.workspaceDir).toBe(callerWorkspace);
      expect(cloned.syncDir).toBe(callerSync);
      expect(cloned.fs).toBe(callerFs);
      expect(cloned.auditWriter).toBe(audit);
      expect(cloned.readFileState).toBe(readFileState);
      expect(cloned.profile).toBe('subagent');
    });

    // @verifies Tools-OUTPUT-DOMAIN-CLONE
    it('重绑读取目标不改变已提供的 toolOutput', () => {
      const parent = makeParent();
      const callerOutput = {
        fs: callerFs,
        baseDir: callerDir,
        syncDir: callerSync,
        workspaceDir: callerWorkspace,
      };
      const withOutput = cloneExecContext(parent, { toolOutput: callerOutput });

      const rebound = cloneExecContext(withOutput, {
        fs: targetFs,
        clawDir: targetDir,
        workspaceDir: targetWorkspace,
        syncDir: targetSync,
      });

      expect(rebound.fs).toBe(targetFs);
      expect(rebound.clawDir).toBe(targetDir);
      expect(rebound.workspaceDir).toBe(targetWorkspace);
      expect(rebound.syncDir).toBe(targetSync);
      expect(rebound.toolOutput).toBe(callerOutput);
      expect(resolveToolOutputWriteSide(rebound)).toBe(callerOutput);
      expect(resolveToolOutputWriteSide(rebound).baseDir).toBe(callerDir);
    });

    // @verifies Tools-OUTPUT-DOMAIN-CLONE
    it('ctx 无 toolOutput 时 clone 保持 undefined 并回落到同一目标', () => {
      const parent = makeParent();
      expect(parent.toolOutput).toBeUndefined();

      const cloned = cloneExecContext(parent, { profile: 'subagent' });

      expect(cloned.toolOutput).toBeUndefined();
      expect(cloned.clawId).toBe('p');
      expect(cloned.clawDir).toBe(callerDir);
      expect(cloned.workspaceDir).toBe(callerWorkspace);
      expect(cloned.syncDir).toBe(callerSync);
      expect(resolveToolOutputWriteSide(cloned)).toEqual({
        fs: cloned.fs,
        baseDir: cloned.clawDir,
        syncDir: cloned.syncDir,
        workspaceDir: cloned.workspaceDir,
      });
    });
  });
});
