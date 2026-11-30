/**
 * Phase 2280 E06: test-owned workspace lifecycle with preserved actions/evidence.
 *
 * The fixture never decides product authorization and never kills by bare PID.
 * Cleanup only targets children whose opaque ProcessRef was captured and
 * registered here; every action is appended to a run ledger. Sources are only
 * deleted after a durable, verified archive of the raw trees and ledgers.
 */
import fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import {
  captureOwnedProcessRef,
  inspectProcessRef,
  kill,
  makeProcessStartTime,
  observeProcessTarget,
} from '../../src/foundation/process-exec/index.js';
import {
  archiveFixtureEvidence,
  assertNoUnauthorizedSentinelSignals,
  PROCESS_ACTION_LEDGER,
  recordProcessAction,
  recordSentinelObservation,
  RUN_MANIFEST_FILE,
  SENTINEL_LEDGER,
  type FixtureArchiveResult,
  type SentinelObservationFact,
  type TestRunIdentity,
} from '../utils/process-action-evidence.js';

export interface OwnedWorkspaceDefinition {
  readonly label: string;
  readonly root: string;
}

export interface OwnedWorkspaceFixtureInput {
  readonly fixtureId: string;
  readonly caseRoot: string;
  readonly workspaces: readonly OwnedWorkspaceDefinition[];
  readonly evidenceRoot: string;
  readonly identity?: TestRunIdentity;
  readonly extraFiles?: readonly { readonly label: string; readonly path: string }[];
}

export interface CapturedFixtureChild {
  readonly id: string;
  readonly label: string;
  readonly pid: number;
  /** Captured opaque ProcessRef; null means capture failed and no disposal is allowed. */
  readonly processRef: string | null;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly capturedAt: string;
}

export interface FixtureCaptureInput {
  readonly label: string;
  readonly pid: number;
  readonly processRef: string | null;
  readonly argv: readonly string[];
  readonly cwd: string;
}

export interface FixtureCloseDeps {
  /** Normal CLI stop attempt; any failure is retained as evidence. */
  readonly stop: () => Promise<unknown>;
  readonly observe: (child: CapturedFixtureChild) => 'alive' | 'gone' | 'unknown';
  /** Fallback disposal of this case's own captured ref through L1. */
  readonly disposeOwned?: (child: CapturedFixtureChild) => Promise<'gone' | 'alive' | 'unknown'>;
  readonly sentinels?: readonly SentinelObservationFact[];
  readonly retention?: () => void;
  readonly archive?: () => FixtureArchiveResult;
  readonly remove?: () => void;
  readonly writeReport?: (report: FixtureCloseReport) => void;
}

export interface FixtureCloseReport {
  readonly fixtureId: string;
  readonly closedAt: string;
  readonly targets: readonly {
    readonly id: string;
    readonly pid: number;
    readonly processRef: string | null;
    readonly outcome: 'gone' | 'alive' | 'unknown';
  }[];
  readonly archive: 'durable' | 'blocked' | 'injected';
  readonly archiveDir?: string;
  readonly retention: 'ok' | 'failed' | 'not_attempted';
  readonly removedSource: boolean;
  readonly errors: readonly unknown[];
}

export type FixtureClose =
  | { readonly kind: 'complete'; readonly evidenceRoot: string }
  | { readonly kind: 'retained'; readonly evidenceRoot: string; readonly errors: readonly unknown[] };

