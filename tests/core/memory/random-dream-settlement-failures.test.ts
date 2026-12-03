import { fixtureCompletionGate } from './completion-gate-fixture.js';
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

const CROSS_SOURCE_DIAGNOSTICS = [
  {
    event: MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH,
    columns: ['kind=rc2_pending_taskId_duplicate', 'dup_ids=pending-old', 'dup_count=1'],
  },
  {
    event: MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH,
    columns: ['kind=rc3_pending_timing_invalid', 'bad_ids=pending-old,pending-old', 'bad_count=2'],
  },
];

const INVARIANT_DIAGNOSTIC = {
  event: MEMORY_AUDIT_EVENTS.MEMORY_DREAM_INVARIANT_VIOLATED,
  columns: [
    'kind=random_completedContractIds_not_array',
    'source=random_dream_save',
    'actual=string',
  ],
};

function oldPending(scheduledAt = 2, contractIds: string[] = []) {
  return {
    taskId: 'pending-old',
    scheduledAt,
    expectedTimeoutAt: scheduledAt - 1,
    contractIds,
  };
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
    get completionGate() { return fixtureCompletionGate(this.motionFs); },
      audit: makeMockAudit(),
      notifyMotion: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    return { opts, schedule, cancel };
  }

  async function runObservationCron(failDiagnostics: boolean) {
    const scheduledAt = Date.now();
    await fs.writeFile(path.join(root, '.random-dream-state.json'), JSON.stringify({
      schema_version: 2,
      completedContractIds: [],
      pendingLateSettle: [
        oldPending(scheduledAt, ['contract-old']),
        oldPending(scheduledAt, ['contract-old']),
      ],
      pendingNotifications: [],
    }));
    const sinkError = new Error('CROSS_SOURCE_SINK_UNAVAILABLE');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation(event => {
      if (failDiagnostics && event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH) {
        throw sinkError;
      }
    });
    const controller = new AbortController();
    const { opts, schedule, cancel } = fixture({ signal: controller.signal, audit });
    schedule.mockImplementation(async () => {
      controller.abort(new Error('controlled cancellation after schedule admission'));
      return 'newtask1';
    });
    const sink = { write: vi.fn() } as unknown as CronEventSink;
    const handlerDone = deferred();
    let handlerError: unknown;
    const runner = new CronRunner([{
      name: 'random-dream-observation-test',
      enabled: true,
      schedule: { type: 'hourly' },
      handler: async () => {
        try {
          await runRandomDream(opts);
        } catch (error) {
          handlerError = error;
          throw error;
        } finally {
          handlerDone.resolve();
        }
      },
    }], sink);

    try {
      runner.tick();
      await handlerDone.promise;
      if (failDiagnostics) {
        await vi.waitFor(() => {
          expect(vi.mocked(sink.write).mock.calls.some(call =>
            call[0] === CRON_AUDIT_EVENTS.JOB_ERROR
          )).toBe(true);
        });
      }
    } finally {
      await runner.requestStop().completion;
    }

    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle.slice(0, 2)).toEqual([
      oldPending(scheduledAt, ['contract-old']),
      oldPending(scheduledAt, ['contract-old']),
    ]);
    expect(state.pendingLateSettle[2]).toMatchObject({
      taskId: 'newtask1', contractIds: ['contract-1'],
    });
    expect(schedule).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_SUBAGENT_TIMEOUT
    )).toEqual([]);
    const diagnosticCalls = vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH
    );
    const errorCall = vi.mocked(sink.write).mock.calls.find(call =>
      call[0] === CRON_AUDIT_EVENTS.JOB_ERROR
    );
    const projected = errorCall?.find(column =>
      typeof column === 'string' && column.startsWith('error=')
    );
    return {
      sinkError, handlerError, diagnosticCalls, projected,
      jobErrorCount: vi.mocked(sink.write).mock.calls.filter(call =>
        call[0] === CRON_AUDIT_EVENTS.JOB_ERROR
      ).length,
      audit,
    };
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

  it('F1-03: keeps invariant, cross-source, storage, and failure-audit payloads distinct', () => {
    const sinkError = new Error('OBSERVATION_SINK_UNAVAILABLE');
    const writeError = new Error('state disk full');
    const failureAuditError = new Error('failure audit unavailable');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation(event => {
      if (event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_INVARIANT_VIOLATED
        || event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH) throw sinkError;
      if (event === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_ERROR) throw failureAuditError;
    });
    const fileSystem = { writeAtomicSync: vi.fn(() => { throw writeError; }) };

    let thrown: unknown;
    try {
      __test_saveRandomDreamState(fileSystem as never, {
        completedContractIds: 'invalid',
        pendingLateSettle: [oldPending(), oldPending()],
      } as never, audit);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    const error = thrown as AggregateError;
    expect(fileSystem.writeAtomicSync).toHaveBeenCalledOnce();
    expect(error.errors).toEqual([
      sinkError, sinkError, sinkError, writeError, failureAuditError,
    ]);
    for (const diagnostic of [INVARIANT_DIAGNOSTIC, ...CROSS_SOURCE_DIAGNOSTICS]) {
      expect(error.message).toContain(`diagnostic=${JSON.stringify(diagnostic)}`);
    }
    expect(error.message).toContain('stage=state_invariant_audit');
    expect(error.message).toContain('stage=state_cross_source_audit');
    expect(error.message).toContain('stage=state_write');
    expect(error.message).toContain('stage=state_error_audit');
    expect(error.message).toContain('state disk full');
    expect(error.message).toContain('failure audit unavailable');
  });

  it('F1-01: preserves both complete diagnostic payloads when one sink error repeats', () => {
    const sinkError = new Error('CROSS_SOURCE_SINK_UNAVAILABLE');
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation(event => {
      if (event === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH) throw sinkError;
    });
    const fileSystem = { writeAtomicSync: vi.fn() };

    let thrown: unknown;
    try {
      __test_saveRandomDreamState(fileSystem as never, {
        completedContractIds: [],
        pendingLateSettle: [oldPending(), oldPending()],
      }, audit);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    const error = thrown as AggregateError;
    expect(vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH
    )).toEqual(CROSS_SOURCE_DIAGNOSTICS.map(diagnostic => [diagnostic.event, ...diagnostic.columns]));
    expect(error.errors).toEqual([sinkError, sinkError]);
    for (const diagnostic of CROSS_SOURCE_DIAGNOSTICS) {
      expect(error.message).toContain(`diagnostic=${JSON.stringify(diagnostic)}`);
    }
    expect(error.message).toContain('dup_count=1');
    expect(error.message).toContain('bad_count=2');
    expect(fileSystem.writeAtomicSync).toHaveBeenCalledOnce();
  });

  it('F1-02: healthy observation audits deliver original payloads without a failure aggregate', () => {
    const audit = makeMockAudit();
    const fileSystem = { writeAtomicSync: vi.fn() };

    expect(() => __test_saveRandomDreamState(fileSystem as never, {
      completedContractIds: [],
      pendingLateSettle: [oldPending(), oldPending()],
    }, audit)).not.toThrow();

    expect(vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.MEMORY_DREAM_CROSS_SOURCE_MISMATCH
    )).toEqual(CROSS_SOURCE_DIAGNOSTICS.map(diagnostic => [diagnostic.event, ...diagnostic.columns]));
    expect(vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_ERROR
    )).toEqual([]);
    expect(fileSystem.writeAtomicSync).toHaveBeenCalledOnce();
  });

  it('F1-04: real Cron JOB_ERROR preserves old-task diagnostics with the new settlement context', async () => {
    const result = await runObservationCron(true);

    expect(result.handlerError).toBeInstanceOf(AggregateError);
    expect((result.handlerError as AggregateError).errors).toEqual([
      result.sinkError, result.sinkError,
    ]);
    expect(result.projected).toEqual(expect.stringContaining('taskId=newtask1'));
    expect(result.projected).toEqual(expect.stringContaining('stage=state_cross_source_audit'));
    expect(result.projected).toEqual(expect.stringContaining(result.sinkError.message));
    for (const diagnostic of CROSS_SOURCE_DIAGNOSTICS) {
      expect(result.projected).toEqual(
        expect.stringContaining(`diagnostic=${JSON.stringify(diagnostic)}`),
      );
    }
  });

  it('F1-05: healthy real-chain observation has no JOB_ERROR and delivers both diagnostics', async () => {
    const result = await runObservationCron(false);

    expect(result.handlerError).toBeUndefined();
    expect(result.jobErrorCount).toBe(0);
    expect(result.diagnosticCalls).toEqual(CROSS_SOURCE_DIAGNOSTICS.map(diagnostic => [
      diagnostic.event, ...diagnostic.columns,
    ]));
    expect(result.audit.write).toHaveBeenCalledWith(
      MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_PENDING,
      'taskId=newtask1',
      expect.stringMatching(/^expected_timeout_at=\d+$/),
      'wait_outcome=cancelled',
    );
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
