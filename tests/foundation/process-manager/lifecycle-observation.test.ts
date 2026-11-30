import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import {
  inspectLifecycle,
  subscribeLifecycle,
  type LifecycleObservation,
} from '../../../src/foundation/process-manager/lifecycle-observation.js';
import { requestRunMode } from '../../../src/foundation/process-manager/run-intent.js';
import { getRunIntentPath } from '../../../src/foundation/process-manager/paths.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const EVENT_TIMEOUT_MS = 2000;
const POLL_INTERVAL_MS = 5;

let tempDir: string | undefined;
let nodeFs: NodeFileSystem;
let ctx: ProcessManagerContext;
const daemonDir = () => testClawDaemonDir(tempDir!, 'claw-lifecycle');

async function nextFor(
  iterator: AsyncIterator<LifecycleObservation>,
  label: string,
): Promise<LifecycleObservation> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      iterator.next().then(result => {
        if (result.done === true || result.value === undefined) {
          throw new Error(`subscription ended before ${label}`);
        }
        return result.value;
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), EVENT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

beforeEach(async () => {
  tempDir = await createTrackedTempDir('lifecycle-observation-');
  nodeFs = new NodeFileSystem({ baseDir: tempDir });
  const { audit } = makeAudit();
  ctx = { fs: nodeFs, audit };
  // Phase 2280 E05: production establishes the resource root before requests.
  nodeFs.ensureDirSync(daemonDir());
});

afterEach(async () => {
  if (tempDir !== undefined) await cleanupTempDir(tempDir);
  tempDir = undefined;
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
    const subscription = subscribeLifecycle(ctx, daemonDir(), { pollIntervalMs: POLL_INTERVAL_MS });
    const iterator = subscription[Symbol.asyncIterator]();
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
    expect(nodeFs.readSync(getRunIntentPath(daemonDir()))).toBe(intentBeforeClose);

    // A missed notification is harmless: consumers can always re-read the disk fact.
    const reread = inspectLifecycle(ctx, daemonDir());
    expect(reread.intent).toMatchObject({ kind: 'known', value: { mode: 'stopped', revision: 2 } });
    expect(reread.revision).toBe(2);
  });
});