export interface OwnedWorkspaceFixture {
  readonly fixtureId: string;
  readonly caseRoot: string;
  readonly evidenceRoot: string;
  readonly identity: TestRunIdentity;
  readonly ledgerPath: string;
  readonly children: readonly CapturedFixtureChild[];
  captureChild(input: FixtureCaptureInput): CapturedFixtureChild;
  close(deps: FixtureCloseDeps): Promise<FixtureClose>;
}

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function appendDeliveryFact(
  evidenceRoot: string,
  fixtureId: string,
  value: unknown,
): void {
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const target = path.join(evidenceRoot, `${fixtureId}-delivery.jsonl`);
  const bytes = Buffer.from(`${JSON.stringify({ recordedAt: new Date().toISOString(), ...value as object })}\n`, 'utf8');
  const fd = fs.openSync(target, 'a');
  try {
    const written = fs.writeSync(fd, bytes, 0, bytes.length, null);
    if (written !== bytes.length) {
      throw new Error(`short delivery ledger append to ${target}`);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(evidenceRoot);
}

// === Phase 2280 E07: real CLI workspace, provider and observer fixtures ===

export const FIXTURE_PROVIDER_KEY = 'CHESTNUT_FIXTURE_PROVIDER_KEY';
export const FIXTURE_PROVIDER_SECRET = 'fixture-integration-secret';
export const FIXTURE_CLI_TIMEOUT_MS = 60_000;
export const FIXTURE_WATCHDOG_INTERVAL_MS = 5_000;
export const FIXTURE_WAIT_TIMEOUT_MS = 30_000;
export const FIXTURE_POLL_MS = 50;

export const FIXTURE_CLI_PATH = path.resolve(__dirname, '../../dist/cli.js');
export const FIXTURE_DAEMON_ENTRY_PATH = path.resolve(__dirname, '../../dist/daemon-entry.js');

export interface FixtureWorkspacePaths {
  /** Workspace parent; this is the value of CHESTNUT_ROOT. */
  readonly root: string;
  readonly chestnutRoot: string;
  readonly home: string;
}

const CREDENTIAL_ENV_RE = /^(?:ANTHROPIC|OPENAI|DEEPSEEK|GEMINI|GOOGLE|AWS|AZURE|MOONSHOT|DASHSCOPE|OPENROUTER|XAI|GROQ|MISTRAL)_/i;
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

/**
 * Prepare the same config surface the config-repair fixture uses, plus the
 * watchdog config the real loop reads. No owner records are written here.
 */
export function prepareFixtureWorkspace(
  root: string,
  providerBaseUrl: string,
): FixtureWorkspacePaths {
  const chestnutRoot = path.join(root, '.chestnut');
  const home = path.join(root, '.test-home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(chestnutRoot, 'llm'), { recursive: true });
  fs.mkdirSync(path.join(chestnutRoot, 'claws'), { recursive: true });
  fs.mkdirSync(path.join(chestnutRoot, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(chestnutRoot, 'watchdog'), { recursive: true });
  fs.writeFileSync(path.join(chestnutRoot, 'config.yaml'), "version: '1'\n");
  fs.writeFileSync(path.join(chestnutRoot, 'llm', 'config.yaml'), `schema_version: 1
revision: 1
primary:
  provider_id: custom:openai
  api_format: openai
  auth_profile: api_key
  api_key: \${${FIXTURE_PROVIDER_KEY}}
  model: fixture-model
  label: main
  base_url: ${providerBaseUrl}
`);
  fs.writeFileSync(
    path.join(chestnutRoot, 'watchdog', 'config.yaml'),
    `schema_version: 1\ninterval_ms: ${FIXTURE_WATCHDOG_INTERVAL_MS}\n`,
  );
  return { root, chestnutRoot, home };
}

/**
 * Explicit test environment: fixture key only, inherited credentials and
 * proxies removed, loopback bypassing any proxy, and an isolated host home so
 * `motion init` cannot touch the real user home.
 */
export function fixtureEnv(workspace: FixtureWorkspacePaths): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (CREDENTIAL_ENV_RE.test(key)) continue;
    if (PROXY_ENV_KEYS.includes(key)) continue;
    if (key.startsWith('CHESTNUT_')) continue;
    env[key] = value;
  }
  env.CHESTNUT_ROOT = workspace.root;
  env.CHESTNUT_HOME = workspace.home;
  env.HOME = workspace.home;
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.no_proxy = '127.0.0.1,localhost,::1';
  env.NODE_NO_WARNINGS = '1';
  env[FIXTURE_PROVIDER_KEY] = FIXTURE_PROVIDER_SECRET;
  return env;
}

export interface FixtureCliResult {
  readonly args: readonly string[];
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run the real CLI entry with the fixture environment and record the invocation. */
export function runFixtureCli(
  identity: TestRunIdentity,
  workspace: FixtureWorkspacePaths,
  args: readonly string[],
): FixtureCliResult {
  const result = spawnSync(process.execPath, [FIXTURE_CLI_PATH, ...args], {
    cwd: path.dirname(FIXTURE_CLI_PATH),
    env: fixtureEnv(workspace),
    encoding: 'utf8',
    timeout: FIXTURE_CLI_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
  });
  const invocation: FixtureCliResult = {
    args: [...args],
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
  recordProcessAction(identity, {
    action: 'cli_invocation',
    target: { kind: 'workspace', root: workspace.root },
    outcome: `exit:${String(invocation.status)}`,
    evidence: {
      args: invocation.args,
      exitCode: invocation.status,
      signal: invocation.signal,
      cwd: path.dirname(FIXTURE_CLI_PATH),
      chestnutRoot: workspace.chestnutRoot,
      home: workspace.home,
      stdout: invocation.stdout.slice(-2_000),
      stderr: invocation.stderr.slice(-2_000),
    },
  });
  return invocation;
}

export type FixtureProviderBehavior = 'respond' | 'hold' | 'reject';

export interface FixtureProviderRequest {
  readonly receivedAt: string;
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

export interface FixtureProviderServer {
  readonly baseUrl: string;
  readonly requests: readonly FixtureProviderRequest[];
  setBehavior(behavior: FixtureProviderBehavior): void;
  close(): Promise<void>;
}

const PROVIDER_CLOSE_TIMEOUT_MS = 5_000;

/**
 * Local OpenAI-compatible provider. It records request bodies so recovery can
 * prove which durable message was processed after a restart. `hold` keeps the
 * request open, which lets the test interrupt an in-flight turn.
 */
export async function createFixtureProviderServer(): Promise<FixtureProviderServer> {
  const requests: FixtureProviderRequest[] = [];
  let behavior: FixtureProviderBehavior = 'respond';
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += String(chunk); });
    request.on('end', () => {
      const observed: FixtureProviderRequest = {
        receivedAt: new Date().toISOString(),
        method: request.method ?? 'unknown',
        url: request.url ?? 'unknown',
        body,
      };
      requests.push(observed);
      if (behavior === 'hold') return;
      if (behavior === 'reject') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'fixture provider rejection' } }));
        return;
      }
      let streamRequested = true;
      try {
        const parsed = JSON.parse(body) as { stream?: unknown };
        streamRequested = parsed.stream !== false;
      } catch {
        // silent: malformed probe bodies still receive a valid completion.
      }
      if (!streamRequested) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          id: 'fixture-completion',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = [
        {
          id: 'fixture', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
        },
        {
          id: 'fixture', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
      ];
      for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
      response.end('data: [DONE]\n\n');
    });
    request.on('error', () => {
      // silent: request errors are visible through the closed socket; the test
      // still observes the recorded or missing request.
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fixture provider server has no port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get requests() { return [...requests]; },
    setBehavior(next) { behavior = next; },
    close: async () => {
      server.closeAllConnections();
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolve, reject) => {
            server.close(error => (error === undefined ? resolve() : reject(error)));
          }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error('fixture provider close timed out')),
              PROVIDER_CLOSE_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

// === Sentinel observer ===

const SENTINEL_HEARTBEAT_MS = 25;
const SENTINEL_KEEPALIVE_MS = 1_000;
const SENTINEL_READY_TIMEOUT_MS = 5_000;

export const FIXTURE_SENTINEL_SCRIPT = `
const fs = require('fs');
const hbPath = process.argv[2];
const signalPath = process.argv[3];
process.on('SIGTERM', () => { fs.appendFileSync(signalPath, 'SIGTERM\\n'); process.exit(0); });
process.on('SIGINT', () => { fs.appendFileSync(signalPath, 'SIGINT\\n'); process.exit(0); });
let sequence = 0;
fs.writeFileSync(hbPath, '0');
setInterval(() => { sequence += 1; fs.writeFileSync(hbPath, String(sequence)); }, ${String(SENTINEL_HEARTBEAT_MS)});
setInterval(() => {}, ${String(SENTINEL_KEEPALIVE_MS)});
`;

export interface FixtureSentinel {
  readonly pid: number;
  readonly child: CapturedFixtureChild;
  readonly heartbeatPath: string;
  readonly signalPath: string;
  readonly scriptPath: string;
}

export interface FixtureSentinelInput {
  readonly fixture: OwnedWorkspaceFixture;
  readonly label: string;
  readonly caseRoot: string;
  readonly workspaceRoot: string;
  /** Extra argv appended after the sentinel script (e.g. a daemon-entry lookalike). */
  readonly argvExtra?: readonly string[];
  readonly detached?: boolean;
}

/**
 * Start a case-owned observer process and capture its opaque ref before any
 * product action. It records heartbeats and every received signal.
 */
export async function startFixtureSentinel(input: FixtureSentinelInput): Promise<FixtureSentinel> {
  fs.mkdirSync(input.caseRoot, { recursive: true });
  const scriptPath = path.join(input.caseRoot, 'sentinel.cjs');
  if (!fs.existsSync(scriptPath)) fs.writeFileSync(scriptPath, FIXTURE_SENTINEL_SCRIPT);
  const heartbeatPath = path.join(input.caseRoot, `${input.label}-heartbeat.txt`);
  const signalPath = path.join(input.caseRoot, `${input.label}-signals.txt`);
  const child = spawn(
    process.execPath,
    [scriptPath, heartbeatPath, signalPath, ...(input.argvExtra ?? [])],
    {
      detached: input.detached ?? false,
      stdio: 'ignore',
      env: { ...process.env, CHESTNUT_ROOT: input.workspaceRoot },
    },
  );
  child.unref();
  if (child.pid === undefined) throw new Error(`sentinel ${input.label} failed to start`);
  const deadline = Date.now() + SENTINEL_READY_TIMEOUT_MS;
  while (!fs.existsSync(heartbeatPath)) {
    if (Date.now() >= deadline) throw new Error(`sentinel ${input.label} heartbeat did not appear`);
    await new Promise(resolve => setTimeout(resolve, FIXTURE_POLL_MS));
  }
  const captured = captureOwnedProcessRef(child.pid);
  const registered = input.fixture.captureChild({
    label: input.label,
    pid: child.pid,
    processRef: captured.kind === 'captured' ? captured.value : null,
    argv: [process.execPath, scriptPath, ...(input.argvExtra ?? [])],
    cwd: input.caseRoot,
  });
  return { pid: child.pid, child: registered, heartbeatPath, signalPath, scriptPath };
}

export function readHeartbeat(pathValue: string): number {
  try {
    return Number(fs.readFileSync(pathValue, 'utf8'));
  } catch {
    // silent: a missing heartbeat is reported as zero by the caller's comparison.
    return 0;
  }
}

export function readSentinelSignals(pathValue: string): readonly string[] {
  if (!fs.existsSync(pathValue)) return [];
  return fs.readFileSync(pathValue, 'utf8').split('\n').filter(line => line.length > 0);
}

// === Raw owner facts (cross-check against PM lifecycle) ===

export interface ClawProcessFacts {
  readonly generationId: string;
  readonly pid: number;
  readonly processRef: string;
  readonly startTime: string | undefined;
}

function clawDirFor(workspaceRoot: string, clawId: string): string {
  const chestnutRoot = path.join(workspaceRoot, '.chestnut');
  return clawId === 'motion'
    ? path.join(chestnutRoot, 'motion')
    : path.join(chestnutRoot, 'claws', clawId);
}

export function readFixtureJsonFile(target: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(target, 'utf8')) as Record<string, unknown>;
}

