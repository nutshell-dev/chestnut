/**
 * Phase 2302 Step C: real two-process stop request. The owner process runs the
 * production receiver with a non-cooperative tool body; the test process is a
 * separate requester that only writes the persisted request and observes the
 * acknowledgement/outcome. The tool stays unfinished until the test releases it.
 */
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { WatcherFactory } from '../../src/foundation/file-watcher/index.js';
import { createSubagentRunner } from '../../src/core/subagent/execution-reference.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { testProcessCapability } from '../helpers/test-process-capability.js';
import { waitForPathExists } from '../helpers/wait-for-file.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';
import { cleanupTempDir, createScopedTempDirSync, getTrackedDirs } from '../utils/temp.js';
import {
  waitForStopOwnerReady,
  withStopOwner,
  type Start,
} from './fixtures/stop-owner.js';

const WORKER = path.resolve(process.cwd(), 'tests/integration/fixtures/stop-request-owner.ts');
const LOADER = path.resolve(process.cwd(), 'tests/integration/fixtures/ats-source-loader.mjs');
const FAILURE_TEST_TIMEOUT_MS = WAIT_FOR_DEFAULT_BUDGET_MS + 5_000;
/** Deliberately short readiness budget for the live-process-without-markers timeout failure case. */
const DELIBERATE_READY_TIMEOUT_MS = 300;

type ScopedDir = ReturnType<typeof createScopedTempDirSync>;

async function withScopedDir<T>(prefix: string, run: (root: string) => Promise<T>): Promise<T> {
  const scope: ScopedDir = createScopedTempDirSync(prefix);
  let bodyFailed = false;
  let bodyError: unknown;
  let value!: T;
  try {
    value = await run(scope.dir);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  }

  const bodyErrors = bodyFailed ? [bodyError] : [];
  const newErrors: unknown[] = [];
  if (bodyFailed) {
    try {
      scope.retention.retain({ code: 'test_failed', error: bodyErrors[0], evidence: { bodyErrors } });
    } catch (error) {
      newErrors.push(error);
    }
  } else {
    try {
      scope.retention.complete();
      await cleanupTempDir(scope.dir);
      if (fsSync.existsSync(scope.dir) || getTrackedDirs().has(scope.dir)) {
        throw new Error(`Scoped temp dir was not fully cleaned: ${scope.dir}`);
      }
    } catch (error) {
      newErrors.push(error);
      try {
        scope.retention.retain({ code: 'test_cleanup_failed', error });
      } catch (retentionError) {
        newErrors.push(retentionError);
      }
    }
  }
  if (newErrors.length > 0) {
    if (bodyErrors.length > 0) {
      throw new AggregateError(
        [...bodyErrors, ...newErrors],
        'Test body and scoped cleanup both failed',
        { cause: bodyErrors[0] },
      );
    }
    throw new AggregateError(newErrors, 'Scoped cleanup failed');
  }
  if (bodyFailed) throw bodyError;
  return value;
}

function workerEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CHESTNUT_ROOT: root,
    CHESTNUT_CALLER_AGENT_ID: undefined,
    CHESTNUT_AGENT_INVOCATION: undefined,
    CHESTNUT_SUBAGENT_TASK_ID: undefined,
    NODE_ENV: 'test',
    NODE_OPTIONS: '',
  };
}

async function withFailureFixture<T>(
  prefix: string,
  run: (fixture: { root: string; markerDir: string }) => Promise<T>,
): Promise<T> {
  return withScopedDir(prefix, async root => {
    const markerDir = path.join(root, 'markers');
    fsSync.mkdirSync(markerDir, { recursive: true });
    return run({ root, markerDir });
  });
}

function failureStart(root: string, markerDir: string, args: string[], command = process.execPath): Start {
  return { command, args, cwd: root, env: workerEnv(root), markerDir };
}

function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => { throw new Error('expected owner startup to reject'); },
    (error: unknown) => error,
  );
}

