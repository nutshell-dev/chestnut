import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  ConfigRepairSessionError,
  createConfigRepairWorkspace,
  finishConfigRepairCase,
  runConfigRepairSession,
  spawnConfigRepairPty,
  startConfigRepairServer,
  type ConfigRepairServer,
  type ConfigRepairSessionResult,
  type ConfigRepairWorkspace,
  type SessionOptions,
} from '../helpers/config-repair-session.js';
import {
  captureExecutionTarget,
  observeExecutionTarget,
  terminateExecutionTarget,
  type ExecutionTargetCapture,
} from '../../src/foundation/process-exec/index.js';
import { inspectRetention, type RetentionScope } from '../utils/resource-retention.js';
import { cleanupTempDir, createScopedTempDirSync, untrackTempDir } from '../utils/temp.js';
import { externalGlobalSetupModuleUrl } from '../utils/external-global-setup.js';

const EXIT_WAIT_TIMEOUT_MS = 5_000;
const SESSION_TIMEOUT_TEST_MS = 1_000;
const EXIT_POLL_MS = 10;
const HTTP_REQUEST_WAIT_TIMEOUT_MS = 5_000;
const HTTP_REQUEST_POLL_MS = 10;
const HTTP_PORT_REFUSED_TIMEOUT_MS = 1_000;
const EXTERNAL_CONSUMER_TIMEOUT_MS = 10_000;
const RECLAIM_STALE_AGE_MS = 11 * 60 * 1000;
// Finite lifetime for detached startup-error fixtures; independent cleanup must finish first.
const DETACHED_CHILD_LIFETIME_MS = 30_000;
const LATE_PROMPT_GUARD_TIMEOUT_MS = 5_000;
const CONTROLLED_INPUT_GUARD_TIMEOUT_MS = 5_000;
const CONTROLLED_GATE_TEST_TIMEOUT_MS = 20;
const CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS = 20;
const CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS = 1_000;
// Deliberately short budgets for cases whose sole expectation is hitting ready/close deadline expiry.
// Ready expiry still spawns a real child that writes worker-identity.json before timing out, so keep 800ms headroom.
const DELIBERATE_READY_TIMEOUT_MS = 800;
const DELIBERATE_CLOSE_TIMEOUT_MS = 300;
type IsolatedHost = {
  host: string;
  runRoot: string;
  outerRoot: string;
  retention: RetentionScope;
  disposals: Array<() => void>;
  cleanupErrors: unknown[];
};

type IsolatedHostOutcome = {
  passed: boolean;
  errors: readonly unknown[];
  setupFailed?: boolean;
};

const isolatedHosts: IsolatedHost[] = [];
const originalRunRoot = process.env.CHESTNUT_RUN_ROOT;

beforeEach(context => {
  context.onTestFinished(() => finishIsolatedHosts({
    passed: context.task.result?.state === 'pass',
    errors: context.task.result?.errors ?? [],
    setupFailed: context.task.result === undefined,
  }));
});

function createIsolatedHost(
  childName = 'run-root',
  afterRegister?: (host: IsolatedHost) => void,
): IsolatedHost {
  const scoped = createScopedTempDirSync('config-repair-session-isolated-');
  const owned: IsolatedHost = {
    host: scoped.dir,
    runRoot: path.join(scoped.dir, childName),
    outerRoot: scoped.retention.runRoot,
    retention: scoped.retention,
    disposals: [],
    cleanupErrors: [],
  };
  isolatedHosts.push(owned);
  afterRegister?.(owned);
  fs.mkdirSync(owned.runRoot);
  return owned;
}

function useIsolatedRunRoot(childName = 'run-root'): string {
  const owned = createIsolatedHost(childName);
  process.env.CHESTNUT_RUN_ROOT = owned.runRoot;
  return owned.runRoot;
}

function isolatedHostForRunRoot(runRoot: string): IsolatedHost {
  const owned = isolatedHosts.find(candidate => path.resolve(candidate.runRoot) === path.resolve(runRoot));
  if (!owned) throw new Error(`Cannot dispose resources for an unowned isolated run root: ${runRoot}`);
  return owned;
}

function isolatedHostForPath(resourcePath: string): IsolatedHost {
  const candidates = isolatedHosts.filter(candidate => {
    const relative = path.relative(candidate.runRoot, resourcePath);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }).sort((left, right) => right.runRoot.length - left.runRoot.length);
  const owned = candidates[0];
  if (!owned) throw new Error(`Cannot dispose a resource without an isolated host owner: ${resourcePath}`);
  return owned;
}

function registerDisposal(owned: IsolatedHost, dir: string): void {
  owned.disposals.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    untrackTempDir(dir);
  });
}

function retainIsolatedHost(owned: IsolatedHost, code: string, errors: readonly unknown[]): void {
  try {
    owned.retention.retain({
      code,
      error: errors[0],
      evidence: { host: owned.host, runRoot: owned.runRoot, errors },
    });
  } catch (recording) {
    throw new AggregateError(
      [...errors, recording],
      `Isolated host failure and retention recording failed: ${owned.host}`,
      { cause: errors[0] ?? recording },
    );
  }
}

function settleIsolatedHost(owned: IsolatedHost, outcome: IsolatedHostOutcome): void {
  if (!outcome.passed || owned.cleanupErrors.length > 0) {
    const errors = [...outcome.errors, ...owned.cleanupErrors];
    const code = outcome.passed ? 'cleanup_failed' : outcome.setupFailed ? 'setup_failed' : 'test_failed';
    retainIsolatedHost(owned, code, errors);
    if (outcome.passed) {
      throw new AggregateError(errors, `Isolated host cleanup failed: ${owned.host}`, { cause: errors[0] });
    }
    return;
  }

  try {
    for (const dispose of owned.disposals) dispose();
    owned.disposals = [];
    const residual = fs.existsSync(owned.runRoot) && fs.readdirSync(owned.runRoot)
      .some(name => name.startsWith('chestnut-config-repair-integration-')
        || name.startsWith('config-repair-http-'));
    if (residual) {
      throw new Error(`Isolated host still has controlled workspace or HTTP resources: ${owned.host}`);
    }
  } catch (error) {
    retainIsolatedHost(owned, 'cleanup_failed', [error]);
    throw error;
  }

  fs.rmSync(owned.host, { recursive: true, force: true });
  if (fs.existsSync(owned.host)) throw new Error(`Failed to consume isolated host: ${owned.host}`);
  untrackTempDir(owned.host);
  owned.retention.complete();
}

function finishIsolatedHosts(outcome: IsolatedHostOutcome): void {
  const errors: unknown[] = [];
  const failures: Array<{ owned: IsolatedHost; error: unknown }> = [];
  while (isolatedHosts.length > 0) {
    const owned = isolatedHosts.pop()!;
    for (const failure of failures) {
      const relative = path.relative(owned.host, failure.owned.host);
      if (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        owned.cleanupErrors.push(new Error(
          `Nested isolated host was not released; refusing to delete its parent: ${failure.owned.host}`,
          { cause: failure.error },
        ));
      }
    }
    try {
      settleIsolatedHost(owned, outcome);
    } catch (error) {
      errors.push(error);
      failures.push({ owned, error });
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, 'One or more isolated hosts could not be settled', { cause: errors[0] });
  }
}

type ExternalRetentionFixture = {
  outerRoot: string;
  retention: RetentionScope;
  manifestPath: string;
};

type ByteSnapshot = Array<{
  file: string;
  bytes: Buffer;
  sha256: string;
}>;

function createExternalRetentionFixture(): ExternalRetentionFixture {
  const scoped = createScopedTempDirSync('chestnut-run-');
  const owner = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  expect(owner.status).toBe(0);
  const manifestPath = path.join(scoped.dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    invocationId: `controlled-D-${path.basename(scoped.dir)}`,
    pid: owner.pid,
    worktree: path.join(scoped.dir, 'removed-worktree'),
    startedAt: new Date().toISOString(),
    runRoot: scoped.dir,
  }));
  return { outerRoot: scoped.dir, retention: scoped.retention, manifestPath };
}

function createExternalIsolatedHost(
  fixture: ExternalRetentionFixture,
  childName = 'run-root',
): IsolatedHost {
  const previous = process.env.CHESTNUT_RUN_ROOT;
  process.env.CHESTNUT_RUN_ROOT = fixture.outerRoot;
  try {
    return createIsolatedHost(childName);
  } finally {
    if (previous === undefined) delete process.env.CHESTNUT_RUN_ROOT;
    else process.env.CHESTNUT_RUN_ROOT = previous;
  }
}

function consumeExternalFixture(fixture: ExternalRetentionFixture): void {
  fs.rmSync(fixture.outerRoot, { recursive: true, force: true });
  untrackTempDir(fixture.outerRoot);
  fixture.retention.complete();
}

function snapshotFiles(files: readonly string[]): ByteSnapshot {
  return files.map(file => {
    const bytes = fs.readFileSync(file);
    return { file, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

function expectSnapshotUnchanged(snapshot: ByteSnapshot): void {
  for (const entry of snapshot) {
    const bytes = fs.readFileSync(entry.file);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.sha256);
    expect(bytes).toEqual(entry.bytes);
  }
}

function createSessionEvidence(owned: IsolatedHost, label: string): ByteSnapshot {
  const root = path.join(owned.runRoot, 'session-root');
  const home = path.join(root, '.test-home');
  fs.mkdirSync(home, { recursive: true });
  const files = [
    path.join(root, 'config.yaml'),
    path.join(home, 'home-sentinel.txt'),
    path.join(root, 'session-evidence.json'),
    path.join(home, 'binary-sentinel.bin'),
  ];
  fs.writeFileSync(files[0], `${label}: original root bytes\n`);
  fs.writeFileSync(files[1], `${label}: original home bytes\n`);
  fs.writeFileSync(files[2], JSON.stringify({ label, state: 'original' }));
  fs.writeFileSync(files[3], Buffer.from([0, 1, 2, 255]));
  return snapshotFiles(files);
}

function runOuterTeardown(fixture: ExternalRetentionFixture) {
  const source = `
    import fs from 'node:fs';
    import { createRunRootTeardown } from ${JSON.stringify(externalGlobalSetupModuleUrl(fixture.outerRoot))};
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    await createRunRootTeardown(manifest)();
  `;
  return spawnSync(process.execPath, [
    '--experimental-transform-types', '--input-type=module', '-e', source, fixture.manifestPath,
  ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
}

function expectOuterPreserved(fixture: ExternalRetentionFixture, expectedReason?: string): void {
  const teardown = runOuterTeardown(fixture);
  expect(teardown.status, `${teardown.stdout}\n${teardown.stderr}`).toBe(1);
  if (expectedReason) expect(teardown.stderr).toContain(expectedReason);
  expect(fs.existsSync(fixture.outerRoot)).toBe(true);

  const stale = new Date(Date.now() - RECLAIM_STALE_AGE_MS);
  fs.utimesSync(fixture.outerRoot, stale, stale);
  const source = `
    import { reclaimStaleRunRoots } from ${JSON.stringify(externalGlobalSetupModuleUrl(fixture.outerRoot))};
    reclaimStaleRunRoots(process.argv[1], 'next-invocation');
  `;
  const reclaim = spawnSync(process.execPath, [
    '--experimental-transform-types', '--input-type=module', '-e', source, path.dirname(fixture.outerRoot),
  ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
  expect(reclaim.status, `${reclaim.stdout}\n${reclaim.stderr}`).toBe(0);
  expect(fs.existsSync(fixture.outerRoot)).toBe(true);
}

function captureWithFailingRetentionAppend(outerRoot: string, operation: () => void): unknown {
  const record = path.join(outerRoot, 'test-resource-failures.jsonl');
  const fault = Object.assign(new Error('controlled outer retain append ENOSPC'), { code: 'ENOSPC' });
  const actualOpen = fs.openSync;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file: any, ...args: any[]) => {
    if (file === record && args[0] === 'a') throw fault;
    return actualOpen(file, ...args);
  });
  try {
    operation();
  } catch (error) {
    return error;
  } finally {
    openSpy.mockRestore();
  }
  throw new Error('Retention append unexpectedly succeeded');
}

function httpFixtureDirs(runRoot: string): string[] {
  return fs.readdirSync(runRoot)
    .filter(name => name.startsWith('config-repair-http-'))
    .map(name => path.join(runRoot, name));
}

function discardHttpFixtures(runRoot: string): void {
  const owned = isolatedHostForRunRoot(runRoot);
  for (const dir of httpFixtureDirs(runRoot)) registerDisposal(owned, dir);
}

async function postJson(baseUrl: string, model: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const request = http.request(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => { resolve(body); });
    });
    request.on('error', reject);
    request.end(JSON.stringify({ model }));
  });
}

function startHangingRequest(baseUrl: string): Promise<void> {
  const request = http.request(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  const settled = new Promise<void>(resolve => {
    request.on('error', () => { resolve(); });
    request.on('close', () => { resolve(); });
  });
  request.end(JSON.stringify({ model: 'hanging-model' }));
  return settled;
}

async function waitForRequest(server: ConfigRepairServer): Promise<void> {
  const deadline = Date.now() + HTTP_REQUEST_WAIT_TIMEOUT_MS;
  while (server.requests.length === 0) {
    if (Date.now() >= deadline) throw new Error('HTTP fixture did not record the request');
    await new Promise<void>(resolve => setTimeout(resolve, HTTP_REQUEST_POLL_MS));
  }
}

async function expectPortRefused(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.setTimeout(HTTP_PORT_REFUSED_TIMEOUT_MS);
    socket.once('connect', () => { finish(new Error(`fixture port ${port} still accepts connections`)); });
    socket.once('timeout', () => { finish(new Error(`fixture port ${port} did not refuse promptly`)); });
    socket.once('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') finish();
      else finish(error);
    });
  });
}

async function reapIdentity(identity: { leaderPid: number; processGroupId: number }): Promise<void> {
  const callerPgid = (process as NodeJS.Process & { pgid?: number }).pgid;
  if (identity.leaderPid === process.pid || identity.processGroupId === process.pid
    || identity.leaderPid === callerPgid || identity.processGroupId === callerPgid) {
    throw new Error(`Refusing independent reaper access to the caller's own group: ${JSON.stringify(identity)}`);
  }
  const capture = captureExecutionTarget(identity);
  if (capture.kind === 'gone') return;
  if (!('target' in capture)) throw new Error(`controlled session identity cannot be reaped: ${capture.kind}`);
  const terminal = await terminateExecutionTarget(capture.target, 'caller_requested');
  if (terminal.status === 'gone') return;

  const confirmed = captureExecutionTarget(identity);
  if (confirmed.kind === 'gone') return;
  if (confirmed.kind !== 'captured') {
    throw new AggregateError([terminal, confirmed], 'Independent reaper could not reconfirm the owned target');
  }
  try {
    process.kill(identity.leaderPid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + EXIT_WAIT_TIMEOUT_MS;
  for (;;) {
    const current = captureExecutionTarget(identity);
    if (current.kind === 'gone') return;
    if (Date.now() >= deadline) {
      throw new AggregateError([terminal, current], 'Independent reaper did not confirm group exit');
    }
    await new Promise<void>(resolve => setTimeout(resolve, EXIT_POLL_MS));
  }
}

function indeterminateTermination(
  target: Parameters<typeof terminateExecutionTarget>[0],
  reason: string,
) {
  return {
    status: 'indeterminate' as const,
    identity: { leaderPid: target.leaderPid, processGroupId: target.processGroupId },
    trigger: 'caller_requested' as const,
    termSent: true,
    killSent: true,
    checkedAt: new Date().toISOString(),
    reason,
    evidence: { version: 1 as const, atMs: Date.now(), facts: [] },
  };
}

const spawnControlledWrapper: NonNullable<SessionOptions['spawnPty']> = (command, env, cwd) =>
  spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });

