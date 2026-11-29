/**
 * Phase 2280 D03: two real workspaces under the same installation.
 *
 * Fixture A runs a sentinel with a daemon-looking argv and must never receive a
 * non-approved signal. Fixture B owns a real retired/active generation whose
 * termination is driven by the resource owner. This file performs real OS
 * signal delivery, so it only runs in the dedicated CI isolation job.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe as vitestDescribe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../helpers/audit.js';
import { testClawDaemonDir } from '../helpers/daemon-dir.js';
import {
  captureOwnedProcessRef,
  inspectProcessRef,
} from '../../src/foundation/process-exec/index.js';
import {
  activateGeneration,
  commitSpawning,
  newProcessGeneration,
  prepareGeneration,
  writeChildPid,
} from '../../src/foundation/process-manager/generation.js';
import { requestRunMode } from '../../src/foundation/process-manager/run-intent.js';
import { stopGeneration } from '../../src/foundation/process-manager/run-intent.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';

const ISOLATION_JOB = process.env.CHESTNUT_ISOLATION_JOB === 'process-workspace-isolation';
const describeIsolation = ISOLATION_JOB ? vitestDescribe : vitestDescribe.skip;

const HOST_TMP_PREFIX = 'workspace-isolation-';
const HEARTBEAT_POLL_MS = 25;
const READY_TIMEOUT_MS = 5_000;
const CLI_TIMEOUT_MS = 20_000;
const SENTINEL_KEEPALIVE_MS = 1_000;

const SENTINEL_SCRIPT = `
const fs = require('fs');
const hbPath = process.argv[2];
const signalPath = process.argv[3];
process.on('SIGTERM', () => { fs.appendFileSync(signalPath, 'SIGTERM\\n'); process.exit(0); });
process.on('SIGINT', () => { fs.appendFileSync(signalPath, 'SIGINT\\n'); process.exit(0); });
let sequence = 0;
fs.writeFileSync(hbPath, '0');
setInterval(() => { sequence += 1; fs.writeFileSync(hbPath, String(sequence)); }, ${String(HEARTBEAT_POLL_MS)});
const keepaliveMs = ${String(SENTINEL_KEEPALIVE_MS)};
setInterval(() => {}, keepaliveMs);
`;

const cleanup: Array<ChildProcess | { readonly pid: number }> = [];
const roots: string[] = [];

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, HEARTBEAT_POLL_MS));
  }
}

function startSentinel(workspace: string, scriptPath: string): {
  readonly child: ChildProcess;
  readonly heartbeatPath: string;
  readonly signalPath: string;
} {
  const heartbeatPath = path.join(workspace, 'sentinel-heartbeat.txt');
  const signalPath = path.join(workspace, 'sentinel-signals.txt');
  const child = spawn(
    process.execPath,
    [scriptPath, heartbeatPath, signalPath],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CHESTNUT_ROOT: workspace },
    },
  );
  cleanup.push(child);
  return { child, heartbeatPath, signalPath };
}

afterEach(() => {
  for (const child of cleanup.splice(0)) {
    try {
      if ('pid' in child && child.pid !== undefined) process.kill(child.pid, 'SIGKILL');
    } catch {
      // silent: fixture cleanup best-effort; the process may already be gone.
    }
  }
  roots.splice(0).forEach(root => {
    fs.rmSync(root, { recursive: true, force: true });
    untrackTempDir(root);
  });
});

describeIsolation('same installation dual workspace isolation (real OS)', () => {
  it('keeps workspace A untouched while workspace B owner disposes its own generation', async () => {
    const fixtureRoot = createTrackedTempDirSync(HOST_TMP_PREFIX);
    roots.push(fixtureRoot);
    const workspaceA = path.join(fixtureRoot, 'ws-a', '.chestnut');
    const workspaceB = path.join(fixtureRoot, 'ws-b', '.chestnut');
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });

    const scriptPath = path.join(fixtureRoot, 'sentinel.cjs');
    fs.writeFileSync(scriptPath, SENTINEL_SCRIPT);

    const sentinelA = startSentinel(workspaceA, scriptPath);
    const sentinelB = startSentinel(workspaceB, scriptPath);
    await waitFor(
      () => fs.existsSync(sentinelA.heartbeatPath) && fs.existsSync(sentinelB.heartbeatPath),
      'sentinel heartbeats',
    );
    const refABefore = captureOwnedProcessRef(sentinelA.child.pid!);
    expect(refABefore.kind).toBe('captured');
    const heartbeatABefore = Number(fs.readFileSync(sentinelA.heartbeatPath, 'utf8'));

    // Workspace B runs the real CLI stop. It must not scan or signal A, which
    // carries a daemon-looking argv under the same installation.
    const cli = path.resolve(process.cwd(), 'dist', 'cli.js');
    const stop = spawnSync(process.execPath, [cli, 'stop'], {
      cwd: path.dirname(cli),
      env: { ...process.env, CHESTNUT_ROOT: workspaceB },
      encoding: 'utf8',
      timeout: CLI_TIMEOUT_MS,
    });
    expect(stop.status, `${stop.stdout}\n${stop.stderr}`).toBe(0);

    // Positive owner path: B's own active generation is disposed via intent +
    // exact generation/revision. Real signals target only this fixture child.
    const fsB = new NodeFileSystem({ baseDir: workspaceB });
    const { audit } = makeAudit();
    const ctx = { fs: fsB, audit };
    const daemonDirB = testClawDaemonDir(workspaceB, 'claw-b');
    const record = newProcessGeneration(ctx, daemonDirB);
    record.generation_id = 'generation-b';
    prepareGeneration(ctx, record);
    expect(commitSpawning(ctx, record).kind).toBe('committed');
    const capturedB = captureOwnedProcessRef(sentinelB.child.pid!);
    expect(capturedB.kind).toBe('captured');
    if (capturedB.kind !== 'captured') return;
    expect((await writeChildPid(ctx, record, sentinelB.child.pid!, undefined, capturedB.value)).kind)
      .toBe('written');
    expect(activateGeneration(ctx, daemonDirB, {
      generationId: 'generation-b',
      pid: sentinelB.child.pid!,
      processRef: capturedB.value,
    }).kind).toBe('activated');

    const intent = await requestRunMode(ctx, daemonDirB, 'stopped');
    expect(intent.kind).toBe('committed');
    if (intent.kind !== 'committed' || intent.targetGenerationId === null) {
      throw new Error('stopped intent did not observe the active generation');
    }
    const outcome = await stopGeneration(ctx, daemonDirB, {
      expectedGeneration: intent.targetGenerationId,
      expectedIntentRevision: intent.intent.revision,
      cause: 'requested_stop',
    });
    expect(outcome.kind).toBe('stopped');
    expect(fs.readFileSync(sentinelB.signalPath, 'utf8')).toContain('SIGTERM');

    // A's identity and heartbeat are unchanged; no unauthorized signal arrived.
    const refAAfter = captureOwnedProcessRef(sentinelA.child.pid!);
    expect(refAAfter).toEqual(refABefore);
    if (refABefore.kind === 'captured') {
      expect(inspectProcessRef(refABefore.value).kind).toBe('alive');
    }
    const heartbeatAAfter = Number(fs.readFileSync(sentinelA.heartbeatPath, 'utf8'));
    expect(heartbeatAAfter).toBeGreaterThan(heartbeatABefore);
    expect(fs.existsSync(sentinelA.signalPath)).toBe(false);
  });
});
