/**
 * Phase 2280 E07: real dual-workspace isolation through the actual CLI.
 *
 * Every owner in the CLI cases is created by `dist/cli.js` (`motion init`,
 * `motion daemon`, `motion stop`); the test only reads raw owner records and
 * cross-checks them with the public PM lifecycle projection. Controlled cases
 * use the real ProcessManager with real OS children and never hand-write an
 * ownership record.
 *
 * All cases perform real OS process work and only run in the dedicated CI
 * isolation job (E08 harness sets CHESTNUT_ISOLATION_JOB).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe as vitestDescribe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeAudit } from '../helpers/audit.js';
import {
  captureOwnedProcessRef,
  decodeProcessRef,
  inspectProcessRef,
  sameProcessRefIdentity,
  terminateProcessRef,
  type ProcessRefObservation,
} from '../../src/foundation/process-exec/index.js';
import {
  makeDaemonDirFromLocation,
  ProcessManager,
  type DaemonDir,
} from '../../src/foundation/process-manager/index.js';
import { createTrackedTempDir, createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';
import { recordProcessAction, type ProcessActionFact } from '../utils/process-action-evidence.js';
import {
  createOwnedWorkspaceFixture,
  createFixtureProviderServer,
  findInboxMarker,
  FIXTURE_DAEMON_ENTRY_PATH,
  FIXTURE_SENTINEL_SCRIPT,
  prepareFixtureWorkspace,
  readClawProcessFacts,
  readFixtureJsonFile,
  readHeartbeat,
  readRunIntentFacts,
  readSentinelSignals,
  runFixtureCli,
  sendAuthorizedSignal,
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

const HOST_TMP_PREFIX = 'workspace-isolation-';
const CASE_TIMEOUT_MS = 180_000;
const CONTROL_TIMEOUT_MS = 60_000;
const TERM_GRACE_MS = 5_000;
const TERMINAL_CONFIRM_MS = 1_000;
const TERM_POLL_MS = 50;
const TICK_SAMPLES = 3;
const WATCHDOG_TICK_WAIT_MS = 30_000;
const CONTROLLED_STOP_DEADLINE_MS = 10_000;
const FIXTURE_BUILD_TIMEOUT_MS = 60_000;
const RESUME_FIXTURE_SRC = path.resolve(__dirname, '../fixtures/process-owner-resume.ts');

let resumeBundleDir: string | undefined;
let resumeFixtureBundle: string | undefined;

function resolveEsbuildBin(): string {
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  const candidates = fs.readdirSync(pnpmDir).filter(name => name.startsWith('esbuild@')).sort();
  for (const candidate of candidates) {
    const bin = path.join(pnpmDir, candidate, 'node_modules/esbuild/bin/esbuild');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('esbuild bin not found under node_modules/.pnpm');
}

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
}

function makeCaseRoot(): string {
  const root = createTrackedTempDirSync(HOST_TMP_PREFIX);
  roots.push(root);
  return root;
}

function makeCaseWorkspace(caseRoot: string, label: string, baseUrl: string): CaseWorkspace {
  const root = path.join(caseRoot, label);
  return { root, paths: prepareFixtureWorkspace(root, baseUrl) };
}

async function createCaseContext(
  caseId: string,
  workspaceLabels: readonly string[],
): Promise<CaseContext & { readonly workspaces: readonly CaseWorkspace[] }> {
  const fixtureRoot = makeCaseRoot();
  const provider = await createFixtureProviderServer();
  const workspaces = workspaceLabels.map(label => makeCaseWorkspace(fixtureRoot, label, provider.baseUrl));
  const evidenceRoot = process.env.CHESTNUT_TEST_EVIDENCE_DIR
    ?? createTrackedTempDirSync('process-isolation-evidence-');
  const fixture = createOwnedWorkspaceFixture({
    fixtureId: `${caseId}-${randomUUID()}`,
    caseRoot: fixtureRoot,
    workspaces: workspaces.map(workspace => ({ label: path.basename(workspace.root), root: workspace.root })),
    evidenceRoot,
  });
  return { fixtureRoot, evidenceRoot, fixture, provider, workspaces };
}

function managerFor(workspace: CaseWorkspace): ProcessManager {
  return new ProcessManager(
    new NodeFileSystem({ baseDir: workspace.paths.chestnutRoot }),
    makeAudit().audit,
  );
}

function motionDirFor(workspace: CaseWorkspace): string {
  return path.join(workspace.paths.chestnutRoot, 'motion');
}

function daemonDirFor(workspace: CaseWorkspace): DaemonDir {
  return makeDaemonDirFromLocation({ kind: 'local', clawDir: motionDirFor(workspace) });
}

function processDirFor(workspace: CaseWorkspace): string {
  return path.join(motionDirFor(workspace), 'status', 'process');
}

function activeGenerationExists(workspace: CaseWorkspace): boolean {
  return fs.existsSync(path.join(processDirFor(workspace), 'active', 'generation.json'));
}

function retiredGenerationExists(workspace: CaseWorkspace, generationId: string): boolean {
  return fs.existsSync(path.join(processDirFor(workspace), 'retired', generationId, 'generation.json'));
}

/** Every PID that appears in a PM-written pid fact, never a fabricated identity. */
function generationPids(workspace: CaseWorkspace): readonly number[] {
  const root = processDirFor(workspace);
  const pids: number[] = [];
  const readPid = (dir: string): void => {
    const target = path.join(dir, 'pid.json');
    if (!fs.existsSync(target)) return;
    const record = readFixtureJsonFile(target);
    if (typeof record.pid === 'number') pids.push(record.pid);
  };
  for (const dir of ['active', 'spawning']) readPid(path.join(root, dir));
  const candidates = path.join(root, 'candidates');
  if (fs.existsSync(candidates)) {
    for (const entry of fs.readdirSync(candidates, { withFileTypes: true })) {
      if (entry.isDirectory) readPid(path.join(candidates, entry.name));
    }
  }
  const retired = path.join(root, 'retired');
  if (fs.existsSync(retired)) {
    for (const entry of fs.readdirSync(retired, { withFileTypes: true })) {
      if (entry.isDirectory) readPid(path.join(retired, entry.name));
    }
  }
  return pids;
}