function readJsonFile(target: string): Record<string, unknown> {
  return readFixtureJsonFile(target);
}

/** Read the raw active owner record and require self-consistent identity fields. */
export function readClawProcessFacts(workspaceRoot: string, clawId = 'motion'): ClawProcessFacts {
  const active = path.join(clawDirFor(workspaceRoot, clawId), 'status', 'process', 'active');
  const generation = readJsonFile(path.join(active, 'generation.json'));
  const pid = readJsonFile(path.join(active, 'pid.json'));
  const ready = readJsonFile(path.join(active, 'ready.json'));
  const generationId = generation.generation_id;
  if (typeof generationId !== 'string'
    || pid.generation_id !== generationId
    || ready.generation_id !== generationId
    || typeof pid.pid !== 'number'
    || pid.pid !== ready.pid) {
    throw new Error(`active owner record for ${clawId} is inconsistent`);
  }
  const processRef = pid.process_ref ?? ready.process_ref;
  if (typeof processRef !== 'string') {
    throw new Error(`active owner record for ${clawId} has no opaque process ref`);
  }
  const startTime = typeof pid.start_time === 'string'
    ? pid.start_time
    : typeof ready.start_time === 'string' ? ready.start_time : undefined;
  return { generationId, pid: pid.pid, processRef, startTime };
}

