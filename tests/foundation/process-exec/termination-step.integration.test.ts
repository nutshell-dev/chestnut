import * as os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  advanceTermination,
  beginTermination,
  captureOwnedProcessRef,
  inspectProcessRef,
  spawnDetached,
  type ProcessRef,
  type TerminationCheckpoint,
  type TerminationStep,
} from '../../../src/foundation/process-exec/index.js';

const TIMING = { graceMs: 2000, confirmMs: 1000, pollIntervalMs: 50 };
const SUPPORTED = process.platform === 'darwin' || process.platform === 'linux';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

let owned: { ref: ProcessRef; pid: number } | undefined;

afterEach(() => {
  if (owned === undefined) return;
  const { ref, pid } = owned;
  owned = undefined;
  if (inspectProcessRef(ref).kind !== 'alive') return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // silent: the fixture disappeared between the identity check and cleanup.
  }
});

function requireCheckpoint(step: TerminationStep): TerminationCheckpoint {
  if (step.kind === 'blocked' && step.checkpoint === null) {
    throw new Error('blocked step has no checkpoint');
  }
  return step.checkpoint;
}

describe('stepwise termination with an owned fixture', () => {
  it.skipIf(!SUPPORTED)('terminates only its own captured child', async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    const cwd = os.tmpdir();
    const spawned = await spawnDetached(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
      { cwd },
    );
    expect(spawned.kind).toBe('spawned');
    if (spawned.kind !== 'spawned') return;

    const captured = captureOwnedProcessRef(spawned.pid);
    expect(captured.kind).toBe('captured');
    if (captured.kind !== 'captured') return;
    owned = { ref: captured.value, pid: spawned.pid };

    let step = beginTermination(captured.value, TIMING);
    for (let call = 0; call < 40; call += 1) {
      if (step.kind === 'blocked' || step.kind === 'complete') break;
      if (step.next.kind === 'wait') {
        await sleep(Math.max(0, step.next.atMs - Date.now()));
      }
      step = await advanceTermination({
        kind: 'continue',
        checkpoint: requireCheckpoint(step),
      });
    }

    expect(step.kind).toBe('complete');
    if (step.kind !== 'complete') return;
    expect(step.outcome).toBe('gone');
    owned = undefined;
  }, 15000);
});
