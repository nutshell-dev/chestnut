import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * Phase 1459 — ExecContext ISP α-1 decomposition (P3 alpha minimum scope)
 *
 * Coverage:
 * - tool execute can declare narrow sub-interface dependency（auditOnlyTool）
 * - 反向 3: cloneExecContext partial override 兼容（runtime 行为 0 变）
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ExecContext, ClawIdentity, ExecutionAudit } from '../../../src/foundation/tools/types.js';
import { ExecContextImpl, cloneExecContext } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as fsSync from 'node:fs';

describe('phase 1459 ExecContext ISP α-1 decomposition', () => {
  let lastTempDir: string;

  afterEach(() => {
    if (lastTempDir) {
      try {
        fsSync.rmSync(lastTempDir, { recursive: true, force: true });
      } catch (e: any) {
        if (e?.code !== 'ENOENT') throw e;
      }
      lastTempDir = '';
    }
  });

  async function makeCtx(): Promise<ExecContextImpl> {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const tempDir = path.join(tmpdir(), `ec-isp-${randomUUID()}`);
    lastTempDir = tempDir;
    await fs.mkdir(tempDir, { recursive: true });
    const mockFs = new NodeFileSystem({ baseDir: tempDir });
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw' as ExecContext['clawId'],
      clawDir: tempDir as ExecContext['clawDir'],
      clawsDir: path.join(tempDir, 'claws'),
      syncDir: tempDir,
      profile: 'full',

      fs: mockFs,
    });
  }

  it('(6) tool execute can declare narrow sub-interface dependency', async () => {
    const ctx = await makeCtx();
    function auditOnlyTool(ctx: ClawIdentity & ExecutionAudit): string {
      ctx.readFileState.set('/tmp/x', { hash: 'h', isFullRead: true });
      return ctx.clawId;
    }
    expect(auditOnlyTool(ctx)).toBe('test-claw');
  });

  // @verifies Tools-CONTEXT-CLONE
  it('(7) cloneExecContext partial override still works (regression / 反向 3)', async () => {
    const ctx = await makeCtx();
    const clone = cloneExecContext(ctx, { stopRequested: false });
    expect(clone.stopRequested).toBe(false);
    expect(clone.clawId).toBe('test-claw');
    clone.requestStop();
    expect(ctx.stopRequested).toBe(true);
  });
});
