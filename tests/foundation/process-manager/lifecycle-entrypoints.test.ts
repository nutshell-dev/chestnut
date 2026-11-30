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
    nodeFs.ensureDirSync(daemonDir);
    // Production establishes the resource identity and an explicit running
    // intent before any lifecycle mutation.
    await expect(manager.requestRunMode(daemonDir, 'running')).resolves.toMatchObject({
      kind: 'committed',
      intent: { revision: 1, mode: 'running' },
    });

    await expect(manager.stop(daemonDir)).resolves.toEqual({ kind: 'not_running' });
    await expect(manager.retireGeneration(
      daemonDir,
      { generationId: 'missing-generation' },
    )).resolves.toMatchObject({ kind: 'no_generation' });
    await expect(manager.activateGeneration(daemonDir, {
      generationId: 'missing-generation',
      pid: process.pid,
    })).resolves.toMatchObject({ kind: 'failed' });
    const activation = await manager.activateChildGeneration(daemonDir, {
      generationId: undefined,
      pid: process.pid,
      startTime: undefined,
      admission: { identityDigest: 'test-digest', evidenceId: 'test-arrival' },
    });
    expect(activation).toMatchObject({ kind: 'failed', stage: 'generation_env_missing' });
    await expect(manager.updateActiveBusinessFact(
      daemonDir,
      { generationId: 'missing-generation', pid: process.pid },
      'opaque',
    )).resolves.toMatchObject({ kind: 'no_active' });

    const receipt = await manager.reconcileProcesses(daemonDir, { cause: 'requested_stop' });
    expect(receipt).toMatchObject({
      kind: 'complete',
      targets: [],
      summary: 'no owned targets',
    });
    expect(nodeFs.existsSync(`${daemonDir}/status/process/spawning`)).toBe(false);
    expect(nodeFs.existsSync(`${daemonDir}/status/process/active`)).toBe(false);
  });
});
