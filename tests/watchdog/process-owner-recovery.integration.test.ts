/**
 * Phase 2280 E07: Watchdog/PM recovery combinations on real OS processes.
 *
 * The watchdog is the production entry spawned by the actual CLI; the motion
 * daemon is spawned by that watchdog/CLI. Recovery evidence comes from the
 * durable owner records, the real tick/audit streams and the fixture's own
 * observer ledgers. This file only runs in the dedicated CI isolation job.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe as vitestDescribe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  decodeProcessRef,
  inspectProcessRef,
  terminateProcessRef,
  type ProcessRefObservation,
} from '../../src/foundation/process-exec/index.js';
import {
  makeDaemonDirFromLocation,
  ProcessManager,
} from '../../src/foundation/process-manager/index.js';
import { makeAudit } from '../helpers/audit.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';
import { recordProcessAction } from '../utils/process-action-evidence.js';
import {
  countAuditEvent,
  createFixtureProviderServer,
  createOwnedWorkspaceFixture,
  findInboxMarker,
  prepareFixtureWorkspace,
  readAuditLines,
  readClawProcessFacts,
  readFixtureJsonFile,
  readHeartbeat,
  readRunIntentFacts,
  readSentinelSignals,
  readWatchdogOwnerFacts,
  runFixtureCli,
  startFixtureSentinel,
  waitForFixtureCondition,
  type CapturedFixtureChild,
  type ClawProcessFacts,
  type FixtureCliResult,
  type FixtureProviderServer,
  type FixtureSentinel,
  type FixtureWorkspacePaths,
  type OwnedWorkspaceFixture,
  type SentinelObservationFact,
} from '../helpers/owned-workspace-fixture.js';

const ISOLATION_JOB = process.env.CHESTNUT_ISOLATION_JOB === 'process-workspace-isolation';
const describeIsolation = ISOLATION_JOB ? vitestDescribe : vitestDescribe.skip;

const CASE_TIMEOUT_MS = 180_000;
const TICK_WAIT_MS = 30_000;
const RESTART_WAIT_MS = 60_000;
const TICKS_BEFORE_FAULT = 2;
const TERM_GRACE_MS = 5_000;
const TERMINAL_CONFIRM_MS = 1_000;
const TERM_POLL_MS = 50;
const WATCHDOG_TOKEN = 'watchdog-entry';

const roots: string[] = [];

interface CaseWorkspace {
  readonly root: string;
  readonly paths: FixtureWorkspacePaths;
}

interface CaseContext {
  readonly fixtureRoot: string;
  readonly evidenceRoot: string;
  readonly fixture: OwnedWorkspaceFixture;
  readonly provider: FixtureProviderServer;
  readonly workspaces: readonly CaseWorkspace[];
}

function makeCaseRoot(): string {
  const root = createTrackedTempDirSync('watchdog-recovery-');
  roots.push(root);
  return root;
}

async function createCaseContext(
  caseId: string,
  labels: readonly string[],
): Promise<CaseContext> {
  const fixtureRoot = makeCaseRoot();
  const provider = await createFixtureProviderServer();
  const workspaces = labels.map(label => {
    const root = path.join(fixtureRoot, label);
    return { root, paths: prepareFixtureWorkspace(root, provider.baseUrl) };
  });
  const evidenceRoot = process.env.CHESTNUT_TEST_EVIDENCE_DIR
    ?? createTrackedTempDirSync('process-watchdog-evidence-');
  const fixture = createOwnedWorkspaceFixture({
    fixtureId: `${caseId}-${randomUUID()}`,
    caseRoot: fixtureRoot,
    workspaces: workspaces.map(workspace => ({ label: path.basename(workspace.root), root: workspace.root })),
    evidenceRoot,
  });
  return { fixtureRoot, evidenceRoot, fixture, provider, workspaces };
}

function motionDirFor(workspace: CaseWorkspace): string {
  return path.join(workspace.paths.chestnutRoot, 'motion');
}

function processDirFor(workspace: CaseWorkspace): string {
  return path.join(motionDirFor(workspace), 'status', 'process');
}

function activeGenerationExists(workspace: CaseWorkspace): boolean {
  return fs.existsSync(path.join(processDirFor(workspace), 'active', 'generation.json'));
}

function inspectRecordedRef(raw: string): ProcessRefObservation {
  const decoded = decodeProcessRef(raw);
  if (decoded.kind !== 'decoded') {
    throw new Error(`recorded process ref is not decodable (${decoded.kind})`);
  }
  return inspectProcessRef(decoded.value);
}

function assertCliOk(result: FixtureCliResult, what: string): void {
  expect(result.status, `${what}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
}

interface StartedOwner {
  readonly facts: ClawProcessFacts;
  readonly child: CapturedFixtureChild;
}

function startMotion(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): StartedOwner {
  assertCliOk(runFixtureCli(fixture.identity, workspace.paths, ['motion', 'init']), 'motion init');
  assertCliOk(runFixtureCli(fixture.identity, workspace.paths, ['motion', 'daemon']), 'motion daemon');
  const facts = readClawProcessFacts(workspace.root);
  const manager = new ProcessManager(
    new NodeFileSystem({ baseDir: workspace.paths.chestnutRoot }),
    makeAudit().audit,
  );
  const lifecycle = manager.inspectLifecycle(makeDaemonDirFromLocation({
    kind: 'local',
    clawDir: motionDirFor(workspace),
  }));
  expect(lifecycle.process.kind, 'PM lifecycle must agree with the raw owner record').toBe('ready');
  expect(lifecycle.process.generationId).toBe(facts.generationId);
  expect(inspectRecordedRef(facts.processRef).kind).toBe('alive');
  const child = fixture.captureChild({
    label: `${path.basename(workspace.root)}-owner-${facts.generationId}`,
    pid: facts.pid,
    processRef: facts.processRef,
    argv: ['dist/daemon-entry.js', 'motion'],
    cwd: workspace.root,
  });
  return { facts, child };
}

interface StartedWatchdog {
  readonly pid: number;
  readonly processRef: string;
  readonly child: CapturedFixtureChild;
}

function startWatchdog(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): StartedWatchdog {
  const start = runFixtureCli(fixture.identity, workspace.paths, ['watchdog', 'start']);
  assertCliOk(start, 'watchdog start');
  const owner = readWatchdogOwnerFacts(workspace.root);
  expect(inspectRecordedRef(owner.processRef).kind).toBe('alive');
  const child = fixture.captureChild({
    label: `${path.basename(workspace.root)}-watchdog`,
    pid: owner.pid,
    processRef: owner.processRef,
    argv: ['dist/watchdog-entry.js'],
    cwd: workspace.root,
  });
  return { pid: owner.pid, processRef: owner.processRef, child };
}

function stopWatchdog(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): void {
  const stop = runFixtureCli(fixture.identity, workspace.paths, ['watchdog', 'stop']);
  assertCliOk(stop, 'watchdog stop');
}

function stopMotionIfRunning(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): void {
  if (!activeGenerationExists(workspace)) return;
  assertCliOk(runFixtureCli(fixture.identity, workspace.paths, ['motion', 'stop']), 'motion stop');
}

function sendClawMessage(
  fixture: OwnedWorkspaceFixture,
  workspace: CaseWorkspace,
  marker: string,
): string {
  const requestId = `watchdog-request-${randomUUID()}`;
  const send = runFixtureCli(
    fixture.identity,
    workspace.paths,
    ['claw', 'motion', 'send', marker, '--request-id', requestId],
  );
  assertCliOk(send, 'claw send');
  expect(send.stdout).toContain('"kind":"ack"');
  return requestId;
}

function requestCountWithMarker(provider: FixtureProviderServer, marker: string): number {
  return provider.requests.filter(request => request.body.includes(marker)).length;
}

function tickCount(workspace: CaseWorkspace): number {
  return countAuditEvent(readAuditLines(workspace.root, 'tick'), 'watchdog_check');
}

function auditCount(workspace: CaseWorkspace, event: string): number {
  return countAuditEvent(readAuditLines(workspace.root, 'audit'), event);
}

function statePathFor(workspace: CaseWorkspace): string {
  return path.join(workspace.paths.chestnutRoot, 'watchdog', 'state.json');
}

function stateMtime(workspace: CaseWorkspace): number {
  try {
    return fs.statSync(statePathFor(workspace)).mtimeMs;
  } catch {
    // silent: a missing state file is reported as no write yet.
    return 0;
  }
}

function observeCaptured(child: CapturedFixtureChild): 'alive' | 'gone' | 'unknown' {
  if (child.processRef === null) return 'unknown';
  const observation = inspectRecordedRef(child.processRef);
  if (observation.kind === 'alive') return 'alive';
  if (observation.kind === 'gone') return 'gone';
  return 'unknown';
}

async function disposeCaptured(child: CapturedFixtureChild): Promise<'alive' | 'gone' | 'unknown'> {
  if (child.processRef === null) return 'unknown';
  const decoded = decodeProcessRef(child.processRef);
  if (decoded.kind !== 'decoded') return 'unknown';
  const termination = await terminateProcessRef(decoded.value, {
    graceMs: TERM_GRACE_MS,
    confirmMs: TERMINAL_CONFIRM_MS,
    pollIntervalMs: TERM_POLL_MS,
  });
  if (termination.kind === 'gone') return 'gone';
  if (termination.kind === 'indeterminate') return 'unknown';
  return 'alive';
}

async function closeCase(
  context: CaseContext,
  stopWorkspaces = true,
): Promise<void> {
  const close = await context.fixture.close({
    stop: async () => {
      if (stopWorkspaces) {
        for (const workspace of context.workspaces) {
          stopMotionIfRunning(context.fixture, workspace);
        }
      }
    },
    observe: observeCaptured,
    disposeOwned: disposeCaptured,
    retention: () => {},
  });
  expect(close.kind, close.kind === 'retained'
    ? `fixture retained: ${close.errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`
    : undefined).toBe('complete');
}

function sentinelObservationFor(
  fixture: OwnedWorkspaceFixture,
  sentinel: FixtureSentinel,
  sentinelId: string,
  approvedSource?: string,
): SentinelObservationFact {
  const signals = readSentinelSignals(sentinel.signalPath);
  const approved = approvedSource !== undefined
    && signals.length === 1 && signals[0] === 'SIGTERM';
  return {
    version: 1,
    recordedAt: new Date().toISOString(),
    runId: fixture.fixtureId,
    sentinelId,
    processRef: sentinel.child.processRef ?? `uncaptured:${sentinel.pid}`,
    heartbeatSequence: readHeartbeat(sentinel.heartbeatPath),
    signals: signals.map(signal => ({
      signal,
      approved: approved && signal === 'SIGTERM',
      source: approved ? approvedSource : 'unexpected',
    })),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) untrackTempDir(root);
});

describeIsolation('Watchdog/PM recovery combinations (real OS)', () => {
  it('T18 external TERM', async () => {
    const context = await createCaseContext('T18', ['ws-term']);
    const [workspace] = context.workspaces;
    if (workspace === undefined) throw new Error('missing case workspace');
    try {
      const { facts: factsOld } = startMotion(context.fixture, workspace);
      const intentBefore = readRunIntentFacts(workspace.root);

      context.provider.setBehavior('hold');
      const marker = `watchdog-recovery-${randomUUID()}`;
      sendClawMessage(context.fixture, workspace, marker);
      await waitForFixtureCondition(
        () => requestCountWithMarker(context.provider, marker) >= 1,
        'the pending turn to reach the provider',
        TICK_WAIT_MS,
      );
      expect(findInboxMarker(workspace.root, marker)
        .some(entry => entry.dir === 'pending' || entry.dir === 'inflight')).toBe(true);

      const watchdog = startWatchdog(context.fixture, workspace);
      const decoded = decodeProcessRef(factsOld.processRef);
      if (decoded.kind !== 'decoded') throw new Error('old owner ref is not decodable');
      recordProcessAction(context.fixture.identity, {
        action: 'authorized_signal',
        target: { kind: 'process', processRef: factsOld.processRef, pid: factsOld.pid },
        outcome: 'authorized',
        evidence: { signal: 'SIGTERM', source: 'fixture-external-term' },
      });
      const terminated = await terminateProcessRef(decoded.value, {
        graceMs: TERM_GRACE_MS,
        confirmMs: TERMINAL_CONFIRM_MS,
        pollIntervalMs: TERM_POLL_MS,
      });
      expect(terminated.kind, JSON.stringify(terminated)).toBe('gone');
      recordProcessAction(context.fixture.identity, {
        action: 'authorized_signal',
        target: { kind: 'process', processRef: factsOld.processRef, pid: factsOld.pid },
        outcome: 'sent',
        evidence: { signal: 'SIGTERM', termSent: terminated.termSent, killSent: terminated.killSent },
      });
      recordProcessAction(context.fixture.identity, {
        action: 'authorized_signal',
        target: { kind: 'process', processRef: factsOld.processRef, pid: factsOld.pid },
        outcome: 'confirmed_gone',
        evidence: { signal: 'SIGTERM', via: terminated.via },
      });

      // An external TERM must not change the running intent; the watchdog loop,
      // not a manual ensure call, performs the recovery.
      const intentAfterTerm = readRunIntentFacts(workspace.root);
      expect(intentAfterTerm.mode).toBe('running');
      expect(intentAfterTerm.revision).toBe(intentBefore.revision);
      context.provider.setBehavior('respond');

      await waitForFixtureCondition(() => {
        try {
          return readClawProcessFacts(workspace.root).generationId !== factsOld.generationId;
        } catch {
          // silent: the active slot is empty while the watchdog restarts.
          return false;
        }
      }, 'the watchdog to publish a new generation', RESTART_WAIT_MS);
      const factsNew = readClawProcessFacts(workspace.root);
      context.fixture.captureChild({
        label: 'watchdog-recovered-owner',
        pid: factsNew.pid,
        processRef: factsNew.processRef,
        argv: ['dist/daemon-entry.js', 'motion'],
        cwd: workspace.root,
      });
      expect(inspectRecordedRef(factsNew.processRef).kind).toBe('alive');
      expect(readRunIntentFacts(workspace.root).mode).toBe('running');
      expect(readRunIntentFacts(workspace.root).revision).toBe(intentBefore.revision);
      expect(auditCount(workspace, 'watchdog_restart_triggered')).toBeGreaterThan(0);

      // The durable work submitted before the interrupt is processed by the
      // recovered generation, not merely "a process is alive".
      await waitForFixtureCondition(
        () => requestCountWithMarker(context.provider, marker) >= 2,
        'the recovered generation to process the pending message',
        RESTART_WAIT_MS,
      );
      await waitForFixtureCondition(
        () => findInboxMarker(workspace.root, marker)
          .every(entry => entry.dir === 'done' || entry.dir === 'failed'),
        'the pending message to settle after recovery',
        RESTART_WAIT_MS,
      );

      stopWatchdog(context.fixture, workspace);
      expect(inspectRecordedRef(watchdog.processRef).kind).toBe('gone');
      await closeCase(context);
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T29-T30 watchdog ownership', async () => {
    const context = await createCaseContext('T29-T30', ['ws-owned', 'ws-offline']);
    const [owned, offline] = context.workspaces;
    if (owned === undefined || offline === undefined) throw new Error('missing case workspaces');
    try {
      const { facts: ownedFacts } = startMotion(context.fixture, owned);
      const watchdog = startWatchdog(context.fixture, owned);

      // A real observer with the watchdog argv token but no owner record.
      const lookalike = await startFixtureSentinel({
        fixture: context.fixture,
        label: 'watchdog-lookalike',
        caseRoot: context.fixtureRoot,
        workspaceRoot: offline.root,
        argvExtra: [WATCHDOG_TOKEN],
      });
      const heartbeatBefore = readHeartbeat(lookalike.heartbeatPath);

      // Workspace without an owner: diagnosis only, never a scan-and-kill.
      const offlineStop = runFixtureCli(context.fixture.identity, offline.paths, ['watchdog', 'stop']);
      assertCliOk(offlineStop, 'watchdog stop (offline workspace)');
      expect(offlineStop.stdout).toContain('not running');
      expect(inspectRecordedRef(watchdog.processRef).kind).toBe('alive');
      expect(inspectRecordedRef(ownedFacts.processRef).kind).toBe('alive');
      expect(readClawProcessFacts(owned.root).generationId).toBe(ownedFacts.generationId);
      await waitForFixtureCondition(
        () => readHeartbeat(lookalike.heartbeatPath) > heartbeatBefore,
        'the offline lookalike to keep heartbeating',
      );
      expect(fs.existsSync(lookalike.signalPath)).toBe(false);

      // The owner stop targets only the recorded generation identity.
      stopWatchdog(context.fixture, owned);
      expect(inspectRecordedRef(watchdog.processRef).kind).toBe('gone');
      expect(inspectRecordedRef(ownedFacts.processRef).kind).toBe('alive');
      expect(fs.existsSync(
        path.join(owned.paths.chestnutRoot, 'watchdog', 'active', 'owner.json'),
      )).toBe(false);
      const retiredOwnerEntries = fs.readdirSync(
        path.join(owned.paths.chestnutRoot, 'watchdog', 'retired'),
      );
      expect(retiredOwnerEntries.length).toBeGreaterThan(0);
      expect(fs.existsSync(lookalike.signalPath)).toBe(false);
      expect(readHeartbeat(lookalike.heartbeatPath)).toBeGreaterThan(heartbeatBefore);

      // The lookalike is disposed by the fixture owner itself, after the
      // product assertions, with an explicitly approved signal record.
      const lookalikeRef = lookalike.child.processRef;
      if (lookalikeRef === null) throw new Error('lookalike ref was not captured');
      const decodedLookalike = decodeProcessRef(lookalikeRef);
      if (decodedLookalike.kind !== 'decoded') throw new Error('lookalike ref is not decodable');
      recordProcessAction(context.fixture.identity, {
        action: 'authorized_signal',
        target: { kind: 'process', processRef: lookalikeRef, pid: lookalike.pid },
        outcome: 'authorized',
        evidence: { signal: 'SIGTERM', source: 'fixture-owner' },
      });
      const disposed = await terminateProcessRef(decodedLookalike.value, {
        graceMs: TERM_GRACE_MS,
        confirmMs: TERMINAL_CONFIRM_MS,
        pollIntervalMs: TERM_POLL_MS,
      });
      expect(disposed.kind).toBe('gone');
      recordProcessAction(context.fixture.identity, {
        action: 'authorized_signal',
        target: { kind: 'process', processRef: lookalikeRef, pid: lookalike.pid },
        outcome: 'sent',
        evidence: { signal: 'SIGTERM', termSent: disposed.termSent, killSent: disposed.killSent },
      });
      recordProcessAction(context.fixture.identity, {
        action: 'authorized_signal',
        target: { kind: 'process', processRef: lookalikeRef, pid: lookalike.pid },
        outcome: 'confirmed_gone',
        evidence: { signal: 'SIGTERM', via: disposed.via },
      });

      const sentinelFacts = [sentinelObservationFor(
        context.fixture, lookalike, 'watchdog-lookalike', 'fixture-owner',
      )];
      const close = await context.fixture.close({
        stop: async () => {
          for (const workspace of context.workspaces) stopMotionIfRunning(context.fixture, workspace);
        },
        observe: observeCaptured,
        disposeOwned: disposeCaptured,
        sentinels: sentinelFacts,
        retention: () => {},
      });
      expect(close.kind).toBe('complete');
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  const faultVariants = [
    {
      suffix: 'absent',
      expectedReason: 'absent',
      inject: (workspace: CaseWorkspace, caseRoot: string) => {
        const active = path.join(workspace.paths.chestnutRoot, 'watchdog', 'active', 'owner.json');
        fs.renameSync(active, path.join(caseRoot, 'removed-watchdog-owner.json'));
      },
    },
    {
      suffix: 'superseded',
      expectedReason: 'superseded',
      inject: (workspace: CaseWorkspace, caseRoot: string) => {
        const active = path.join(workspace.paths.chestnutRoot, 'watchdog', 'active', 'owner.json');
        const record = readFixtureJsonFile(active);
        fs.copyFileSync(active, path.join(caseRoot, 'original-watchdog-owner.json'));
        fs.writeFileSync(active, JSON.stringify({
          ...record,
          attempt_id: `replacement-${randomUUID()}`,
          owner_token: `replacement-token-${randomUUID()}`,
        }, null, 2));
      },
    },
    {
      suffix: 'malformed',
      expectedReason: 'active_malformed',
      inject: (workspace: CaseWorkspace, caseRoot: string) => {
        const active = path.join(workspace.paths.chestnutRoot, 'watchdog', 'active', 'owner.json');
        fs.copyFileSync(active, path.join(caseRoot, 'original-watchdog-owner.json'));
        fs.writeFileSync(active, '{"schema_version":');
      },
    },
  ] as const;

  for (const variant of faultVariants) {
    it(`T32 loop authority loss: ${variant.suffix}`, async () => {
      const context = await createCaseContext(`T32-${variant.suffix}`, [`ws-authority-${variant.suffix}`]);
      const [workspace] = context.workspaces;
      if (workspace === undefined) throw new Error('missing case workspace');
      try {
        startMotion(context.fixture, workspace);
        const watchdog = startWatchdog(context.fixture, workspace);

        await waitForFixtureCondition(
          () => tickCount(workspace) >= TICKS_BEFORE_FAULT,
          `at least ${TICKS_BEFORE_FAULT} recorded watchdog ticks`,
          TICK_WAIT_MS,
        );
        const ticksAtBoundary = tickCount(workspace);
        const restartsAtBoundary = auditCount(workspace, 'watchdog_restart_triggered');
        const mtimeBefore = stateMtime(workspace);
        // Wait for the current tick's end-of-tick shared-state write before
        // injecting, so the fault lands between two supervision actions.
        await waitForFixtureCondition(
          () => stateMtime(workspace) > mtimeBefore,
          'the tick shared-state write to complete',
          TICK_WAIT_MS,
        );
        const stateAtInjection = fs.readFileSync(statePathFor(workspace));
        const ticksAtInjection = tickCount(workspace);

        variant.inject(workspace, context.fixtureRoot);

        await waitForFixtureCondition(
          () => inspectRecordedRef(watchdog.processRef).kind === 'gone',
          'the watchdog loop to exit after authority loss',
          TICK_WAIT_MS,
        );

        const lostLines = readAuditLines(workspace.root, 'audit')
          .filter(line => line.includes('\twatchdog_ownership_lost\t'));
        expect(lostLines.some(line => line.includes(`reason=${variant.expectedReason}`)))
          .toBe(true);

        // No further supervision or shared-state write happened after the fault.
        expect(tickCount(workspace)).toBe(ticksAtInjection);
        expect(auditCount(workspace, 'watchdog_restart_triggered')).toBe(restartsAtBoundary);
        expect(fs.readFileSync(statePathFor(workspace))).toEqual(stateAtInjection);
        expect(ticksAtInjection).toBeGreaterThanOrEqual(ticksAtBoundary);

        await closeCase(context);
      } finally {
        await context.provider.close();
      }
    }, CASE_TIMEOUT_MS);
  }
});