async function reapControlledSession(
  workspace: ConfigRepairWorkspace,
  result: ConfigRepairSessionResult | undefined,
): Promise<void> {
  if (!result) throw new Error('controlled session has no result; preserving its workspace for manual reaping');
  const identities: Array<{ leaderPid: number; processGroupId: number }> = [];
  if (result.ready) {
    identities.push({ leaderPid: result.ready.pid, processGroupId: result.ready.processGroupId });
  } else {
    const sidecar = path.join(workspace.root, 'worker-identity.json');
    const readyFile = fs.readdirSync(workspace.root).find(name => name.startsWith('.session-ready-'));
    const identityFile = fs.existsSync(sidecar)
      ? sidecar
      : readyFile ? path.join(workspace.root, readyFile) : undefined;
    if (identityFile) {
      const ready = JSON.parse(fs.readFileSync(identityFile, 'utf8')) as {
        pid: number;
        processGroupId: number;
      };
      identities.push({ leaderPid: ready.pid, processGroupId: ready.processGroupId });
    }
  }
  let workerIdentityAvailable = identities.length > 0;
  if (!workerIdentityAvailable && result.execution.observation) {
    identities.push(result.execution.observation.target);
    workerIdentityAvailable = true;
  }
  if (!workerIdentityAvailable && result.execution.kind !== 'gone') {
    throw new Error('worker identity unavailable; refusing to discard controlled cwd');
  }
  let wrapperIdentityAvailable = false;
  if (result.wrapper.capture && 'target' in result.wrapper.capture) {
    identities.push(result.wrapper.capture.target);
    wrapperIdentityAvailable = true;
  }
  if (!wrapperIdentityAvailable) throw new Error('wrapper identity unavailable; refusing to discard controlled cwd');
  for (const identity of identities) await reapIdentity(identity);
}

function discardControlledWorkspace(workspace: Pick<ConfigRepairWorkspace, 'root' | 'home'>): void {
  const owned = isolatedHostForPath(workspace.root);
  for (const dir of [workspace.root, workspace.home]) registerDisposal(owned, dir);
}

type RecordSession = (result: ConfigRepairSessionResult) => void;
type SessionAction = () => void | Promise<void>;

async function captureSessionFailure(
  start: () => Promise<ConfigRepairSessionResult>,
  remember: RecordSession,
): Promise<ConfigRepairSessionError | AggregateError> {
  let value: ConfigRepairSessionResult;
  try {
    value = await start();
  } catch (error) {
    if (error instanceof ConfigRepairSessionError) {
      remember(error.result);
      return error;
    }
    if (error instanceof AggregateError && error.cause instanceof ConfigRepairSessionError) {
      remember(error.cause.result);
      return error;
    }
    throw error;
  }
  remember(value);
  throw new Error('Expected the controlled session to reject');
}

async function expectRejectedSession(
  start: () => Promise<ConfigRepairSessionResult>,
  remember: RecordSession,
): Promise<ConfigRepairSessionError> {
  const failure = await captureSessionFailure(start, remember);
  if (!(failure instanceof ConfigRepairSessionError)) throw failure;
  return failure;
}

async function finishSessionChecks(
  body: SessionAction,
  cleanup: readonly SessionAction[],
): Promise<void> {
  const errors: unknown[] = [];
  try { await body(); } catch (error) { errors.push(error); }
  for (const action of cleanup) {
    try { await action(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Controlled session checks and cleanup failed', {
      cause: errors[0],
    });
  }
}

async function checkControlledSession(
  workspace: ConfigRepairWorkspace,
  check: (remember: RecordSession) => Promise<void>,
  beforeReap?: SessionAction,
  independent: readonly SessionAction[] = [],
): Promise<void> {
  let result: ConfigRepairSessionResult | undefined;
  await finishSessionChecks(
    () => check(value => { result = value; }),
    [...independent, async () => {
      if (beforeReap) await beforeReap();
      await reapControlledSession(workspace, result);
    }],
  );
  discardControlledWorkspace(workspace);
}

async function waitForExitFile(filePath: string): Promise<void> {
  const deadline = Date.now() + EXIT_WAIT_TIMEOUT_MS;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`finite child did not publish exit: ${filePath}`);
    await new Promise<void>(resolve => setTimeout(resolve, EXIT_POLL_MS));
  }
}

type ControlledSessionTimerKind = 'work' | 'answer';
type ControlledSessionTimerEvent = Readonly<{
  sequence: number;
  action: 'schedule' | 'cancel' | 'fire' | 'fire-ignored';
  kind: ControlledSessionTimerKind;
  delayMs?: number;
}>;

function createSessionTimerController(logPath: string) {
  const timers: Array<{
    kind: ControlledSessionTimerKind;
    callback: () => void;
    active: boolean;
    cancelled: boolean;
    fired: number;
  }> = [];
  const events: ControlledSessionTimerEvent[] = [];
  fs.writeFileSync(logPath, '');
  const record = (event: ControlledSessionTimerEvent): void => {
    events.push(event);
    fs.appendFileSync(logPath, `${JSON.stringify(event)}\n`);
  };
  return {
    events,
    entry(kind: ControlledSessionTimerKind) {
      return timers.find(timer => timer.kind === kind);
    },
    registrations(kind: ControlledSessionTimerKind): number {
      return events.filter(event => event.action === 'schedule' && event.kind === kind).length;
    },
    schedule(kind: ControlledSessionTimerKind, callback: () => void, delayMs: number): () => void {
      const timer = { kind, callback, active: true, cancelled: false, fired: 0 };
      timers.push(timer);
      record({ sequence: events.length, action: 'schedule', kind, delayMs });
      let cancelCalled = false;
      return () => {
        if (cancelCalled) return;
        cancelCalled = true;
        if (timer.active) {
          timer.active = false;
          timer.cancelled = true;
        }
        record({ sequence: events.length, action: 'cancel', kind });
      };
    },
    fire(kind: ControlledSessionTimerKind): boolean {
      const timer = timers.find(candidate => candidate.kind === kind);
      if (!timer?.active) {
        record({ sequence: events.length, action: 'fire-ignored', kind });
        return false;
      }
      timer.active = false;
      timer.fired += 1;
      record({ sequence: events.length, action: 'fire', kind });
      timer.callback();
      return true;
    },
  };
}

type LatePromptGateResult =
  | { readonly kind: 'observed' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'not_entered'; readonly reason: string };

type LatePromptTerminationFact = Readonly<{
  role: 'worker' | 'wrapper';
  target: Parameters<typeof terminateExecutionTarget>[0];
  outcome?: Awaited<ReturnType<typeof terminateExecutionTarget>>;
  error?: unknown;
}>;

function createLatePromptGate(timeoutMs = LATE_PROMPT_GUARD_TIMEOUT_MS) {
  let finish!: (value: LatePromptGateResult) => void;
  const promise = new Promise<LatePromptGateResult>(resolve => { finish = resolve; });
  const facts: LatePromptGateResult[] = [];
  let settled: LatePromptGateResult | undefined;
  let guard: ReturnType<typeof setTimeout> | undefined;
  let guardStarts = 0;
  let entries = 0;
  const settle = (value: LatePromptGateResult): void => {
    facts.push(value);
    if (settled) return;
    settled = value;
    if (guard) clearTimeout(guard);
    guard = undefined;
    finish(value);
  };
  return {
    promise,
    facts,
    get settled() { return settled; },
    get guardActive() { return guard !== undefined; },
    get guardStarts() { return guardStarts; },
    get entries() { return entries; },
    settle,
    enter(): void {
      entries += 1;
      if (settled || guard) return;
      guardStarts += 1;
      guard = setTimeout(() => settle({
        kind: 'failed', error: new Error('late prompt guard expired'),
      }), timeoutMs);
    },
    finish(reason = 'session settled before late prompt observation'): void {
      if (!settled) settle({ kind: 'not_entered', reason });
      if (guard) clearTimeout(guard);
      guard = undefined;
    },
  };
}

type LatePromptGate = ReturnType<typeof createLatePromptGate>;

async function terminateAfterLatePromptGate(
  gate: LatePromptGate,
  role: LatePromptTerminationFact['role'],
  target: Parameters<typeof terminateExecutionTarget>[0],
  facts: LatePromptTerminationFact[],
  terminate: typeof terminateExecutionTarget = terminateExecutionTarget,
  alreadyEntered = false,
): Promise<Awaited<ReturnType<typeof terminateExecutionTarget>>> {
  if (!alreadyEntered) gate.enter();
  const gateResult = await gate.promise;
  let outcome: Awaited<ReturnType<typeof terminateExecutionTarget>> | undefined;
  let terminationError: unknown;
  try {
    outcome = await terminate(target, 'caller_requested');
  } catch (error) {
    terminationError = error;
    if (typeof error === 'object' && error !== null && 'outcome' in error) {
      outcome = (error as { outcome: Awaited<ReturnType<typeof terminateExecutionTarget>> }).outcome;
    }
  }
  facts.push({ role, target, ...(outcome ? { outcome } : {}), ...(terminationError !== undefined ? { error: terminationError } : {}) });
  const gateError = gateResult.kind === 'failed'
    ? gateResult.error
    : gateResult.kind === 'not_entered' ? new Error(gateResult.reason) : undefined;
  if (gateError !== undefined && terminationError !== undefined) {
    throw new AggregateError([gateError, terminationError], 'Late prompt gate and real termination failed');
  }
  if (gateError !== undefined) throw gateError;
  if (terminationError !== undefined) throw terminationError;
  return outcome!;
}

function writeLatePromptGateEvidence(
  filePath: string,
  gate: LatePromptGate,
  terminations: readonly LatePromptTerminationFact[],
): void {
  const replacer = (_key: string, value: unknown): unknown => {
    if (!(value instanceof Error)) return value;
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      ...('code' in value ? { code: value.code } : {}),
      ...('cause' in value ? { cause: value.cause } : {}),
      ...(value instanceof AggregateError ? { errors: value.errors } : {}),
    };
  };
  fs.writeFileSync(filePath, `${JSON.stringify({ gate: gate.facts, terminations }, replacer, 2)}\n`);
}

type V05WatchdogEvent = Readonly<{
  action: 'registered' | 'cancelled' | 'delivered';
  reason: 'create' | 'answer' | 'finally' | 'deadline';
}>;

async function runPendingAnswerSession(options: {
  readonly scenario: 'startup' | 'answer';
  readonly watchdogTimeoutMs?: number;
  readonly observationDelayMs?: number;
}) {
  const runRoot = useIsolatedRunRoot();
  const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
  const controller = new AbortController();
  const primary = new Error(`controlled pending-answer ${options.scenario} cancellation`);
  const startupFault = new Error('controlled V05 startup failure before answer registration');
  const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
  const watchdogEvents: V05WatchdogEvent[] = [];
  const watchdogLog = path.join(workspace.root, 'v05-watchdog-events.jsonl');
  fs.writeFileSync(watchdogLog, '');
  const recordWatchdog = (event: V05WatchdogEvent): void => {
    watchdogEvents.push(event);
    fs.appendFileSync(watchdogLog, `${JSON.stringify(event)}\n`);
  };
  let child: ReturnType<typeof spawn> | undefined;
  let writes = 0;
  let result: ConfigRepairSessionResult | undefined;
  let caseFinished = false;
  let summary: {
    result: ConfigRepairSessionResult;
    writes: number;
    watchdogEvents: V05WatchdogEvent[];
    watchdogActive: boolean;
  } | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const cancelWatchdog = (reason: 'answer' | 'finally'): void => {
    if (!watchdog) return;
    clearTimeout(watchdog);
    watchdog = undefined;
    recordWatchdog({ action: 'cancelled', reason });
  };
  try {
    await finishConfigRepairCase(workspace, async () => {
      const watchdogCause = new Error('controlled prompt did not register an answer before the guard deadline');
      watchdog = setTimeout(() => {
        recordWatchdog({ action: 'delivered', reason: 'deadline' });
        controller.abort(watchdogCause);
      }, options.watchdogTimeoutMs ?? CONTROLLED_INPUT_GUARD_TIMEOUT_MS);
      recordWatchdog({ action: 'registered', reason: 'create' });
      const failure = await (async () => {
        try {
          return await runConfigRepairSession(workspace, [], [
            { prompt: /PROMPT>/, value: 'must-not-be-written' },
          ], controller.signal, false, {
            mode: 'controlled-input', lifetimeMs: 30_000,
            spawnPty: (command, env, cwd) => {
              if (options.scenario === 'startup') throw startupFault;
              child = spawn(command[0], command.slice(1), {
                cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
              });
              const originalWrite = child.stdin.write;
              child.stdin.write = ((...args: any[]) => {
                writes += 1;
                return originalWrite.apply(child!.stdin, args);
              }) as typeof child.stdin.write;
              child.on('message', (message: { type?: string; message?: string }) => {
                if (message?.type === 'controlled-input-error') {
                  controller.abort(new Error(`controlled IPC forwarding failed: ${message.message}`));
                }
              });
              return child;
            },
            onReady: () => {
              if (!child?.send) throw new Error('controlled-input wrapper has no IPC channel');
              child.send({ type: 'prompt', value: 'PROMPT>' }, error => {
                if (error) controller.abort(error);
              });
            },
            scheduleSessionTimer: (kind, callback, delayMs) => {
              const cancel = timers.schedule(kind, callback, delayMs);
              if (kind === 'answer') {
                cancelWatchdog('answer');
                controller.abort(primary);
              }
              return cancel;
            },
          }).catch(error => error);
        } finally {
          cancelWatchdog('finally');
        }
      })();
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      if (options.scenario === 'startup') {
        expect(failure.cause).toBe(startupFault);
        expect(result.execution.kind).toBe('not_started');
        expect(timers.registrations('answer')).toBe(0);
      } else {
        expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
        expect(result.stdout).toContain('PROMPT>');
        expect(timers.registrations('answer')).toBe(1);
        expect(timers.entry('answer')).toMatchObject({ cancelled: true, fired: 0 });
        expect(timers.fire('answer')).toBe(false);
        expect(JSON.parse(fs.readFileSync(
          path.join(workspace.root, 'input-observed.json'), 'utf8',
        ))).toEqual([]);
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
      }
      expect(writes).toBe(0);
      if (options.observationDelayMs) {
        await new Promise<void>(resolve => setTimeout(resolve, options.observationDelayMs));
      }
      expect(watchdogEvents.filter(event => event.action === 'registered')).toHaveLength(1);
      expect(watchdogEvents.filter(event => event.action === 'cancelled')).toHaveLength(1);
      expect(watchdogEvents.filter(event => event.action === 'delivered')).toHaveLength(0);
      expect(watchdog).toBeUndefined();
      summary = { result, writes, watchdogEvents: [...watchdogEvents], watchdogActive: watchdog !== undefined };
    });
    caseFinished = true;
  } finally {
    if (options.scenario === 'answer') await reapControlledSession(workspace, result);
    if (caseFinished) discardControlledWorkspace(workspace);
  }
  return summary!;
}

