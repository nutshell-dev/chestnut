/**
 * Phase 2302 Step C worker: a real Node process owns one SubAgent attempt whose
 * tool has entered and refuses to cooperate with abort until a release file
 * appears. It uses the production execution runner and receiver; only the
 * attempt body and process liveness probe are controlled test seams (the
 * sandbox denies /bin/ps, so inspectProcessRef uses native kill(pid,0)).
 */
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createCanonicalToolManifestFromDefinitions, decodeAgentAccessBinding } from '../../../src/foundation/tools/index.js';
import {
  createSubagentExecutionRunner,
  prepareSubagentInput,
  type SubagentExecutionDriver,
} from '../../../src/core/subagent/index.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';

interface Job {
  readonly root: string;
  readonly markerDir: string;
  readonly runId: string;
  readonly resultDir: string;
  readonly access: unknown;
  /** Shared prepared v2 input; when omitted the worker builds its own. */
  readonly input?: unknown;
}

const job = JSON.parse(fsSync.readFileSync(process.argv[2]!, 'utf8')) as Job;
const fs = new NodeFileSystem({ baseDir: job.root });
const access = decodeAgentAccessBinding(job.access);
const marker = (name: string, value?: unknown): void => {
  fsSync.writeFileSync(
    path.join(job.markerDir, name),
    value === undefined ? '' : JSON.stringify(value),
  );
};

async function waitForFile(filename: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!fsSync.existsSync(filename)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${filename}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const releaseFile = path.join(job.markerDir, 'release-tool');
const inspectInput: SubagentExecutionDriver['inspectInput'] = () => ({
  kind: 'allowed',
  fact: { code: 'allowed', stage: 'input_admission' },
});

const driver: SubagentExecutionDriver = {
  inspectInput,
  createAttempt: request => {
    const countPath = path.join(job.markerDir, 'execution-count');
    const previous = fsSync.existsSync(countPath) ? Number(fsSync.readFileSync(countPath, 'utf8')) : 0;
    fsSync.writeFileSync(countPath, String(previous + 1));
    marker('tool-entered', { attemptId: job.runId, pid: process.pid });
    const aborted = new Promise<void>(resolve => {
      if (request.signal.aborted) resolve();
      else request.signal.addEventListener('abort', () => {
        marker('tool-aborted', { reason: String(request.signal.reason) });
        resolve();
      }, { once: true });
    });
    void aborted;
    return {
      completion: waitForFile(releaseFile, 60_000).then(() => ({
        content: 'original-owner-result',
        rawResult: { source: 'step-c-worker', executed: 1 },
      })),
      close: () => {},
    };
  },
};

const runner = createSubagentExecutionRunner({
  fs,
  boundAccess: access,
  process: testProcessCapability(),
  driver,
});
const input = job.input ?? prepareSubagentInput({
  inheritedAccess: access,
  parentActorId: 'test-parent',
  prompt: 'Step C real owner',
  tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
  budget: { timeoutMs: 60_000 },
});

const ref = await runner.start({ runId: job.runId, resultDir: job.resultDir, input });
marker('owner-ref', { runId: ref.identity.runId, resultDir: ref.identity.resultDir, attemptId: ref.identity.attemptId });
const outcome = await ref.completion;
marker('owner-outcome', {
  kind: outcome.kind,
  content: outcome.content,
  attemptId: outcome.identity.attemptId,
  rawResult: outcome.rawResult,
  degraded: outcome.degraded,
});
process.exit(0);
