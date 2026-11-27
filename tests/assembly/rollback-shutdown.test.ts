import { describe, expect, it, vi } from 'vitest';
import { AssemblyConstructionError } from '../../src/assembly/construction-failure.js';
import {
  createAssemblyRollback,
  quiescedAssemblyRollbackWork,
  type AssemblyRollbackWorkHandle,
  type AssemblyRollbackWorkObservation,
} from '../../src/assembly/rollback.js';

function observation(
  work: AssemblyRollbackWorkObservation['work'],
  failures: AssemblyRollbackWorkObservation['failures'] = [],
): AssemblyRollbackWorkObservation {
  return {
    observedAt: '2026-11-27T00:00:00.000Z',
    work,
    pending: work === 'active' ? ['owner:work'] : work === 'unknown' ? ['owner:unknown'] : [],
    failures,
    recoveryRefs: [],
  };
}

function resolvedWork(
  work: AssemblyRollbackWorkObservation['work'],
  failures: AssemblyRollbackWorkObservation['failures'] = [],
): AssemblyRollbackWorkHandle {
  const result = observation(work, failures);
  return { snapshot: () => result, completion: Promise.resolve(result) };
}

describe('Phase 2257 K partial assembly rollback', () => {
  it('K1 retains created/not-created resources and the exact construction cause', async () => {
    const rollback = createAssemblyRollback(vi.fn());
    const llmClose = vi.fn(async () => undefined);
    const cronStart = vi.fn();
    rollback.register('cron_runner', {
      created: false,
      requestWorkStop: () => {
        cronStart();
        return resolvedWork('quiesced');
      },
      release: { kind: 'owner', resource: 'cron_runner' },
      dependsOn: [],
    });
    rollback.register('llm', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close',
        resource: 'llm',
        close: async () => {
          await llmClose();
          return { resource: { resource: 'llm' as const, state: 'closed' as const }, failures: [] };
        },
      },
      dependsOn: ['cron_runner'],
    });

    const cause = new Error('next construction step failed');
    const failure = new AssemblyConstructionError(cause, rollback.run());
    const cleanup = await failure.cleanup.completion;

    expect(failure.cause).toBe(cause);
    expect(cronStart).not.toHaveBeenCalled();
    expect(llmClose).toHaveBeenCalledTimes(1);
    expect(cleanup.resources).toEqual(expect.arrayContaining([
      { resource: 'cron_runner', state: 'not_created' },
      { resource: 'llm', state: 'closed' },
    ]));
  });

  it('K2 keeps dependencies held for active and unknown work without blocking the cause', async () => {
    const rollback = createAssemblyRollback(vi.fn());
    const llmClose = vi.fn(async () => undefined);
    let finish!: (value: AssemblyRollbackWorkObservation) => void;
    let current = observation('active');
    const completion = new Promise<AssemblyRollbackWorkObservation>(resolve => { finish = resolve; });
    rollback.register('task_system', {
      created: true,
      requestWorkStop: () => ({
        snapshot: () => current,
        completion: completion.then(value => {
          current = value;
          return value;
        }),
      }),
      release: { kind: 'owner', resource: 'task_system' },
      dependsOn: [],
    });
    rollback.register('llm', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close',
        resource: 'llm',
        close: async () => {
          await llmClose();
          return { resource: { resource: 'llm' as const, state: 'closed' as const }, failures: [] };
        },
      },
      dependsOn: ['task_system'],
    });

    const cause = new Error('construction stopped while ATS is active');
    const failure = new AssemblyConstructionError(cause, rollback.run());
    expect(failure.cause).toBe(cause);
    expect(failure.cleanup.snapshot().work).toBe('active');
    expect(failure.cleanup.snapshot().resources).toContainEqual({ resource: 'llm', state: 'held' });
    expect(llmClose).not.toHaveBeenCalled();

    finish(observation('quiesced'));
    const drained = await failure.cleanup.completion;
    expect(drained.work).toBe('quiesced');
    expect(llmClose).toHaveBeenCalledTimes(1);

    const unknownRollback = createAssemblyRollback(vi.fn());
    const unknownClose = vi.fn();
    unknownRollback.register('task_system', {
      created: true,
      requestWorkStop: () => resolvedWork('unknown'),
      release: { kind: 'owner', resource: 'task_system' },
      dependsOn: [],
    });
    unknownRollback.register('llm', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close',
        resource: 'llm',
        close: () => {
          unknownClose();
          return { resource: { resource: 'llm' as const, state: 'closed' as const }, failures: [] };
        },
      },
      dependsOn: ['task_system'],
    });
    const unknown = await unknownRollback.run().completion;
    expect(unknown.work).toBe('unknown');
    expect(unknown.resources).toContainEqual({ resource: 'llm', state: 'held' });
    expect(unknownClose).not.toHaveBeenCalled();
  });

  it('K3 transfers LLM release to Runtime and closes it exactly once', async () => {
    const rollback = createAssemblyRollback(vi.fn());
    const llmClose = vi.fn(async () => undefined);
    const runtimeStop = vi.fn(async () => {
      await llmClose();
      return { resource: 'llm' as const, state: 'closed' as const };
    });
    rollback.register('llm', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close',
        resource: 'llm',
        close: async () => {
          await llmClose();
          return { resource: { resource: 'llm' as const, state: 'closed' as const }, failures: [] };
        },
      },
      dependsOn: [],
    });
    rollback.register('runtime', {
      created: true,
      requestWorkStop: () => resolvedWork('quiesced'),
      release: {
        kind: 'close',
        resource: 'llm',
        close: async () => ({ resource: await runtimeStop(), failures: [] }),
      },
      dependsOn: [],
    });
    rollback.handoff('llm', 'runtime');

    const cleanup = await rollback.run().completion;
    expect(llmClose).toHaveBeenCalledTimes(1);
    expect(runtimeStop).toHaveBeenCalledTimes(1);
    expect(cleanup.owners.map(owner => owner.owner)).toEqual(['llm', 'runtime']);
    expect(cleanup.resources).toContainEqual({ resource: 'llm', state: 'closed' });
  });

  it('K4 retains typed failures, throw/rejection, release and reporter failures', async () => {
    const reporter = vi.fn(() => { throw new Error('reporter boom'); });
    const rollback = createAssemblyRollback(reporter);
    const independentClose = vi.fn();
    rollback.register('gateway', {
      created: true,
      requestWorkStop: () => resolvedWork('quiesced', [{ stage: 'handler', error: 'typed boom' }]),
      release: { kind: 'owner', resource: 'gateway' },
      dependsOn: [],
    });
    rollback.register('cron_runner', {
      created: true,
      requestWorkStop: () => { throw new Error('request boom'); },
      release: { kind: 'owner', resource: 'cron_runner' },
      dependsOn: [],
    });
    rollback.register('contract_bridge', {
      created: true,
      requestWorkStop: () => ({
        snapshot: () => observation('active'),
        completion: Promise.reject(new Error('completion boom')),
      }),
      release: { kind: 'owner', resource: 'contract_system_cache' },
      dependsOn: [],
    });
    rollback.register('stream_writer', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close',
        resource: 'stream_writer',
        close: () => { throw new Error('release boom'); },
      },
      dependsOn: [],
    });
    rollback.register('audit_writer', {
      created: true,
      requestWorkStop: quiescedAssemblyRollbackWork,
      release: {
        kind: 'close',
        resource: 'audit_writer',
        close: () => {
          independentClose();
          return { resource: { resource: 'audit_writer', state: 'closed' }, failures: [] };
        },
      },
      dependsOn: [],
    });

    const cleanup = await rollback.run().completion;
    expect(cleanup.work).toBe('unknown');
    expect(cleanup.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'gateway:handler', error: 'typed boom' }),
      expect.objectContaining({ stage: 'cron_runner:request', error: 'request boom' }),
      expect.objectContaining({ stage: 'contract_bridge:completion', error: 'completion boom' }),
      expect.objectContaining({ stage: 'stream_writer:release', error: 'release boom' }),
      expect.objectContaining({ stage: 'rollback:report:cron_runner:request', error: 'reporter boom' }),
      expect.objectContaining({ stage: 'rollback:report:contract_bridge:completion', error: 'reporter boom' }),
      expect.objectContaining({ stage: 'rollback:report:stream_writer', error: 'reporter boom' }),
    ]));
    expect(independentClose).toHaveBeenCalledTimes(1);
    expect(cleanup.resources).toContainEqual({ resource: 'audit_writer', state: 'closed' });
    expect(cleanup.resources).toContainEqual({ resource: 'contract_system_cache', state: 'held' });
  });
});
