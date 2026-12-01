import { makeTestAgentAccess, makeTestPermissionChecker } from '../../helpers/agent-access.js';
/** Phase 2253 D: public admission and accepted-attempt close interleavings. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { ContractSystem } from '../../../src/core/contract/manager.js';
import { CONTRACT_AUDIT_EVENTS } from '../../../src/core/contract/audit-events.js';
import type { ProgressData } from '../../../src/core/contract/types.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { makeAudit, waitForNextAuditEvent } from '../../helpers/audit.js';
import { makeContractYaml } from '../../helpers/contract-yaml.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tempDirs: string[] = [];
const managers: ContractSystem[] = [];
const releases: Array<() => void> = [];

afterEach(async () => {
  releases.splice(0).forEach(release => release());
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await Promise.all(tempDirs.splice(0).map(cleanupTempDir));
});

async function fixture(tag: string, options: { sync?: boolean } = {}) {
  const root = await createTrackedTempDir(`chestnut-phase2253-admission-${tag}-`);
  tempDirs.push(root);
  const clawDir = path.join(root, 'claws', 'admission-claw');
  await fsp.mkdir(clawDir, { recursive: true });
  const fs = new NodeFileSystem({ baseDir: clawDir });
  const registry = createToolRegistry();
  const audit = makeAudit();
  const runVerifier = vi.fn();
  const manager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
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
    verification: options.sync
      ? []
      : [{ subtask_id: 't1', type: 'llm', prompt_file: 'verification/t1.prompt.txt' }],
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
  return { manager, contractId, clawDir, fs, runVerifier, ctx, audit };
}

describe('ContractSystem verification close admission', () => {
  it('D-REG: registration audit failure prevents factory and remains visible to close', async () => {
    const f = await fixture('registration-audit');
    const originalWrite = f.audit.audit.write.bind(f.audit.audit);
    vi.spyOn(f.audit.audit, 'write').mockImplementation((type, ...cols) => {
      if (type === CONTRACT_AUDIT_EVENTS.VERIFIER_REGISTERED) {
        throw new Error('REGISTER_AUDIT_EIO');
      }
      return originalWrite(type, ...cols);
    });
    const backgroundDone = waitForNextAuditEvent(
      f.audit.emitter,
      CONTRACT_AUDIT_EVENTS.VERIFICATION_BACKGROUND_DONE,
    );

    await f.manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, f.ctx);
    await backgroundDone;
    expect(f.runVerifier).not.toHaveBeenCalled();
    const outcome = await f.manager.close();
    expect(outcome.failures.join('\n')).toContain('REGISTER_AUDIT_EIO');
  });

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

  it('D01: direct private execution is rejected after close before reading or starting', async () => {
    const f = await fixture('closed-direct');
    await f.manager.close();
    const internals = f.manager as unknown as {
      runLLMVerification(
        promptFile: string,
        contractAbsDir: string,
        contractId: string,
        subtaskId: string,
        subtaskDesc: string,
        evidence: string,
        artifacts: string[],
        attemptId: string,
      ): Promise<unknown>;
    };

    await expect(internals.runLLMVerification(
      'verification/t1.prompt.txt',
      path.join(f.clawDir, 'contract', 'active', f.contractId),
      f.contractId,
      't1',
      'T1',
      'direct evidence',
      [],
      '44444444-4444-4444-4444-444444444444',
    )).rejects.toMatchObject({ code: 'VERIFICATION_ADMISSION_CLOSED' });
    expect(f.runVerifier).not.toHaveBeenCalled();
  });

  it('D-SYNC: closing during final preparation prevents an unauthorized sync save', async () => {
    const f = await fixture('sync-before-write', { sync: true });
    const checkEntered = deferred();
    const releaseCheck = deferred();
    releases.push(releaseCheck.resolve);
    let saves = 0;
    const internals = f.manager as unknown as {
      checkAllCompleted(contractId: string, progress: ProgressData): Promise<boolean>;
      saveActiveProgressExisting(contractId: string, progress: ProgressData): Promise<void>;
    };
    const originalCheck = internals.checkAllCompleted.bind(f.manager);
    internals.checkAllCompleted = async (contractId, progress) => {
      checkEntered.resolve();
      await releaseCheck.promise;
      return originalCheck(contractId, progress);
    };
    internals.saveActiveProgressExisting = async () => { saves += 1; };

    const submitting = f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'sync pending',
    }, f.ctx);
    await checkEntered.promise;
    const closing = f.manager.close();
    releaseCheck.resolve();

    await expect(submitting).rejects.toMatchObject({ code: 'VERIFICATION_ADMISSION_CLOSED' });
    await closing;
    expect(saves).toBe(0);
    expect(f.runVerifier).not.toHaveBeenCalled();
    expect((await f.manager.getProgress(f.contractId))?.subtasks.t1.status).toBe('todo');
  });

  it('D-SYNC: an authorized in-flight sync save completes without manufacturing a verifier', async () => {
    const f = await fixture('sync-write-in-flight', { sync: true });
    const saveEntered = deferred();
    const releaseSave = deferred();
    releases.push(releaseSave.resolve);
    const internals = f.manager as unknown as {
      saveActiveProgressExisting(contractId: string, progress: ProgressData): Promise<void>;
    };
    const originalSave = internals.saveActiveProgressExisting.bind(f.manager);
    internals.saveActiveProgressExisting = async (contractId, progress) => {
      saveEntered.resolve();
      await releaseSave.promise;
      return originalSave(contractId, progress);
    };

    const submitting = f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'sync write',
    }, f.ctx);
    await saveEntered.promise;
    let closeSettled = false;
    const closing = f.manager.close().then(outcome => {
      closeSettled = true;
      return outcome;
    });
    await Promise.resolve();
    expect(closeSettled).toBe(false);
    releaseSave.resolve();

    await expect(submitting).resolves.toMatchObject({ success: true });
    await closing;
    expect(f.runVerifier).not.toHaveBeenCalled();
    expect((await f.manager.getProgress(f.contractId))?.subtasks.t1.status).toBe('completed');
  });

  it('D-QUEUE: a queued start is held by close and never reaches its save call', async () => {
    const f = await fixture('queue-gate');
    const queueOwnerEntered = deferred();
    const releaseQueueOwner = deferred();
    const queuedStartEntered = deferred();
    releases.push(releaseQueueOwner.resolve);
    let t1StartSaves = 0;
    const internals = f.manager as unknown as {
      _submitSyncCompletion(
        contractId: string,
        subtaskId: string,
        facts: { evidence: string; artifacts?: string[]; at: string },
      ): Promise<unknown>;
      saveActiveProgressExisting(contractId: string, progress: ProgressData): Promise<void>;
      transitionVerificationAttempt(
        contractId: string,
        subtaskId: string,
        transition: { kind: string },
      ): Promise<unknown>;
    };
    const originalSave = internals.saveActiveProgressExisting.bind(f.manager);
    internals.saveActiveProgressExisting = async (contractId, progress) => {
      if (progress.subtasks.t2.status === 'completed' && progress.subtasks.t1.status === 'todo') {
        queueOwnerEntered.resolve();
        await releaseQueueOwner.promise;
      }
      if (progress.subtasks.t1.status === 'in_progress') t1StartSaves += 1;
      return originalSave(contractId, progress);
    };
    const originalTransition = internals.transitionVerificationAttempt.bind(f.manager);
    internals.transitionVerificationAttempt = (contractId, subtaskId, transition) => {
      const result = originalTransition(contractId, subtaskId, transition);
      if (transition.kind === 'start') queuedStartEntered.resolve();
      return result;
    };

    const queueOwner = internals._submitSyncCompletion(f.contractId, 't2', {
      evidence: 'queue owner', at: new Date().toISOString(),
    });
    await queueOwnerEntered.promise;
    const submitting = f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'queued behind owner',
    }, f.ctx);
    await queuedStartEntered.promise;
    const closing = f.manager.close();
    releaseQueueOwner.resolve();

    await queueOwner;
    await expect(submitting).rejects.toMatchObject({ code: 'VERIFICATION_ADMISSION_CLOSED' });
    await closing;
    expect(t1StartSaves).toBe(0);
    expect(f.runVerifier).not.toHaveBeenCalled();
    expect((await f.manager.getProgress(f.contractId))?.subtasks.t1.status).toBe('todo');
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

  it.each(['sync_throw', 'async_reject'])(
    'D-FACTORY: %s is observed and persisted without leaking execution work',
    async mode => {
      const f = await fixture(`factory-${mode}`);
      if (mode === 'sync_throw') {
        f.runVerifier.mockImplementation(() => { throw new Error('FACTORY_SYNC_THROW'); });
      } else {
        f.runVerifier.mockRejectedValue(new Error('FACTORY_ASYNC_REJECT'));
      }
      let durable: { attempt_id: string; kind: string; error?: { message: string } } | undefined;
      const internals = f.manager as unknown as {
        _persistVerificationOutcome(outcome: unknown): Promise<'persisted' | 'idempotent' | 'conflict'>;
      };
      const originalPersist = internals._persistVerificationOutcome.bind(f.manager);
      internals._persistVerificationOutcome = async outcome => {
        durable = outcome as typeof durable;
        return originalPersist(outcome);
      };
      const backgroundDone = waitForNextAuditEvent(
        f.audit.emitter,
        CONTRACT_AUDIT_EVENTS.VERIFICATION_BACKGROUND_DONE,
      );

      await f.manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, f.ctx);
      await backgroundDone;
      const outcome = await f.manager.close();

      expect(f.runVerifier).toHaveBeenCalledTimes(1);
      expect(f.manager.getActiveVerifierCount()).toBe(0);
      expect(outcome.failures).toEqual([]);
      expect(durable).toMatchObject({
        kind: 'execution_unavailable',
        error: { message: expect.stringContaining(mode === 'sync_throw' ? 'FACTORY_SYNC_THROW' : 'FACTORY_ASYNC_REJECT') },
      });
      expect((await f.manager.getProgress(f.contractId))?.subtasks.t1.status).toBe('todo');
    },
  );

  it('E-INTERRUPT: interrupted persist conflict is returned by real close', async () => {
    const f = await fixture('interrupt-conflict-close');
    const factoryEntered = deferred();
    let rejectFactory!: (error: unknown) => void;
    f.runVerifier.mockImplementation(() => {
      factoryEntered.resolve();
      return new Promise((_resolve, reject) => { rejectFactory = reject; });
    });
    const internals = f.manager as unknown as {
      _persistVerificationOutcome(outcome: unknown): Promise<'persisted' | 'idempotent' | 'conflict'>;
    };
    internals._persistVerificationOutcome = async () => 'conflict';
    await f.manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, f.ctx);
    await factoryEntered.promise;
    const attemptId = (await f.manager.getProgress(f.contractId))?.subtasks.t1.verification_attempt_id;

    const closing = f.manager.close();
    rejectFactory(new DOMException('stopped by close', 'AbortError'));
    const outcome = await closing;

    expect(outcome.failures.join('\n')).toContain('stage=interrupt_cleanup');
    expect(outcome.failures.join('\n')).toContain('durableReceipt=conflict');
    expect(outcome.failures.join('\n')).toContain(`attempt=${attemptId}`);
    expect((await f.manager.getProgress(f.contractId))?.subtasks.t1.status).toBe('in_progress');
  });

  it('E-UNAVAILABLE: unavailable outcome write failure is returned by real close', async () => {
    const f = await fixture('unavailable-failure-close');
    f.runVerifier.mockRejectedValue(new Error('EXEC_UNAVAILABLE_CLOSE'));
    const persistEntered = deferred();
    const releasePersist = deferred();
    releases.push(releasePersist.resolve);
    const internals = f.manager as unknown as {
      _persistVerificationOutcome(outcome: unknown): Promise<'persisted' | 'idempotent' | 'conflict'>;
    };
    internals._persistVerificationOutcome = async () => {
      persistEntered.resolve();
      await releasePersist.promise;
      throw new Error('UNAVAILABLE_CLOSE_OUTCOME_EIO');
    };
    await f.manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, f.ctx);
    await persistEntered.promise;

    const closing = f.manager.close();
    releasePersist.resolve();
    const outcome = await closing;

    expect(outcome.failures.join('\n')).toContain('stage=unavailable_cleanup');
    expect(outcome.failures.join('\n')).toContain('UNAVAILABLE_CLOSE_OUTCOME_EIO');
  });

  it('D-WRITE: an authorized start save is awaited and then settled as interrupted', async () => {
    const f = await fixture('start-write-success');
    const writeEntered = deferred();
    const releaseWrite = deferred();
    releases.push(releaseWrite.resolve);
    let attemptId: string | undefined;
    const internals = f.manager as unknown as {
      saveActiveProgressExisting(contractId: string, progress: ProgressData): Promise<void>;
    };
    const originalSave = internals.saveActiveProgressExisting.bind(f.manager);
    internals.saveActiveProgressExisting = async (contractId, progress) => {
      if (progress.subtasks.t1.status === 'in_progress' && !attemptId) {
        attemptId = progress.subtasks.t1.verification_attempt_id;
        writeEntered.resolve();
        await releaseWrite.promise;
      }
      return originalSave(contractId, progress);
    };

    const submitting = f.manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'write in flight',
    }, f.ctx);
    await writeEntered.promise;
    expect(attemptId).toEqual(expect.any(String));
    let closeSettled = false;
    const closing = f.manager.close().then(outcome => {
      closeSettled = true;
      return outcome;
    });
    await Promise.resolve();
    expect(closeSettled).toBe(false);
    releaseWrite.resolve();

    await expect(submitting).resolves.toMatchObject({ success: true, metadata: { async: true } });
    expect((await closing).failures).toEqual([]);
    expect(f.runVerifier).not.toHaveBeenCalled();
    const durable = JSON.parse(await fsp.readFile(path.join(
      f.clawDir, 'contract', 'verification-outcomes', f.contractId, `${attemptId}.json`,
    ), 'utf8')) as { kind: string; attempt_id: string };
    expect(durable).toMatchObject({ kind: 'interrupted', attempt_id: attemptId });
    expect((await f.manager.getProgress(f.contractId))?.subtasks.t1.status).toBe('todo');
  });

  it.each(['START_WRITE_FAILED', 'START_WRITE_UNKNOWN'])(
    'D-WRITE: %s is retained without manufacturing an accepted attempt',
    async writeError => {
      const f = await fixture(`start-write-${writeError}`);
      const writeEntered = deferred();
      const releaseWrite = deferred();
      releases.push(releaseWrite.resolve);
      let attemptId: string | undefined;
      const internals = f.manager as unknown as {
        saveActiveProgressExisting(contractId: string, progress: ProgressData): Promise<void>;
      };
      internals.saveActiveProgressExisting = async (_contractId, progress) => {
        if (progress.subtasks.t1.status === 'in_progress') {
          attemptId = progress.subtasks.t1.verification_attempt_id;
          writeEntered.resolve();
          await releaseWrite.promise;
          throw new Error(writeError);
        }
        throw new Error('unexpected non-start save');
      };

      const submitting = f.manager.createSubmitSubtaskTool().execute({
        subtask: 't1', evidence: 'write failure',
      }, f.ctx);
      await writeEntered.promise;
      const closing = f.manager.close();
      releaseWrite.resolve();
      await expect(submitting).rejects.toThrow(writeError);
      const outcome = await closing;

      expect(outcome.failures.join('\n')).toContain(writeError);
      expect(f.runVerifier).not.toHaveBeenCalled();
      const progress = await f.manager.getProgress(f.contractId);
      expect(progress?.subtasks.t1.status).toBe('todo');
      expect(progress?.subtasks.t1.verification_attempt_id).toBeUndefined();
      await expect(fsp.access(path.join(
        f.clawDir, 'contract', 'verification-outcomes', f.contractId, `${attemptId}.json`,
      ))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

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
    ), 'utf8')) as { kind: string; attempt_id: string; reason?: string };
    expect(durable).toMatchObject({ kind: 'interrupted', attempt_id: attemptId });
    expect(durable.reason).toContain('Contract closing');
  });
});