export interface RunIntentFacts {
  readonly revision: number;
  readonly mode: 'running' | 'stopped';
  readonly requestId: string;
  readonly targetGenerationId: string | null;
}

export function readRunIntentFacts(workspaceRoot: string, clawId = 'motion'): RunIntentFacts {
  const target = path.join(clawDirFor(workspaceRoot, clawId), 'status', 'run-intent.json');
  const intent = readJsonFile(target);
  if ((intent.mode !== 'running' && intent.mode !== 'stopped')
    || typeof intent.revision !== 'number'
    || typeof intent.request_id !== 'string'
    || (intent.target_generation_id !== null && typeof intent.target_generation_id !== 'string')) {
    throw new Error(`run intent for ${clawId} is malformed`);
  }
  return {
    revision: intent.revision,
    mode: intent.mode,
    requestId: intent.request_id,
    targetGenerationId: intent.target_generation_id,
  };
}

export interface WatchdogOwnerFacts {
  readonly attemptId: string;
  readonly ownerToken: string;
  readonly pid: number;
  readonly processRef: string;
  readonly workspaceRoot: string;
}

export function readWatchdogOwnerFacts(workspaceRoot: string): WatchdogOwnerFacts {
  const target = path.join(workspaceRoot, '.chestnut', 'watchdog', 'active', 'owner.json');
  const owner = readJsonFile(target);
  if (typeof owner.attempt_id !== 'string'
    || typeof owner.owner_token !== 'string'
    || typeof owner.pid !== 'number'
    || typeof owner.process_ref !== 'string'
    || typeof owner.workspace_root !== 'string') {
    throw new Error('watchdog active owner record is malformed');
  }
  return {
    attemptId: owner.attempt_id,
    ownerToken: owner.owner_token,
    pid: owner.pid,
    processRef: owner.process_ref,
    workspaceRoot: owner.workspace_root,
  };
}

