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
import { waitForPathExists } from '../../helpers/wait-for-file.js';

interface Job {
  readonly root: string;
  readonly markerDir: string;
  readonly runId: string;
  readonly resultDir: string;
  readonly access: unknown;
  /** Shared prepared v2 input; when omitted the worker builds its own. */
  readonly input?: unknown;
  /** R3 fault injection: while this marker exists, request confirmation throws. */
  readonly confirmFaultMarker?: string;
  readonly confirmFaultTarget?: 'file' | 'parent';
  readonly confirmFaultHitMarker?: string;
}

const job = JSON.parse(fsSync.readFileSync(process.argv[2]!, 'utf8')) as Job;
class ConfirmFaultFs extends NodeFileSystem {
  override syncSync(recordPath: string): void {
    if (job.confirmFaultMarker !== undefined && fsSync.existsSync(job.confirmFaultMarker)) {
      const target = job.confirmFaultTarget ?? 'file';
      const isFile = recordPath.includes('/stop-requests/') && recordPath.endsWith('.json');
      const isParent = recordPath.endsWith('/stop-requests');
      if ((target === 'file' && isFile) || (target === 'parent' && isParent)) {
        if (job.confirmFaultHitMarker !== undefined) fsSync.writeFileSync(job.confirmFaultHitMarker, '1');
        throw new Error(`injected request ${target} confirmation failure`);
      }
    }
    super.syncSync(recordPath);
  }
}
const fs = job.confirmFaultMarker === undefined
  ? new NodeFileSystem({ baseDir: job.root })
  : new ConfirmFaultFs({ baseDir: job.root });
const access = decodeAgentAccessBinding(job.access);
const marker = (name: string, value?: unknown): void => {
  fsSync.writeFileSync(
    path.join(job.markerDir, name),
    value === undefined ? '' : JSON.stringify(value),
  );
};

const OWNER_RELEASE_WAIT_MS = 60_000; // The parent may hold the tool open for the full composition window.
const OWNER_TASK_TIMEOUT_MS = 60_000; // Task budget must outlive the controlled non-cooperative tool.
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
      completion: waitForPathExists(releaseFile, OWNER_RELEASE_WAIT_MS).then(() => ({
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
  budget: { timeoutMs: OWNER_TASK_TIMEOUT_MS },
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
