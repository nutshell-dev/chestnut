/** Phase 2253 D: public admission and accepted-attempt close interleavings. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { ContractSystem } from '../../../src/core/contract/manager.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { makeContractYaml } from '../../helpers/contract-yaml.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

const tempDirs: string[] = [];
const managers: ContractSystem[] = [];
const releases: Array<() => void> = [];

afterEach(async () => {
  releases.splice(0).forEach(release => release());
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await Promise.all(tempDirs.splice(0).map(cleanupTempDir));
});

async function fixture(tag: string) {
  const root = await createTrackedTempDir(`chestnut-phase2253-admission-${tag}-`);
  tempDirs.push(root);
  const clawDir = path.join(root, 'claws', 'admission-claw');
  await fsp.mkdir(clawDir, { recursive: true });
  const fs = new NodeFileSystem({ baseDir: clawDir });
  const registry = createToolRegistry();
  const audit = makeAudit();
  const runVerifier = vi.fn();
  const manager = new ContractSystem({
    clawDir,
    clawId: 'admission-claw',
    fs,
    audit: audit.audit,
    llm: {} as never,
    toolRegistry: registry,
    fsFactory: baseDir => new NodeFileSystem({ baseDir }),
    runVerifier,
    deliverCancellation: async () => {},
    notifyClaw: vi.fn(),
  });
  managers.push(manager);
  const contractId = await manager.create(makeContractYaml({
    title: 'Close admission',
    goal: 'Do not start new work after close',
    subtasks: [
      { id: 't1', description: 'verified' },
      { id: 't2', description: 'keeps active' },
    ],
    verification: [{ subtask_id: 't1', type: 'llm', prompt_file: 'verification/t1.prompt.txt' }],
  }));
  await fs.writeAtomic(
    `contract/active/${contractId}/verification/t1.prompt.txt`,
    'Verify {{evidence}}',
  );
  const ctx = makeExecContext({
    clawDir,
    workspaceDir: path.join(clawDir, 'clawspace'),
    syncDir: path.join(clawDir, 'tasks', 'sync'),
    fs,
    llm: {} as never,
    registry,
  });
  return { manager, contractId, clawDir, fs, runVerifier, ctx };
}

describe('ContractSystem verification close admission', () => {
  it('rejects public submit after close without creating an attempt or execution', async () => {
    const f = await fixture('closed-submit');
    await f.manager.close();
    const before = await f.manager.getProgress(f.contractId);

    await expect(f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'too late',
    }, f.ctx)).rejects.toMatchObject({ code: 'VERIFICATION_ADMISSION_CLOSED' });

    expect(f.runVerifier).not.toHaveBeenCalled();
    expect(await f.manager.getProgress(f.contractId)).toEqual(before);
  });

  it('holds a config-read submission through close and rejects before any start write', async () => {
    const f = await fixture('config-gate');
    const configEntered = deferred();
    const releaseConfig = deferred();
    releases.push(releaseConfig.resolve);
    const internals = f.manager as unknown as {
      loadContractYaml(contractId: string): Promise<unknown>;
    };
    const originalLoad = internals.loadContractYaml.bind(f.manager);
    internals.loadContractYaml = async contractId => {
      configEntered.resolve();
      await releaseConfig.promise;
      return originalLoad(contractId);
    };

    const submitting = f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'pending config',
    }, f.ctx);
    await configEntered.promise;
    const closing = f.manager.close();
    releaseConfig.resolve();

    await expect(submitting).rejects.toMatchObject({ code: 'VERIFICATION_ADMISSION_CLOSED' });
    await closing;
    expect(f.runVerifier).not.toHaveBeenCalled();
    const progress = await f.manager.getProgress(f.contractId);
    expect(progress?.subtasks.t1.status).toBe('todo');
    expect(progress?.subtasks.t1.verification_attempt_id).toBeUndefined();
  });

  it('settles an accepted but unauthorized execution as the same durable interrupted attempt', async () => {
    const f = await fixture('prompt-gate');
    const promptEntered = deferred();
    const releasePrompt = deferred();
    releases.push(releasePrompt.resolve);
    const originalRead = f.fs.read.bind(f.fs);
    vi.spyOn(f.fs, 'read').mockImplementation(async filePath => {
      if (filePath.endsWith('verification/t1.prompt.txt')) {
        promptEntered.resolve();
        await releasePrompt.promise;
      }
      return originalRead(filePath);
    });

    await expect(f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'accepted',
    }, f.ctx)).resolves.toMatchObject({ success: true, metadata: { async: true } });
    await promptEntered.promise;
    const accepted = await f.manager.getProgress(f.contractId);
    const attemptId = accepted?.subtasks.t1.verification_attempt_id;
    expect(attemptId).toEqual(expect.any(String));

    const closing = f.manager.close();
    releasePrompt.resolve();
    const outcome = await closing;

    expect(outcome.failures).toEqual([]);
    expect(f.runVerifier).not.toHaveBeenCalled();
    const settled = await f.manager.getProgress(f.contractId);
    expect(settled?.subtasks.t1.status).toBe('todo');
    expect(settled?.subtasks.t1.retry_count ?? 0).toBe(0);
    expect(settled?.subtasks.t1.verification_attempt_id).toBeUndefined();
    const durable = JSON.parse(await fsp.readFile(path.join(
      f.clawDir, 'contract', 'verification-outcomes', f.contractId, `${attemptId}.json`,
    ), 'utf8')) as { kind: string; attempt_id: string };
    expect(durable).toMatchObject({ kind: 'interrupted', attempt_id: attemptId });
  });
});
