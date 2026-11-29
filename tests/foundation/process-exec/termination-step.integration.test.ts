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
// Fixture child stays alive until the engine (or cleanup) terminates it.
const FIXTURE_KEEPALIVE_MS = 1000;
const FIXTURE_MAX_STEPS = 100;
const FIXTURE_TEST_TIMEOUT_MS = 15000;
const FIXTURE_SCRIPT = [
  'process.on("SIGTERM", () => process.exit(0));',
  `const KEEPALIVE_MS = ${FIXTURE_KEEPALIVE_MS};`,
  'setInterval(() => {}, KEEPALIVE_MS);',
].join(' ');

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
    const spawned = await spawnDetached(process.execPath, ['-e', FIXTURE_SCRIPT], { cwd });
    expect(spawned.kind).toBe('spawned');
    if (spawned.kind !== 'spawned') return;

    const captured = captureOwnedProcessRef(spawned.pid);
    expect(captured.kind).toBe('captured');
    if (captured.kind !== 'captured') return;
    owned = { ref: captured.value, pid: spawned.pid };

    let step = beginTermination(captured.value, TIMING);
    // Poll wakes shorten each wait; the cap only bounds a misbehaving fixture.
    for (let call = 0; call < FIXTURE_MAX_STEPS; call += 1) {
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
  }, FIXTURE_TEST_TIMEOUT_MS);
});
