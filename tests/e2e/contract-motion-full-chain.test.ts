/**
 * contract-motion-full-chain e2e (phase 1168 α-5)
 *
 * 验证 contract system 全链：create → completeSubtask → verifier → verification → archive。
 * Mirror phase 1020 cancel propagation 装配 + stub runContractVerifier。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ContractSystem } from '../../src/core/contract/manager.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { createToolRegistry } from '../../src/foundation/tools/index.js';
import { makeContractYaml } from '../helpers/contract-yaml.js';
import { CONTRACT_AUDIT_EVENTS } from '../../src/core/contract/audit-events.js';
import {
  WAIT_FOR_DEFAULT_BUDGET_MS,
  SUBAGENT_LONG_TIMEOUT_MS,
} from '../helpers/test-timeouts.js';
import { createAuditEmitterHelper, type AuditEmitterHelper } from '../helpers/audit-emitter.js';
import { waitForPathExists } from '../helpers/wait-for-file.js';
import { completeSubtask } from '../helpers/contract-subtask.js';

/** Vitest protection budget only; the tested I/O has its own owner. */
const CONTRACT_MOTION_CHAIN_RUNNER_TIMEOUT_MS = 15_000;

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

const { mockRunContractVerifier } = vi.hoisted(() => ({
  mockRunContractVerifier: vi.fn(),
}));

vi.mock('../../src/core/contract/verifier-job.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/core/contract/verifier-job.js')>();
  return {
    ...mod,
    runContractVerifier: mockRunContractVerifier,
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('fs/promises')>();
  return { ...mod, rm: vi.fn(mod.rm), mkdir: vi.fn(mod.mkdir) };
});

vi.mock('../helpers/wait-for-file.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../helpers/wait-for-file.js')>();
  return { ...mod, waitForPathExists: vi.fn(mod.waitForPathExists) };
});