afterEach(() => {
  if (originalRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
  else process.env.CHESTNUT_RUN_ROOT = originalRunRoot;
});

describe('config repair HTTP fixture lifecycle', () => {
  it('closes a listener whose validated address cannot be delivered', async () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled address delivery failure');
    let port: number | undefined;
    let closeConfirmed = false;
    try {
      const failure = await startConfigRepairServer({
        readAddress: server => {
          const address = server.address();
          if (address !== null && typeof address !== 'string') port = address.port;
          throw primary;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(port).toBeGreaterThan(0);
      await expectPortRefused(port!);
      closeConfirmed = true;
      const [fixtureDir] = httpFixtureDirs(runRoot);
      expect(fixtureDir).toBeDefined();
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('closes a real hanging request without waiting for the runner deadline', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    server.setBehavior('hang');
    const clientClosed = startHangingRequest(server.baseUrl);
    try {
      await waitForRequest(server);
      await server.close();
      await clientClosed;
      expect(fs.existsSync(fixtureDir)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('returns the same close settlement and completes its scope only once', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const first = server.close();
    const second = server.close();
    expect(second).toBe(first);
    await first;
    await second;
    expect(fs.existsSync(fixtureDir)).toBe(false);
    expect(inspectRetention(runRoot, fixtureDir)).toEqual({ kind: 'allow' });
  });

  it('resets only the in-memory view after persisting request history', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    try {
      await postJson(server.baseUrl, 'persisted-before-reset');
      expect(server.requests).toHaveLength(1);
      server.resetRequests();
      expect(server.requests).toHaveLength(0);
      const history = fs.readFileSync(path.join(fixtureDir, 'requests.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line) as { model?: string });
      expect(history.map(request => request.model)).toEqual(['persisted-before-reset']);
    } finally {
      await server.close();
    }
    expect(fs.existsSync(fixtureDir)).toBe(false);
  });

  it('records a request write failure before changing the observation view', async () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled request JSONL write failure');
    const server = await startConfigRepairServer({
      appendRequest: () => { throw primary; },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    let closeConfirmed = false;
    try {
      await postJson(server.baseUrl, 'not-observed').catch(() => undefined);
      const failure = await server.close().catch(error => error);
      closeConfirmed = failure.evidence?.state === 'closed';
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(server.requests).toHaveLength(0);
      expect(fs.existsSync(path.join(fixtureDir, 'requests.jsonl'))).toBe(false);
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('aggregates retention publication failure without replacing the request failure', async () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled request and retention failure');
    const server = await startConfigRepairServer({
      appendRequest: () => { throw primary; },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const retentionPath = path.join(runRoot, 'test-resource-failures.jsonl');
    fs.rmSync(retentionPath);
    fs.mkdirSync(retentionPath);
    let closeConfirmed = false;
    try {
      await postJson(server.baseUrl, 'retention-failure').catch(() => undefined);
      const failure = await server.close().catch(error => error);
      closeConfirmed = failure.evidence?.state === 'closed';
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(failure.errors[0]).toBeInstanceOf(AggregateError);
      expect(failure.errors[0].cause).toBe(primary);
      expect(failure.errors.some((error: unknown) =>
        error instanceof Error && error.name === 'RetentionWriteError')).toBe(true);
      expect(fs.existsSync(fixtureDir)).toBe(true);
      expect(server.requests).toHaveLength(0);
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('cleans a successful server scope without completing a failed case scope', async () => {
    const runRoot = useIsolatedRunRoot();
    const server = await startConfigRepairServer();
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const workspace = createConfigRepairWorkspace(server.baseUrl);
    const primary = new Error('controlled case failure with successful HTTP cleanup');
    const failure = await finishConfigRepairCase(workspace, async () => {
      await postJson(server.baseUrl, 'case-evidence');
      throw primary;
    }, { requests: () => server.requests }).catch(error => error);
    expect(failure).toBe(primary);
    await server.close();
    expect(fs.existsSync(fixtureDir)).toBe(false);
    expect(fs.existsSync(workspace.root)).toBe(true);
    expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
      kind: 'preserve', reasons: ['test_failed'],
    });
    discardControlledWorkspace(workspace);
  });
});

describe('config repair session process lifecycle', () => {
  it('controlled session checks preserve primary and cleanup failures', async () => {
    const primary = new Error('controlled primary check failure');
    const cleanup = new Error('controlled independent cleanup failure');
    let finalActions = 0;
    let combined: unknown;
    try {
      await finishSessionChecks(() => { throw primary; }, [
        () => { throw cleanup; },
        () => { finalActions += 1; },
      ]);
    } catch (error) {
      combined = error;
    }
    expect(combined).toBeInstanceOf(AggregateError);
    const failure = combined as AggregateError;
    expect(failure.errors).toEqual([primary, cleanup]);
    expect(failure.cause).toBe(primary);
    expect(finalActions).toBe(1);

    let cleanupOnly: unknown;
    try {
      await finishSessionChecks(() => {}, [() => { throw cleanup; }]);
    } catch (error) {
      cleanupOnly = error;
    }
    expect(cleanupOnly).toBe(cleanup);
  });

  it('successful finite session cleans its scoped cwd', async context => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    expect(workspace.home.startsWith(`${workspace.root}${path.sep}`)).toBe(true);
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], context.signal, false, {
        mode: 'finite', lifetimeMs: 50,
      });
      expect(result.execution.kind).toBe('gone');
      expect(result.ready?.pid).toBe(result.ready?.processGroupId);
      expect(result.readyRaw).toMatchObject({ terminal: [true, true, true] });
      expect(result.status).toBe(0);
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.wrapper.observation?.kind).toBe('gone');
      if (!result.ready) throw new Error('missing worker identity');
      expect(result.ready.pid).toBeGreaterThan(1);
      const wrapper = result.wrapper.capture;
      if (!wrapper || !('target' in wrapper)) throw new Error('missing wrapper target');
      expect(wrapper.target.leaderPid).not.toBe(result.ready.pid);
      expect(fs.existsSync(result.exitedPath)).toBe(true);
    });
    expect(fs.existsSync(workspace.root)).toBe(false);
    expect(fs.existsSync(workspace.home)).toBe(false);
  });

  it('finite session supports spaces and quotes in its owned cwd', async context => {
    const runRoot = useIsolatedRunRoot("run root's nested");
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], context.signal, false, {
        mode: 'finite', lifetimeMs: 50,
      });
      expect(result.execution.kind).toBe('gone');
      expect(result.ready?.cwd).toContain("run root's nested");
    });
    expect(fs.existsSync(workspace.root)).toBe(false);
  });

  it('pre-cancel does not spawn a process or invent an identity', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      controller.abort(new Error('controlled pre-cancel'));
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite',
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect((failure as ConfigRepairSessionError).result.execution.kind).toBe('not_started');
      expect((failure as ConfigRepairSessionError).result.ready).toBeUndefined();
    });
  });

  it('runner cancellation waits for the real group terminal state', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 5_000,
        onReady: () => controller.abort(new Error('controlled runner cancellation')),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      const result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
      expect(result.ready?.pid).toBeGreaterThan(1);
    });
  });

  it('timeout preserves the first cause and confirms group exit', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 5_000, timeoutMs: SESSION_TIMEOUT_TEST_MS,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect((failure as Error).message).toContain('timed out');
      const result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
    });
  });

  it('SIGKILL interruption has real group evidence without requiring fixture finally', async context => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [], context.signal, false, {
        mode: 'finite', lifetimeMs: 5_000,
        onReady: ready => { process.kill(-ready.processGroupId, 'SIGKILL'); },
      });
      expect(result.execution.kind).toBe('gone');
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    });
  });

  it('handshake read failure retains an unconfirmed worker instead of returning an unstructured error', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const fault = Object.assign(new Error('controlled ready read EIO'), { code: 'EIO' });
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          readReady: () => { throw fault; },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(fault);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.execution.capture).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('controlled ready read EIO');
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_process_group'],
      });
    });
  });

  it('onReady failure terminates the real worker before returning the original error', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled onReady failure');
      let identity: { leaderPid: number; processGroupId: number } | undefined;
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 5_000,
        onReady: ready => {
          identity = { leaderPid: ready.pid, processGroupId: ready.processGroupId };
          throw primary;
        },
      }).catch(error => error);

      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.kind).toBe('gone');
      expect(identity).toBeDefined();
      if (!identity) throw new Error('ready identity was not captured');
      expect(captureExecutionTarget(identity).kind).toBe('gone');
    });
  });

  it('wrapper exit records the violation, terminates the owned group, and only then releases its cwd', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'orphan', lifetimeMs: 30_000,
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
      expect([result.firstStop, ...result.laterStops].some(stop =>
        stop?.reason.includes('wrapper closed before'))).toBe(true);
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.ready?.groupChildPid).toBeGreaterThan(1);
      expect(fs.existsSync(workspace.root)).toBe(true);
      await waitForExitFile(result.exitedPath);
    });
  });

  it('abort after listener installation keeps the first cause and settles through the same cleanup', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      const primary = new Error('controlled listener-window cancellation');
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        readReady: file => {
          const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
          controller.abort(primary);
          return raw;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop?.reason).toBe('session cancelled by caller');
      expect(failure.result.execution.kind).toBe('gone');
      expect(failure.result.attempts.filter(attempt =>
        attempt.resource === 'worker_group' && attempt.operation === 'terminate')).toHaveLength(1);
    });
  });

  it('unknown capture settles without waiting for the finite worker and never signals its group', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: identity => {
            const captured = captureExecutionTarget(identity);
            if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
            return { ...captured, kind: 'unknown', reason: 'controlled_unknown_capture' };
          },
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.execution.capture?.kind).toBe('unknown');
      expect(result.execution.observation?.kind).toBe('alive');
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(result.exitedPath)).toBe(false);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_process_group'],
      });
    });
  });

  it('real signal0 EPERM produces unknown rather than gone and retains the live worker', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          readReady: file => {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number };
            const fault = Object.assign(new Error('controlled signal0 EPERM'), { code: 'EPERM' });
            killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
              if (pid === raw.pid && signal === 0) throw fault;
              return actualKill(pid, signal);
            });
            return raw;
          },
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.capture?.kind).toBe('unknown');
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    }, () => { killSpy?.mockRestore(); });
  });

  it('gone leader capture still observes a live group and does not authorize termination', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'orphan', lifetimeMs: 30_000,
          captureTarget: identity => {
            const captured = captureExecutionTarget(identity);
            if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
            const { target, evidence } = captured;
            return { kind: 'gone', target, evidence };
          },
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.capture?.kind).toBe('gone');
      expect(result.execution.observation?.kind).toBe('alive');
      expect(result.execution.termination).toBeUndefined();
      expect(result.execution.kind).toBe('unconfirmed');
    });
  });

  it('onReady and worker termination failures retain both causes and complete wrapper cleanup', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled primary onReady failure');
    const cleanupFault = new Error('controlled worker termination failure');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          onReady: () => { throw primary; },
          terminateTarget: async () => { throw cleanupFault; },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(primary);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.errors).toContainEqual({ operation: 'worker_group.terminate', error: cleanupFault });
      expect(result.wrapper.close.kind).toBe('closed');
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain(primary.message);
      expect(evidence).toContain(cleanupFault.message);
    });
  });

  it('handshake EIO and wrapper SIGTERM EPERM are both returned and persisted', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const readyFault = Object.assign(new Error('controlled handshake EIO'), { code: 'EIO' });
    const signalFault = Object.assign(new Error('controlled wrapper SIGTERM EPERM'), { code: 'EPERM' });
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
          readReady: () => { throw readyFault; },
          spawnPty: (command, env, cwd) => {
            const child = spawnConfigRepairPty(command, env, cwd);
            if (child.pid === undefined) throw new Error('real PTY wrapper has no PID');
            const wrapperPid = child.pid;
            killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
              if (pid === -wrapperPid && signal === 'SIGTERM') throw signalFault;
              return actualKill(pid, signal);
            });
            return child;
          },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(readyFault);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.wrapper.termination?.status).toBe('indeterminate');
      expect(result.wrapper.close.kind).toBe('unconfirmed');
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      for (const text of ['EIO', 'EPERM', 'SIGTERM']) expect(evidence).toContain(text);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_process_group'],
      });
    }, () => { killSpy?.mockRestore(); });
  });

  it('retained publication failure aggregates the session snapshot without losing the first cause', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const recordingFault = new Error('controlled retained publication failure');
    const originalRetain = workspace.retention.retain;
    await checkControlledSession(workspace, async remember => {
      workspace.retention.retain = () => { throw recordingFault; };
      const failure = await captureSessionFailure(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: identity => {
            const captured = captureExecutionTarget(identity);
            if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
            return { ...captured, kind: 'unknown', reason: 'controlled_unknown_for_retention_failure' };
          },
        },
      ), remember);
      if (!(failure instanceof AggregateError)) throw failure;
      const primary = failure.errors[0] as unknown;
      expect(primary).toBeInstanceOf(ConfigRepairSessionError);
      if (!(primary instanceof ConfigRepairSessionError)) throw primary;
      expect(failure.cause).toBe(primary);
      expect(failure.errors.at(-1)).toBe(recordingFault);
      const published = failure as AggregateError & {
        result: ConfigRepairSessionResult;
        evidence: { result: ConfigRepairSessionResult };
      };
      expect(published.result).toBe(primary.result);
      expect(published.evidence.result.execution.capture?.kind).toBe('unknown');
      const result = primary.result;
      expect(fs.existsSync(result.evidencePath)).toBe(true);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['scope_pending'],
      });
    }, undefined, [() => { workspace.retention.retain = originalRetain; }]);
  });

  it('keeps stdout and stderr emitted during termination through final evidence', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stop for final output');
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'final-output', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
        spawnPty: (command, env, cwd) => spawn(command[0], command.slice(1), {
          cwd, env, detached: true, stdio: 'pipe',
        }),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.kind).toBe('gone');
      expect(failure.result.wrapper.close.kind).toBe('closed');
      expect(failure.result.stdout).toContain('FINAL_STDOUT_SENTINEL');
      expect(failure.result.stderr).toContain('FINAL_STDERR_SENTINEL');
      const evidence = fs.readFileSync(failure.result.evidencePath, 'utf8');
      expect(evidence).toContain('FINAL_STDOUT_SENTINEL');
      expect(evidence).toContain('FINAL_STDERR_SENTINEL');
    });
  });

  it('consumes one prompt occurrence only once even when later noise changes the tail', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const failure = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'first' },
        { prompt: /PROMPT>/, value: 'second' },
      ], new AbortController().signal, false, {
        mode: 'single-prompt', lifetimeMs: 5_000,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.result.execution.kind).toBe('gone');
      expect(failure.result.wrapper.observation?.kind).toBe('gone');
      expect(failure.result.status).toBe(0);
      expect(failure.result.stdout).toContain('noise while processing first answer');
      const input = JSON.parse(
        fs.readFileSync(path.join(workspace.root, 'input-observed.json'), 'utf8'),
      ) as string[];
      expect(input).toHaveLength(1);
      expect(input[0]).toContain('first');
      expect(input[0]).not.toContain('second');
    });
  });

  it('synchronous spawn failure returns not_started evidence without inventing a PID', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled synchronous spawn failure');
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', spawnPty: () => { throw primary; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.kind).toBe('not_started');
      expect(failure.result.wrapper.close.kind).toBe('not_started');
      expect(failure.result.ready).toBeUndefined();
      expect(fs.readFileSync(failure.result.evidencePath, 'utf8')).toContain(primary.message);
    });
  });

  it('invalid capture finishes unconfirmed without observing or signalling an unverified target', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: () => ({
            kind: 'invalid', reason: 'controlled_invalid_capture',
            evidence: { version: 1, atMs: Date.now(), facts: [] },
          }),
        },
      ), remember);
      const result = failure.result;
      expect(result.execution.capture?.kind).toBe('invalid');
      expect(result.execution.observation).toBeUndefined();
      expect(result.execution.termination).toBeUndefined();
      expect(result.execution.kind).toBe('unconfirmed');
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    });
  });

  it('capture exceptions enter the same bounded cleanup and remain the first cause', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled capture exception');
    await checkControlledSession(workspace, async remember => {
      const failure = await expectRejectedSession(() => runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          captureTarget: () => { throw primary; },
        },
      ), remember);
      const result = failure.result;
      expect(failure.cause).toBe(primary);
      expect(result.execution.kind).toBe('unconfirmed');
      expect(result.errors).toContainEqual({ operation: 'worker_group.capture', error: primary });
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(result.exitedPath)).toBe(false);
    });
  });

  it.each(['still_alive', 'indeterminate'] as const)(
    'receiver preserves the complete %s termination outcome and retains the live worker',
    async terminationStatus => {
      const runRoot = useIsolatedRunRoot();
      const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
      await checkControlledSession(workspace, async remember => {
        const failure = await expectRejectedSession(() => runConfigRepairSession(
          workspace, [], [], new AbortController().signal, false, {
            mode: 'finite', lifetimeMs: 30_000,
            onReady: () => { throw new Error(`force ${terminationStatus} cleanup`); },
            terminateTarget: async target => ({
              status: terminationStatus,
              identity: { leaderPid: target.leaderPid, processGroupId: target.processGroupId },
              trigger: 'caller_requested', termSent: true, killSent: true,
              checkedAt: new Date().toISOString(),
              ...(terminationStatus === 'indeterminate' ? { reason: 'controlled_indeterminate' } : {}),
              evidence: { version: 1, atMs: Date.now(), facts: [] },
            }),
          },
        ), remember);
        const result = failure.result;
        expect(result.execution.termination).toMatchObject({
          status: terminationStatus, termSent: true, killSent: true,
        });
        expect(result.execution.observation?.kind).toBe('alive');
        expect(result.execution.kind).toBe('unconfirmed');
        expect(fs.existsSync(result.exitedPath)).toBe(false);
      });
    },
  );

  it('ordinary assertion failure preserves repair evidence in the same scope', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled repair assertion failure');
    try {
      const homeSentinel = path.join(workspace.home, 'home-sentinel');
      const request = { model: 'retained-model', headers: { authorization: 'Bearer fixture-only' } };
      const failure = await finishConfigRepairCase(workspace, async () => {
        fs.writeFileSync(homeSentinel, 'still-owned-by-this-case');
        await Promise.resolve();
        throw primary;
      }, { requests: () => [request] }).catch(error => error);
      expect(failure).toBe(primary);
      expect(fs.existsSync(path.join(workspace.root, '.chestnut/llm/config.yaml'))).toBe(true);
      expect(fs.readFileSync(homeSentinel, 'utf8')).toBe('still-owned-by-this-case');
      expect(JSON.parse(fs.readFileSync(path.join(workspace.root, 'http-requests.json'), 'utf8')))
        .toEqual([request]);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['test_failed'],
      });
    } finally {
      discardControlledWorkspace(workspace);
    }
  });

  it('workspace initialization failure retains both root and nested home', () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled workspace initialization failure');
    let root: string | undefined;
    let home: string | undefined;
    try {
      const failure = (() => {
        try {
          createConfigRepairWorkspace('http://127.0.0.1:1/v1', undefined, {
            afterInitialize: (initializedRoot, initializedHome) => {
              root = initializedRoot;
              home = initializedHome;
              fs.writeFileSync(path.join(initializedHome, 'setup-sentinel'), 'retain-me');
              throw primary;
            },
          });
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBe(primary);
      expect(root).toBeDefined();
      expect(home?.startsWith(`${root}${path.sep}`)).toBe(true);
      expect(fs.readFileSync(path.join(home!, 'setup-sentinel'), 'utf8')).toBe('retain-me');
      expect(inspectRetention(runRoot, root)).toMatchObject({
        kind: 'preserve', reasons: ['fixture_setup_failed'],
      });
    } finally {
      if (root) discardControlledWorkspace({ root, home: home! });
    }
  });

  it('initialization and retention failures preserve the first cause and workspace', () => {
    const runRoot = useIsolatedRunRoot();
    const primary = new Error('controlled setup and retention failure');
    let root: string | undefined;
    try {
      const failure = (() => {
        try {
          createConfigRepairWorkspace('http://127.0.0.1:1/v1', undefined, {
            afterInitialize: initializedRoot => {
              root = initializedRoot;
              const record = path.join(runRoot, 'test-resource-failures.jsonl');
              fs.rmSync(record);
              fs.mkdirSync(record);
              throw primary;
            },
          });
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(failure.errors[0]).toBe(primary);
      expect(failure.errors[1]).toMatchObject({
        name: 'RetentionWriteError', publication: 'not_published',
      });
      expect(fs.existsSync(path.join(root!, '.test-home'))).toBe(true);
    } finally {
      if (root) discardControlledWorkspace({ root, home: path.join(root, '.test-home') });
    }
  });

  it('published completion with fsync and retained-open failures stops local deletion', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const record = path.join(runRoot, 'test-resource-failures.jsonl');
    const completeFault = Object.assign(new Error('controlled complete fsync EIO'), { code: 'EIO' });
    const retainFault = Object.assign(new Error('controlled retain open ENOSPC'), { code: 'ENOSPC' });
    const actualOpen = fs.openSync;
    const actualFsync = fs.fsyncSync;
    let appendCount = 0;
    let ownedFd: number | undefined;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file: any, ...args: any[]) => {
      if (file === record && args[0] === 'a') {
        appendCount += 1;
        if (appendCount > 1) throw retainFault;
        ownedFd = actualOpen(file, ...args);
        return ownedFd;
      }
      return actualOpen(file, ...args);
    });
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      if (fd === ownedFd) throw completeFault;
      return actualFsync(fd);
    });
    try {
      fs.writeFileSync(path.join(workspace.home, 'sentinel'), 'original evidence');
      const failure = await finishConfigRepairCase(workspace, async () => 42).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors[0]).toMatchObject({
        name: 'RetentionWriteError', publication: 'published', cause: completeFault,
      });
      expect(failure.errors[1]).toMatchObject({
        name: 'RetentionWriteError', publication: 'not_published', cause: retainFault,
      });
      expect(appendCount).toBe(2);
      expect(inspectRetention(runRoot, workspace.root)).toEqual({ kind: 'allow' });
      expect(fs.existsSync(workspace.root)).toBe(true);
      expect(fs.readFileSync(path.join(workspace.home, 'sentinel'), 'utf8')).toBe('original evidence');
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
      discardControlledWorkspace(workspace);
    }
  });

  it('request snapshot failure is ordered after the business failure and prevents completion', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled primary before snapshot failure');
    try {
      fs.mkdirSync(path.join(workspace.root, 'http-requests.json'));
      const failure = await finishConfigRepairCase(workspace, async () => {
        throw primary;
      }, { requests: () => [] }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(primary);
      expect(failure.errors[0]).toBe(primary);
      expect(failure.errors[1]).toMatchObject({ code: 'EISDIR' });
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['test_failed'],
      });
    } finally {
      discardControlledWorkspace(workspace);
    }
  });
});


