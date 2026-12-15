import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import {
  inspectLifecycle,
  subscribeLifecycle,
  type LifecycleObservation,
  type LifecycleSubscription,
} from '../../../src/foundation/process-manager/lifecycle-observation.js';
import { requestRunMode } from '../../../src/foundation/process-manager/run-intent.js';
import { getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const POLL_INTERVAL_MS = 5;

let tempDir: string | undefined;
let nodeFs: FileSystem;
let ctx: ProcessManagerContext;
const daemonDir = () => testClawDaemonDir(tempDir!, 'claw-lifecycle');

interface SubscriptionScope {
  subscription: LifecycleSubscription;
  iterator: AsyncIterator<LifecycleObservation>;
}
const subscriptions = new Set<SubscriptionScope>();

async function withSubscription<T>(body: (scope: SubscriptionScope) => Promise<T>): Promise<T> {
  const subscription = subscribeLifecycle(ctx, daemonDir(), { pollIntervalMs: POLL_INTERVAL_MS });
  const scope = { subscription, iterator: subscription[Symbol.asyncIterator]() };
  subscriptions.add(scope);
  try {
    return await body(scope);
  } finally {
    await scope.subscription.close();
    await scope.iterator.return?.();
    subscriptions.delete(scope);
  }
}

async function nextFor(
  iterator: AsyncIterator<LifecycleObservation>,
  label: string,
): Promise<LifecycleObservation> {
  let result: IteratorResult<LifecycleObservation> | undefined;
  let failed = false;
  let failure: unknown;
  void iterator.next().then(
    value => { result = value; },
    error => { failed = true; failure = error; },
  );
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  if (failed) throw failure;
  if (result === undefined) throw new Error(`no lifecycle observation after scheduled poll: ${label}`);
  if (result.done === true || result.value === undefined) throw new Error(`subscription ended before ${label}`);
  return result.value;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  tempDir = await createTrackedTempDir('lifecycle-observation-');
  nodeFs = createNoFsyncFileSystem(tempDir);
  const { audit } = makeAudit();
  ctx = { fs: nodeFs, audit };
  // Phase 2280 E05: production establishes the resource root before requests.
  nodeFs.ensureDirSync(daemonDir());
});

afterEach(async () => {
  try {
    for (const scope of subscriptions) {
      await scope.subscription.close();
      await scope.iterator.return?.();
    }
  } finally {
    subscriptions.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (tempDir !== undefined) await cleanupTempDir(tempDir);
    tempDir = undefined;
  }
});

describe('phase 2280 C01: lifecycle observation', () => {
  it('distinguishes never_requested, eligible running and suppressed stopped states', async () => {
    const initial = inspectLifecycle(ctx, daemonDir());
    expect(initial.intent).toEqual({ kind: 'never_requested' });
    expect(initial.admission).toMatchObject({ kind: 'waiting' });
    expect(initial.process).toMatchObject({ kind: 'absent' });
    expect(initial.revision).toBe(0);

    const running = await requestRunMode(ctx, daemonDir(), 'running');
    expect(running.kind).toBe('committed');
    const eligible = inspectLifecycle(ctx, daemonDir());
    expect(eligible.intent).toMatchObject({ kind: 'known', value: { mode: 'running', revision: 1 } });
    expect(eligible.admission).toEqual({ kind: 'eligible', revision: 1 });

    await requestRunMode(ctx, daemonDir(), 'stopped');
    const suppressed = inspectLifecycle(ctx, daemonDir());
    expect(suppressed.intent).toMatchObject({ kind: 'known', value: { mode: 'stopped', revision: 2 } });
    expect(suppressed.admission).toMatchObject({ kind: 'suppressed' });
  });

  it('never treats unknown or malformed state as healthy or eligible', async () => {
    const intentPath = getRunIntentPath(daemonDir());
    nodeFs.ensureDirSync(path.dirname(intentPath));
    nodeFs.writeAtomicSync(intentPath, '{broken');

    const observation = inspectLifecycle(ctx, daemonDir());
    expect(observation.intent.kind).toBe('unknown');
    expect(observation.admission.kind).toBe('unknown');
    expect(observation.revision).toBe(0);
  });

  it('notifies on disk changes, survives a close, and close alone never mutates intent', async () => {
    await withSubscription(async ({ subscription, iterator }) => {
      const first = await nextFor(iterator, 'initial observation');
      expect(first.intent.kind).toBe('never_requested');

      const running = await requestRunMode(ctx, daemonDir(), 'running');
      expect(running.kind).toBe('committed');
      const second = await nextFor(iterator, 'running observation');
      expect(second.intent).toMatchObject({ kind: 'known', value: { mode: 'running', revision: 1 } });
      expect(second.admission).toEqual({ kind: 'eligible', revision: 1 });

      await requestRunMode(ctx, daemonDir(), 'stopped');
      const third = await nextFor(iterator, 'stopped observation');
      expect(third.intent).toMatchObject({ kind: 'known', value: { mode: 'stopped', revision: 2 } });
      expect(third.admission).toMatchObject({ kind: 'suppressed' });

      const intentBeforeClose = nodeFs.readSync(getRunIntentPath(daemonDir()));
      await subscription.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(nodeFs.readSync(getRunIntentPath(daemonDir()))).toBe(intentBeforeClose);

      // A missed notification is harmless: consumers can always re-read the disk fact.
      const reread = inspectLifecycle(ctx, daemonDir());
      expect(reread.intent).toMatchObject({ kind: 'known', value: { mode: 'stopped', revision: 2 } });
      expect(reread.revision).toBe(2);
      expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });
  });

  it('phase2298 unchanged polls do not emit and close resolves pending next', async () => {
    await withSubscription(async ({ subscription, iterator }) => {
      await nextFor(iterator, 'initial observation');
      let result: IteratorResult<LifecycleObservation> | undefined;
      const pending = iterator.next().then(value => { result = value; return value; });
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
      expect(result).toBeUndefined();
      expect(vi.getTimerCount()).toBe(1);
      await subscription.close();
      expect(await pending).toEqual({ done: true, value: undefined });
      expect(vi.getTimerCount()).toBe(0);
      expect(inspectLifecycle(ctx, daemonDir()).intent.kind).toBe('never_requested');
    });
  });

  it('phase2298 body failure closes timer and pending iterator before teardown', async () => {
    await requestRunMode(ctx, daemonDir(), 'running');
    const before = nodeFs.readSync(getRunIntentPath(daemonDir()));
    const cause = new Error('phase2298 injected assertion-path failure');
    let closeCallCount = () => 0;
    let pending: Promise<IteratorResult<LifecycleObservation>> | undefined;
    await expect(withSubscription(async ({ subscription, iterator }) => {
      const close = vi.spyOn(subscription, 'close');
      closeCallCount = () => close.mock.calls.length;
      await nextFor(iterator, 'initial observation');
      pending = iterator.next();
      throw cause;
    })).rejects.toBe(cause);
    expect(closeCallCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(pending).toBeDefined();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(nodeFs.readSync(getRunIntentPath(daemonDir()))).toBe(before);
  });
});
