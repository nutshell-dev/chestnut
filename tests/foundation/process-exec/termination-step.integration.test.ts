import { appendFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  advanceTermination,
  beginTermination,
  captureOwnedProcessRef,
  inspectProcessRef,
  spawnDetached,
  type TerminationCheckpoint,
  type TerminationStep,
} from '../../../src/foundation/process-exec/index.js';
import { createScopedTempDirSync } from '../../utils/temp.js';
import {
  createOwnedTerminationFixture,
  type FixtureCleanup,
} from './owned-termination-fixture.js';

const TIMING = { graceMs: 2000, confirmMs: 1000, pollIntervalMs: 50 };
const SUPPORTED = process.platform === 'darwin' || process.platform === 'linux';
const FIXTURE_KEEPALIVE_MS = 1000;
const FIXTURE_CONFIRM_WINDOW_MS = 2000;
const FIXTURE_CONFIRM_POLL_MS = 50;
const FIXTURE_MAX_STEPS = 100;
const FIXTURE_TEST_TIMEOUT_MS = 15000;
const FIXTURE_DIR_PREFIX = 'phase2279-owned-fixture-';
const FIXTURE_SCRIPT = [
  'process.on("SIGTERM", () => process.exit(0));',
  `const KEEPALIVE_MS = ${FIXTURE_KEEPALIVE_MS};`,
  'setInterval(() => {}, KEEPALIVE_MS);',
].join(' ');

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function requireCheckpoint(step: TerminationStep): TerminationCheckpoint {
  if (step.kind === 'blocked' && step.checkpoint === null) {
    throw new Error('blocked step has no checkpoint');
  }
  return step.checkpoint;
}

function cleanupFailure(cleanup: FixtureCleanup): Error {
  return new Error(
    `owned fixture cleanup did not confirm gone: ${JSON.stringify(cleanup)}`,
  );
}

describe('stepwise termination with an owned fixture', () => {
  it.skipIf(!SUPPORTED)('terminates only its own captured child and retains evidence', async () => {
    const { dir, retention } = createScopedTempDirSync(FIXTURE_DIR_PREFIX);
    const artifactPath = path.join(dir, 'termination-steps.jsonl');
    const fixture = createOwnedTerminationFixture({
      spawn: async () => {
        const outcome = await spawnDetached(
          process.execPath,
          ['-e', FIXTURE_SCRIPT],
          { cwd: dir },
        );
        return outcome.kind === 'spawned'
          ? { kind: 'spawned', pid: outcome.pid }
          : { kind: 'failed', failure: outcome.failure };
      },
      capture: captureOwnedProcessRef,
      inspect: inspectProcessRef,
      signal: (pid, signal) => process.kill(pid, signal),
      now: Date.now,
      sleep,
      confirmWindowMs: FIXTURE_CONFIRM_WINDOW_MS,
      pollIntervalMs: FIXTURE_CONFIRM_POLL_MS,
      retention,
      writeEvidence: record => {
        appendFileSync(artifactPath, `${JSON.stringify(record)}\n`);
      },
    });

    let bodyFailure: unknown;
    let terminal: TerminationStep | undefined;
    try {
      const started = await fixture.start();
      if (started.kind === 'spawn_failed') {
        throw new Error(`fixture spawn failed: ${String(started.failure)}`);
      }
      if (started.kind === 'capture_failed') {
        throw new Error(`fixture capture failed: ${JSON.stringify(started.capture)}`);
      }
      terminal = beginTermination(started.ref, TIMING);
      fixture.recordStep(terminal);
      for (let call = 0; call < FIXTURE_MAX_STEPS; call += 1) {
        if (terminal.kind !== 'progress') break;
        if (terminal.next.kind === 'wait') {
          await sleep(Math.max(0, terminal.next.atMs - Date.now()));
        }
        terminal = await advanceTermination({
          kind: 'continue',
          checkpoint: requireCheckpoint(terminal),
        });
        fixture.recordStep(terminal);
      }
      expect(terminal.kind).toBe('complete');
      if (terminal.kind === 'complete') expect(terminal.outcome).toBe('gone');
    } catch (error) {
      bodyFailure = error;
    }

    const cleanup = await fixture.cleanup();
    // Success also leaves the stepwise facts in the reporter output.
    console.log(JSON.stringify({ fixture: fixture.archive(), cleanup }));
    if (bodyFailure !== undefined) {
      if (cleanup.kind === 'confirmed_gone') throw bodyFailure;
      throw new AggregateError(
        [bodyFailure, cleanupFailure(cleanup)],
        'owned fixture test and cleanup both failed; original body failure is the cause',
        { cause: bodyFailure },
      );
    }
    expect(cleanup.kind).toBe('confirmed_gone');
    if (cleanup.kind === 'confirmed_gone') {
      expect(cleanup.completionError).toBeUndefined();
      expect(cleanup.evidenceErrors).toEqual([]);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);
});
