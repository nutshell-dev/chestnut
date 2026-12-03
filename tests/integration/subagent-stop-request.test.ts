/**
 * Phase 2302 Step C: real two-process stop request. The owner process runs the
 * production receiver with a non-cooperative tool body; the test process is a
 * separate requester that only writes the persisted request and observes the
 * acknowledgement/outcome. The tool stays unfinished until the test releases it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createSubagentRunner } from '../../src/core/subagent/execution-reference.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { testProcessCapability } from '../helpers/test-process-capability.js';
import { waitForPathExists } from '../helpers/wait-for-file.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const WORKER = path.resolve(process.cwd(), 'tests/integration/fixtures/stop-request-owner.ts');
const LOADER = path.resolve(process.cwd(), 'tests/integration/fixtures/ats-source-loader.mjs');
const WORKER_TIMEOUT_MS = 30_000;

function exited(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await cleanupTempDir(dirs.pop()!);
});

describe('Phase 2302 Step C real owner stop request', () => {
  it('P07/P08: a new process request reaches the live owner, aborts it, and only the real end settles', async () => {
    const root = await createTrackedTempDir('phase2302-stop-owner-');
    dirs.push(root);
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

    const child = spawn(process.execPath, [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import', LOADER,
      WORKER,
      jobPath,
    ], {
      cwd: root,
      env: {
        ...process.env,
        CHESTNUT_ROOT: root,
        CHESTNUT_CALLER_AGENT_ID: undefined,
        CHESTNUT_AGENT_INVOCATION: undefined,
        CHESTNUT_SUBAGENT_TASK_ID: undefined,
        NODE_ENV: 'test',
        NODE_OPTIONS: '',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    const childExit = exited(child);

    try {
      await waitForPathExists(path.join(markerDir, 'tool-entered'));
      const identity = JSON.parse(fsSync.readFileSync(path.join(markerDir, 'owner-ref'), 'utf8')) as {
        runId: string;
        resultDir: string;
        attemptId: string;
      };
      expect(identity).toMatchObject({ runId, resultDir });
      expect(child.pid).toBeTypeOf('number');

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
      const exit = await Promise.race([
        childExit,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('owner did not exit')), WORKER_TIMEOUT_MS)),
      ]);
      expect(exit, `${stdout}\n${stderr}`).toEqual({ code: 0, signal: null });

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
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await childExit;
      }
    }
  });

  it.each(['file', 'parent'] as const)(
    'R3-01/02: real owner does not abort until its own request %s confirmation succeeds',
    async target => {
      const root = await createTrackedTempDir(`phase2302-stop-confirm-${target}-`);
      dirs.push(root);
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
      const child = spawn(process.execPath, [
        '--experimental-transform-types',
        '--disable-warning=ExperimentalWarning',
        '--import', LOADER,
        WORKER,
        jobPath,
      ], {
        cwd: root,
        env: {
          ...process.env,
          CHESTNUT_ROOT: root,
          CHESTNUT_CALLER_AGENT_ID: undefined,
          CHESTNUT_AGENT_INVOCATION: undefined,
          CHESTNUT_SUBAGENT_TASK_ID: undefined,
          NODE_ENV: 'test',
          NODE_OPTIONS: '',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', chunk => { stdout += String(chunk); });
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      const childExit = exited(child);
      try {
        await waitForPathExists(path.join(markerDir, 'tool-entered'));
        const identity = JSON.parse(fsSync.readFileSync(path.join(markerDir, 'owner-ref'), 'utf8')) as {
          runId: string; resultDir: string; attemptId: string;
        };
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
        const exit = await Promise.race([
          childExit,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('owner did not exit')), WORKER_TIMEOUT_MS)),
        ]);
        expect(exit, `${stdout}\n${stderr}`).toEqual({ code: 0, signal: null });
        const settled = await requester.queryStop({ identity, requestId });
        expect(settled.kind).toBe('settled');
        expect(fsSync.existsSync(path.join(root, resultDir, 'execution/attempts/1/outcome.json'))).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await childExit;
        }
      }
    },
  );
});