describe.concurrent('Phase 2302 Step C real owner stop request', () => {
  it('P07/P08: a new process request reaches the live owner, aborts it, and only the real end settles', async () => {
    await withScopedDir('phase2302-stop-owner-', async root => {
      const markerDir = path.join(root, 'markers');
      fsSync.mkdirSync(markerDir, { recursive: true });
      const fs = new NodeFileSystem({ baseDir: root });
      const access = makeTestAgentAccess();
      const runId = 'run-step-c-real';
      const resultDir = 'results/step-c-real';
      const jobPath = path.join(root, 'owner-job.json');
      fsSync.writeFileSync(jobPath, JSON.stringify({
        root,
        markerDir,
        runId,
        resultDir,
        access: JSON.parse(JSON.stringify(access)),
      }));

      await withStopOwner({
        command: process.execPath,
        args: ['--import', LOADER, WORKER, jobPath],
        cwd: root,
        env: workerEnv(root),
        markerDir,
      }, async owner => {
        const { child, identity } = owner;
        expect(child.pid).toBeTypeOf('number');
        expect(identity).toMatchObject({ runId, resultDir });

        const requester = createSubagentRunner({
          fs,
          boundAccess: access,
          process: testProcessCapability(),
        });
        const requestId = randomUUID();
        const requested = await requester.requestStop({
          identity,
          requestId,
          reason: { type: 'caller_requested', actor: 'step-c-test-process' },
        });
        expect(requested.kind).toBe('requested');

        const ackPath = path.join(root, resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
        await waitForPathExists(ackPath);
        await waitForPathExists(path.join(markerDir, 'tool-aborted'));
        expect(fsSync.existsSync(path.join(root, resultDir, 'execution/attempts/1/outcome.json'))).toBe(false);

        const observed = await requester.open({ runId, resultDir, attemptId: identity.attemptId });
        expect(observed).toMatchObject({ kind: 'found', owner: 'alive' });
        if (observed.kind === 'found') {
          expect(observed.view.state).toBe('stopping');
          expect(observed.view.outcome).toBeUndefined();
        }
        expect(await requester.queryStop({ identity, requestId })).toMatchObject({
          kind: 'applied', requestId,
          acknowledgement: { requestId },
        });

        // The non-cooperative tool only ends when the test releases it.
        fsSync.writeFileSync(path.join(markerDir, 'release-tool'), 'release');
        await owner.finish({ code: 0, signal: null });

        const settled = await requester.queryStop({ identity, requestId });
        expect(settled.kind).toBe('settled');
        if (settled.kind === 'settled') {
          expect(settled.outcome.content).toBe('original-owner-result');
          expect(settled.outcome.rawResult).toMatchObject({ executed: 1 });
          expect(settled.durability.durable).toBe(false);
        }
        const outcomeMarker = JSON.parse(fsSync.readFileSync(path.join(markerDir, 'owner-outcome'), 'utf8'));
        expect(outcomeMarker).toMatchObject({
          kind: 'interrupted',
          content: 'original-owner-result',
          attemptId: identity.attemptId,
          rawResult: { source: 'step-c-worker', executed: 1 },
        });
        expect(fsSync.existsSync(path.join(root, resultDir, 'execution/attempts/2/claim.json'))).toBe(false);
      });
    });
  });

  it.each(['file', 'parent'] as const)(
    'R3-01/02: real owner does not abort until its own request %s confirmation succeeds',
    async target => {
      await withScopedDir(`phase2302-stop-confirm-${target}-`, async root => {
        const markerDir = path.join(root, 'markers');
        fsSync.mkdirSync(markerDir, { recursive: true });
        const fs = new NodeFileSystem({ baseDir: root });
        const access = makeTestAgentAccess();
        const runId = `run-r3-${target}`;
        const resultDir = `results/r3-${target}`;
        const faultMarker = path.join(markerDir, 'block-request-confirm');
        const hitMarker = path.join(markerDir, 'confirm-fault-hit');
        fsSync.writeFileSync(faultMarker, 'block');
        const jobPath = path.join(root, 'owner-job.json');
        fsSync.writeFileSync(jobPath, JSON.stringify({
          root,
          markerDir,
          runId,
          resultDir,
          access: JSON.parse(JSON.stringify(access)),
          confirmFaultMarker: faultMarker,
          confirmFaultTarget: target,
          confirmFaultHitMarker: hitMarker,
        }));
        await withStopOwner({
          command: process.execPath,
          args: ['--import', LOADER, WORKER, jobPath],
          cwd: root,
          env: workerEnv(root),
          markerDir,
        }, async owner => {
          const { child, identity } = owner;
          expect(child.pid).toBeTypeOf('number');
          expect(identity).toMatchObject({ runId, resultDir });
          const requester = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
          const requestId = randomUUID();
          const requested = await requester.requestStop({
            identity, requestId, reason: { type: 'caller_requested', actor: 'r3-test' },
          });
          expect(requested.kind).toBe('requested');
          await waitForPathExists(hitMarker);
          expect(fsSync.existsSync(path.join(markerDir, 'tool-aborted')), target).toBe(false);
          expect(fsSync.existsSync(path.join(root, resultDir, 'execution/attempts/1/outcome.json')), target).toBe(false);
          fsSync.rmSync(faultMarker);
          await waitForPathExists(path.join(markerDir, 'tool-aborted'));
          await waitForPathExists(path.join(root, resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`));
          fsSync.writeFileSync(path.join(markerDir, 'release-tool'), 'release');
          await owner.finish({ code: 0, signal: null });
          const settled = await requester.queryStop({ identity, requestId });
          expect(settled.kind).toBe('settled');
          expect(fsSync.existsSync(path.join(root, resultDir, 'execution/attempts/1/outcome.json'))).toBe(true);
        });
      });
    },
  );
});

describe.concurrent('Phase 2368 Step F stop owner readiness failures', () => {
  it('F: exit 9 before readiness reports both output streams and never enters the body', async () => {
    await withFailureFixture('phase2368-stop-owner-exit-9-', async ({ root, markerDir }) => {
      const entered = vi.fn();
      const failed = withStopOwner(failureStart(root, markerDir, [
        '-e',
        'process.stdout.write("before");process.stderr.write("tail");process.exitCode=9',
      ]), entered);

      const error = await rejectionOf(failed);
      expect(entered).not.toHaveBeenCalled();
      expect(String(error)).toMatch(/before/);
      expect(String(error)).toMatch(/tail/);
      expect(String(error)).toMatch(/exit[^\n]*9/);
    });
  }, FAILURE_TEST_TIMEOUT_MS);

  it('F: exit 0 without readiness markers fails immediately instead of timing out', async () => {
    await withFailureFixture('phase2368-stop-owner-exit-0-', async ({ root, markerDir }) => {
      const entered = vi.fn();
      const failed = withStopOwner(failureStart(root, markerDir, ['-e', 'process.exit(0)']), entered);

      const error = await rejectionOf(failed);
      expect(entered).not.toHaveBeenCalled();
      expect(String(error)).toMatch(/owner exit 0/);
      expect(String(error)).toMatch(/exit[^\n]*"code":0/);
      expect(String(error)).not.toMatch(/ready timeout|waitForPathExists timeout/);
    });
  }, FAILURE_TEST_TIMEOUT_MS);

  it('F: signal exit before readiness reports the original signal', async () => {
    await withFailureFixture('phase2368-stop-owner-signal-', async ({ root, markerDir }) => {
      const entered = vi.fn();
      const failed = withStopOwner(failureStart(root, markerDir, [
        '-e',
        'process.kill(process.pid, "SIGTERM")',
      ]), entered);

      const error = await rejectionOf(failed);
      expect(entered).not.toHaveBeenCalled();
      expect(String(error)).toMatch(/owner exit null signal SIGTERM/);
      expect(String(error)).toMatch(/exit[^\n]*SIGTERM/);
      expect(String(error)).not.toMatch(/ready timeout|waitForPathExists timeout/);
    });
  }, FAILURE_TEST_TIMEOUT_MS);

  it('F: asynchronous spawn ENOENT is diagnosed without entering the body', async () => {
    await withFailureFixture('phase2368-stop-owner-enoent-', async ({ root, markerDir }) => {
      const missingCommand = path.join(root, 'missing-owner-executable');
      const entered = vi.fn();
      const failed = withStopOwner(
        failureStart(root, markerDir, ['--not-a-real-owner-job'], missingCommand),
        entered,
      );

      const error = await rejectionOf(failed);
      expect(entered).not.toHaveBeenCalled();
      expect(String(error)).toMatch(/ENOENT/);
      expect(String(error)).toContain(missingCommand);
      expect(String(error)).toMatch(/closeConfirmed=true/);
    });
  }, FAILURE_TEST_TIMEOUT_MS);

  it('F: live process without markers keeps the readiness timeout as primary and confirms cleanup kill', async () => {
    await withFailureFixture('phase2368-stop-owner-live-', async ({ root, markerDir }) => {
      const entered = vi.fn();
      const failed = withStopOwner({
        ...failureStart(root, markerDir, ['-e', 'process.stdin.resume()']),
        readyTimeoutMs: DELIBERATE_READY_TIMEOUT_MS,
      }, entered);

      const error = await rejectionOf(failed);
      expect(entered).not.toHaveBeenCalled();
      expect(String(error)).toMatch(/owner ready timeout|waitForPathExists timeout/);
      expect(String(error)).toMatch(/kill SIGKILL returned true/);
      expect(String(error)).toMatch(/exit[^\n]*SIGKILL/);
      expect(String(error)).toMatch(/closeConfirmed=true/);
    });
  }, FAILURE_TEST_TIMEOUT_MS);

  it('F: readiness abort and controlled watcher close failure preserve both causes', async () => {
    await withFailureFixture('phase2368-stop-owner-watcher-close-', async ({ root, markerDir }) => {
      const controller = new AbortController();
      const primary = new Error('owner exit 17 signal null');
      const closeError = new Error('controlled watcher close failure');
      const watcherFactory: WatcherFactory = watchPath => {
        controller.abort(primary);
        return {
          close: () => Promise.reject(closeError),
          isActive: () => true,
          getPath: () => watchPath,
        };
      };
      const ready = waitForStopOwnerReady(
        failureStart(root, markerDir, []),
        { signal: controller.signal },
        performance.now() + WAIT_FOR_DEFAULT_BUDGET_MS,
        watcherFactory,
      );

      const error = await rejectionOf(ready);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([primary, closeError]);
    });
  }, FAILURE_TEST_TIMEOUT_MS);
});
