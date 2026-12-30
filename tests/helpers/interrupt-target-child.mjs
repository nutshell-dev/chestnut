/** Phase 2476 Step E: bundled from the current worktree for real process races/crashes. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createInterruptTargetStore,
  DAEMON_INTERRUPTS_DIR,
} from '../../src/daemon/interrupt-target.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';

const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const realFs = new NodeFileSystem({ baseDir: scenario.agentDir });
let armedSyncFailure = false;

const testFs = new Proxy(realFs, {
  get(target, property) {
    if (property === 'moveDirAtomic') {
      return async (from, to) => {
        if (scenario.mode === 'crash-stage' && path.basename(from).startsWith(`stage-${scenario.traceId}`)) {
          process.exit(41);
        }
        await target.moveDirAtomic(from, to);
        if (scenario.mode === 'crash-open' && path.basename(from).startsWith(`stage-${scenario.traceId}`)) {
          process.exit(42);
        }
        if (scenario.mode === 'crash-stop' && path.basename(from).startsWith(`open-${scenario.traceId}`)) {
          process.exit(43);
        }
        if (
          (scenario.mode === 'sync-open' && path.basename(from).startsWith(`stage-${scenario.traceId}`))
          || (scenario.mode === 'sync-stop' && path.basename(from).startsWith(`open-${scenario.traceId}`))
        ) armedSyncFailure = true;
      };
    }
    if (property === 'syncSync') {
      return (relative) => {
        if (armedSyncFailure && path.normalize(relative) === path.normalize(DAEMON_INTERRUPTS_DIR)) {
          throw Object.assign(new Error('injected directory sync failure'), { code: 'EIO' });
        }
        target.syncSync(relative);
      };
    }
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

const warnings = [];
const store = createInterruptTargetStore({
  fs: testFs,
  clawId: scenario.clawId,
  now: () => 1_700_000_000_000,
  onWarning: error => warnings.push(error.message),
});

async function waitForBarrier() {
  if (!scenario.barrierDir) return;
  fs.writeFileSync(path.join(scenario.barrierDir, `ready-${scenario.label}`), String(process.pid));
  const release = path.join(scenario.barrierDir, 'go');
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(release)) {
    if (Date.now() >= deadline) throw new Error('interrupt target barrier timeout');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

try {
  await waitForBarrier();
  let result = null;
  if (scenario.action === 'open') {
    await store.open(scenario.traceId, scenario.selection ?? 'v1:selected');
  } else if (scenario.action === 'close') {
    result = await store.close(scenario.traceId);
  } else {
    result = await store.submit(scenario.traceId);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, result, warnings })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(error), warnings })}\n`);
}