describe('Phase 2237 Z04 HTTP lifecycle regressions', () => {
  it('C22 preserves evidence after a real listen EADDRINUSE failure', async () => {
    const runRoot = useIsolatedRunRoot();
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => {
        blocker.off('error', reject);
        resolve();
      });
    });
    const address = blocker.address();
    if (address === null || typeof address === 'string') throw new Error('listen blocker has no port');
    let closeConfirmed = false;
    try {
      const failure = await startConfigRepairServer({
        listen: (server, onListening) => server.listen(address.port, '127.0.0.1', onListening),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toMatchObject({ code: 'EADDRINUSE' });
      expect(failure.evidence.closeFacts.callback).toBe('not_listening');
      closeConfirmed = failure.evidence.state === 'closed';
      expect(closeConfirmed).toBe(true);
      const [fixtureDir] = httpFixtureDirs(runRoot);
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        blocker.close(error => error ? reject(error) : resolve());
      });
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('C22 aggregates real socket and running server error events before closing', async () => {
    const runRoot = useIsolatedRunRoot();
    const socketFault = new Error('controlled running socket error');
    const serverFault = new Error('controlled running server error');
    let connected!: net.Socket;
    let owned!: http.Server;
    let connection!: Promise<void>;
    const server = await startConfigRepairServer({
      onListening: instance => {
        owned = instance;
        connection = new Promise<void>(resolve => {
          instance.once('connection', socket => {
            connected = socket;
            resolve();
          });
        });
      },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const client = net.connect({ host: '127.0.0.1', port: Number(new URL(server.baseUrl).port) });
    let closeConfirmed = false;
    try {
      await connection;
      connected.emit('error', socketFault);
      owned.emit('error', serverFault);
      const failure = await server.close().catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(socketFault);
      expect(failure.errors).toContain(serverFault);
      expect(failure.evidence.errors).toEqual(expect.arrayContaining([
        { operation: 'socket.error', error: socketFault },
        { operation: 'server.error', error: serverFault },
      ]));
      closeConfirmed = failure.evidence.state === 'closed';
      expect(closeConfirmed).toBe(true);
      expect(inspectRetention(runRoot, fixtureDir)).toMatchObject({
        kind: 'preserve', reasons: ['http_fixture_failed'],
      });
    } finally {
      client.destroy();
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('C22 keeps close failure first when retained publication also fails', async () => {
    const runRoot = useIsolatedRunRoot();
    const closeFault = new Error('controlled server close callback failure');
    let port = 0;
    const server = await startConfigRepairServer({
      onListening: instance => {
        const address = instance.address();
        if (address === null || typeof address === 'string') throw new Error('server has no port');
        port = address.port;
        const actualClose = instance.close.bind(instance);
        instance.close = ((callback?: (error?: Error) => void) => actualClose(
          () => callback?.(closeFault),
        )) as http.Server['close'];
      },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    const retentionPath = path.join(runRoot, 'test-resource-failures.jsonl');
    fs.rmSync(retentionPath);
    fs.mkdirSync(retentionPath);
    let closeConfirmed = false;
    try {
      const failure = await server.close().catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.cause).toBe(closeFault);
      expect(failure.errors[0]).toBeInstanceOf(AggregateError);
      expect(failure.errors[0].cause).toBe(closeFault);
      expect(failure.errors[1]).toMatchObject({ name: 'RetentionWriteError' });
      expect(failure.evidence.errors).toContainEqual({ operation: 'server.close', error: closeFault });
      expect(failure.evidence.closeFacts.callback).toBe('error');
      await expectPortRefused(port);
      closeConfirmed = true;
      expect(fs.existsSync(fixtureDir)).toBe(true);
    } finally {
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });

  it('C22 records a close callback arriving after the observation deadline', async () => {
    const runRoot = useIsolatedRunRoot();
    let port = 0;
    let releaseClose: (() => void) | undefined;
    let released = false;
    const server = await startConfigRepairServer({
      closeTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
      onListening: instance => {
        const address = instance.address();
        if (address === null || typeof address === 'string') throw new Error('server has no port');
        port = address.port;
        const actualClose = instance.close.bind(instance);
        instance.close = ((callback?: (error?: Error) => void) => {
          releaseClose = () => {
            released = true;
            callback?.();
          };
          return actualClose(() => { /* hold only the callback past the deadline */ });
        }) as http.Server['close'];
      },
    });
    const [fixtureDir] = httpFixtureDirs(runRoot);
    let closeConfirmed = false;
    try {
      const failure = await server.close().catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.evidence.state).toBe('unconfirmed');
      expect(failure.evidence.closeFacts.callback).toBe('deadline');
      expect(failure.evidence.errors.some((entry: { operation: string }) =>
        entry.operation === 'server.close_deadline')).toBe(true);
      await expectPortRefused(port);
      expect(releaseClose).toBeDefined();
      releaseClose!();
      closeConfirmed = true;
      const record = fs.readFileSync(path.join(runRoot, 'test-resource-failures.jsonl'), 'utf8');
      expect(record).toContain('"event":"close_callback"');
      expect(record).toContain('"lateFact"');
      expect(fs.existsSync(fixtureDir)).toBe(true);
    } finally {
      if (!released) releaseClose?.();
      if (closeConfirmed) discardHttpFixtures(runRoot);
    }
  });
});


describe('Phase 2237 Z04 PTY lifecycle regressions', () => {
  it('C02 honors abort after spawn returns but before the ready wait begins', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const controller = new AbortController();
    const primary = new Error('controlled spawn-return listener-window abort');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        spawnPty: (_command, env, cwd) => {
          const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`], {
            cwd, env, detached: true, stdio: 'pipe',
          });
          controller.abort(primary);
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
    } finally {
      if (result?.wrapper.capture && 'target' in result.wrapper.capture) {
        await reapIdentity(result.wrapper.capture.target);
      }
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C03 handles an asynchronous child error before ready without losing the cause', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled asynchronous child error');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        spawnPty: (_command, env, cwd) => {
          const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`], {
            cwd, env, detached: true, stdio: 'pipe',
          });
          queueMicrotask(() => child.emit('error', primary));
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop).toEqual({ reason: 'PTY wrapper emitted error', cause: primary });
      expect(result.errors).toContainEqual({ operation: 'wrapper.error', error: primary });
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
    } finally {
      if (result?.wrapper.capture && 'target' in result.wrapper.capture) {
        await reapIdentity(result.wrapper.capture.target);
      }
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C03 records the no-PID fact before a controlled asynchronous spawn error', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        spawnPty: (_command, env, cwd) => {
          const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`], {
            cwd, env, detached: true, stdio: 'pipe',
          });
          Object.defineProperty(child, 'pid', { value: undefined });
          const fault = Object.assign(new Error('controlled asynchronous spawn ENOENT'), { code: 'ENOENT' });
          queueMicrotask(() => child.emit('error', fault));
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop?.reason).toBe('PTY wrapper has no process identity');
      expect(result.errors.some(entry => entry.operation === 'wrapper.error'
        && (entry.error as NodeJS.ErrnoException).code === 'ENOENT')).toBe(true);
      expect(result.wrapper.capture).toBeUndefined();
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close.kind).toBe('closed');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('ENOENT');
    } finally {
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C03 reports a real child close before any ready file appears', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        spawnPty: (_command, env, cwd) => spawn(process.execPath, ['-e', 'process.exit(0)'], {
          cwd, env, detached: true, stdio: 'pipe',
        }),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.firstStop?.reason).toBe('PTY wrapper closed before publishing a valid ready identity');
      expect(result.firstStop?.cause).toBeInstanceOf(Error);
      expect(result.status).toBe(0);
      expect(result.ready).toBeUndefined();
      expect(result.wrapper.close).toMatchObject({ kind: 'closed', status: 0 });
      expect(fs.existsSync(result.evidencePath)).toBe(true);
    } finally {
      if (result?.wrapper.capture && 'target' in result.wrapper.capture) {
        await reapIdentity(result.wrapper.capture.target);
      }
      if (result?.wrapper.close.kind === 'closed') discardControlledWorkspace(workspace);
    }
  });

  it('C04 times out a missing ready file and independently reaps its sidecar identity', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'no-ready', lifetimeMs: 30_000,
        readyTimeoutMs: DELIBERATE_READY_TIMEOUT_MS,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(failure.cause).toBeInstanceOf(Error);
      expect((failure.cause as Error).message).toContain('ready handshake timed out');
      expect(result.ready).toBeUndefined();
      expect(result.execution.capture).toBeUndefined();
      expect(fs.existsSync(path.join(workspace.root, 'worker-identity.json'))).toBe(true);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it.each([
    ['bad-ready-json', 'Unexpected end of JSON input'],
    ['bad-ready-schema', 'PTY ready identity failed validation'],
    ['bad-ready-cwd', 'PTY fixture cwd mismatch'],
  ] as const)('C04 rejects %s without signalling its unvalidated ready identity', async (mode, message) => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode, lifetimeMs: 30_000,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(failure.cause).toBeInstanceOf(Error);
      expect((failure.cause as Error).message).toContain(message);
      expect(result.ready).toBeUndefined();
      expect(result.execution.capture).toBeUndefined();
      expect(result.execution.termination).toBeUndefined();
      expect(fs.existsSync(path.join(workspace.root, 'worker-identity.json'))).toBe(true);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it.each(['gone', 'unknown'] as const)('C06 preserves a gone capture with %s group observation', async observed => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error(`controlled gone capture/${observed} observation`);
    let result: ConfigRepairSessionResult | undefined;
    let captureEvidence: Extract<ExecutionTargetCapture, { kind: 'captured' }>['evidence'] | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
        captureTarget: identity => {
          const captured = captureExecutionTarget(identity);
          if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
          captureEvidence = captured.evidence;
          return { kind: 'gone', target: captured.target, evidence: captured.evidence };
        },
        observeTarget: target => {
          if (!captureEvidence) throw new Error('controlled capture evidence was not installed');
          return observed === 'gone'
            ? { kind: 'gone', reason: 'absent', target, evidence: captureEvidence }
            : { kind: 'unknown', reason: 'controlled_unknown_observation', target, evidence: captureEvidence };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.capture?.kind).toBe('gone');
      expect(result.execution.observation?.kind).toBe(observed);
      expect(result.execution.termination).toBeUndefined();
      expect(result.execution.kind).toBe(observed === 'gone' ? 'gone' : 'unconfirmed');
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it('C08 records observe API throws and still attempts worker termination', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled primary before observe throws');
    const observeFault = new Error('controlled observe API throw');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
        observeTarget: () => { throw observeFault; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.errors.filter(entry =>
        entry.operation === 'worker_group.observe' && entry.error === observeFault)).toHaveLength(2);
      expect(result.execution.termination?.status).toBe('gone');
      expect(result.execution.kind).toBe('unconfirmed');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain(observeFault.message);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });


  it('C11 escalates a real ignored SIGTERM to SIGKILL through the PTY receiver', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stop for ignored TERM');
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'ignore-term', lifetimeMs: 30_000,
        onReady: () => { throw primary; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.execution.termination).toMatchObject({
        status: 'gone', termSent: true, killSent: true,
      });
      expect(failure.result.execution.kind).toBe('gone');
      expect(fs.existsSync(failure.result.exitedPath)).toBe(false);
    });
  });

  it('C12 retains only the wrapper when the worker is gone and streams close', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled worker-gone wrapper-hold stop');
    let child: ReturnType<typeof spawn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let confirmed = false;
    let original: unknown;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'hold-wrapper', lifetimeMs: 30_000,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        spawnPty: (command, env, cwd) => {
          child = spawnControlledWrapper(command, env, cwd);
          return child;
        },
        onReady: () => { throw primary; },
        terminateWrapper: async target => indeterminateTermination(target, 'controlled_wrapper_hold'),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.kind).toBe('gone');
      expect(result.execution.termination?.status).toBe('gone');
      const wrapperTarget = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      const workerTarget = result.execution.capture && 'target' in result.execution.capture
        ? result.execution.capture.target : undefined;
      expect(wrapperTarget).toBeDefined();
      expect(workerTarget).toBeDefined();
      expect(wrapperTarget?.leaderPid).toBe(child?.pid);
      expect(result.ready?.pid).not.toBe(wrapperTarget?.leaderPid);
      expect(observeExecutionTarget(wrapperTarget!).kind).toBe('alive');
      expect(observeExecutionTarget(workerTarget!).kind).toBe('gone');
      expect(result.wrapper.close).toMatchObject({ kind: 'unconfirmed', reason: 'deadline' });
      expect(result.wrapper.termination?.status).toBe('indeterminate');
      expect(Object.values(result.streams).every(stream => stream.close.kind === 'closed')).toBe(true);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['unconfirmed_wrapper'],
      });
      const evidenceSnapshot = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidenceSnapshot).toContain(primary.message);
      confirmed = true;
    } catch (error) {
      original = error;
      throw error;
    } finally {
      if (result) {
        try {
          await reapControlledSession(workspace, result);
          if (confirmed) discardControlledWorkspace(workspace);
        } catch (cleanup) {
          if (original !== undefined) {
            throw new AggregateError([original, cleanup], 'C12 case and independent reaping failed', { cause: original });
          }
          throw cleanup;
        }
      }
    }
  });

  it('C13 stops on a stdin write callback error without advancing the answer', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stdin write callback error');
      const failure = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'not-written' },
      ], new AbortController().signal, false, {
        mode: 'single-prompt', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          child.stdin.write = ((...args: any[]) => {
            const callback = [...args].reverse().find(arg => typeof arg === 'function') as
              ((error?: Error | null) => void) | undefined;
            queueMicrotask(() => callback?.(primary));
            return true;
          }) as typeof child.stdin.write;
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'PTY stdin write callback failed', cause: primary });
      expect(failure.result.errors).toContainEqual({ operation: 'stdin.write_callback', error: primary });
      expect(failure.message).toContain('answer 0/1');
      expect(failure.result.execution.kind).toBe('gone');
    });
  });

  it('C13 routes a real stdin stream error event through the same cleanup', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const primary = new Error('controlled stdin stream error');
      const failure = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'must-not-be-written' },
      ], new AbortController().signal, false, {
        mode: 'single-prompt', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          child.stdout.prependOnceListener('data', () => child.stdin.emit('error', primary));
          return child;
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'PTY stdin emitted error', cause: primary });
      expect(failure.result.errors).toContainEqual({ operation: 'stdin.error', error: primary });
      expect(failure.result.execution.kind).toBe('gone');
      expect(fs.existsSync(path.join(workspace.root, 'input-observed.json'))).toBe(false);
    });
  });

  it('2250 C13 real closed pipe preserves the system write and stream errors', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let caseFinished = false;
    try {
      await finishConfigRepairCase(workspace, async () => {
        let child: ReturnType<typeof spawn> | undefined;
        let writes = 0;
        let writeCallbackError: Error | null | undefined;
        const failure = await runConfigRepairSession(workspace, [], [
          { prompt: /PROMPT>/, value: 'must-not-arrive' },
        ], new AbortController().signal, false, {
          mode: 'closed-stdin', lifetimeMs: 30_000,
          spawnPty: (command, env, cwd) => {
            child = spawn(command[0], command.slice(1), {
              cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            });
            const originalWrite = child.stdin.write;
            child.stdin.write = ((...args: any[]) => {
              writes += 1;
              const callbackIndex = args.findIndex(arg => typeof arg === 'function');
              if (callbackIndex >= 0) {
                const originalCallback = args[callbackIndex] as (error?: Error | null) => void;
                args[callbackIndex] = (error?: Error | null) => {
                  writeCallbackError = error;
                  originalCallback(error);
                };
              }
              return originalWrite.apply(child!.stdin, args);
            }) as typeof child.stdin.write;
            return child;
          },
          onReady: () => {
            if (!child?.send) throw new Error('closed-stdin wrapper has no IPC channel');
            child.send({ type: 'close-input' });
          },
        }).catch(error => error);
        expect(failure).toBeInstanceOf(ConfigRepairSessionError);
        expect(writes).toBeGreaterThan(0);
        expect(writeCallbackError).toBeInstanceOf(Error);
        result = (failure as ConfigRepairSessionError).result;
        const systemError = writeCallbackError as NodeJS.ErrnoException;
        expect(['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED']).toContain(systemError.code);
        expect(result.firstStop).toEqual({
          reason: 'PTY stdin write callback failed', cause: writeCallbackError,
        });
        expect(result.errors).toContainEqual({
          operation: 'stdin.write_callback', error: writeCallbackError,
        });
        const streamErrors = result.errors.filter(entry => entry.operation === 'stdin.error');
        expect(streamErrors.length).toBeGreaterThan(0);
        expect(streamErrors.every(entry =>
          (entry.error as NodeJS.ErrnoException).code === systemError.code)).toBe(true);
        expect(failure.message).toContain('answer 0/1');
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
        for (const role of ['wrapper', 'worker']) {
          expect(JSON.parse(fs.readFileSync(
            path.join(workspace.root, `${role}-input-closed.json`), 'utf8',
          ))).toEqual({ replacement: 0, characterDevice: true });
        }
        expect(fs.existsSync(path.join(workspace.root, 'input-observed.json'))).toBe(false);
        const evidence = fs.readFileSync(result.evidencePath, 'utf8');
        expect(evidence).toContain('stdin.write_callback');
        expect(evidence).toContain('stdin.error');
        expect(evidence).toContain(systemError.code!);
      });
      caseFinished = true;
    } finally {
      await reapControlledSession(workspace, result);
      if (caseFinished) discardControlledWorkspace(workspace);
    }
  });

  it('C13 matches a prompt split across stdout chunks and writes exactly one answer', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const result = await runConfigRepairSession(workspace, [], [
        { prompt: /PROMPT>/, value: 'split-answer' },
      ], new AbortController().signal, false, {
        mode: 'split-prompt', lifetimeMs: 5_000,
        spawnPty: (command, env, cwd) => {
          const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          child.stdout.prependOnceListener('data', () => {
            fs.writeFileSync(path.join(cwd, 'release-second-prompt-chunk'), 'release');
          });
          return child;
        },
      });
      expect(result.status).toBe(0);
      expect(result.execution.kind).toBe('gone');
      const input = JSON.parse(
        fs.readFileSync(path.join(workspace.root, 'input-observed.json'), 'utf8'),
      ) as string[];
      expect(input).toHaveLength(1);
      expect(input[0]).toBe('split-answer\n');
    });
  });

  async function verifyOrderedStop(order: 'abort-first' | 'timeout-first'): Promise<void> {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let caseFinished = false;
    try {
      await finishConfigRepairCase(workspace, async () => {
        const controller = new AbortController();
        const primary = new Error(`controlled ${order} abort`);
        const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
        let workerTerminations = 0;
        let wrapperTerminations = 0;
        const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          scheduleSessionTimer: timers.schedule,
          onReady: () => {
            if (order === 'abort-first') {
              controller.abort(primary);
              expect(timers.fire('work')).toBe(true);
            } else {
              expect(timers.fire('work')).toBe(true);
              controller.abort(primary);
            }
          },
          terminateTarget: async (...args) => {
            workerTerminations += 1;
            return terminateExecutionTarget(...args);
          },
          terminateWrapper: async (...args) => {
            wrapperTerminations += 1;
            return terminateExecutionTarget(...args);
          },
        }).catch(error => error);
        expect(failure).toBeInstanceOf(ConfigRepairSessionError);
        result = (failure as ConfigRepairSessionError).result;
        const expectedFirst = order === 'abort-first' ? 'session cancelled by caller' : 'interactive session timed out';
        const expectedLater = order === 'abort-first' ? 'interactive session timed out' : 'session cancelled by caller';
        expect(result.firstStop?.reason).toBe(expectedFirst);
        expect(result.laterStops.some(stop => stop.reason === expectedLater)).toBe(true);
        if (order === 'abort-first') expect(failure.cause).toBe(primary);
        else expect(result.firstStop?.cause).toMatchObject({ message: 'session timeout' });
        expect(timers.entry('work')?.fired).toBe(1);
        expect(workerTerminations).toBe(1);
        expect(wrapperTerminations).toBe(1);
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
      });
      caseFinished = true;
    } finally {
      await reapControlledSession(workspace, result);
      if (caseFinished) discardControlledWorkspace(workspace);
    }
  }

  it('2250 C14 V02 preserves abort before an effective work timeout', async () => {
    await verifyOrderedStop('abort-first');
  });

  it('2250 C14 V03 preserves an effective work timeout before abort', async () => {
    await verifyOrderedStop('timeout-first');
  });

  it('2250 C14 V04 cancels work during abort cleanup', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let caseFinished = false;
    try {
      await finishConfigRepairCase(workspace, async () => {
        const controller = new AbortController();
        const primary = new Error('controlled cancellation-before-work cleanup');
        const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
        const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
          mode: 'finite', lifetimeMs: 30_000,
          scheduleSessionTimer: timers.schedule,
          onReady: () => controller.abort(primary),
        }).catch(error => error);
        expect(failure).toBeInstanceOf(ConfigRepairSessionError);
        result = (failure as ConfigRepairSessionError).result;
        expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
        expect(timers.entry('work')).toMatchObject({ cancelled: true, fired: 0 });
        expect(timers.fire('work')).toBe(false);
        expect(timers.entry('work')?.fired).toBe(0);
        expect(result.laterStops.some(stop => stop.reason === 'interactive session timed out')).toBe(false);
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
      });
      caseFinished = true;
    } finally {
      await reapControlledSession(workspace, result);
      if (caseFinished) discardControlledWorkspace(workspace);
    }
  });

  it('2250 C14 V05 cancels a pending answer before any real input write', async () => {
    const completed = await runPendingAnswerSession({ scenario: 'answer' });
    expect(completed.writes).toBe(0);
    expect(completed.watchdogActive).toBe(false);
    expect(completed.watchdogEvents.map(event => event.action)).toEqual(['registered', 'cancelled']);
  });

  it('2250 C14 V06 freezes late prompt input but preserves actual output', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    let result: ConfigRepairSessionResult | undefined;
    let caseFinished = false;
    let gate: LatePromptGate | undefined;
    let terminationFacts: LatePromptTerminationFact[] = [];
    let removeGateListeners: () => void = () => {};
    try {
      await finishConfigRepairCase(workspace, async () => {
        const controller = new AbortController();
        const primary = new Error('controlled late-prompt stop');
        const timers = createSessionTimerController(path.join(workspace.root, 'session-timer-events.jsonl'));
        let child: ReturnType<typeof spawn> | undefined;
        let writes = 0;
        let workerTerminations = 0;
        let wrapperTerminations = 0;
        let observedStdout = '';
        gate = createLatePromptGate();
        const ownedGate = gate;
        terminationFacts = [];
        const onStdout = (chunk: Buffer | string): void => {
          observedStdout += String(chunk);
          if (observedStdout.includes('LATE_PROMPT>')) ownedGate.settle({ kind: 'observed' });
        };
        const onMessage = (message: { type?: string; message?: string }): void => {
          if (message?.type === 'controlled-input-error') {
            ownedGate.settle({
              kind: 'failed', error: new Error(`controlled IPC forwarding failed: ${message.message}`),
            });
          }
        };
        const onClose = (): void => {
          if (ownedGate.settled?.kind !== 'observed') {
            ownedGate.settle({ kind: 'failed', error: new Error('wrapper closed before late prompt observation') });
          }
        };
        removeGateListeners = () => {
          child?.stdout.off('data', onStdout);
          child?.off('message', onMessage);
          child?.off('close', onClose);
        };
        let innerFailure: unknown;
        let innerCleanupFailure: unknown;
        try {
        const failure = await runConfigRepairSession(workspace, [], [
          { prompt: /LATE_PROMPT>/, value: 'late-answer-must-not-be-written' },
        ], controller.signal, false, {
          mode: 'controlled-input', lifetimeMs: 30_000,
          scheduleSessionTimer: timers.schedule,
          spawnPty: (command, env, cwd) => {
            child = spawn(command[0], command.slice(1), {
              cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            });
            const originalWrite = child.stdin.write;
            child.stdin.write = ((...args: any[]) => {
              writes += 1;
              return originalWrite.apply(child!.stdin, args);
            }) as typeof child.stdin.write;
            child.stdout.on('data', onStdout);
            child.on('message', onMessage);
            child.once('close', onClose);
            return child;
          },
          onReady: () => controller.abort(primary),
          terminateTarget: async target => {
            workerTerminations += 1;
            ownedGate.enter();
            if (!child?.send) {
              ownedGate.settle({ kind: 'failed', error: new Error('controlled-input wrapper has no IPC channel') });
            } else {
              try {
                child.send({ type: 'prompt', value: 'LATE_PROMPT>' }, error => {
                  if (error) ownedGate.settle({ kind: 'failed', error });
                });
              } catch (error) {
                ownedGate.settle({ kind: 'failed', error });
              }
            }
            return terminateAfterLatePromptGate(
              ownedGate, 'worker', target, terminationFacts, terminateExecutionTarget, true,
            );
          },
          terminateWrapper: async target => {
            wrapperTerminations += 1;
            return terminateAfterLatePromptGate(ownedGate, 'wrapper', target, terminationFacts);
          },
        }).catch(error => error);
        expect(failure).toBeInstanceOf(ConfigRepairSessionError);
        result = (failure as ConfigRepairSessionError).result;
        expect(ownedGate.settled).toEqual({ kind: 'observed' });
        expect(ownedGate.facts).toEqual([{ kind: 'observed' }]);
        expect(ownedGate.guardStarts).toBe(1);
        expect(ownedGate.entries).toBe(2);
        expect(ownedGate.guardActive).toBe(false);
        expect(result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
        expect(result.stdout).toContain('LATE_PROMPT>');
        expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('LATE_PROMPT>');
        expect(timers.registrations('answer')).toBe(0);
        expect(timers.fire('answer')).toBe(false);
        expect(writes).toBe(0);
        expect(JSON.parse(fs.readFileSync(
          path.join(workspace.root, 'input-observed.json'), 'utf8',
        ))).toEqual([]);
        expect(workerTerminations).toBe(1);
        expect(wrapperTerminations).toBe(1);
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
        expect(terminationFacts).toHaveLength(2);
        expect(terminationFacts.every(fact => fact.outcome?.status === 'gone')).toBe(true);
        } catch (error) {
          innerFailure = error;
        } finally {
          ownedGate.finish();
          removeGateListeners();
          try {
            writeLatePromptGateEvidence(
              path.join(workspace.root, 'late-prompt-gate-evidence.json'), ownedGate, terminationFacts,
            );
          } catch (error) {
            innerCleanupFailure = error;
          }
        }
        const innerErrors = [innerFailure, innerCleanupFailure].filter(error => error !== undefined);
        if (innerErrors.length > 0) {
          throw new AggregateError(innerErrors, 'Late prompt case or gate cleanup failed', { cause: innerFailure });
        }
      });
      caseFinished = true;
    } finally {
      await reapControlledSession(workspace, result);
      if (caseFinished) discardControlledWorkspace(workspace);
    }
  });

  it('C14 preserves deterministic abort then child-error ordering', async () => {
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    await finishConfigRepairCase(workspace, async () => {
      const controller = new AbortController();
      const primary = new Error('controlled first abort event');
      const later = new Error('controlled second child error event');
      let child: ReturnType<typeof spawn> | undefined;
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        spawnPty: (command, env, cwd) => {
          child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
          return child;
        },
        onReady: () => {
          controller.abort(primary);
          child?.emit('error', later);
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(failure.result.laterStops).toContainEqual({ reason: 'PTY wrapper emitted error', cause: later });
      expect(failure.result.errors).toContainEqual({ operation: 'wrapper.error', error: later });
      expect(failure.result.execution.kind).toBe('gone');
    });
  });

  it('C14 persists error and close facts emitted after an unconfirmed return', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled stop before late wrapper facts');
    const lateFault = new Error('controlled late wrapper error');
    let child: ReturnType<typeof spawn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'hold-wrapper', lifetimeMs: 30_000,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        spawnPty: (command, env, cwd) => {
          child = spawnControlledWrapper(command, env, cwd);
          return child;
        },
        onReady: () => { throw primary; },
        terminateWrapper: async target => indeterminateTermination(target, 'controlled_late_fact_hold'),
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.wrapper.close.kind).toBe('unconfirmed');
      expect(result.retainedListeners).toEqual(expect.arrayContaining(['wrapper:error', 'wrapper:close']));
      child?.emit('error', lateFault);
      child?.emit('close', null, 'SIGKILL');
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain(lateFault.message);
      expect(evidence).toContain('"event": "close"');
      const retention = fs.readFileSync(path.join(runRoot, 'test-resource-failures.jsonl'), 'utf8');
      expect(retention).toContain(lateFault.message);
      expect(retention).toContain('"lateFact"');
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it('C16 retains primary, worker termination, and wrapper termination errors together', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const primary = new Error('controlled C16 primary');
    const workerFault = new Error('controlled C16 worker termination error');
    const wrapperFault = new Error('controlled C16 wrapper termination error');
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'hold-wrapper', lifetimeMs: 30_000,
        wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
        onReady: () => { throw primary; },
        terminateTarget: async () => { throw workerFault; },
        terminateWrapper: async () => { throw wrapperFault; },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      expect(failure.cause).toBe(primary);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.errors).toEqual(expect.arrayContaining([
        { operation: 'worker_group.terminate', error: workerFault },
        { operation: 'wrapper.terminate', error: wrapperFault },
      ]));
      const evidence = fs.readFileSync(result.evidencePath, 'utf8');
      expect(evidence).toContain(primary.message);
      expect(evidence).toContain(workerFault.message);
      expect(evidence).toContain(wrapperFault.message);
      await reapControlledSession(workspace, result);
      reaped = true;
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });


  it('C18 preserves remaining bytes and the original deletion failure', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const deletionFault = Object.assign(new Error('controlled workspace rm EIO'), { code: 'EIO' });
    const sentinel = path.join(workspace.home, 'remaining-after-rm-failure');
    fs.writeFileSync(sentinel, 'remaining-original-bytes');
    const actualRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target: any, ...args: any[]) => {
      if (path.resolve(String(target)) === path.resolve(workspace.root)) {
        fs.rmSync(path.join(workspace.root, '.chestnut', 'claws'), { recursive: true, force: true });
        throw deletionFault;
      }
      return actualRm(target, ...args);
    });
    let discarded = false;
    try {
      const failure = await finishConfigRepairCase(workspace, async () => 42).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.cause).toBe(deletionFault);
      expect(failure.message).toContain('Failed to clean up temp dir');
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('remaining-original-bytes');
      expect(fs.existsSync(path.join(workspace.root, '.chestnut', 'claws'))).toBe(false);
      expect(inspectRetention(runRoot, workspace.root)).toMatchObject({
        kind: 'preserve', reasons: ['test_failed'],
      });
      rmSpy.mockRestore();
      discardControlledWorkspace(workspace);
      discarded = true;
    } finally {
      rmSpy.mockRestore();
      if (!discarded && !fs.existsSync(workspace.root)) untrackTempDir(workspace.root);
    }
  });

  it('C19 independently reaps an unknown session without changing its original bytes', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const homeSentinel = path.join(workspace.home, 'unknown-session-home-bytes');
    fs.writeFileSync(homeSentinel, Buffer.from([0, 1, 2, 255]));
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        captureTarget: identity => {
          const captured = captureExecutionTarget(identity);
          if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
          return { ...captured, kind: 'unknown', reason: 'controlled_C19_unknown' };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect(result.execution.capture?.kind).toBe('unknown');
      expect(result.execution.kind).toBe('unconfirmed');
      expect(fs.existsSync(result.exitedPath)).toBe(false);
      const readyFile = fs.readdirSync(workspace.root).find(name => name.startsWith('.session-ready-'));
      expect(readyFile).toBeDefined();
      const originalFiles = [
        path.join(workspace.root, readyFile!),
        result.evidencePath,
        path.join(workspace.root, '.chestnut', 'config.yaml'),
        homeSentinel,
      ];
      const originalBytes = originalFiles.map(file => fs.readFileSync(file));
      expect(originalBytes[3]).toEqual(Buffer.from([0, 1, 2, 255]));

      await cleanupTempDir(workspace.root);
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });
      const owner = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
      expect(owner.status).toBe(0);
      const manifestPath = path.join(runRoot, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify({
        invocationId: 'controlled-C19-unknown-session',
        pid: owner.pid,
        worktree: path.join(runRoot, 'removed-worktree'),
        startedAt: new Date().toISOString(),
        runRoot,
      }));
      const teardownSource = `
        import fs from 'node:fs';
        import { createRunRootTeardown } from ${JSON.stringify(externalGlobalSetupModuleUrl(runRoot))};
        const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
        await createRunRootTeardown(manifest)();
      `;
      const teardown = spawnSync(process.execPath, [
        '--experimental-transform-types', '--input-type=module', '-e', teardownSource, manifestPath,
      ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
      expect(teardown.status, `${teardown.stdout}\n${teardown.stderr}`).toBe(1);
      expect(teardown.stderr).toContain('unconfirmed_process_group');
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });

      const stale = new Date(Date.now() - RECLAIM_STALE_AGE_MS);
      fs.utimesSync(runRoot, stale, stale);
      const reclaimSource = `
        import { reclaimStaleRunRoots } from ${JSON.stringify(externalGlobalSetupModuleUrl(runRoot))};
        reclaimStaleRunRoots(process.argv[1], 'next-invocation');
      `;
      const reclaim = spawnSync(process.execPath, [
        '--experimental-transform-types', '--input-type=module', '-e', reclaimSource, path.dirname(runRoot),
      ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
      expect(reclaim.status, `${reclaim.stdout}\n${reclaim.stderr}`).toBe(0);
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });

      await reapControlledSession(workspace, result);
      reaped = true;
      expect(captureExecutionTarget({
        leaderPid: result.ready!.pid,
        processGroupId: result.ready!.processGroupId,
      }).kind).toBe('gone');
      expect(fs.existsSync(result.exitedPath)).toBe(true);
      originalFiles.forEach((file, index) => {
        expect(fs.readFileSync(file)).toEqual(originalBytes[index]);
      });
    } finally {
      if (reaped) discardControlledWorkspace(workspace);
    }
  });

  it('C20 preserves the workspace when the independent reaper fails', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const reaperFault = Object.assign(new Error('controlled independent reaper EPERM'), { code: 'EPERM' });
    const sentinel = path.join(workspace.home, 'preserve-after-reaper-failure');
    fs.writeFileSync(sentinel, 'do-not-force-delete');
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        captureTarget: identity => {
          const captured = captureExecutionTarget(identity);
          if (captured.kind !== 'captured') throw new Error(`unexpected fixture capture: ${captured.kind}`);
          return { ...captured, kind: 'unknown', reason: 'controlled_C20_unknown' };
        },
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      const workerPid = result.ready!.pid;
      killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
        if ((pid === workerPid && signal === 0)
          || (pid === -workerPid && (signal === 'SIGTERM' || signal === 'SIGKILL'))) throw reaperFault;
        return actualKill(pid, signal);
      });
      const failedReap = await reapControlledSession(workspace, result).catch(error => error);
      expect(failedReap).toBeInstanceOf(AggregateError);
      expect(failedReap.errors.some((entry: unknown) => entry === reaperFault
        || (typeof entry === 'object' && entry !== null && 'error' in entry && entry.error === reaperFault))).toBe(true);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('do-not-force-delete');
      expect(fs.existsSync(result.evidencePath)).toBe(true);
      expect(captureExecutionTarget({ leaderPid: workerPid, processGroupId: workerPid }).kind).not.toBe('gone');

      killSpy.mockRestore();
      killSpy = undefined;
      await reapControlledSession(workspace, result);
      reaped = true;
      expect(captureExecutionTarget({ leaderPid: workerPid, processGroupId: workerPid }).kind).toBe('gone');
    } finally {
      killSpy?.mockRestore();
      if (reaped) discardControlledWorkspace(workspace);
      else console.warn(`[test cleanup] Preserved workspace after unrecovered independent reaper: ${workspace.root}`);
    }
  });
});


describe('Phase 2250 D isolated host outer retention regressions', () => {
  async function runUnknownSession(workspace: ConfigRepairWorkspace, label: string) {
    const failure = await runConfigRepairSession(workspace, [], [], new AbortController().signal, false, {
      mode: 'finite', lifetimeMs: 30_000,
      captureTarget: identity => {
        const captured = captureExecutionTarget(identity);
        if (captured.kind !== 'captured') throw new Error(`unexpected ${label} capture: ${captured.kind}`);
        return { ...captured, kind: 'unknown', reason: `controlled_${label}_unknown` };
      },
    }).catch(error => error);
    expect(failure).toBeInstanceOf(ConfigRepairSessionError);
    const result = (failure as ConfigRepairSessionError).result;
    expect(result.execution.capture?.kind).toBe('unknown');
    expect(result.execution.kind).toBe('unconfirmed');
    return { failure, result };
  }

  it('2250 D01 retains an ordinary assertion failure through real outer teardown and reclaim', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const snapshot = createSessionEvidence(owned, 'D01');
    const primary = new Error('controlled D01 ordinary assertion failure');

    finishIsolatedHosts({ passed: false, errors: [primary] });
    expectOuterPreserved(fixture, 'test_failed');
    expectSnapshotUnchanged(snapshot);
    expect(inspectRetention(fixture.outerRoot, owned.host)).toMatchObject({
      kind: 'preserve', reasons: ['test_failed'],
    });
    consumeExternalFixture(fixture);
  });

  it('2250 D02 retains a real unknown group and preserves bytes across independent reaping', async () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    process.env.CHESTNUT_RUN_ROOT = owned.runRoot;
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const binary = path.join(workspace.home, 'D02-binary-sentinel');
    fs.writeFileSync(binary, Buffer.from([0, 1, 2, 255]));
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    let primary: unknown;
    try {
      const session = await runUnknownSession(workspace, 'D02');
      result = session.result;
      const readyFile = fs.readdirSync(workspace.root).find(name => name.startsWith('.session-ready-'));
      expect(readyFile).toBeDefined();
      const snapshot = snapshotFiles([
        path.join(workspace.root, readyFile!),
        result.evidencePath,
        path.join(workspace.root, '.chestnut', 'config.yaml'),
        binary,
      ]);

      finishIsolatedHosts({ passed: false, errors: [session.failure] });
      expectOuterPreserved(fixture, 'test_failed');
      expectSnapshotUnchanged(snapshot);

      await reapControlledSession(workspace, result);
      reaped = true;
      expect(captureExecutionTarget({
        leaderPid: result.ready!.pid,
        processGroupId: result.ready!.processGroupId,
      }).kind).toBe('gone');
      expectSnapshotUnchanged(snapshot);
      consumeExternalFixture(fixture);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      if (result && !reaped) {
        try {
          await reapControlledSession(workspace, result);
        } catch (cleanup) {
          if (primary !== undefined) {
            throw new AggregateError([primary, cleanup], 'D02 assertion and independent reaping failed', { cause: primary });
          }
          throw cleanup;
        }
      }
    }
  });

  it('2250 D03 retains the original result and reaper failure before an independent successful reap', async () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    process.env.CHESTNUT_RUN_ROOT = owned.runRoot;
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const binary = path.join(workspace.home, 'D03-binary-sentinel');
    fs.writeFileSync(binary, Buffer.from([255, 2, 1, 0]));
    const reaperFault = Object.assign(new Error('controlled D03 independent reaper EPERM'), { code: 'EPERM' });
    const actualKill = process.kill.bind(process);
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    let primary: unknown;
    try {
      const session = await runUnknownSession(workspace, 'D03');
      result = session.result;
      const snapshot = snapshotFiles([result.evidencePath, binary]);
      const workerPid = result.ready!.pid;
      killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: NodeJS.Signals | 0) => {
        if ((pid === workerPid && signal === 0)
          || (pid === -workerPid && (signal === 'SIGTERM' || signal === 'SIGKILL'))) throw reaperFault;
        return actualKill(pid, signal);
      });
      const failedReap = await reapControlledSession(workspace, result).catch(error => error);
      expect(failedReap).toBeInstanceOf(AggregateError);
      expect(fs.existsSync(workspace.root)).toBe(true);
      killSpy.mockRestore();
      killSpy = undefined;

      finishIsolatedHosts({ passed: false, errors: [session.failure, failedReap] });
      expectOuterPreserved(fixture, 'test_failed');
      expectSnapshotUnchanged(snapshot);

      await reapControlledSession(workspace, result);
      reaped = true;
      expectSnapshotUnchanged(snapshot);
      consumeExternalFixture(fixture);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      killSpy?.mockRestore();
      if (result && !reaped) {
        try {
          await reapControlledSession(workspace, result);
        } catch (cleanup) {
          if (primary !== undefined) {
            throw new AggregateError([primary, cleanup], 'D03 assertion and independent reaping failed', { cause: primary });
          }
          throw cleanup;
        }
      }
    }
  });

  it('2250 D04 retains a registered owner when inner setup fails', () => {
    const fixture = createExternalRetentionFixture();
    const previous = process.env.CHESTNUT_RUN_ROOT;
    const primary = new Error('controlled D04 setup failure');
    let sentinel = '';
    try {
      process.env.CHESTNUT_RUN_ROOT = fixture.outerRoot;
      const failure = (() => {
        try {
          createIsolatedHost('run-root', owned => {
            sentinel = path.join(owned.host, 'setup-sentinel.bin');
            fs.writeFileSync(sentinel, Buffer.from([0, 4, 255]));
            throw primary;
          });
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBe(primary);
    } finally {
      if (previous === undefined) delete process.env.CHESTNUT_RUN_ROOT;
      else process.env.CHESTNUT_RUN_ROOT = previous;
    }
    expect(isolatedHosts).toHaveLength(1);
    const snapshot = snapshotFiles([sentinel]);
    finishIsolatedHosts({ passed: false, errors: [primary], setupFailed: true });
    expectOuterPreserved(fixture, 'setup_failed');
    expectSnapshotUnchanged(snapshot);
    consumeExternalFixture(fixture);
  });

  it('2250 D05 keeps pending protection and aggregates a retain append failure', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const snapshot = createSessionEvidence(owned, 'D05');
    const primary = new Error('controlled D05 task failure');
    const failure = captureWithFailingRetentionAppend(
      fixture.outerRoot,
      () => finishIsolatedHosts({ passed: false, errors: [primary] }),
    );
    expect(failure).toBeInstanceOf(AggregateError);
    const hostFailure = (failure as AggregateError).errors[0] as AggregateError;
    expect(hostFailure.errors[0]).toBe(primary);
    expect(hostFailure.errors[1]).toMatchObject({ name: 'RetentionWriteError' });
    expectOuterPreserved(fixture, 'scope_pending');
    expectSnapshotUnchanged(snapshot);
    consumeExternalFixture(fixture);
  });

  it('2250 D06 explicitly releases every controlled resource and completes the outer scope', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const root = path.join(owned.runRoot, 'chestnut-config-repair-integration-D06');
    const home = path.join(root, '.test-home');
    const httpFixture = path.join(owned.runRoot, 'config-repair-http-D06');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(httpFixture);
    fs.writeFileSync(path.join(home, 'sentinel'), 'safe to consume after confirmation');
    discardControlledWorkspace({ root, home });
    discardHttpFixtures(owned.runRoot);

    finishIsolatedHosts({ passed: true, errors: [] });
    expect(fs.existsSync(owned.host)).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(httpFixture)).toBe(false);
    expect(inspectRetention(fixture.outerRoot, owned.host)).toEqual({ kind: 'allow' });
    const teardown = runOuterTeardown(fixture);
    expect(teardown.status, `${teardown.stdout}\n${teardown.stderr}`).toBe(0);
    expect(fs.existsSync(fixture.outerRoot)).toBe(false);
    consumeExternalFixture(fixture);
    expect(inspectRetention(path.dirname(fixture.outerRoot), fixture.outerRoot)).toEqual({ kind: 'allow' });
  });

  it('2250 D07 retains nested hosts in reverse order including spaces and quotes', () => {
    const fixture = createExternalRetentionFixture();
    const first = createExternalIsolatedHost(fixture, "run root's nested");
    const previous = process.env.CHESTNUT_RUN_ROOT;
    let second: IsolatedHost;
    try {
      process.env.CHESTNUT_RUN_ROOT = first.runRoot;
      second = createIsolatedHost('nested-run-root');
    } finally {
      if (previous === undefined) delete process.env.CHESTNUT_RUN_ROOT;
      else process.env.CHESTNUT_RUN_ROOT = previous;
    }
    const firstSnapshot = createSessionEvidence(first, 'D07-first');
    const secondSnapshot = createSessionEvidence(second!, 'D07-second');
    const order: string[] = [];
    const firstRetain = first.retention.retain;
    const secondRetain = second!.retention.retain;
    first.retention.retain = reason => { order.push(first.host); firstRetain(reason); };
    second!.retention.retain = reason => { order.push(second!.host); secondRetain(reason); };

    finishIsolatedHosts({ passed: false, errors: [new Error('controlled D07 failure')] });
    expect(order).toEqual([second!.host, first.host]);
    expectOuterPreserved(fixture, 'test_failed');
    expectSnapshotUnchanged(firstSnapshot);
    expectSnapshotUnchanged(secondSnapshot);
    consumeExternalFixture(fixture);
  });

  it('2250 D08 aggregates late hook failure and retention failure without deleting bytes', () => {
    const fixture = createExternalRetentionFixture();
    const owned = createExternalIsolatedHost(fixture);
    const snapshot = createSessionEvidence(owned, 'D08');
    const assertion = new Error('controlled D08 body assertion');
    const lateHook = new Error('controlled D08 late afterEach failure');
    const failure = captureWithFailingRetentionAppend(
      fixture.outerRoot,
      () => finishIsolatedHosts({ passed: false, errors: [assertion, lateHook] }),
    );
    expect(failure).toBeInstanceOf(AggregateError);
    const hostFailure = (failure as AggregateError).errors[0] as AggregateError;
    expect(hostFailure.errors[0]).toBe(assertion);
    expect(hostFailure.errors[1]).toBe(lateHook);
    expect(hostFailure.errors[2]).toMatchObject({ name: 'RetentionWriteError' });
    expectOuterPreserved(fixture, 'scope_pending');
    expectSnapshotUnchanged(snapshot);
    consumeExternalFixture(fixture);
  });
});


describe('Phase 2250 E late prompt gate ownership regressions', () => {
  it('2250 E01 settles a never-entered gate without starting a guard', async () => {
    const gate = createLatePromptGate();
    gate.finish('controlled startup ended before terminate');
    expect(await gate.promise).toEqual({
      kind: 'not_entered', reason: 'controlled startup ended before terminate',
    });
    expect(gate.facts).toHaveLength(1);
    expect(gate.guardStarts).toBe(0);
    expect(gate.guardActive).toBe(false);
  });

  it('2250 E02 preserves ready failure without a rejecting gate or active guard', async () => {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const gate = createLatePromptGate();
    let result: ConfigRepairSessionResult | undefined;
    let reaped = false;
    let primary: unknown;
    try {
      const failure = await runConfigRepairSession(
        workspace, [], [], new AbortController().signal, false,
        { mode: 'no-ready', lifetimeMs: 30_000, readyTimeoutMs: DELIBERATE_READY_TIMEOUT_MS },
      ).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      expect((failure.cause as Error).message).toContain('ready handshake timed out');
      expect(gate.settled).toBeUndefined();
      expect(gate.guardStarts).toBe(0);
      await reapControlledSession(workspace, result);
      reaped = true;
      discardControlledWorkspace(workspace);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      gate.finish('ready wait settled before terminate');
      expect(gate.guardActive).toBe(false);
      if (result && !reaped) {
        try {
          await reapControlledSession(workspace, result);
        } catch (cleanup) {
          if (primary !== undefined) {
            throw new AggregateError([primary, cleanup], 'E02 ready failure and reaping failed', { cause: primary });
          }
          throw cleanup;
        }
      }
    }
    expect(await gate.promise).toMatchObject({ kind: 'not_entered' });
  });

  async function exerciseRealGateOrder(wrapperFirst: boolean): Promise<void> {
    const runRoot = useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const controller = new AbortController();
    const primary = new Error(`controlled E03 ${wrapperFirst ? 'wrapper' : 'worker'} first`);
    const gate = createLatePromptGate();
    const terminations: LatePromptTerminationFact[] = [];
    let child: ReturnType<typeof spawn> | undefined;
    let result: ConfigRepairSessionResult | undefined;
    let stdout = '';
    const onStdout = (chunk: Buffer | string): void => {
      stdout += String(chunk);
      if (stdout.includes('LATE_PROMPT>')) gate.settle({ kind: 'observed' });
    };
    const onMessage = (message: { type?: string; message?: string }): void => {
      if (message?.type === 'controlled-input-error') {
        gate.settle({ kind: 'failed', error: new Error(message.message) });
      }
    };
    const onClose = (): void => {
      if (gate.settled?.kind !== 'observed') {
        gate.settle({ kind: 'failed', error: new Error('E03 wrapper closed before prompt') });
      }
    };
    let caseFinished = false;
    try {
      await finishConfigRepairCase(workspace, async () => {
        const failure = await runConfigRepairSession(workspace, [], [
          { prompt: /LATE_PROMPT>/, value: 'must-not-write' },
        ], controller.signal, false, {
          mode: 'controlled-input', lifetimeMs: 30_000,
          spawnPty: (command, env, cwd) => {
            child = spawn(command[0], command.slice(1), {
              cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            });
            child.stdout.on('data', onStdout);
            child.on('message', onMessage);
            child.once('close', onClose);
            return child;
          },
          onReady: () => controller.abort(primary),
          terminateTarget: async target => {
            if (wrapperFirst) await new Promise<void>(resolve => setImmediate(resolve));
            gate.enter();
            try {
              child!.send!({ type: 'prompt', value: 'LATE_PROMPT>' }, error => {
                if (error) gate.settle({ kind: 'failed', error });
              });
            } catch (error) {
              gate.settle({ kind: 'failed', error });
            }
            return terminateAfterLatePromptGate(
              gate, 'worker', target, terminations, terminateExecutionTarget, true,
            );
          },
          terminateWrapper: async target => terminateAfterLatePromptGate(
            gate, 'wrapper', target, terminations,
          ),
        }).catch(error => error);
        expect(failure).toBeInstanceOf(ConfigRepairSessionError);
        result = (failure as ConfigRepairSessionError).result;
        expect(gate.settled).toEqual({ kind: 'observed' });
        expect(gate.entries).toBe(2);
        expect(gate.guardStarts).toBe(1);
        expect(result.execution.kind).toBe('gone');
        expect(result.wrapper.observation?.kind).toBe('gone');
        expect(terminations).toHaveLength(2);
        expect(terminations.every(fact => fact.outcome?.status === 'gone')).toBe(true);
        expect(result.stdout).toContain('LATE_PROMPT>');
      });
      caseFinished = true;
    } finally {
      gate.finish();
      child?.stdout.off('data', onStdout);
      child?.off('message', onMessage);
      child?.off('close', onClose);
      expect(gate.guardActive).toBe(false);
      await reapControlledSession(workspace, result);
      if (caseFinished) discardControlledWorkspace(workspace);
    }
  }

  it('2250 E03 shares one guard across worker-first and wrapper-first real sessions', async () => {
    await exerciseRealGateOrder(false);
    await exerciseRealGateOrder(true);
  });

  it('2250 E04 preserves sync async and forwarding faults while both branches terminate', async () => {
    for (const kind of ['sync', 'async', 'forward'] as const) {
      const original = new Error(`controlled E04 ${kind} send failure`);
      const gate = createLatePromptGate();
      gate.enter();
      gate.enter();
      gate.settle({ kind: 'failed', error: original });
      const facts: LatePromptTerminationFact[] = [];
      const terminate: typeof terminateExecutionTarget = async target =>
        indeterminateTermination(target, `controlled_${kind}_termination`);
      const settlements = await Promise.allSettled([
        terminateAfterLatePromptGate(gate, 'worker', fakeGateTarget(11), facts, terminate),
        terminateAfterLatePromptGate(gate, 'wrapper', fakeGateTarget(12), facts, terminate),
      ]);
      expect(settlements.map(item => item.status)).toEqual(['rejected', 'rejected']);
      for (const settlement of settlements) {
        if (settlement.status !== 'rejected') throw new Error('E04 branch unexpectedly fulfilled');
        expect(settlement.reason).toBe(original);
      }
      expect(facts).toHaveLength(2);
      expect(facts.every(fact => fact.outcome?.status === 'indeterminate')).toBe(true);
      expect(gate.guardStarts).toBe(1);
      gate.finish();
    }
  });

  it('2250 E05 makes guard expiry and early close finite failed outcomes', async () => {
    const expired = createLatePromptGate(CONTROLLED_GATE_TEST_TIMEOUT_MS);
    expired.enter();
    expect(await expired.promise).toMatchObject({ kind: 'failed' });
    expect(expired.guardActive).toBe(false);

    const closed = createLatePromptGate();
    closed.enter();
    const closeFault = new Error('controlled E05 early close');
    closed.settle({ kind: 'failed', error: closeFault });
    expect(await closed.promise).toEqual({ kind: 'failed', error: closeFault });
    expect(closed.guardActive).toBe(false);
  });

  it('2250 E06 aggregates gate and real L1 failures after both targets are gone', async () => {
    useIsolatedRunRoot();
    const children = [0, 1].map(() => spawn(process.execPath, [
      '-e', `setTimeout(() => {}, ${DETACHED_CHILD_LIFETIME_MS})`,
    ], { detached: true, stdio: 'ignore' }));
    const identities = children.map(child => {
      if (child.pid === undefined) throw new Error('E06 child has no PID');
      return { leaderPid: child.pid, processGroupId: child.pid };
    });
    const captures = identities.map(identity => {
      const capture = captureExecutionTarget(identity);
      if (capture.kind !== 'captured') throw new Error(`E06 capture failed: ${capture.kind}`);
      return capture;
    });
    const gateFault = new Error('controlled E06 gate failure');
    const terminationFaults = [new Error('controlled E06 worker L1 failure'), new Error('controlled E06 wrapper L1 failure')];
    const gate = createLatePromptGate();
    gate.settle({ kind: 'failed', error: gateFault });
    const facts: LatePromptTerminationFact[] = [];
    try {
      const settlements = await Promise.allSettled(captures.map((capture, index) =>
        terminateAfterLatePromptGate(
          gate, index === 0 ? 'worker' : 'wrapper', capture.target, facts,
          async (...args) => {
            const outcome = await terminateExecutionTarget(...args);
            throw Object.assign(terminationFaults[index], { outcome });
          },
        )));
      expect(settlements.map(item => item.status)).toEqual(['rejected', 'rejected']);
      for (const [index, settlement] of settlements.entries()) {
        if (settlement.status !== 'rejected') throw new Error('E06 termination unexpectedly fulfilled');
        expect(settlement.reason).toBeInstanceOf(AggregateError);
        expect(settlement.reason.errors).toContain(gateFault);
        expect(settlement.reason.errors).toContain(terminationFaults[index]);
      }
      expect(facts).toHaveLength(2);
      for (const fact of facts) {
        expect(fact.outcome?.status).toBe('gone');
        expect(terminationFaults).toContain(fact.error);
      }
      for (const identity of identities) expect(captureExecutionTarget(identity).kind).toBe('gone');
    } finally {
      gate.finish();
      for (const identity of identities) await reapIdentity(identity);
    }
  });

  it('2250 E07 retains late IPC and duplicate output facts without reentry', async () => {
    const gate = createLatePromptGate();
    gate.enter();
    gate.settle({ kind: 'observed' });
    const lateFault = new Error('controlled E07 late IPC failure');
    gate.settle({ kind: 'failed', error: lateFault });
    gate.settle({ kind: 'observed' });
    gate.enter();
    gate.finish();
    expect(await gate.promise).toEqual({ kind: 'observed' });
    expect(gate.facts).toEqual([
      { kind: 'observed' }, { kind: 'failed', error: lateFault }, { kind: 'observed' },
    ]);
    expect(gate.entries).toBe(2);
    expect(gate.guardStarts).toBe(1);
    expect(gate.guardActive).toBe(false);
  });

  it.each(['startup', 'answer'] as const)('2250 E08 cancels the actual V05 watchdog on %s path', async scenario => {
    const completed = await runPendingAnswerSession({
      scenario,
      watchdogTimeoutMs: scenario === 'startup'
        ? CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS : CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS,
      observationDelayMs: scenario === 'startup'
        ? CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS * 2 : CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS * 2,
    });
    expect(completed.result.execution.kind).toBe(scenario === 'startup' ? 'not_started' : 'gone');
    expect(completed.writes).toBe(0);
    expect(completed.watchdogActive).toBe(false);
    expect(completed.watchdogEvents.filter(event => event.action === 'registered')).toHaveLength(1);
    expect(completed.watchdogEvents.filter(event => event.action === 'cancelled')).toHaveLength(1);
    expect(completed.watchdogEvents.filter(event => event.action === 'delivered')).toHaveLength(0);
  });
});

function fakeGateTarget(leaderPid: number): Parameters<typeof terminateExecutionTarget>[0] {
  return { version: 1, leaderPid, processGroupId: leaderPid, leaderStartTime: 'controlled-E-gate' };
}


describe('Phase 2250 F final execution observation regressions', () => {
  async function runObservedSession(
    overrides: Partial<SessionOptions>,
    confirm: (failure: ConfigRepairSessionError, primary: Error) => void | Promise<void>,
  ): Promise<void> {
    useIsolatedRunRoot();
    const workspace = createConfigRepairWorkspace('http://127.0.0.1:1/v1');
    const controller = new AbortController();
    const primary = new Error('controlled F final observation stop');
    let result: ConfigRepairSessionResult | undefined;
    let confirmed = false;
    let original: unknown;
    try {
      const failure = await runConfigRepairSession(workspace, [], [], controller.signal, false, {
        mode: 'finite', lifetimeMs: 30_000,
        onReady: () => controller.abort(primary),
        ...overrides,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(ConfigRepairSessionError);
      result = (failure as ConfigRepairSessionError).result;
      await confirm(failure as ConfigRepairSessionError, primary);
      confirmed = true;
    } catch (error) {
      original = error;
      throw error;
    } finally {
      if (result) {
        try {
          await reapControlledSession(workspace, result);
          if (confirmed) discardControlledWorkspace(workspace);
        } catch (cleanup) {
          if (original !== undefined) {
            throw new AggregateError([original, cleanup], 'F case and independent reaping failed', { cause: original });
          }
          throw cleanup;
        }
      }
    }
  }

  it('2250 F01 refreshes an early alive wrapper observation after real late termination', async () => {
    let realTermination!: Promise<Awaited<ReturnType<typeof terminateExecutionTarget>>>;
    let realTerminationError: unknown;
    let earlyKind: string | undefined;
    await runObservedSession({
      terminateWrapper: async target => {
        earlyKind = observeExecutionTarget(target).kind;
        realTermination = new Promise<void>(resolve => setImmediate(resolve))
          .then(() => terminateExecutionTarget(target, 'caller_requested'));
        realTermination.catch(error => { realTerminationError = error; });
        return indeterminateTermination(target, 'controlled_F01_early_return');
      },
    }, async (failure, primary) => {
      expect(failure.cause).toBe(primary);
      await realTermination;
      expect(realTerminationError).toBeUndefined();
      const result = failure.result;
      expect(earlyKind).toBe('alive');
      expect(result.wrapper.observation?.kind).toBe('gone');
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.execution.observation?.kind).toBe('gone');
      const observations = result.attempts.filter(attempt =>
        attempt.resource === 'wrapper' && ['observe', 'final_observe'].includes(attempt.operation));
      expect(observations.some(attempt =>
        attempt.operation === 'observe' && (attempt.outcome as { kind?: string }).kind === 'alive')).toBe(true);
      expect(observations.at(-1)).toMatchObject({ operation: 'final_observe', outcome: { kind: 'gone' } });
      const target = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      expect(target).toBeDefined();
      expect(observeExecutionTarget(target!).kind).toBe('gone');
      expect(fs.readFileSync(result.evidencePath, 'utf8')).toContain('final_observe');
    });
  });

  it('2250 F02 does not replace a final alive wrapper group with closed handle evidence', async () => {
    await runObservedSession({
      observeWrapper: target => {
        const actual = observeExecutionTarget(target);
        return actual.kind === 'gone'
          ? { kind: 'alive', target, evidence: actual.evidence }
          : actual;
      },
    }, failure => {
      const result = failure.result;
      expect(result.wrapper.close.kind).toBe('closed');
      expect(result.wrapper.observation?.kind).toBe('alive');
      expect(result.execution.observation?.kind).toBe('gone');
      expect(failure.message).toContain('wrapper execution group is not confirmed gone');
      const target = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it('2250 F03 drops an early gone wrapper observation when final observation throws', async () => {
    const fault = new Error('controlled F03 final wrapper observation EIO');
    let earlyGoneObserved = false;
    let terminated = false;
    await runObservedSession({
      terminateWrapper: async (target, reason) => {
        const result = await terminateExecutionTarget(target, reason);
        // A termination receipt can still be indeterminate while the real group
        // exits. Establish F03's early-gone precondition before disposeWrapper
        // performs its next observation; final_observe alone injects the fault.
        await vi.waitFor(() => {
          expect(observeExecutionTarget(target).kind).toBe('gone');
        }, { timeout: EXIT_WAIT_TIMEOUT_MS, interval: EXIT_POLL_MS });
        terminated = true;
        return result;
      },
      observeWrapper: (target, operation) => {
        if (operation === 'final_observe') throw fault;
        const actual = observeExecutionTarget(target);
        if (actual.kind === 'gone') earlyGoneObserved = true;
        return actual;
      },
    }, failure => {
      const result = failure.result;
      expect(terminated).toBe(true);
      expect(earlyGoneObserved).toBe(true);
      expect(result.wrapper.observation).toBeUndefined();
      expect(result.errors).toContainEqual({ operation: 'wrapper.final_observe', error: fault });
      expect(result.attempts.some(attempt => attempt.resource === 'wrapper'
        && attempt.operation === 'observe' && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
      expect(failure.message).toContain('wrapper execution group is not confirmed gone');
      const target = result.wrapper.capture && 'target' in result.wrapper.capture
        ? result.wrapper.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it('2250 F04 preserves a final unknown wrapper observation and its reason', async () => {
    let finalCalls = 0;
    await runObservedSession({
      observeWrapper: (target, operation) => {
        const actual = observeExecutionTarget(target);
        if (operation === 'final_observe') {
          finalCalls += 1;
          return { kind: 'unknown', reason: 'controlled_F04_final_unknown', target, evidence: actual.evidence };
        }
        return actual;
      },
    }, failure => {
      expect(finalCalls).toBe(1);
      expect(failure.result.wrapper.observation).toMatchObject({
        kind: 'unknown', reason: 'controlled_F04_final_unknown',
      });
      expect(failure.message).toContain('wrapper execution group is not confirmed gone');
      const target = failure.result.wrapper.capture && 'target' in failure.result.wrapper.capture
        ? failure.result.wrapper.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it.each(['unknown', 'throw'] as const)('2250 F05 does not reuse early worker gone for final %s', async outcome => {
    const fault = new Error('controlled F05 final worker observation EIO');
    let goneCalls = 0;
    await runObservedSession({
      observeTarget: target => {
        const actual = observeExecutionTarget(target);
        if (actual.kind === 'gone') {
          goneCalls += 1;
          if (goneCalls > 1) {
            if (outcome === 'throw') throw fault;
            return { kind: 'unknown', reason: 'controlled_F05_final_unknown', target, evidence: actual.evidence };
          }
        }
        return actual;
      },
    }, failure => {
      expect(goneCalls).toBeGreaterThan(1);
      expect(failure.result.execution.kind).toBe('unconfirmed');
      if (outcome === 'unknown') {
        expect(failure.result.execution.observation).toMatchObject({
          kind: 'unknown', reason: 'controlled_F05_final_unknown',
        });
      } else {
        expect(failure.result.execution.observation).toBeUndefined();
        expect(failure.result.errors).toContainEqual({ operation: 'worker_group.final_observe', error: fault });
      }
      expect(failure.message).toContain('execution group is not confirmed gone');
      const target = failure.result.execution.capture && 'target' in failure.result.execution.capture
        ? failure.result.execution.capture.target : undefined;
      expect(observeExecutionTarget(target!).kind).toBe('gone');
    });
  });

  it('2250 F06 retains wrapper close timeout even when final group observation is gone', async () => {
    await runObservedSession({
      mode: 'hold-wrapper',
      wrapperCloseTimeoutMs: DELIBERATE_CLOSE_TIMEOUT_MS,
      spawnPty: spawnControlledWrapper,
      terminateWrapper: async target => indeterminateTermination(target, 'controlled_F06_close_timeout'),
      observeWrapper: target => {
        const actual = observeExecutionTarget(target);
        return { kind: 'gone', reason: 'absent', target, evidence: actual.evidence };
      },
    }, failure => {
      const result = failure.result;
      expect(result.wrapper.observation?.kind).toBe('gone');
      expect(result.wrapper.close).toMatchObject({ kind: 'unconfirmed', reason: 'deadline' });
      expect(Object.values(result.streams).every(stream => stream.close.kind === 'closed')).toBe(true);
      expect(failure.message).toContain('wrapper close is not confirmed');
    });
  });

  it('2250 F07 preserves stop ordering termination counts and final output', async () => {
    const later = new Error('controlled F07 later wrapper error');
    let child: ReturnType<typeof spawn> | undefined;
    let workerTerminations = 0;
    let wrapperTerminations = 0;
    await runObservedSession({
      mode: 'final-output',
      spawnPty: (command, env, cwd) => {
        child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });
        child.stdout.prependOnceListener('data', () => child?.emit('error', later));
        return child;
      },
      terminateTarget: async (...args) => {
        workerTerminations += 1;
        return terminateExecutionTarget(...args);
      },
      terminateWrapper: async (...args) => {
        wrapperTerminations += 1;
        return terminateExecutionTarget(...args);
      },
    }, (failure, primary) => {
      expect(failure.result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(failure.result.laterStops).toContainEqual({ reason: 'PTY wrapper emitted error', cause: later });
      expect(failure.result.stdout).toContain('FINAL_STDOUT_SENTINEL');
      expect(failure.result.stderr).toContain('FINAL_STDERR_SENTINEL');
      expect(failure.result.execution.observation?.kind).toBe('gone');
      expect(failure.result.wrapper.observation?.kind).toBe('gone');
      expect(workerTerminations).toBe(1);
      expect(wrapperTerminations).toBe(1);
      expect(fs.readFileSync(failure.result.evidencePath, 'utf8')).toContain('FINAL_STDOUT_SENTINEL');
    });
  });

  it('2250 F08 records fresh gone observations through the default real L1 path', async () => {
    await runObservedSession({}, (failure, primary) => {
      expect(failure.cause).toBe(primary);
      expect(failure.result.firstStop).toEqual({ reason: 'session cancelled by caller', cause: primary });
      expect(failure.result.execution.observation?.kind).toBe('gone');
      expect(failure.result.wrapper.observation?.kind).toBe('gone');
      expect(failure.result.attempts.some(attempt =>
        attempt.resource === 'worker_group' && attempt.operation === 'final_observe'
        && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
      expect(failure.result.attempts.some(attempt =>
        attempt.resource === 'wrapper' && attempt.operation === 'final_observe'
        && (attempt.outcome as { kind?: string }).kind === 'gone')).toBe(true);
    });
  });
});