describe('contract-motion-full-chain (phase 1168 α-5)', () => {
  let testDir: string;
  let clawDir: string;
  let manager: ContractSystem;
  let nodeFs: NodeFileSystem;
  let auditHelper: AuditEmitterHelper;
  let ownsCaseDirectory = false;

  async function prepareCaseDirectory(dir: string, caseClawDir: string): Promise<void> {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(caseClawDir, { recursive: true });
  }

  async function cleanupCaseDirectory(dir: string | undefined): Promise<void> {
    const errors: unknown[] = [];
    try {
      if (dir !== undefined) await fs.rm(dir, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    try {
      vi.restoreAllMocks();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'case cleanup failed');
  }

  beforeEach(async () => {
    ownsCaseDirectory = false;
    vi.restoreAllMocks();
    mockRunContractVerifier.mockReset();
    vi.mocked(waitForPathExists).mockClear();

    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    testDir = path.join(os.tmpdir(), `.test-contract-motion-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
    ownsCaseDirectory = true;
    clawDir = path.join(testDir, 'claws', 'test-claw');
    await prepareCaseDirectory(testDir, clawDir);

    nodeFs = new NodeFileSystem({ baseDir: clawDir });
    // phase 361: event-driven audit emitter 替原 setTimeout poll loop
    const baseAudit = {
      write: () => {},
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    };
    auditHelper = createAuditEmitterHelper(baseAudit as never);
    const mockLlm = { id: 'mock-llm' } as any;
    manager = new ContractSystem({ clawDir, clawId: 'test-claw', fs: nodeFs, audit: auditHelper.audit as any, llm: mockLlm, toolRegistry: createToolRegistry(), fsFactory,
    clawsDir: '/tmp/test/claws',
    deliverCancellation: async () => {},
    notifyClaw: vi.fn(),});
  });

  afterEach(async () => {
    try {
      await cleanupCaseDirectory(ownsCaseDirectory ? testDir : undefined);
    } finally {
      ownsCaseDirectory = false;
    }
  });

  async function setupPromptFile(contractId: string) {
    const promptDir = path.join(clawDir, 'contract/active', contractId, 'verification');
    await fs.mkdir(promptDir, { recursive: true });
    await fs.writeFile(path.join(promptDir, 'task-1.prompt.txt'), 'Check: {{evidence}}');
  }

  async function waitForAudit(type: string, timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS): Promise<void> {
    // phase 361: event-driven 替原 setTimeout poll
    await auditHelper.waitFor((evs) => evs.some(e => e[0] === type), timeoutMs);
  }

  async function waitForArchive(contractId: string, timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS): Promise<void> {
    // phase 367: file-watcher 监父 dir 'addDir' 事件 替原 50ms fs.access polling
    await waitForPathExists(path.join(clawDir, 'contract/archive/completed', contractId), timeoutMs);
  }

  // ───── Case 1: happy path ─────
  it('happy: completeSubtask → verifier PASS → verification archive', async () => {
    mockRunContractVerifier.mockResolvedValue({
      passed: true,
      structured: { passed: true, reason: 'ok' },
    });

    const contractId = await manager.create(makeContractYaml({
      title: 'Happy Contract',
      subtasks: [{ id: 'task-1', description: 'T1' }],
      verification: [{ subtask_id: 'task-1', type: 'llm', prompt_file: 'verification/task-1.prompt.txt' }],
    }));

    await setupPromptFile(contractId);

    await completeSubtask(manager, {
      contractId,
      subtaskId: 'task-1',
      evidence: 'done',
    });

    await waitForAudit('contract_verification_background_done');
    await waitForArchive(contractId);
    expect(waitForPathExists).toHaveBeenCalledWith(
      path.join(clawDir, 'contract/archive/completed', contractId),
      WAIT_FOR_DEFAULT_BUDGET_MS,
    );

    const passedEvents = auditHelper.events.filter(e => e[0] === CONTRACT_AUDIT_EVENTS.PASSED);
    expect(passedEvents.length).toBeGreaterThanOrEqual(1);
  });

  // ───── Case 2: verifier FAIL ─────
  it('verifier FAIL → verification reject + verification_failed audit', async () => {
    mockRunContractVerifier.mockResolvedValue({
      passed: false,
      feedback: 'rejected by verifier',
      structured: { passed: false, reason: 'bad', issues: ['issue1'] },
    });

    const contractId = await manager.create(makeContractYaml({
      title: 'Fail Contract',
      subtasks: [{ id: 'task-1', description: 'T1' }],
      verification: [{ subtask_id: 'task-1', type: 'llm', prompt_file: 'verification/task-1.prompt.txt' }],
    }));

    await setupPromptFile(contractId);

    await completeSubtask(manager, {
      contractId,
      subtaskId: 'task-1',
      evidence: 'done',
    });

    await waitForAudit('contract_verification_background_done');

    const failedEvents = auditHelper.events.filter(e => e[0] === CONTRACT_AUDIT_EVENTS.VERIFICATION_FAILED);
    expect(failedEvents.length).toBeGreaterThanOrEqual(1);

    const archiveDir = path.join(clawDir, 'contract/archive', contractId);
    const archived = await fs.access(archiveDir).then(() => true).catch(() => false);
    expect(archived).toBe(false);
  });

  // ───── Case 3: cancel mid-flight ─────
  it('cancel mid-flight → verifier abort + no verification_failed to cancelled inbox', async () => {
    let abortHandler: (() => void) | null = null;

    mockRunContractVerifier.mockImplementation(async (config: { signal?: AbortSignal }) => {
      return new Promise((_, reject) => {
        const onAbort = () => reject(new Error('AbortError: signal aborted'));
        if (config.signal?.aborted) {
          onAbort();
          return;
        }
        config.signal?.addEventListener('abort', onAbort);
        abortHandler = () => config.signal?.removeEventListener('abort', onAbort);
      });
    });

    const contractId = await manager.create(makeContractYaml({
      title: 'Cancel Contract',
      subtasks: [{ id: 'task-1', description: 'T1' }],
      verification: [{ subtask_id: 'task-1', type: 'llm', prompt_file: 'verification/task-1.prompt.txt' }],
    }));

    await setupPromptFile(contractId);

    const completePromise = completeSubtask(manager, {
      contractId,
      subtaskId: 'task-1',
      evidence: 'done',
    });
    await completePromise;

    // phase 376: VERIFIER_REGISTERED audit event 替原 getActiveVerifierCount polling
    await waitForAudit(CONTRACT_AUDIT_EVENTS.VERIFIER_REGISTERED);

    await manager.cancel(contractId, 'test cancel');

    // Wait for background to finish (long-poll budget for verifier teardown).
    await waitForAudit('contract_verification_background_done', SUBAGENT_LONG_TIMEOUT_MS);

    // verification_failed should NOT be emitted for cancelled contract
    const failedEvents = auditHelper.events.filter(e => e[0] === CONTRACT_AUDIT_EVENTS.VERIFICATION_FAILED);
    expect(failedEvents.length).toBe(0);

    abortHandler?.();
  }, CONTRACT_MOTION_CHAIN_RUNNER_TIMEOUT_MS);

  it('F02: archive wait rejects with the same ordinary Error', async () => {
    const cause = new Error('archive watch failed');
    vi.mocked(waitForPathExists).mockRejectedValueOnce(cause);

    await expect(waitForArchive('ordinary-error')).rejects.toBe(cause);
    expect(waitForPathExists).toHaveBeenCalledTimes(1);
  });

  it('F03: archive wait preserves an AggregateError and both child identities', async () => {
    const primary = new Error('same failure message');
    const close = new Error('same failure message');
    const cause = new AggregateError([primary, close], 'archive wait and close failed');
    vi.mocked(waitForPathExists).mockRejectedValueOnce(cause);

    await expect(waitForArchive('aggregate-error')).rejects.toBe(cause);
    expect(cause.errors[0]).toBe(primary);
    expect(cause.errors[1]).toBe(close);
    expect(waitForPathExists).toHaveBeenCalledTimes(1);
  });

  it('F03: archive wait preserves a non-Error rejection value', async () => {
    const cause = 'raw archive watcher failure';
    vi.mocked(waitForPathExists).mockRejectedValueOnce(cause);

    await expect(waitForArchive('non-error')).rejects.toBe(cause);
    expect(waitForPathExists).toHaveBeenCalledTimes(1);
  });

  it('F04: archive wait uses the real helper after consuming a one-shot rejection', async () => {
    const cause = new Error('one-shot archive failure');
    vi.mocked(waitForPathExists).mockRejectedValueOnce(cause);
    await expect(waitForArchive('one-shot-error')).rejects.toBe(cause);

    const contractId = 'after-one-shot-error';
    await fs.mkdir(path.join(clawDir, 'contract/archive/completed', contractId), { recursive: true });
    await expect(waitForArchive(contractId)).resolves.toBeUndefined();
    expect(waitForPathExists).toHaveBeenCalledTimes(2);
  });

  it('G01: preparation rejects with the original rm error without calling mkdir', async () => {
    const cause = Object.assign(new Error('preparation rm failed'), { code: 'EACCES' });
    vi.mocked(fs.mkdir).mockClear();
    vi.mocked(fs.rm).mockRejectedValueOnce(cause);

    await expect(prepareCaseDirectory(
      path.join(testDir, 'prepare-rm-failure'),
      path.join(testDir, 'prepare-rm-failure', 'claws', 'test-claw'),
    )).rejects.toBe(cause);
    expect(fs.mkdir).not.toHaveBeenCalled();
  });

  it('G02/G05: an unallocated directory does not rm a previous path and still restores mocks', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.mocked(fs.rm).mockClear();

    await expect(cleanupCaseDirectory(undefined)).resolves.toBeUndefined();
    expect(fs.rm).not.toHaveBeenCalled();
    expect(vi.isMockFunction(Math.random)).toBe(false);
  });

  it('G03: cleanup preserves the rm error and still restores mocks', async () => {
    const cause = Object.assign(new Error('cleanup rm failed'), { code: 'EIO' });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.mocked(fs.rm).mockRejectedValueOnce(cause);

    await expect(cleanupCaseDirectory(testDir)).rejects.toBe(cause);
    expect(vi.isMockFunction(Math.random)).toBe(false);
  });

  it('G04: cleanup aggregates rm and restore errors in order without losing identity', async () => {
    const rmError = new Error('same cleanup failure message');
    const restoreError = new Error('same cleanup failure message');
    const restore = vi.restoreAllMocks.bind(vi);
    vi.mocked(fs.rm).mockRejectedValueOnce(rmError);
    vi.spyOn(vi, 'restoreAllMocks').mockImplementationOnce(() => { throw restoreError; });

    try {
      let caught: unknown;
      try {
        await cleanupCaseDirectory(testDir);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toHaveLength(2);
      expect((caught as AggregateError).errors[0]).toBe(rmError);
      expect((caught as AggregateError).errors[1]).toBe(restoreError);
    } finally {
      restore();
    }
  });

  it('G05: cleanup keeps force semantics for a directory that does not exist', async () => {
    await expect(cleanupCaseDirectory(path.join(testDir, 'absent'))).resolves.toBeUndefined();
  });
});