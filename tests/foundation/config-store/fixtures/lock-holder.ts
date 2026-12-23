import * as fs from 'node:fs';
import * as path from 'node:path';
import { withYamlConfigLockAsync } from '../../../../src/foundation/config-store/index.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS } from '../../../../src/foundation/process-exec/constants.js';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';

interface Scenario {
  configPath: string;
  barrierDir: string;
  mode: 'hold' | 'exit-with-lock';
  pauseBeforeReadyPublish?: boolean;
}

// Only a hang bound; readiness and release are file barriers, not timing races.
const BARRIER_POLL_MS = 5;

const scenarioPath = process.argv[2];
if (!scenarioPath) throw new Error('usage: lock-holder <scenario.json>');
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as Scenario;
const readyPath = path.join(scenario.barrierDir, 'ready.json');
const releasePath = path.join(scenario.barrierDir, 'release');

async function waitForRelease(barrierPath = releasePath): Promise<void> {
  const deadline = Date.now() + PROCESS_EXEC_DEFAULT_TIMEOUT_MS;
  while (!fs.existsSync(barrierPath)) {
    if (Date.now() >= deadline) throw new Error(`release barrier timeout: ${barrierPath}`);
    await new Promise<void>(resolve => setTimeout(resolve, BARRIER_POLL_MS));
  }
}

try {
  await withYamlConfigLockAsync({
    fsFactory: (baseDir: string) => new NodeFileSystem({ baseDir }),
  }, scenario.configPath, async () => {
    const stagedPath = path.join(scenario.barrierDir, 'ready.json.tmp');
    fs.writeFileSync(stagedPath, JSON.stringify({
      pid: process.pid,
      lockRaw: fs.readFileSync(scenario.configPath + '.lock', 'utf8'),
    }), { flag: 'wx' });
    if (scenario.pauseBeforeReadyPublish) {
      fs.writeFileSync(path.join(scenario.barrierDir, 'ready-staged'), '');
      await waitForRelease(path.join(scenario.barrierDir, 'publish-ready'));
    }
    fs.renameSync(stagedPath, readyPath);
    if (scenario.mode === 'exit-with-lock') process.exit(0);
    await waitForRelease();
    fs.writeFileSync(path.join(scenario.barrierDir, 'completed'), 'completed');
  }, { acquireTimeoutMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS, staleMs: 0, pollMs: BARRIER_POLL_MS });
  process.stdout.write('LOCK_HOLDER|ok\n');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
