import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
  __test_saveRandomDreamState,
  runRandomDream,
  type RandomDreamOptions,
} from '../../../src/core/memory/random-dream.js';
import { MEMORY_AUDIT_EVENTS } from '../../../src/core/memory/audit-events.js';
import { prepareRandomDreamInputFixture } from './random-dream-prepare-fixture.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createClawTopology } from '../../../src/core/claw-topology/index.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { CronRunner, type CronEventSink } from '../../../src/foundation/cron/runner.js';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

async function rejection(promise: Promise<unknown>): Promise<AggregateError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    return error as AggregateError;
  }
  throw new Error('expected rejection');
}

describe('random-dream settlement failures', () => {
  let root: string;
  let motionDir: string;

  beforeEach(async () => {
    root = await createTempDir();
    motionDir = path.join(root, 'motion');
    await fs.mkdir(path.join(motionDir, 'inbox', 'pending'), { recursive: true });
    await fs.mkdir(path.join(root, 'claws', 'claw-1', 'contract', 'archive', 'contract-1'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(root);
  });

  function fixture(overrides: Partial<RandomDreamOptions> = {}) {
    const fileSystem = new NodeFileSystem({ baseDir: root });
    const schedule = vi.fn().mockResolvedValue('abcd1234');
    const cancel = vi.fn();
    const opts: RandomDreamOptions = {
      clawTopology: createClawTopology({ fs: fileSystem, chestnutRoot: root, motionDir }),
      motionDir: motionDir as RandomDreamOptions['motionDir'],
      taskSystem: { schedule, cancel } as unknown as RandomDreamOptions['taskSystem'],
      prepareSubagentInput: prepareRandomDreamInputFixture,
      fs: fileSystem,
      motionFs: new NodeFileSystem({ baseDir: motionDir }),
      audit: makeMockAudit(),
      notifyMotion: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    return { opts, schedule, cancel };
  }

  it('holds an in-flight schedule return and persists its identity/budget after cancellation', async () => {
    const controller = new AbortController();
    const scheduleStarted = deferred();
    const scheduleRelease = deferred();
    const fullTaskId = '123e4567-e89b-42d3-a456-426614174000';
    const { opts, schedule, cancel } = fixture({
      signal: controller.signal,
      subagentTimeoutMs: 60_000,
      shortIdIndex: { resolve: vi.fn(() => fullTaskId) } as RandomDreamOptions['shortIdIndex'],
    });
    schedule.mockImplementation(async () => {
      scheduleStarted.resolve();
      await scheduleRelease.promise;
      return 'abcd1234';
    });

    const running = runRandomDream(opts);
    let settled = false;
    void running.then(() => { settled = true; });
    await scheduleStarted.promise;
    controller.abort(new Error('job cancelled'));
    await Promise.resolve();
    expect(settled).toBe(false);

    scheduleRelease.resolve();
    await running;

    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle).toHaveLength(1);
    expect(state.pendingLateSettle[0]).toMatchObject({
      taskId: 'abcd1234',
      fullTaskId,
      contractIds: ['contract-1'],
      expectedTimeoutAt: state.pendingLateSettle[0].scheduledAt + 60_000,
    });
    expect(schedule).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(opts.audit.write).toHaveBeenCalledWith(
      MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_PENDING,
      'taskId=abcd1234',
      expect.stringMatching(/^expected_timeout_at=\d+$/),
      'wait_outcome=cancelled',
    );
    expect(vi.mocked(opts.audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_SUBAGENT_TIMEOUT
    )).toEqual([]);
  });

  it('rejects schedule failure without fabricating a pending identity', async () => {
    const scheduleError = new Error('schedule rejected');
    const { opts } = fixture();
    vi.mocked(opts.taskSystem.schedule).mockRejectedValue(scheduleError);

    const error = await rejection(runRandomDream(opts));

    expect(error.errors).toContain(scheduleError);
    expect(error.message).toContain('stage=schedule');
    expect(error.message).toContain('schedule rejected');
    expect(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8').catch(() => '')).toBe('');
  });

  it('persists the short identity when full-id resolution fails and delivers the original error', async () => {
    const resolveError = new Error('identity index unavailable');
    const { opts } = fixture({
      shortIdIndex: { resolve: () => { throw resolveError; } },
    });

    const error = await rejection(runRandomDream(opts));

    expect(error.errors).toContain(resolveError);
    expect(error.message).toContain('taskId=abcd1234');
    expect(error.message).toContain('stage=resolve_full_task_id');
    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle[0].taskId).toBe('abcd1234');
    expect(state.pendingLateSettle[0].fullTaskId).toBeUndefined();
  });

  it('attempts the identity save when subagent_started audit fails', async () => {
    const auditError = new Error('started audit unavailable');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation((event, ...cols) => {
      if (event === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_JOB && cols.includes('step=subagent_started')) {
        throw auditError;
      }
    });
    const { opts } = fixture({ audit });
    const write = vi.spyOn(opts.fs, 'writeAtomicSync');

    const error = await rejection(runRandomDream(opts));

    expect(write).toHaveBeenCalledWith('.random-dream-state.json', expect.any(String));
    expect(error.errors).toContain(auditError);
    expect(error.message).toContain('stage=subagent_started_audit');
    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle[0].taskId).toBe('abcd1234');
  });

  it('projects storage and audit causes with identity/stages through the real Cron error record', async () => {
    const startedAuditError = new Error('started audit projection failed');
    const writeError = new Error('state write projection failed');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation((event, ...cols) => {
      if (event === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_JOB && cols.includes('step=subagent_started')) {
        throw startedAuditError;
      }
    });
    const { opts } = fixture({ audit });
    vi.spyOn(opts.fs, 'writeAtomicSync').mockImplementation(() => { throw writeError; });
    const sink = { write: vi.fn() } as unknown as CronEventSink;
    const runner = new CronRunner([{
      name: 'random-dream-test',
      enabled: true,
      schedule: { type: 'hourly' },
      handler: () => runRandomDream(opts),
    }], sink);

    runner.tick();
    await vi.waitFor(() => {
      expect(vi.mocked(sink.write).mock.calls.some(call => call[0] === CRON_AUDIT_EVENTS.JOB_ERROR)).toBe(true);
    });

    const errorCall = vi.mocked(sink.write).mock.calls.find(call => call[0] === CRON_AUDIT_EVENTS.JOB_ERROR)!;
    const projected = errorCall.find(column => typeof column === 'string' && column.startsWith('error='));
    expect(projected).toEqual(expect.stringContaining('taskId=abcd1234'));
    expect(projected).toEqual(expect.stringContaining('stage=subagent_started_audit'));
    expect(projected).toEqual(expect.stringContaining('stage=state_write'));
    expect(projected).toEqual(expect.stringContaining(startedAuditError.message));
    expect(projected).toEqual(expect.stringContaining(writeError.message));
  });

  it('keeps observation, storage, and failure-audit causes distinct and readable', () => {
    const invariantError = new Error('invariant audit failed');
    const crossSourceError = new Error('cross-source audit failed');
    const writeError = new Error('state disk full');
    const failureAuditError = new Error('failure audit unavailable');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation(event => {
      if (event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_INVARIANT_VIOLATED) throw invariantError;
      if (event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH) throw crossSourceError;
      if (event === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_ERROR) throw failureAuditError;
    });
    const fileSystem = { writeAtomicSync: vi.fn(() => { throw writeError; }) };
    const duplicate = { taskId: 'task-1', scheduledAt: 1, expectedTimeoutAt: 2, contractIds: [] };

    let thrown: unknown;
    try {
      __test_saveRandomDreamState(fileSystem as never, {
        completedContractIds: 'invalid',
        pendingLateSettle: [duplicate, duplicate],
      } as never, audit);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    const error = thrown as AggregateError;
    expect(fileSystem.writeAtomicSync).toHaveBeenCalledOnce();
    expect(error.errors).toEqual(expect.arrayContaining([
      invariantError, crossSourceError, writeError, failureAuditError,
    ]));
    expect(error.message).toContain('stage=state_invariant_audit');
    expect(error.message).toContain('stage=state_cross_source_audit');
    expect(error.message).toContain('stage=state_write');
    expect(error.message).toContain('stage=state_error_audit');
    expect(error.message).toContain('state disk full');
    expect(error.message).toContain('failure audit unavailable');
  });

  it('continues every observation check and preserves each audit failure', () => {
    const rc2AuditError = new Error('RC2 audit unavailable');
    const rc3AuditError = new Error('RC3 audit unavailable');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation((event, ...cols) => {
      if (event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH
        && cols.includes('kind=rc2_pending_taskId_duplicate')) throw rc2AuditError;
      if (event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH
        && cols.includes('kind=rc3_pending_timing_invalid')) throw rc3AuditError;
    });
    const fileSystem = { writeAtomicSync: vi.fn() };
    const duplicate = { taskId: 'task-1', scheduledAt: 2, expectedTimeoutAt: 1, contractIds: [] };

    let thrown: unknown;
    try {
      __test_saveRandomDreamState(fileSystem as never, {
        completedContractIds: [],
        pendingLateSettle: [duplicate, duplicate],
      }, audit);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    const error = thrown as AggregateError;
    expect(vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH
    )).toEqual(expect.arrayContaining([
      expect.arrayContaining(['kind=rc2_pending_taskId_duplicate']),
      expect.arrayContaining(['kind=rc3_pending_timing_invalid']),
    ]));
    expect(error.errors).toEqual(expect.arrayContaining([rc2AuditError, rc3AuditError]));
    expect(error.message).toContain('RC2 audit unavailable');
    expect(error.message).toContain('RC3 audit unavailable');
    expect(fileSystem.writeAtomicSync).toHaveBeenCalledOnce();
  });

  it('recovers a sent but unconfirmed notification by delivery id without resending', async () => {
    const taskDir = path.join(motionDir, 'tasks', 'queues', 'results', 'abcd1234');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, 'result.txt'), 'done');
    await fs.writeFile(path.join(taskDir, 'daemon.log'), '[DREAM_OUTPUT contract_id="contract-1"]insight[/DREAM_OUTPUT]');
    const notifyMotion = vi.fn(async (message: Parameters<RandomDreamOptions['notifyMotion']>[0]) => {
      const doneDir = path.join(motionDir, 'inbox', 'done');
      await fs.mkdir(doneDir, { recursive: true });
      await fs.writeFile(
        path.join(doneDir, 'notice.md'),
        `---\nid: rd-1\ntype: random_dream_completed\nfrom: random-dream\nto: \"\"\npriority: normal\ntimestamp: ${new Date().toISOString()}\ndelivery_id: ${message.extraFields?.delivery_id}\n---\nbody`,
      );
    });
    const { opts, schedule } = fixture({ notifyMotion });
    const originalWrite = opts.fs.writeAtomicSync.bind(opts.fs);
    let stateWrites = 0;
    vi.spyOn(opts.fs, 'writeAtomicSync').mockImplementation((file, content) => {
      if (file === '.random-dream-state.json' && ++stateWrites === 3) {
        throw new Error('confirmation save failed');
      }
      return originalWrite(file, content);
    });

    const firstError = await rejection(runRandomDream(opts));
    expect(firstError.message).toContain('confirmation save failed');
    expect(notifyMotion).toHaveBeenCalledOnce();

    await runRandomDream(opts);

    expect(notifyMotion).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledOnce();
    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingNotifications).toEqual([]);
  });
});
