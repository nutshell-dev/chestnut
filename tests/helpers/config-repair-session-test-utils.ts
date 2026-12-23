import { expect, vi } from 'vitest';
import fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { STALE_AGE_MS } from '../../.config/vitest-global-setup.js';
import {
  ConfigRepairSessionError,
  createConfigRepairWorkspace,
  finishConfigRepairCase,
  runConfigRepairSession,
  type ConfigRepairServer,
  type ConfigRepairSessionResult,
  type ConfigRepairWorkspace,
  type SessionOptions,
} from './config-repair-session.js';
import {
  captureExecutionTarget,
  terminateExecutionTarget,
} from '../../src/foundation/process-exec/index.js';
import type { RetentionScope } from '../utils/resource-retention.js';
import { createScopedTempDirSync, untrackTempDir } from '../utils/temp.js';
import { externalGlobalSetupModuleUrl } from '../utils/external-global-setup.js';

export const EXIT_WAIT_TIMEOUT_MS = 5_000;
export const SESSION_TIMEOUT_TEST_MS = 1_000;
export const EXIT_POLL_MS = 10;
const HTTP_REQUEST_WAIT_TIMEOUT_MS = 5_000;
const HTTP_REQUEST_POLL_MS = 10;
const HTTP_PORT_REFUSED_TIMEOUT_MS = 1_000;
export const EXTERNAL_CONSUMER_TIMEOUT_MS = 10_000;
export const RECLAIM_STALE_AGE_MS = STALE_AGE_MS * 2;
// Finite lifetime for detached startup-error fixtures; independent cleanup must finish first.
export const DETACHED_CHILD_LIFETIME_MS = 30_000;
const LATE_PROMPT_GUARD_TIMEOUT_MS = 5_000;
const CONTROLLED_INPUT_GUARD_TIMEOUT_MS = 5_000;
export const CONTROLLED_GATE_TEST_TIMEOUT_MS = 20;
export const CONTROLLED_WATCHDOG_TEST_TIMEOUT_MS = 20;
// Armed from onReady after child startup, so 150ms covers IPC prompt echo without startup jitter.
export const CONTROLLED_ANSWER_WATCHDOG_TEST_TIMEOUT_MS = 150;
// Deliberately short budgets for cases whose sole expectation is hitting ready/close deadline expiry.
// Ready expiry still spawns a real child that writes worker-identity.json before timing out, so keep 800ms headroom.
export const DELIBERATE_READY_TIMEOUT_MS = 800;
export const DELIBERATE_CLOSE_TIMEOUT_MS = 300;
export type IsolatedHost = {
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

export const isolatedHosts: IsolatedHost[] = [];
const originalRunRoot = process.env.CHESTNUT_RUN_ROOT;

export function createIsolatedHost(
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

export function useIsolatedRunRoot(childName = 'run-root'): string {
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

export function finishIsolatedHosts(outcome: IsolatedHostOutcome): void {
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

export function createExternalRetentionFixture(): ExternalRetentionFixture {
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

export function createExternalIsolatedHost(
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

export function consumeExternalFixture(fixture: ExternalRetentionFixture): void {
  fs.rmSync(fixture.outerRoot, { recursive: true, force: true });
  untrackTempDir(fixture.outerRoot);
  fixture.retention.complete();
}

export function snapshotFiles(files: readonly string[]): ByteSnapshot {
  return files.map(file => {
    const bytes = fs.readFileSync(file);
    return { file, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

export function expectSnapshotUnchanged(snapshot: ByteSnapshot): void {
  for (const entry of snapshot) {
    const bytes = fs.readFileSync(entry.file);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.sha256);
    expect(bytes).toEqual(entry.bytes);
  }
}

export function createSessionEvidence(owned: IsolatedHost, label: string): ByteSnapshot {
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

export function runOuterTeardown(fixture: ExternalRetentionFixture) {
  const source = `
    import fs from 'node:fs';
    import { createRunRootTeardown } from ${JSON.stringify(externalGlobalSetupModuleUrl(fixture.outerRoot))};
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    await createRunRootTeardown(manifest)();
  `;
  return spawnSync(process.execPath, [
    '--input-type=module', '-e', source, fixture.manifestPath,
  ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
}

export function expectOuterPreserved(fixture: ExternalRetentionFixture, expectedReason?: string): void {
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
    '--input-type=module', '-e', source, path.dirname(fixture.outerRoot),
  ], { encoding: 'utf8', timeout: EXTERNAL_CONSUMER_TIMEOUT_MS });
  expect(reclaim.status, `${reclaim.stdout}\n${reclaim.stderr}`).toBe(0);
  expect(fs.existsSync(fixture.outerRoot)).toBe(true);
}

export function captureWithFailingRetentionAppend(outerRoot: string, operation: () => void): unknown {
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

export function httpFixtureDirs(runRoot: string): string[] {
  return fs.readdirSync(runRoot)
    .filter(name => name.startsWith('config-repair-http-'))
    .map(name => path.join(runRoot, name));
}

export function discardHttpFixtures(runRoot: string): void {
  const owned = isolatedHostForRunRoot(runRoot);
  for (const dir of httpFixtureDirs(runRoot)) registerDisposal(owned, dir);
}

export async function postJson(baseUrl: string, model: string): Promise<string> {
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

export function startHangingRequest(baseUrl: string): Promise<void> {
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

export async function waitForRequest(server: ConfigRepairServer): Promise<void> {
  const deadline = Date.now() + HTTP_REQUEST_WAIT_TIMEOUT_MS;
  while (server.requests.length === 0) {
    if (Date.now() >= deadline) throw new Error('HTTP fixture did not record the request');
    await new Promise<void>(resolve => setTimeout(resolve, HTTP_REQUEST_POLL_MS));
  }
}

export async function expectPortRefused(port: number): Promise<void> {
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

export async function reapIdentity(identity: { leaderPid: number; processGroupId: number }): Promise<void> {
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

export function indeterminateTermination(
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

export const spawnControlledWrapper: NonNullable<SessionOptions['spawnPty']> = (command, env, cwd) =>
  spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: 'pipe' });

export async function reapControlledSession(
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

export function discardControlledWorkspace(workspace: Pick<ConfigRepairWorkspace, 'root' | 'home'>): void {
  const owned = isolatedHostForPath(workspace.root);
  for (const dir of [workspace.root, workspace.home]) registerDisposal(owned, dir);
}

type RecordSession = (result: ConfigRepairSessionResult) => void;
export type SessionAction = () => void | Promise<void>;

export async function captureSessionFailure(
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

export async function expectRejectedSession(
  start: () => Promise<ConfigRepairSessionResult>,
  remember: RecordSession,
): Promise<ConfigRepairSessionError> {
  const failure = await captureSessionFailure(start, remember);
  if (!(failure instanceof ConfigRepairSessionError)) throw failure;
  return failure;
}

export async function finishSessionChecks(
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

export async function checkControlledSession(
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

export async function checkFinishedSession(
  workspace: ConfigRepairWorkspace,
  run: (remember: RecordSession) => Promise<void>,
  afterCase: readonly SessionAction[] = [],
  scenario: 'session' | 'startup' = 'session',
): Promise<void> {
  let captured: ConfigRepairSessionResult | undefined;
  await finishSessionChecks(
    () => finishConfigRepairCase(workspace, () => run(value => { captured = value; })),
    [...afterCase, async () => {
      if (scenario === 'startup' && captured?.execution.kind === 'not_started') return;
      await reapControlledSession(workspace, captured);
    }],
  );
  discardControlledWorkspace(workspace);
}

export async function waitForExitFile(filePath: string): Promise<void> {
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

export function createSessionTimerController(logPath: string) {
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

export type LatePromptTerminationFact = Readonly<{
  role: 'worker' | 'wrapper';
  target: Parameters<typeof terminateExecutionTarget>[0];
  outcome?: Awaited<ReturnType<typeof terminateExecutionTarget>>;
  error?: unknown;
}>;

export function createLatePromptGate(timeoutMs = LATE_PROMPT_GUARD_TIMEOUT_MS) {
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

export async function terminateAfterLatePromptGate(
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

export function writeLatePromptGateEvidence(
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

export async function runPendingAnswerSession(options: {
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
  await checkFinishedSession(workspace, async remember => {
    const watchdogCause = new Error('controlled prompt did not register an answer before the guard deadline');
    const armWatchdog = (): void => {
      recordWatchdog({ action: 'registered', reason: 'create' });
      watchdog = setTimeout(() => {
        recordWatchdog({ action: 'delivered', reason: 'deadline' });
        controller.abort(watchdogCause);
      }, options.watchdogTimeoutMs ?? CONTROLLED_INPUT_GUARD_TIMEOUT_MS);
    };
    const start = () => runConfigRepairSession(workspace, [], [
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
        if (options.scenario === 'answer') armWatchdog();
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
    });
    let observed: ConfigRepairSessionError | undefined;
    await finishSessionChecks(async () => {
      if (options.scenario === 'startup') armWatchdog();
      observed = await expectRejectedSession(start, remember);
    }, [() => cancelWatchdog('finally')]);
    if (!observed) throw new Error('Missing controlled watchdog outcome');
    const failure = observed;
    const result = failure.result;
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
  }, [], options.scenario);
  return summary!;
}

export function resetIsolatedRunRoot(): void {
  if (originalRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
  else process.env.CHESTNUT_RUN_ROOT = originalRunRoot;
}

export async function runUnknownSession(workspace: ConfigRepairWorkspace, label: string) {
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
