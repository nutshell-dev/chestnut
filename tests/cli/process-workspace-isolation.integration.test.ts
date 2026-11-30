/**
 * Phase 2280 D03 + E06: two real workspaces under the same installation.
 *
 * Fixture A runs a sentinel with a daemon-looking argv and must never receive a
 * product signal. Fixture B owns a real active generation whose disposition is
 * driven by the resource owner. Every case-owned child is captured as an opaque
 * ProcessRef; cleanup never kills by bare PID and only runs after the raw
 * workspace/ledger archive is durable and verified.
 *
 * This file performs real OS signal delivery, so it only runs in the dedicated
 * CI isolation job (E08 harness).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe as vitestDescribe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../helpers/audit.js';
import { testClawDaemonDir } from '../helpers/daemon-dir.js';
import {
  captureOwnedProcessRef,
  inspectProcessRef,
  terminateProcessRef,
} from '../../src/foundation/process-exec/index.js';
import {
  commitSpawning,
  prepareGeneration,
  writeChildPid,
} from '../../src/foundation/process-manager/generation.js';
import { ProcessManager } from '../../src/foundation/process-manager/index.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';
import {
  createOwnedWorkspaceFixture,
  type CapturedFixtureChild,
} from '../helpers/owned-workspace-fixture.js';
import type { SentinelObservationFact } from '../utils/process-action-evidence.js';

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

const roots: string[] = [];

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, HEARTBEAT_POLL_MS));
  }
}

function startSentinel(workspace: string, scriptPath: string): {
  readonly pid: number;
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
  child.unref();
  if (child.pid === undefined) throw new Error('sentinel failed to start');
  return { pid: child.pid, heartbeatPath, signalPath };
}

function sentinelFact(
  child: CapturedFixtureChild,
  sentinelId: string,
  signalPath: string,
  approvedSource: string,
): SentinelObservationFact {
  const signals = fs.existsSync(signalPath)
    ? fs.readFileSync(signalPath, 'utf8').split('\n').filter(line => line.length > 0)
    : [];
  const approved = signals.length === 1 && signals[0] === 'SIGTERM';
  return {
    version: 1,
    recordedAt: new Date().toISOString(),
    runId: 'workspace-isolation',
    sentinelId,
    processRef: child.processRef ?? `uncaptured:${child.pid}`,
    heartbeatSequence: Number(fs.existsSync(path.join(child.cwd, 'sentinel-heartbeat.txt'))
      ? fs.readFileSync(path.join(child.cwd, 'sentinel-heartbeat.txt'), 'utf8')
      : '0'),
    signals: signals.map(signal => ({
      signal,
      approved: approved && signal === 'SIGTERM',
      source: approved ? approvedSource : 'unknown',
    })),
  };
}

afterEach(() => {
  // Phase 2280 E06: no bare-PID kill and no unconditional rm. Sources are only
  // removed by the fixture after a durable, verified archive; failed cases keep
  // their retained evidence root. Tracking is cleared so temp tooling does not
  // treat a preserved root as a successful cleanup.
  for (const root of roots.splice(0)) untrackTempDir(root);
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
    const evidenceRoot = process.env.CHESTNUT_TEST_EVIDENCE_DIR
      ?? createTrackedTempDirSync('process-isolation-evidence-');
    const fixture = createOwnedWorkspaceFixture({
      fixtureId: `isolation-${randomUUID()}`,
      caseRoot: fixtureRoot,
      workspaces: [
        { label: 'ws-a', root: workspaceA },
        { label: 'ws-b', root: workspaceB },
      ],
      evidenceRoot,
    });

    const sentinelA = startSentinel(workspaceA, scriptPath);
    const sentinelB = startSentinel(workspaceB, scriptPath);
    await waitFor(
      () => fs.existsSync(sentinelA.heartbeatPath) && fs.existsSync(sentinelB.heartbeatPath),
      'sentinel heartbeats',
    );
    const refABefore = captureOwnedProcessRef(sentinelA.pid);
    const refBBefore = captureOwnedProcessRef(sentinelB.pid);
    expect(refABefore.kind).toBe('captured');
    expect(refBBefore.kind).toBe('captured');
    if (refABefore.kind !== 'captured' || refBBefore.kind !== 'captured') return;
    const childA = fixture.captureChild({
      label: 'sentinel-a',
      pid: sentinelA.pid,
      processRef: refABefore.value,
      argv: ['node', scriptPath],
      cwd: workspaceA,
    });
    const childB = fixture.captureChild({
      label: 'sentinel-b',
      pid: sentinelB.pid,
      processRef: refBBefore.value,
      argv: ['node', scriptPath],
      cwd: workspaceB,
    });
    const heartbeatABefore = Number(fs.readFileSync(sentinelA.heartbeatPath, 'utf8'));

    // Workspace B: the resource owner activates and disposes this exact
    // generation through the public PM entrypoints.
    const fsB = new NodeFileSystem({ baseDir: workspaceB });
    const { audit } = makeAudit();
    const manager = new ProcessManager(fsB, audit);
    const daemonDirB = testClawDaemonDir(workspaceB, 'claw-b');
    const running = await manager.requestRunMode(daemonDirB, 'running');
    expect(running.kind).toBe('committed');
    const record: import('../../src/foundation/process-manager/generation.js').ProcessGenerationRecord = {
      schema_version: 1,
      generation_id: 'generation-b',
      daemon_dir: daemonDirB,
      parent_pid: process.pid,
      created_at: new Date().toISOString(),
    };
    prepareGeneration({ fs: fsB, audit }, record);
    expect(commitSpawning({ fs: fsB, audit }, record).kind).toBe('committed');
    expect((await writeChildPid(
      { fs: fsB, audit }, record, sentinelB.pid, undefined, refBBefore.value,
    )).kind).toBe('written');
    const activated = await manager.activateGeneration(daemonDirB, {
      generationId: 'generation-b',
      pid: sentinelB.pid,
      processRef: refBBefore.value,
    });
    expect(activated.kind).toBe('activated');
    const stopped = await manager.requestRunMode(daemonDirB, 'stopped');
    expect(stopped.kind).toBe('committed');
    if (stopped.kind !== 'committed' || stopped.targetGenerationId === null) {
      throw new Error('stopped intent did not observe the active generation');
    }
    const outcome = await manager.stopGeneration(daemonDirB, {
      expectedGeneration: stopped.targetGenerationId,
      expectedIntentRevision: stopped.intent.revision,
      cause: 'requested_stop',
    });
    expect(outcome.kind).toBe('stopped');
    await waitFor(() => fs.existsSync(sentinelB.signalPath), 'owner signal to B');
    expect(fs.readFileSync(sentinelB.signalPath, 'utf8')).toContain('SIGTERM');

    // A is untouched by the product path: same identity, live heartbeat, no signal.
    expect(inspectProcessRef(refABefore.value).kind).toBe('alive');
    expect(Number(fs.readFileSync(sentinelA.heartbeatPath, 'utf8')))
      .toBeGreaterThan(heartbeatABefore);
    expect(fs.existsSync(sentinelA.signalPath)).toBe(false);

    const close = await fixture.close({
      stop: async () => {
        const cli = path.resolve(process.cwd(), 'dist', 'cli.js');
        const stop = spawnSync(process.execPath, [cli, 'stop'], {
          cwd: path.dirname(cli),
          env: { ...process.env, CHESTNUT_ROOT: workspaceB },
          encoding: 'utf8',
          timeout: CLI_TIMEOUT_MS,
        });
        expect(stop.status, `${stop.stdout}\n${stop.stderr}`).toBe(0);
      },
      observe: child => {
        if (child.processRef === null) return 'unknown';
        const observation = inspectProcessRef(child.processRef);
        if (observation.kind === 'alive') return 'alive';
        if (observation.kind === 'gone') return 'gone';
        return 'unknown';
      },
      disposeOwned: async child => {
        if (child.processRef === null) return 'unknown';
        const termination = await terminateProcessRef(child.processRef, {
          graceMs: 1_000,
          confirmMs: 500,
          pollIntervalMs: 50,
        });
        if (termination.kind === 'gone') return 'gone';
        if (termination.kind === 'indeterminate') return 'unknown';
        return 'alive';
      },
      sentinels: [
        sentinelFact(childA, 'sentinel-a', sentinelA.signalPath, 'fixture-owner'),
        sentinelFact(childB, 'sentinel-b', sentinelB.signalPath, 'product-owner'),
      ],
      retention: () => {},
    });

    expect(close.kind).toBe('complete');
    if (close.kind !== 'complete') {
      throw new Error(`fixture retained: ${close.errors.map(error =>
        error instanceof Error ? error.message : String(error)).join('; ')}`);
    }
    expect(fs.existsSync(fixtureRoot)).toBe(false);
    const manifestPath = path.join(
      evidenceRoot, fixture.fixtureId, 'fixture-manifest.json',
    );
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      files: { path: string }[];
    };
    expect(manifest.files.some(entry => entry.path.startsWith('sources/ws-a/'))).toBe(true);
    expect(manifest.files.some(entry => entry.path.startsWith('sources/ws-b/'))).toBe(true);
  }, 60_000);
});
