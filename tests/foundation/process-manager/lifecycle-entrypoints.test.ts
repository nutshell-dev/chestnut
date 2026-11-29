import { afterEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import { ProcessManager } from '../../../src/foundation/process-manager/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir !== undefined) await cleanupTempDir(tempDir);
  tempDir = undefined;
});

describe('phase 2280 B05: public lifecycle mutations are owner-record constrained', () => {
  it('returns typed idle outcomes from every mutation entrypoint without host argv scanning', async () => {
    tempDir = await createTrackedTempDir('lifecycle-entrypoints-');
    const nodeFs = new NodeFileSystem({ baseDir: tempDir });
    const { audit } = makeAudit();
    const manager = new ProcessManager(nodeFs, audit);
    const daemonDir = testClawDaemonDir(tempDir, 'claw-idle');

    await expect(manager.stop(daemonDir)).resolves.toEqual({ kind: 'not_running' });
    expect(manager.retireGeneration(
      daemonDir,
      { generationId: 'missing-generation' },
      'shutdown',
      'active',
    )).toMatchObject({ kind: 'no_generation' });
    expect(manager.activateGeneration(daemonDir, {
      generationId: 'missing-generation',
      pid: process.pid,
    })).toMatchObject({ kind: 'no_spawning' });
    const activation = await manager.activateChildGeneration(daemonDir, {
      generationId: undefined,
      pid: process.pid,
      startTime: undefined,
    });
    expect(activation).toMatchObject({ kind: 'failed', stage: 'generation_env_missing' });
    await expect(manager.updateActiveBusinessFact(
      daemonDir,
      { generationId: 'missing-generation', pid: process.pid },
      'opaque',
    )).resolves.toMatchObject({ kind: 'no_active' });

    const receipt = await manager.reconcileProcesses(daemonDir, { cause: 'requested_stop' });
    expect(receipt).toMatchObject({
      kind: 'blocked',
      targets: [],
    });
    expect(receipt.problems?.[0]).toMatchObject({
      reason: 'root_missing',
      source: daemonDir,
    });
    expect(nodeFs.existsSync(`${daemonDir}/status/process/spawning`)).toBe(false);
    expect(nodeFs.existsSync(`${daemonDir}/status/process/active`)).toBe(false);
  });
});