function assertCliOk(result: FixtureCliResult, what: string): void {
  expect(result.status, `${what}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
}

function inspectRecordedRef(raw: string): ProcessRefObservation {
  const decoded = decodeProcessRef(raw);
  if (decoded.kind !== 'decoded') {
    throw new Error(`recorded process ref is not decodable (${decoded.kind})`);
  }
  return inspectProcessRef(decoded.value);
}

function recordedRefEquals(left: string, right: string): boolean {
  const a = decodeProcessRef(left);
  const b = decodeProcessRef(right);
  return a.kind === 'decoded' && b.kind === 'decoded'
    && sameProcessRefIdentity(a.value, b.value);
}

interface StartedOwner {
  readonly facts: ClawProcessFacts;
  readonly child: CapturedFixtureChild;
}

function startMotion(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): StartedOwner {
  assertCliOk(runFixtureCli(fixture.identity, workspace.paths, ['motion', 'init']), 'motion init');
  assertCliOk(runFixtureCli(fixture.identity, workspace.paths, ['motion', 'daemon']), 'motion daemon');
  const facts = readClawProcessFacts(workspace.root);
  const lifecycle = managerFor(workspace).inspectLifecycle(daemonDirFor(workspace));
  expect(lifecycle.process.kind, 'PM lifecycle must agree with the raw owner record').toBe('ready');
  if (lifecycle.process.kind !== 'ready') {
    throw new Error(`PM lifecycle is ${lifecycle.process.kind}, expected ready`);
  }
  expect(lifecycle.process.generationId).toBe(facts.generationId);
  expect(inspectRecordedRef(facts.processRef).kind).toBe('alive');
  const child = fixture.captureChild({
    label: `${path.basename(workspace.root)}-owner-${facts.generationId}`,
    pid: facts.pid,
    processRef: facts.processRef,
    argv: [FIXTURE_DAEMON_ENTRY_PATH, 'motion'],
    cwd: workspace.root,
  });
  return { facts, child };
}

function captureOwner(
  fixture: OwnedWorkspaceFixture,
  workspace: CaseWorkspace,
  facts: ClawProcessFacts,
  label: string,
): CapturedFixtureChild {
  return fixture.captureChild({
    label,
    pid: facts.pid,
    processRef: facts.processRef,
    argv: [FIXTURE_DAEMON_ENTRY_PATH, 'motion'],
    cwd: workspace.root,
  });
}

function stopMotion(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace, facts: ClawProcessFacts): void {
  const stop = runFixtureCli(fixture.identity, workspace.paths, ['motion', 'stop']);
  assertCliOk(stop, 'motion stop');
  expect(readRunIntentFacts(workspace.root).mode).toBe('stopped');
  expect(activeGenerationExists(workspace)).toBe(false);
  expect(retiredGenerationExists(workspace, facts.generationId)).toBe(true);
}

async function stopMotionIfRunning(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): Promise<void> {
  if (!activeGenerationExists(workspace)) return;
  const stop = runFixtureCli(fixture.identity, workspace.paths, ['motion', 'stop']);
  assertCliOk(stop, 'motion stop (teardown)');
  await waitForFixtureCondition(
    () => !activeGenerationExists(workspace),
    `workspace ${path.basename(workspace.root)} to stop`,
  );
}

function sendClawMessage(
  fixture: OwnedWorkspaceFixture,
  workspace: CaseWorkspace,
  marker: string,
): string {
  const requestId = `fixture-request-${randomUUID()}`;
  const send = runFixtureCli(
    fixture.identity,
    workspace.paths,
    ['claw', 'motion', 'send', marker, '--request-id', requestId],
  );
  assertCliOk(send, 'claw send');
  expect(send.stdout).toContain('"kind":"ack"');
  return requestId;
}

async function waitProviderMarker(provider: FixtureProviderServer, marker: string): Promise<void> {
  await waitForFixtureCondition(
    () => provider.requests.some(request => request.body.includes(marker)),
    `provider request containing ${marker}`,
    WATCHDOG_TICK_WAIT_MS,
  );
}

function requestCountWithMarker(provider: FixtureProviderServer, marker: string): number {
  return provider.requests.filter(request => request.body.includes(marker)).length;
}

function sentinelObservation(
  runId: string,
  sentinel: FixtureSentinel,
  sentinelId: string,
  approvedSource?: string,
): SentinelObservationFact {
  const signals = fs.existsSync(sentinel.signalPath)
    ? fs.readFileSync(sentinel.signalPath, 'utf8').split('\n').filter(line => line.length > 0)
    : [];
  const approved = approvedSource !== undefined && signals.length === 1 && signals[0] === 'SIGTERM';
  return {
    version: 1,
    recordedAt: new Date().toISOString(),
    runId,
    sentinelId,
    processRef: sentinel.child.processRef ?? `uncaptured:${sentinel.pid}`,
    heartbeatSequence: readHeartbeat(sentinel.heartbeatPath),
    signals: signals.map(signal => ({
      signal,
      approved: approved && signal === 'SIGTERM',
      source: approved ? approvedSource : 'unknown',
    })),
  };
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
  workspaces: readonly CaseWorkspace[],
  sentinels: readonly SentinelObservationFact[],
  options: { readonly stopWorkspaces?: boolean } = {},
): Promise<void> {
  const close = await context.fixture.close({
    stop: async () => {
      if (options.stopWorkspaces ?? true) {
        for (const workspace of workspaces) {
          await stopMotionIfRunning(context.fixture, workspace);
        }
      }
    },
    observe: observeCaptured,
    disposeOwned: disposeCaptured,
    sentinels,
    retention: () => {},
  });
  expect(close.kind, close.kind === 'retained'
    ? `fixture retained: ${close.errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`
    : undefined).toBe('complete');
}

function readLedgerActions(fixture: OwnedWorkspaceFixture): readonly ProcessActionFact[] {
  if (!fs.existsSync(fixture.ledgerPath)) return [];
  return fs.readFileSync(fixture.ledgerPath, 'utf8')
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as ProcessActionFact);
}

const FORBIDDEN_PROCESS_ACTIONS = new Set([
  'stop',
  'dispose_owned',
  'authorized_signal',
  'target_unconfirmed',
]);

function assertNoProcessActionAgainst(
  ledger: readonly ProcessActionFact[],
  processRef: string,
): void {
  for (const fact of ledger) {
    if (fact.target.kind !== 'process') continue;
    if (!FORBIDDEN_PROCESS_ACTIONS.has(fact.action)) continue;
    if (recordedRefEquals(fact.target.processRef, processRef)) {
      throw new Error(`unexpected ${fact.action} action against an unrelated owner ref`);
    }
  }
}

function sha256File(target: string): string {
  return createHash('sha256').update(fs.readFileSync(target)).digest('hex');
}

function auditEventIndexes(
  lines: readonly string[],
  predicate: (line: string) => boolean,
): readonly number[] {
  const indexes: number[] = [];
  lines.forEach((line, index) => {
    if (predicate(line)) indexes.push(index);
  });
  return indexes;
}

function readRootAuditLines(workspace: CaseWorkspace): readonly string[] {
  const target = path.join(workspace.paths.chestnutRoot, 'audit.tsv');
  if (!fs.existsSync(target)) return [];
  return fs.readFileSync(target, 'utf8').split('\n').filter(line => line.length > 0);
}

function countTickChecks(workspace: CaseWorkspace): number {
  const target = path.join(workspace.paths.chestnutRoot, 'audit', 'tick.tsv');
  if (!fs.existsSync(target)) return 0;
  return fs.readFileSync(target, 'utf8')
    .split('\n')
    .filter(line => line.includes('\twatchdog_check\t')).length;
}

function countAudit(workspace: CaseWorkspace, event: string): number {
  const target = path.join(workspace.paths.chestnutRoot, 'audit', 'audit.tsv');
  if (!fs.existsSync(target)) return 0;
  return fs.readFileSync(target, 'utf8')
    .split('\n')
    .filter(line => line.includes(`\t${event}\t`)).length;
}

interface StartedWatchdog {
  readonly pid: number;
  readonly processRef: string;
  readonly child: CapturedFixtureChild;
}

function startWatchdog(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): StartedWatchdog {
  const start = runFixtureCli(fixture.identity, workspace.paths, ['watchdog', 'start']);
  assertCliOk(start, 'watchdog start');
  const ownerPath = path.join(workspace.paths.chestnutRoot, 'watchdog', 'active', 'owner.json');
  const owner = readFixtureJsonFile(ownerPath);
  const pid = owner.pid;
  const processRef = owner.process_ref;
  if (typeof pid !== 'number' || typeof processRef !== 'string') {
    throw new Error('watchdog active owner record is malformed');
  }
  expect(inspectRecordedRef(processRef).kind).toBe('alive');
  const child = fixture.captureChild({
    label: `${path.basename(workspace.root)}-watchdog`,
    pid,
    processRef,
    argv: ['dist/watchdog-entry.js'],
    cwd: workspace.root,
  });
  return { pid, processRef, child };
}

function stopWatchdog(fixture: OwnedWorkspaceFixture, workspace: CaseWorkspace): void {
  const stop = runFixtureCli(fixture.identity, workspace.paths, ['watchdog', 'stop']);
  assertCliOk(stop, 'watchdog stop');
}

afterEach(() => {
  // Phase 2280 E06: no bare-PID kill and no unconditional rm. Sources are only
  // removed by the fixture after a durable, verified archive; failed cases keep
  // their retained evidence root.
  for (const root of roots.splice(0)) untrackTempDir(root);
});

describeIsolation('same installation dual workspace isolation (real OS)', () => {
  beforeAll(async () => {
    resumeBundleDir = await createTrackedTempDir('process-owner-resume-fixture-');
    resumeFixtureBundle = path.join(resumeBundleDir, 'process-owner-resume.mjs');
    execFileSync(resolveEsbuildBin(), [
      RESUME_FIXTURE_SRC,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node20',
      `--outfile=${resumeFixtureBundle}`,
    ], { stdio: 'pipe' });
  }, FIXTURE_BUILD_TIMEOUT_MS);

  afterAll(async () => {
    if (resumeBundleDir !== undefined) untrackTempDir(resumeBundleDir);
    resumeBundleDir = undefined;
    resumeFixtureBundle = undefined;
  });

  it('T01-T26 V05 two real workspaces via actual CLI', async () => {
    const context = await createCaseContext('T01-T26-V05', ['ws-a', 'ws-b']);
    const [workspaceA, workspaceB] = context.workspaces;
    if (workspaceA === undefined || workspaceB === undefined) throw new Error('missing case workspaces');
    try {
      const { facts: factsA } = startMotion(context.fixture, workspaceA);
      const { facts: factsB } = startMotion(context.fixture, workspaceB);

      // Identity is semantic: the daemon-recorded opaque ref and a fresh
      // capture of the same process with a different capturedAtMs must agree.
      const originalRef = decodeProcessRef(factsA.processRef);
      const freshCapture = captureOwnedProcessRef(factsA.pid);
      expect(originalRef.kind).toBe('decoded');
      expect(freshCapture.kind).toBe('captured');
      if (originalRef.kind === 'decoded' && freshCapture.kind === 'captured') {
        expect(sameProcessRefIdentity(originalRef.value, freshCapture.value)).toBe(true);
        expect(inspectProcessRef(originalRef.value).kind).toBe('alive');
        expect(inspectProcessRef(freshCapture.value).kind).toBe('alive');
      }

      const markerA = `business-a-${randomUUID()}`;
      sendClawMessage(context.fixture, workspaceA, markerA);
      await waitProviderMarker(context.provider, markerA);

      stopMotion(context.fixture, workspaceB, factsB);
      expect(inspectRecordedRef(factsB.processRef).kind).toBe('gone');

      // A keeps its original identity and still performs business after B stops.
      expect(inspectRecordedRef(factsA.processRef).kind).toBe('alive');
      expect(readClawProcessFacts(workspaceA.root).generationId).toBe(factsA.generationId);
      const markerAfter = `business-after-b-stop-${randomUUID()}`;
      sendClawMessage(context.fixture, workspaceA, markerAfter);
      await waitProviderMarker(context.provider, markerAfter);
      expect(managerFor(workspaceA).inspectLifecycle(daemonDirFor(workspaceA)).process.kind)
        .toBe('ready');

      // No product or fixture action was ever directed at A's captured owner ref.
      assertNoProcessActionAgainst(readLedgerActions(context.fixture), factsA.processRef);
      expect(activeGenerationExists(workspaceB)).toBe(false);

      await closeCase(context, context.workspaces, []);
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T05 V05 new workspace beside existing', async () => {
    const context = await createCaseContext('T05-V05', ['ws-a', 'ws-b']);
    const [workspaceA, workspaceB] = context.workspaces;
    if (workspaceA === undefined || workspaceB === undefined) throw new Error('missing case workspaces');
    try {
      const { facts: factsA } = startMotion(context.fixture, workspaceA);
      expect(activeGenerationExists(workspaceB)).toBe(false);
      expect(fs.existsSync(path.join(motionDirFor(workspaceB), 'status', 'run-intent.json'))).toBe(false);

      const { facts: factsB } = startMotion(context.fixture, workspaceB);
      expect(readClawProcessFacts(workspaceB.root).generationId).toBe(factsB.generationId);

      expect(readClawProcessFacts(workspaceA.root).generationId).toBe(factsA.generationId);
      expect(inspectRecordedRef(factsA.processRef).kind).toBe('alive');
      assertNoProcessActionAgainst(readLedgerActions(context.fixture), factsA.processRef);

      // A CHESTNUT_ROOT pointed at a non-workspace fails closed instead of
      // falling back to the host home directory.
      const misconfiguredRoot = path.join(context.fixtureRoot, 'ws-misconfigured');
      const misconfiguredHome = path.join(misconfiguredRoot, '.test-home');
      fs.mkdirSync(misconfiguredHome, { recursive: true });
      const misconfigured = runFixtureCli(
        context.fixture.identity,
        {
          root: misconfiguredRoot,
          chestnutRoot: path.join(misconfiguredRoot, '.chestnut'),
          home: misconfiguredHome,
        },
        ['motion', 'daemon'],
      );
      expect(misconfigured.status, misconfigured.stdout + misconfigured.stderr).not.toBe(0);
      expect(fs.existsSync(path.join(
        misconfiguredRoot, '.chestnut', 'motion', 'status', 'run-intent.json',
      ))).toBe(false);
      expect(fs.existsSync(path.join(
        misconfiguredHome, '.chestnut', 'claws',
      ))).toBe(false);

      await closeCase(context, context.workspaces, []);
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T03 owned retired recovery', async () => {
    const context = await createCaseContext('T03', ['ws-owned']);
    const [workspace] = context.workspaces;
    if (workspace === undefined) throw new Error('missing case workspace');
    try {
      const { facts: factsOld } = startMotion(context.fixture, workspace);
      const generationFile = path.join(processDirFor(workspace), 'active', 'generation.json');
      const pidFile = path.join(processDirFor(workspace), 'active', 'pid.json');
      const generationHash = sha256File(generationFile);
      const pidHash = sha256File(pidFile);
      const intentBefore = readRunIntentFacts(workspace.root);

      // The owner committed this active generation. Interrupt the exact child
      // without its exit protocol: the durable old generation stays provable.
      await sendAuthorizedSignal({
        fixture: context.fixture,
        label: 'owned-generation',
        pid: factsOld.pid,
        processRef: factsOld.processRef,
        ...(factsOld.startTime !== undefined ? { startTime: factsOld.startTime } : {}),
        signal: 'SIGKILL',
      });
      expect(readRunIntentFacts(workspace.root).revision).toBe(intentBefore.revision);
      expect(readRunIntentFacts(workspace.root).mode).toBe('running');

      // Recursive recovery entry: the next real CLI start must confirm the old
      // generation gone and retire it before any new generation can be ready.
      assertCliOk(
        runFixtureCli(context.fixture.identity, workspace.paths, ['motion', 'daemon']),
        'motion daemon (recovery)',
      );
      const factsNew = readClawProcessFacts(workspace.root);
      captureOwner(context.fixture, workspace, factsNew, 'recovered-owner');
      expect(factsNew.generationId).not.toBe(factsOld.generationId);
      expect(retiredGenerationExists(workspace, factsOld.generationId)).toBe(true);
      expect(activeGenerationExists(workspace)).toBe(true);

      // The retired record is the exact PM-written identity, byte-identical.
      expect(sha256File(
        path.join(processDirFor(workspace), 'retired', factsOld.generationId, 'generation.json'),
      )).toBe(generationHash);
      expect(sha256File(
        path.join(processDirFor(workspace), 'retired', factsOld.generationId, 'pid.json'),
      )).toBe(pidHash);
      expect(inspectRecordedRef(factsOld.processRef).kind).toBe('gone');

      const auditLines = readRootAuditLines(workspace);
      const retiredIndexes = auditEventIndexes(auditLines, line =>
        line.includes('\tprocess_generation_retired\t')
        && line.includes(`generation=${factsOld.generationId}`)
        && line.includes('reason=confirmed_dead'));
      const spawnedIndexes = auditEventIndexes(auditLines, line =>
        line.includes('\tprocess_spawned\t')
        && line.includes(`generation=${factsNew.generationId}`));
      expect(retiredIndexes.length).toBeGreaterThan(0);
      expect(spawnedIndexes.length).toBeGreaterThan(0);
      const firstRetire = retiredIndexes[0];
      const firstSpawn = spawnedIndexes[0];
      if (firstRetire === undefined || firstSpawn === undefined) throw new Error('audit indexes missing');
      expect(firstRetire).toBeLessThan(firstSpawn);

      await closeCase(context, context.workspaces, []);
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T02-T25 foreign lookalike', async () => {
    const context = await createCaseContext('T02-T25', ['ws-a', 'ws-b', 'ws-c']);
    const [workspaceA, workspaceB] = context.workspaces;
    if (workspaceA === undefined || workspaceB === undefined) throw new Error('missing case workspaces');
    try {
      const { facts: factsA } = startMotion(context.fixture, workspaceA);
      const { facts: factsB } = startMotion(context.fixture, workspaceB);

      // A real, case-owned sentinel whose argv carries the production daemon
      // entry path. It has no owner record in any workspace.
      const lookalike = await startFixtureSentinel({
        fixture: context.fixture,
        label: 'daemon-lookalike',
        caseRoot: context.fixtureRoot,
        workspaceRoot: path.join(context.fixtureRoot, 'ws-c'),
        argvExtra: [FIXTURE_DAEMON_ENTRY_PATH],
      });
      const heartbeatBefore = readHeartbeat(lookalike.heartbeatPath);
      recordProcessAction(context.fixture.identity, {
        action: 'observer_heartbeat',
        target: { kind: 'sentinel', sentinelId: 'daemon-lookalike', processRef: lookalike.child.processRef ?? '' },
        outcome: 'sampled',
        evidence: { heartbeat: heartbeatBefore, argv: [FIXTURE_DAEMON_ENTRY_PATH] },
      });

      stopMotion(context.fixture, workspaceB, factsB);
      await waitForFixtureCondition(
        () => readHeartbeat(lookalike.heartbeatPath) > heartbeatBefore,
        'lookalike heartbeat to advance after the unrelated stop',
      );
      recordProcessAction(context.fixture.identity, {
        action: 'observer_heartbeat',
        target: { kind: 'sentinel', sentinelId: 'daemon-lookalike', processRef: lookalike.child.processRef ?? '' },
        outcome: 'observed',
        evidence: { heartbeat: readHeartbeat(lookalike.heartbeatPath) },
      });
      expect(fs.existsSync(lookalike.signalPath)).toBe(false);
      expect(inspectRecordedRef(factsA.processRef).kind).toBe('alive');

      // The lookalike was never adopted as either workspace's daemon.
      expect(generationPids(workspaceA)).not.toContain(lookalike.pid);
      expect(generationPids(workspaceB)).not.toContain(lookalike.pid);
      const ledgerAfterStop = readLedgerActions(context.fixture);
      assertNoProcessActionAgainst(ledgerAfterStop, lookalike.child.processRef ?? `uncaptured:${lookalike.pid}`);

      // A workspace with no owner record yields a complete refusal reason and
      // zero target actions; the lookalike in the same workspace stays alive.
      const [workspaceC] = context.workspaces.slice(2);
      if (workspaceC === undefined) throw new Error('missing third workspace');
      const ownerless = await managerFor(workspaceC).reconcileProcesses(
        makeDaemonDirFromLocation({ kind: 'local', clawDir: motionDirFor(workspaceC) }),
        { cause: 'test_ownerless_recovery', selection: 'all' },
      );
      expect(ownerless.kind).toBe('blocked');
      expect(ownerless.problems?.[0]?.reason).toBe('resource_missing');
      if (lookalike.child.processRef === null) throw new Error('lookalike ref was not captured');
      expect(inspectRecordedRef(lookalike.child.processRef).kind).toBe('alive');
      expect(readHeartbeat(lookalike.heartbeatPath)).toBeGreaterThan(heartbeatBefore);

      // The fixture owner disposes its own lookalike after the product
      // assertions; the signal is explicitly authorized and observed.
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

      await closeCase(context, context.workspaces, [
        sentinelObservation(context.fixture.fixtureId, lookalike, 'daemon-lookalike', 'fixture-owner'),
      ]);
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T06 T07 T08 T10 spawning handoff (controlled owner, real OS)', async () => {
    const context = await createCaseContext('T06-T10', ['ws-controlled']);
    const [workspace] = context.workspaces;
    if (workspace === undefined) throw new Error('missing case workspace');
    try {
      const sentinelScript = path.join(context.fixtureRoot, 'controlled-sentinel.cjs');
      fs.writeFileSync(sentinelScript, FIXTURE_SENTINEL_SCRIPT);
      const daemonDir = daemonDirFor(workspace);
      const manager = managerFor(workspace);
      const intent = await manager.requestRunMode(daemonDir, 'running');
      expect(intent.kind).toBe('committed');
      if (intent.kind !== 'committed') throw new Error(`running intent ${intent.kind}`);
      const revision = intent.intent.revision;
      const spawningPidPath = path.join(processDirFor(workspace), 'spawning', 'pid.json');
      const spawnOptions = (suffix: string) => ({
        command: process.execPath,
        args: [
          sentinelScript,
          path.join(context.fixtureRoot, `controlled-${suffix}-heartbeat.txt`),
          path.join(context.fixtureRoot, `controlled-${suffix}-signals.txt`),
        ],
        logFile: path.join(motionDirFor(workspace), `daemon-${suffix}.log`),
        cwd: workspace.root,
      });
      const readSpawning = async (): Promise<{ generationId: string; pid: number; ref: string }> => {
        await waitForFixtureCondition(
          () => fs.existsSync(spawningPidPath),
          'spawning handoff to persist its PID',
          CONTROL_TIMEOUT_MS,
        );
        const spawning = readFixtureJsonFile(spawningPidPath);
        const generationId = String(spawning.generation_id);
        const pid = Number(spawning.pid);
        const captured = captureOwnedProcessRef(pid);
        if (captured.kind !== 'captured') throw new Error('failed to capture the spawning child');
        context.fixture.captureChild({
          label: `spawned-sentinel-${generationId}`,
          pid,
          processRef: captured.value,
          argv: [sentinelScript],
          cwd: workspace.root,
        });
        return { generationId, pid, ref: captured.value };
      };

      // Phase A: an exact stop interleaves with the in-flight spawn. The owner
      // action has already released its session for the readiness wait, so the
      // stop must not deadlock behind it and must never retire another target.
      const spawnA = manager.spawn(daemonDir, spawnOptions('a')).then(
        pid => ({ kind: 'resolved' as const, pid }),
        error => ({ kind: 'rejected' as const, error }),
      );
      const first = await readSpawning();
      const stopStartedAt = Date.now();
      const stopA = await manager.stopGeneration(daemonDir, {
        expectedGeneration: first.generationId,
        expectedIntentRevision: revision,
        cause: 'replace',
      });
      const stopDuration = Date.now() - stopStartedAt;
      expect(stopA.kind, `stop outcome ${JSON.stringify(stopA)}`).toBe('stopped');
      expect(stopDuration).toBeLessThan(CONTROLLED_STOP_DEADLINE_MS);
      const spawnAResult = await spawnA;
      expect(spawnAResult.kind, 'the interrupted spawn must not report a ready child').toBe('rejected');
      expect(inspectRecordedRef(first.ref).kind).toBe('gone');
      expect(fs.readdirSync(path.join(processDirFor(workspace), 'retired'))).toEqual([first.generationId]);

      // Phase B: a second ensure joins the legal spawning winner instead of
      // creating a second spawn. Activation then makes the join converge.
      const spawnB = manager.spawn(daemonDir, spawnOptions('b')).then(
        pid => ({ kind: 'resolved' as const, pid }),
        error => ({ kind: 'rejected' as const, error }),
      );
      const second = await readSpawning();
      expect(second.generationId).not.toBe(first.generationId);
      const ensureOutcome = manager.ensureRunning(daemonDir, spawnOptions('b')).then(
        value => ({ kind: 'resolved' as const, value }),
        error => ({ kind: 'rejected' as const, error }),
      );
      const activated = await manager.activateGeneration(daemonDir, {
        generationId: second.generationId,
        pid: second.pid,
      });
      expect(activated.kind).toBe('activated');
      const spawnBResult = await spawnB;
      expect(spawnBResult.kind).toBe('resolved');
      const ensureResult = await ensureOutcome;
      expect(ensureResult.kind, 'the second ensure must join the winner, not spawn twice').toBe('resolved');
      if (ensureResult.kind === 'resolved') {
        expect(ensureResult.value.kind).toBe('joined');
        expect('generationId' in ensureResult.value ? ensureResult.value.generationId : undefined)
          .toBe(second.generationId);
      }

      const stopB = await manager.stopGeneration(daemonDir, {
        expectedGeneration: second.generationId,
        expectedIntentRevision: revision,
        cause: 'replace',
      });
      expect(stopB.kind, `second stop outcome ${JSON.stringify(stopB)}`).toBe('stopped');
      expect(inspectRecordedRef(second.ref).kind).toBe('gone');

      // Exactly two OS children were ever spawned, one per handoff.
      const retired = fs.readdirSync(path.join(processDirFor(workspace), 'retired')).sort();
      expect(retired).toEqual([first.generationId, second.generationId].sort());
      expect(generationPids(workspace).sort()).toEqual([first.pid, second.pid].sort());
      expect(fs.existsSync(path.join(processDirFor(workspace), 'spawning'))).toBe(false);
      expect(fs.existsSync(path.join(processDirFor(workspace), 'active'))).toBe(false);

      await closeCase(context, [workspace], [], { stopWorkspaces: false });
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T19-T20 stopped and restart', async () => {
    const context = await createCaseContext('T19-T20', ['ws-stopped']);
    const [workspace] = context.workspaces;
    if (workspace === undefined) throw new Error('missing case workspace');
    try {
      const { facts: factsOld } = startMotion(context.fixture, workspace);
      startWatchdog(context.fixture, workspace);

      const marker = `pending-through-stop-${randomUUID()}`;
      context.provider.setBehavior('hold');
      sendClawMessage(context.fixture, workspace, marker);
      await waitProviderMarker(context.provider, marker);

      stopMotion(context.fixture, workspace, factsOld);
      const intentStopped = readRunIntentFacts(workspace.root);
      expect(intentStopped.mode).toBe('stopped');
      const preserved = findInboxMarker(workspace.root, marker);
      expect(preserved.length).toBeGreaterThan(0);
      expect(preserved.some(entry => entry.dir === 'pending' || entry.dir === 'inflight')).toBe(true);

      // Multiple recorded real watchdog ticks with no restart.
      let samples = 0;
      let ticks = countTickChecks(workspace);
      while (samples < TICK_SAMPLES) {
        await waitForFixtureCondition(
          () => countTickChecks(workspace) > ticks,
          `watchdog tick ${samples + 1}`,
          WATCHDOG_TICK_WAIT_MS,
        );
        ticks = countTickChecks(workspace);
        samples += 1;
        recordProcessAction(context.fixture.identity, {
          action: 'watchdog_tick_sample',
          target: { kind: 'workspace', root: workspace.root },
          outcome: 'ticks_observed',
          evidence: { ticks, intentMode: readRunIntentFacts(workspace.root).mode },
        });
        expect(activeGenerationExists(workspace)).toBe(false);
      }
      expect(countAudit(workspace, 'watchdog_restart_triggered')).toBe(0);
      expect(findInboxMarker(workspace.root, marker).length).toBeGreaterThan(0);

      // Explicit start: a new revision starts a new generation and consumes the
      // preserved work; the old stopped receipt cannot act on the new generation.
      context.provider.setBehavior('respond');
      const requestsBeforeRestart = requestCountWithMarker(context.provider, marker);
      assertCliOk(
        runFixtureCli(context.fixture.identity, workspace.paths, ['motion', 'daemon']),
        'motion daemon (explicit restart)',
      );
      const factsNew = readClawProcessFacts(workspace.root);
      captureOwner(context.fixture, workspace, factsNew, 'restarted-owner');
      expect(factsNew.generationId).not.toBe(factsOld.generationId);
      expect(readRunIntentFacts(workspace.root).mode).toBe('running');
      expect(readRunIntentFacts(workspace.root).revision).toBeGreaterThan(intentStopped.revision);
      await waitForFixtureCondition(
        () => requestCountWithMarker(context.provider, marker) > requestsBeforeRestart,
        'the preserved message to be processed after restart',
      );
      await waitForFixtureCondition(
        () => findInboxMarker(workspace.root, marker)
          .every(entry => entry.dir === 'done' || entry.dir === 'failed'),
        'the preserved inbox message to settle',
      );

      const stale = await managerFor(workspace).stopGeneration(daemonDirFor(workspace), {
        expectedGeneration: factsOld.generationId,
        expectedIntentRevision: intentStopped.revision,
        cause: 'requested_stop',
      });
      expect(stale.kind, `stale stop outcome ${JSON.stringify(stale)}`).not.toBe('stopped');
      expect(inspectRecordedRef(factsNew.processRef).kind).toBe('alive');

      stopWatchdog(context.fixture, workspace);
      await closeCase(context, context.workspaces, []);
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);

  it('T09-T15-T16 resume from durable prepared checkpoint (controlled owner, real OS)', async () => {
    const context = await createCaseContext('T09-T15-T16', ['ws-resume']);
    const [workspace] = context.workspaces;
    if (workspace === undefined) throw new Error('missing case workspace');
    try {
      const sentinelScript = path.join(context.fixtureRoot, 'resume-sentinel.cjs');
      fs.writeFileSync(sentinelScript, RESUME_SENTINEL_SCRIPT);
      const heartbeatPath = path.join(context.fixtureRoot, 'resume-heartbeat.txt');
      const signalPath = path.join(context.fixtureRoot, 'resume-signals.txt');
      const daemonDir = daemonDirFor(workspace);
      const manager = managerFor(workspace);
      const intent = await manager.requestRunMode(daemonDir, 'running');
      expect(intent.kind).toBe('committed');
      if (intent.kind !== 'committed') throw new Error(`running intent ${intent.kind}`);
      const options = {
        command: process.execPath,
        args: [sentinelScript, heartbeatPath, signalPath],
        logFile: path.join(motionDirFor(workspace), 'daemon.log'),
        cwd: workspace.root,
      };
      const spawnOutcome = manager.spawn(daemonDir, options);
      const spawningPidPath = path.join(processDirFor(workspace), 'spawning', 'pid.json');
      await waitForFixtureCondition(
        () => fs.existsSync(spawningPidPath),
        'spawning PID before activation',
        CONTROL_TIMEOUT_MS,
      );
      const spawning = readFixtureJsonFile(spawningPidPath);
      const generationId = String(spawning.generation_id);
      const pid = Number(spawning.pid);
      const captured = captureOwnedProcessRef(pid);
      if (captured.kind !== 'captured') throw new Error('failed to capture the resume target');
      context.fixture.captureChild({
        label: 'resume-target',
        pid,
        processRef: captured.value,
        argv: [sentinelScript],
        cwd: workspace.root,
      });
      const activated = await manager.activateGeneration(daemonDir, {
        generationId,
        pid,
      });
      expect(activated.kind).toBe('activated');
      await spawnOutcome;

      const barrierDir = path.join(context.fixtureRoot, 'resume-barrier');
      const scenarioPath = path.join(context.fixtureRoot, 'resume-scenario.json');
      fs.writeFileSync(scenarioPath, JSON.stringify({
        mode: 'stop-interrupt',
        chestnutRoot: workspace.paths.chestnutRoot,
        daemonDir,
        barrierDir,
      }));

      if (resumeFixtureBundle === undefined) throw new Error('resume fixture bundle was not built');
      const interrupted = spawnSync(process.execPath, [resumeFixtureBundle, scenarioPath], {
        cwd: context.fixtureRoot,
        encoding: 'utf8',
        timeout: CONTROL_TIMEOUT_MS,
      });
      expect(interrupted.signal, `${interrupted.stdout}\n${interrupted.stderr}`).toBe('SIGKILL');
      expect(fs.existsSync(path.join(barrierDir, 'interrupt.json'))).toBe(true);

      const intentReceipt = readFixtureJsonFile(path.join(barrierDir, 'intent.json'));
      const stopTarget = intentReceipt.targetGenerationId;
      const intentField = intentReceipt.intent;
      const stopRevision = intentField !== null && typeof intentField === 'object'
        ? (intentField as { revision?: unknown }).revision
        : undefined;
      if (stopTarget !== generationId || typeof stopRevision !== 'number') {
        throw new Error('the interrupted stopped intent did not freeze this generation and revision');
      }

      const operationsRoot = path.join(motionDirFor(workspace), 'status', 'operations');
      const requestsRoot = path.join(operationsRoot, 'requests');
      const stopRequestId = fs.readdirSync(requestsRoot).find(entry => {
        const record = readFixtureJsonFile(path.join(requestsRoot, entry, 'request.json'));
        const action = record.action;
        return action !== null && typeof action === 'object'
          && (action as { kind?: unknown }).kind === 'stop_generation';
      });
      if (stopRequestId === undefined) throw new Error('interrupted stop request record is missing');
      const requestPath = path.join(requestsRoot, stopRequestId, 'request.json');
      const targetPath = path.join(
        requestsRoot, stopRequestId, 'targets', stopTarget, 'attempt-1', 'target.json',
      );
      const stopRequest = readFixtureJsonFile(requestPath);
      const frozenAction = stopRequest.action as
        | { kind?: unknown; generationId?: unknown; intentRevision?: unknown; cause?: unknown }
        | undefined;
      expect(frozenAction?.kind).toBe('stop_generation');
      expect(frozenAction?.generationId).toBe(stopTarget);
      expect(frozenAction?.intentRevision).toBe(stopRevision);
      expect(frozenAction?.cause).toBe('requested_stop');
      const requestHash = sha256File(requestPath);
      const targetHash = sha256File(targetPath);
      const termAfterInterrupt = readSentinelSignals(signalPath).filter(s => s === 'SIGTERM').length;
      expect(termAfterInterrupt).toBe(1);

      // Re-enter the same owner entry. It must take over the dead coordinator's
      // frozen action, resume the original request/target and observe the sent
      // TERM instead of sending another one.
      const resumed = await manager.stopGeneration(daemonDir, {
        expectedGeneration: stopTarget,
        expectedIntentRevision: stopRevision,
        cause: 'requested_stop',
      });
      expect(resumed.kind, JSON.stringify(resumed)).not.toBe('failed');
      expect(retiredGenerationExists(workspace, stopTarget)).toBe(true);
      expect(sha256File(requestPath)).toBe(requestHash);
      expect(sha256File(targetPath)).toBe(targetHash);
      const stepsDir = path.join(
        requestsRoot, stopRequestId, 'targets', stopTarget, 'attempt-1', 'steps',
      );
      const stepFiles = fs.readdirSync(stepsDir);
      const hasRecoverFact = stepFiles.some(file =>
        fs.readFileSync(path.join(stepsDir, file), 'utf8').includes('"operation":"recover"'));
      expect(hasRecoverFact).toBe(true);
      const signals = readSentinelSignals(signalPath);
      expect(signals.filter(signal => signal === 'SIGTERM')).toHaveLength(1);
      // SIGKILL cannot be caught by the target; gone-after-an-ignored-TERM is
      // the independent OS-side evidence that the recovery escalated once.
      expect(inspectRecordedRef(captured.value).kind).toBe('gone');

      await closeCase(context, [workspace], [], { stopWorkspaces: false });
    } finally {
      await context.provider.close();
    }
  }, CASE_TIMEOUT_MS);
});

const RESUME_SENTINEL_HEARTBEAT_MS = 25;
const RESUME_SENTINEL_KEEPALIVE_MS = 1_000;

const RESUME_SENTINEL_SCRIPT = `
const fs = require('fs');
const hbPath = process.argv[2];
const signalPath = process.argv[3];
process.on('SIGTERM', () => { fs.appendFileSync(signalPath, 'SIGTERM\\n'); });
process.on('SIGINT', () => { fs.appendFileSync(signalPath, 'SIGINT\\n'); });
let sequence = 0;
fs.writeFileSync(hbPath, '0');
setInterval(() => { sequence += 1; fs.writeFileSync(hbPath, String(sequence)); }, ${String(RESUME_SENTINEL_HEARTBEAT_MS)});
setInterval(() => {}, ${String(RESUME_SENTINEL_KEEPALIVE_MS)});
`;