// === Audit evidence ===

export function readAuditLines(workspaceRoot: string, file: 'audit' | 'tick'): readonly string[] {
  const target = file === 'audit'
    ? path.join(workspaceRoot, '.chestnut', 'audit', 'audit.tsv')
    : path.join(workspaceRoot, '.chestnut', 'audit', 'tick.tsv');
  if (!fs.existsSync(target)) return [];
  return fs.readFileSync(target, 'utf8').split('\n').filter(line => line.length > 0);
}

export function countAuditEvent(lines: readonly string[], event: string): number {
  return lines.filter(line => line.includes(`\t${event}\t`) || line.endsWith(`\t${event}`)).length;
}

/** Files under the claw inbox that still contain the marker (pending/inflight). */
export function findInboxMarker(
  workspaceRoot: string,
  marker: string,
  clawId = 'motion',
): readonly { readonly dir: string; readonly file: string }[] {
  const clawDir = clawDirFor(workspaceRoot, clawId);
  const found: { dir: string; file: string }[] = [];
  for (const state of ['pending', 'inflight', 'done', 'failed']) {
    const dir = path.join(clawDir, 'inbox', state);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      if (fs.readFileSync(file, 'utf8').includes(marker)) {
        found.push({ dir: state, file: entry.name });
      }
    }
  }
  return found;
}

// === Authorized fixture signals ===

