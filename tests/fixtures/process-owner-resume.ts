/**
 * Phase 2280 E07 controlled owner: commit a real stopped intent, then start the
 * exact stop action and SIGKILL this coordinator after the second durable L1
 * termination step. The test re-enters the same owner entry afterwards; the
 * frozen action, request and target must be resumed rather than re-sent.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeDaemonDir, ProcessManager } from '../../src/foundation/process-manager/index.js';
import type {
  ProcessManagerAuditSink,
} from '../../src/foundation/process-manager/types.js';
import { advanceTermination } from '../../src/foundation/process-exec/termination-step.js';

interface Scenario {
  readonly mode: 'stop-interrupt';
  readonly chestnutRoot: string;
  readonly daemonDir: string;
  readonly barrierDir: string;
}

const scenarioPath = process.argv[2];
if (scenarioPath === undefined) throw new Error('usage: process-owner-resume <scenario.json>');
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as Scenario;
if (scenario.mode !== 'stop-interrupt') {
  throw new Error(`unsupported fixture mode: ${String(scenario.mode)}`);
}
fs.mkdirSync(scenario.barrierDir, { recursive: true });

// Short controlled budgets: the target ignores TERM so the durable wait_term
// checkpoint is reached before the coordinator is interrupted.
const RESUME_TERM_GRACE_MS = 3_000;
const RESUME_KILL_CONFIRM_MS = 1_000;
const RESUME_TERM_POLL_MS = 50;

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function publish(name: string, value: unknown): void {
  const target = path.join(scenario.barrierDir, name);
  const temp = `${target}.tmp-${process.pid}`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  syncDirectory(scenario.barrierDir);
}

const audit: ProcessManagerAuditSink = {
  write(event, ...details) {
    fs.appendFileSync(
      path.join(scenario.barrierDir, 'fixture-audit.tsv'),
      [event, ...details.map(String)].join('\t') + '\n',
    );
  },
  message(value) { return value; },
};

let advanceCalls = 0;
const daemonDir = makeDaemonDir(scenario.daemonDir);
const manager = new ProcessManager(
  new NodeFileSystem({ baseDir: scenario.chestnutRoot }),
  audit,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  async (input) => {
    advanceCalls += 1;
    if (advanceCalls === 2) {
      publish('interrupt.json', {
        advanceCalls,
        pid: process.pid,
        kind: input.kind,
        at: new Date().toISOString(),
      });
      process.kill(process.pid, 'SIGKILL');
      throw new Error('SIGKILL did not terminate the resume coordinator');
    }
    return advanceTermination(input);
  },
  undefined,
);

const intent = await manager.requestRunMode(daemonDir, 'stopped');
publish('intent.json', intent);
if (intent.kind !== 'committed' || intent.targetGenerationId === null) {
  throw new Error(`stopped intent was not committed: ${intent.kind}`);
}
const outcome = await manager.stopGeneration(daemonDir, {
  expectedGeneration: intent.targetGenerationId,
  expectedIntentRevision: intent.intent.revision,
  cause: 'requested_stop',
});
publish('completed.json', outcome);
