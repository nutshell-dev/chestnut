import { makeTestAgentAccess, makeTestPermissionChecker } from '../../helpers/agent-access.js';
/** Phase 2253 C/E: close owns complete post-verdict processing, not just execution. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { ContractSystem } from '../../../src/core/contract/manager.js';
import type { VerifierExecutionRef } from '../../../src/core/contract/types.js';
import type { SubagentFinalOutcome } from '../../../src/core/subagent/index.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { makeContractYaml } from '../../helpers/contract-yaml.js';
import { makeExecContext } from '../../helpers/exec-context.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const tempDirs: string[] = [];
const managers: ContractSystem[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await Promise.all(tempDirs.splice(0).map(cleanupTempDir));
});

function passedExecution(completion?: Promise<SubagentFinalOutcome>): VerifierExecutionRef {
  const identity = {
    runId: 'verifier-close-settlement',
    attemptId: 'attempt-close-settlement',
    resultDir: 'tasks/sync/subagent/verifier-close-settlement',
  };
  const outcome: SubagentFinalOutcome = {
    identity,
    kind: 'completed',
    content: 'passed',
    recovery: 'none',
    artifacts: [],
    degraded: [],
    persistence: {
      executionDir: `${identity.resultDir}/execution`,
      outcome: {
        path: `${identity.resultDir}/execution/attempts/1/outcome.json`,
        kind: 'durable',
        persisted: true,
        durable: true,
      },
      events: [],
      stops: [],
    },
    rawResult: { text: '', capturedResult: { passed: true, reason: 'ok' } },
  };
  return { identity, completion: completion ?? Promise.resolve(outcome) };
}

describe('ContractSystem complete verification settlement', () => {
  it('keeps close pending after a real verdict until durable processing finishes', async () => {
    const root = await createTrackedTempDir('chestnut-phase2253-settlement-');
    tempDirs.push(root);
    const clawDir = path.join(root, 'claws', 'settlement-claw');
    await fsp.mkdir(clawDir, { recursive: true });
    const fs = new NoFsyncFileSystem({ baseDir: clawDir });
    const registry = createToolRegistry();
    const audit = makeAudit();
    const runVerifier = vi.fn(async (): Promise<VerifierExecutionRef> => passedExecution());
    const manager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      clawDir,
      clawId: 'settlement-claw',
      fs,
      audit: audit.audit,
      llm: {} as never,
      toolRegistry: registry,
      fsFactory: baseDir => new NoFsyncFileSystem({ baseDir }),
      runVerifier,
      deliverCancellation: async () => {},
      notifyClaw: vi.fn(),
    });
    managers.push(manager);
    const contractId = await manager.create(makeContractYaml({
      title: 'Close settlement',
      goal: 'Wait for the complete business operation',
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

    const persistEntered = deferred();
    const releasePersist = deferred();
    const internals = manager as unknown as {
      _persistVerificationOutcome(outcome: unknown): Promise<'persisted' | 'idempotent' | 'conflict'>;
    };
    const originalPersist = internals._persistVerificationOutcome.bind(manager);
    internals._persistVerificationOutcome = async outcome => {
      persistEntered.resolve();
      await releasePersist.promise;
      return originalPersist(outcome);
    };

    const ctx = makeExecContext({
      clawDir,
      workspaceDir: path.join(clawDir, 'clawspace'),
      syncDir: path.join(clawDir, 'tasks', 'sync'),
      fs,
      llm: {} as never,
      registry,
    });
    await expect(manager.createSubmitSubtaskTool().execute({
      subtask: 't1', evidence: 'evidence',
    }, ctx)).resolves.toMatchObject({ success: true, metadata: { async: true } });
    await persistEntered.promise;
    await expect(runVerifier).toHaveBeenCalledTimes(1);

    let closeSettled = false;
    const closing = manager.close().then(outcome => {
      closeSettled = true;
      return outcome;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeSettled).toBe(false);
    const outerStop = deferred<'outer_wait_stopped'>();
    const outerObservation = Promise.race([closing, outerStop.promise]);
    outerStop.resolve('outer_wait_stopped');
    expect(await outerObservation).toBe('outer_wait_stopped');
    expect(closeSettled).toBe(false);

    releasePersist.resolve();
    const outcome = await closing;
    expect(outcome.failures).toEqual([]);
    const progress = await manager.getProgress(contractId);
    expect(progress?.subtasks.t1.status).toBe('completed');
    expect(progress?.subtasks.t1.retry_count ?? 0).toBe(0);
  });

  it('D-FACTORY: synchronous close inside factory still waits for the returned real completion', async () => {
    const root = await createTrackedTempDir('chestnut-phase2253-factory-reentry-');
    tempDirs.push(root);
    const clawDir = path.join(root, 'claws', 'settlement-claw');
    await fsp.mkdir(clawDir, { recursive: true });
    const fs = new NoFsyncFileSystem({ baseDir: clawDir });
    const registry = createToolRegistry();
    const completion = deferred<SubagentFinalOutcome>();
    const template = passedExecution();
    const gatedExecution = passedExecution(completion.promise);
    const factoryEntered = deferred();
    let manager!: ContractSystem;
    let closing: ReturnType<ContractSystem['close']> | undefined;
    const runVerifier = vi.fn(() => {
      closing = manager.close();
      factoryEntered.resolve();
      return Promise.resolve(gatedExecution);
    });
    manager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      clawDir,
      clawId: 'settlement-claw',
      fs,
      audit: makeAudit().audit,
      llm: {} as never,
      toolRegistry: registry,
      fsFactory: baseDir => new NoFsyncFileSystem({ baseDir }),
      runVerifier,
      deliverCancellation: async () => {},
      notifyClaw: vi.fn(),
    });
    managers.push(manager);
    const contractId = await manager.create(makeContractYaml({
      title: 'Factory close reentry',
      goal: 'Attach and await the real returned execution',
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

    await manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, ctx);
    await factoryEntered.promise;
    expect(closing).toBeDefined();
    let closeSettled = false;
    const observedClose = closing!.then(outcome => {
      closeSettled = true;
      return outcome;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeSettled).toBe(false);

    completion.resolve(await template.completion);
    expect((await observedClose).failures).toEqual([]);
    expect(runVerifier).toHaveBeenCalledTimes(1);
    expect(manager.getActiveVerifierCount()).toBe(0);
    expect((await manager.getProgress(contractId))?.subtasks.t1.status).toBe('completed');
  });

  it('returns post-verdict persist AbortError in close failures without writing interrupted', async () => {
    const root = await createTrackedTempDir('chestnut-phase2253-verdict-failure-');
    tempDirs.push(root);
    const clawDir = path.join(root, 'claws', 'settlement-claw');
    await fsp.mkdir(clawDir, { recursive: true });
    const fs = new NoFsyncFileSystem({ baseDir: clawDir });
    const registry = createToolRegistry();
    const manager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      clawDir,
      clawId: 'settlement-claw',
      fs,
      audit: makeAudit().audit,
      llm: {} as never,
      toolRegistry: registry,
      fsFactory: baseDir => new NoFsyncFileSystem({ baseDir }),
      runVerifier: async () => passedExecution(),
      deliverCancellation: async () => {},
      notifyClaw: vi.fn(),
    });
    managers.push(manager);
    const contractId = await manager.create(makeContractYaml({
      title: 'Known verdict settlement',
      goal: 'Preserve a real pass when processing fails',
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
    const persistEntered = deferred();
    const releasePersist = deferred();
    const internals = manager as unknown as {
      _persistVerificationOutcome(outcome: unknown): Promise<'persisted' | 'idempotent' | 'conflict'>;
    };
    internals._persistVerificationOutcome = async () => {
      persistEntered.resolve();
      await releasePersist.promise;
      throw new DOMException('verdict persist aborted', 'AbortError');
    };
    const ctx = makeExecContext({
      clawDir,
      workspaceDir: path.join(clawDir, 'clawspace'),
      syncDir: path.join(clawDir, 'tasks', 'sync'),
      fs,
      llm: {} as never,
      registry,
    });
    await manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, ctx);
    await persistEntered.promise;
    const accepted = await manager.getProgress(contractId);
    const attemptId = accepted?.subtasks.t1.verification_attempt_id;

    const closing = manager.close();
    releasePersist.resolve();
    const first = await closing;
    const repeated = await manager.close();

    expect(first.failures).toHaveLength(1);
    expect(first.failures[0]).toContain('stage=outcome_processing');
    expect(first.failures[0]).toContain(`attempt=${attemptId}`);
    expect(first.failures[0]).toContain('knownVerdict=passed');
    expect(first.failures[0]).toContain('durableReceipt=unconfirmed');
    expect(repeated.failures).toEqual(first.failures);
    const progress = await manager.getProgress(contractId);
    expect(progress?.subtasks.t1.status).toBe('in_progress');
    expect(progress?.subtasks.t1.retry_count ?? 0).toBe(0);
    expect(progress?.subtasks.t1.verification_attempt_id).toBe(attemptId);
    await expect(fsp.access(path.join(
      clawDir, 'contract', 'verification-outcomes', contractId, `${attemptId}.json`,
    ))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