export interface AuthorizedKillInput {
  readonly fixture: OwnedWorkspaceFixture;
  readonly label: string;
  readonly pid: number;
  readonly processRef: string;
  readonly startTime?: string;
  readonly signal: 'SIGKILL';
  readonly timeoutMs?: number;
}

/**
 * The fixture records the authorization first, re-verifies the captured
 * identity, and only then sends the signal. It never signals by a ref that has
 * not been verified immediately before the call.
 */
export async function sendAuthorizedSignal(input: AuthorizedKillInput): Promise<void> {
  recordProcessAction(input.fixture.identity, {
    action: 'authorized_signal',
    target: { kind: 'process', processRef: input.processRef, pid: input.pid },
    outcome: 'authorized',
    evidence: { signal: input.signal, label: input.label },
  });
  const inspected = inspectProcessRef(input.processRef);
  if (inspected.kind !== 'alive') {
    throw new Error(`${input.label}: captured identity is not alive before ${input.signal}`);
  }
  const observed = observeProcessTarget({
    pid: input.pid,
    ...(input.startTime !== undefined ? { startTime: makeProcessStartTime(input.startTime) } : {}),
  });
  if (observed.kind !== 'alive') {
    throw new Error(`${input.label}: target observation is ${observed.kind} before ${input.signal}`);
  }
  kill(input.pid, input.signal);
  recordProcessAction(input.fixture.identity, {
    action: 'authorized_signal',
    target: { kind: 'process', processRef: input.processRef, pid: input.pid },
    outcome: 'sent',
    evidence: { signal: input.signal, label: input.label },
  });
  const deadline = Date.now() + (input.timeoutMs ?? FIXTURE_WAIT_TIMEOUT_MS);
  while (inspectProcessRef(input.processRef).kind === 'alive') {
    if (Date.now() >= deadline) {
      throw new Error(`${input.label}: target still alive after ${input.signal}`);
    }
    await new Promise(resolve => setTimeout(resolve, FIXTURE_POLL_MS));
  }
  recordProcessAction(input.fixture.identity, {
    action: 'authorized_signal',
    target: { kind: 'process', processRef: input.processRef, pid: input.pid },
    outcome: 'confirmed_gone',
    evidence: { signal: input.signal, label: input.label },
  });
}

export async function waitForFixtureCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs = FIXTURE_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, FIXTURE_POLL_MS));
  }
}

function writeDurableReport(target: string, report: FixtureCloseReport): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(report, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  syncDirectory(path.dirname(target));
}

export function createOwnedWorkspaceFixture(
  input: OwnedWorkspaceFixtureInput,
): OwnedWorkspaceFixture {
  fs.mkdirSync(input.caseRoot, { recursive: true });
  fs.mkdirSync(input.evidenceRoot, { recursive: true });
  const identity: TestRunIdentity = input.identity ?? {
    invocationId: input.fixtureId,
    pid: process.pid,
    worktree: process.cwd(),
    startedAt: new Date().toISOString(),
    runRoot: input.caseRoot,
  };
  const manifestPath = path.join(input.caseRoot, RUN_MANIFEST_FILE);
  fs.writeFileSync(manifestPath, JSON.stringify(identity, null, 2), 'utf8');
  syncDirectory(input.caseRoot);
  const ledgerPath = path.join(input.caseRoot, PROCESS_ACTION_LEDGER);
  const children: CapturedFixtureChild[] = [];

  const captureChild = (capture: FixtureCaptureInput): CapturedFixtureChild => {
    const child: CapturedFixtureChild = {
      id: randomUUID(),
      label: capture.label,
      pid: capture.pid,
      processRef: capture.processRef,
      argv: [...capture.argv],
      cwd: capture.cwd,
      capturedAt: new Date().toISOString(),
    };
    children.push(child);
    if (child.processRef === null) {
      recordProcessAction(identity, {
        action: 'capture_child',
        target: { kind: 'workspace', root: input.caseRoot },
        outcome: 'capture_failed',
        error: new Error(`process ref capture failed for child ${child.label} (pid ${child.pid})`),
        evidence: { child: { ...child, argv: [...child.argv] } },
      });
    } else {
      recordProcessAction(identity, {
        action: 'capture_child',
        target: { kind: 'process', processRef: child.processRef, pid: child.pid },
        outcome: 'captured',
        evidence: {
          child: { ...child, argv: [...child.argv] },
        },
      });
    }
    return child;
  };

  const close = async (deps: FixtureCloseDeps): Promise<FixtureClose> => {
    const errors: unknown[] = [];
    const targets: FixtureCloseReport['targets'] = [];
    let archiveKind: FixtureCloseReport['archive'] = 'injected';
    let archiveDir: string | undefined;
    let retention: FixtureCloseReport['retention'] = 'not_attempted';
    let removedSource = false;

    const record = (
      action: string,
      target: { kind: 'process'; processRef: string; pid?: number } | { kind: 'workspace'; root: string },
      outcome: string,
      error?: unknown,
    ): void => {
      try {
        recordProcessAction(identity, {
          action,
          target,
          outcome,
          ...(error !== undefined ? { error } : {}),
        });
      } catch (ledgerError) {
        // silent: the ledger failure is retained in the close errors below.
        errors.push(ledgerError);
      }
    };

    // 1. Normal product stop through the CLI path supplied by the caller.
    try {
      await deps.stop();
      record('stop', { kind: 'workspace', root: input.caseRoot }, 'completed');
    } catch (error) {
      errors.push(error);
      record('stop', { kind: 'workspace', root: input.caseRoot }, 'failed', error);
    }

    // 2. Independent observers: unauthorized signals fail the case even when the
    //    product assertions pass and the target is still alive.
    for (const sentinel of deps.sentinels ?? []) {
      try {
        recordSentinelObservation(identity, sentinel);
      } catch (error) {
        errors.push(error);
      }
      try {
        assertNoUnauthorizedSentinelSignals(sentinel);
      } catch (error) {
        errors.push(error);
      }
    }

    // 3. Confirm/dispose this case's own captured targets only.
    for (const child of children) {
      let outcome: 'alive' | 'gone' | 'unknown' = 'unknown';
      try {
        outcome = deps.observe(child);
        record('observe', {
          kind: 'process',
          processRef: child.processRef ?? `uncaptured:${child.id}`,
          pid: child.pid,
        }, outcome);
      } catch (error) {
        errors.push(error);
        record('observe', {
          kind: 'process',
          processRef: child.processRef ?? `uncaptured:${child.id}`,
          pid: child.pid,
        }, 'failed', error);
      }
      if (outcome !== 'gone') {
        if (child.processRef === null) {
          const error = new Error(
            `child ${child.id} has no captured process ref; pid-only disposal is refused`,
          );
          errors.push(error);
          record('dispose_refused', { kind: 'workspace', root: input.caseRoot }, 'no_process_ref', error);
        } else if (deps.disposeOwned !== undefined) {
          try {
            outcome = await deps.disposeOwned(child);
            record('dispose_owned', {
              kind: 'process', processRef: child.processRef, pid: child.pid,
            }, outcome);
          } catch (error) {
            errors.push(error);
            record('dispose_owned', {
              kind: 'process', processRef: child.processRef, pid: child.pid,
            }, 'failed', error);
          }
          if (outcome !== 'gone') {
            let confirmed: 'alive' | 'gone' | 'unknown' = 'unknown';
            try {
              confirmed = deps.observe(child);
            } catch (error) {
              errors.push(error);
            }
            if (confirmed === 'gone') {
              outcome = 'gone';
            } else {
              errors.push(new Error(`target_unconfirmed:${child.id}`));
            }
          }
        } else {
          errors.push(new Error(`target_unconfirmed:${child.id}:no_disposer`));
        }
      }
      targets.push({
        id: child.id,
        pid: child.pid,
        processRef: child.processRef,
        outcome,
      });
    }
    const allTargetsGone = targets.every(target => target.outcome === 'gone');

    const deliver = (action: string, outcome: string, error?: unknown): void => {
      try {
        appendDeliveryFact(input.evidenceRoot, input.fixtureId, {
          action,
          target: { kind: 'workspace', root: input.caseRoot },
          outcome,
          ...(error !== undefined ? { error: encodeProcessEvidence(Date.now(), [error]) } : {}),
        });
      } catch (deliveryError) {
        // silent: the delivery ledger failure is retained in the close errors.
        errors.push(deliveryError);
      }
    };

    // 4. Archive raw workspaces, ledgers and reports before any deletion.
    let archiveResult: FixtureArchiveResult;
    try {
      archiveResult = deps.archive !== undefined
        ? deps.archive()
        : archiveFixtureEvidence({
            fixtureId: input.fixtureId,
            evidenceRoot: input.evidenceRoot,
            sources: input.workspaces,
            extraFiles: [
              { label: RUN_MANIFEST_FILE, path: manifestPath },
              { label: PROCESS_ACTION_LEDGER, path: ledgerPath },
              // Observer facts live at the case root; archive them explicitly so
              // offline verification can compare signals against owner actions.
              { label: SENTINEL_LEDGER, path: path.join(input.caseRoot, SENTINEL_LEDGER) },
              ...(input.extraFiles ?? []),
            ],
          });
      archiveKind = archiveResult.kind;
      if (archiveResult.kind === 'durable') archiveDir = archiveResult.archiveDir;
      deliver('archive', archiveResult.kind);
    } catch (error) {
      errors.push(error);
      archiveKind = 'injected';
      deliver('archive', 'failed', error);
      archiveResult = { kind: 'blocked', stage: 'write', error };
    }
    if (archiveResult.kind === 'blocked') {
      errors.push(archiveResult.error);
      deliver('archive_blocked', archiveResult.stage, archiveResult.error);
    }

    // 5. Retention must complete before the source may be deleted.
    let retentionOk = false;
    if (archiveResult.kind === 'durable') {
      try {
        deps.retention?.();
        retention = 'ok';
        retentionOk = true;
        deliver('retention', 'ok');
      } catch (error) {
        retention = 'failed';
        errors.push(error);
        deliver('retention', 'failed', error);
      }
    }

    // 6. Delete sources only after a durable archive, retention and confirmed gone.
    if (archiveResult.kind === 'durable' && retentionOk && allTargetsGone
      && errors.length === 0) {
      try {
        if (deps.remove !== undefined) {
          deps.remove();
        } else {
          fs.rmSync(input.caseRoot, { recursive: true, force: true });
        }
        removedSource = true;
        try {
          // Delivery facts land outside the archived tree so the verified
          // manifest never changes after deletion.
          appendDeliveryFact(input.evidenceRoot, input.fixtureId, {
            action: 'remove_source',
            target: { kind: 'workspace', root: input.caseRoot },
            outcome: 'removed',
          });
        } catch (error) {
          // silent: a delivery ledger failure is retained in the close errors.
          errors.push(error);
        }
      } catch (error) {
        errors.push(error);
        record('remove_source', { kind: 'workspace', root: input.caseRoot }, 'failed', error);
        deliver('remove_source', 'failed', error);
      }
    }

    // 7. Final report is the last failure-capable delivery action.
    const report: FixtureCloseReport = {
      fixtureId: input.fixtureId,
      closedAt: new Date().toISOString(),
      targets,
      archive: archiveKind,
      ...(archiveDir !== undefined ? { archiveDir } : {}),
      retention,
      removedSource,
      errors,
    };
    try {
      if (deps.writeReport !== undefined) {
        deps.writeReport(report);
      } else {
        writeDurableReport(
          path.join(input.evidenceRoot, `${input.fixtureId}-report.json`),
          {
            ...report,
            errors: errors.map(error => encodeProcessEvidence(Date.now(), [error])),
          },
        );
      }
    } catch (error) {
      errors.push(error);
    }

    const complete = errors.length === 0
      && archiveResult.kind === 'durable'
      && allTargetsGone;
    return complete
      ? { kind: 'complete', evidenceRoot: input.evidenceRoot }
      : { kind: 'retained', evidenceRoot: input.evidenceRoot, errors };
  };

  return {
    fixtureId: input.fixtureId,
    caseRoot: input.caseRoot,
    evidenceRoot: input.evidenceRoot,
    identity,
    ledgerPath,
    get children() { return [...children]; },
    captureChild,
    close,
  };
}
