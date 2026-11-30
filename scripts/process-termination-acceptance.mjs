#!/usr/bin/env node
/**
 * Isolated acceptance evidence runner, sealer and offline verifier for the
 * process-termination L1 capability (phase 2279).
 *
 * Test infrastructure only: this script does not import product modules, does
 * not interpret owner authorization and does not send signals itself. `run`
 * executes one existing pnpm/vitest command and preserves its raw facts;
 * `seal` snapshots the evidence root; `verify` re-reads delivered files without
 * executing tests and without modifying the root.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 2;
export const DIRECTED_FILES = Object.freeze([
  'tests/foundation/process-exec/termination-state.test.ts',
  'tests/foundation/process-exec/termination-step.test.ts',
  'tests/foundation/process-exec/termination-fixture.test.ts',
  'tests/foundation/process-exec/termination-step.integration.test.ts',
  'tests/foundation/arch/termination-step-boundary.test.ts',
  'tests/design/invariants.test.ts',
]);
export const OWNED_FIXTURE_FILE =
  'tests/foundation/process-exec/termination-step.integration.test.ts';
export const OWNED_FIXTURE_TEST =
  'terminates only its own captured child and retains evidence';

const SUITES = Object.freeze(['directed', 'full']);
const REQUIRED_SUITE_FILES = Object.freeze([
  'run-result.json',
  'report.json',
  'stdout.log',
  'stderr.log',
  'build-before.json',
  'build-after.json',
]);
const ROOT_MANIFEST_EXCLUDES = new Set(['files.json', 'verification.json']);
const REPORTER_ARGS = ['--reporter=default', '--reporter=json'];
const ACTIONS_FILE_SUFFIX = 'termination-steps.jsonl';

function nowIso() {
  return new Date().toISOString();
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function encodeError(value) {
  if (value instanceof AggregateError) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      errors: value.errors.map(encodeError),
      ...(value.cause !== undefined ? { cause: encodeError(value.cause) } : {}),
    };
  }
  if (value instanceof Error) {
    const encoded = { name: value.name, message: value.message, stack: value.stack };
    for (const key of ['code', 'errno', 'syscall', 'path']) {
      if (key in value && value[key] !== undefined) encoded[key] = value[key];
    }
    if (value.cause !== undefined) encoded.cause = encodeError(value.cause);
    return encoded;
  }
  return value === undefined ? null : value;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value, writeFileSyncImpl = fs.writeFileSync) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileSyncImpl(file, `${JSON.stringify(value, null, 2)}\n`);
}

function runCommand(command, args, { cwd, env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    command,
    args,
    status: result.status,
    signal: result.signal,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error ? encodeError(result.error) : undefined,
  };
}

export function normalizePlatform(value) {
  const text = String(value ?? '').toLowerCase();
  if (text === 'linux' || text === 'ubuntu-latest') return 'linux';
  if (text === 'darwin' || text === 'macos' || text === 'macos-latest') return 'darwin';
  return text;
}

function pnpmBinary() {
  return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
}

function collectContext(cwd) {
  const errors = [];
  const attempt = (label, command, args) => {
    const result = runCommand(command, args, { cwd });
    if (result.error || result.status !== 0) {
      errors.push({ label, command, args, ...result });
      if (result.error) errors.push({ label: `${label}:error`, error: result.error });
    }
    return result;
  };
  const head = attempt('git-head', 'git', ['rev-parse', 'HEAD']);
  const tree = attempt('git-tree', 'git', ['rev-parse', 'HEAD^{tree}']);
  const status = attempt('git-status', 'git', ['status', '--porcelain', '--untracked-files=no']);
  if (status.status === 0 && status.stdout.trim() !== '') {
    errors.push({ label: 'tracked-source-changes', status: status.stdout.trim() });
  }
  const pnpmVersion = attempt('pnpm-version', pnpmBinary(), ['--version']);
  const vitestVersion = attempt('vitest-version', pnpmBinary(), ['exec', 'vitest', '--version']);
  let lockfile = { path: 'pnpm-lock.yaml', sha256: null };
  try {
    lockfile.sha256 = sha256File(path.join(cwd, 'pnpm-lock.yaml'));
  } catch (error) {
    errors.push({ label: 'lockfile', error: encodeError(error) });
  }
  return {
    git: {
      head: head.stdout.trim(),
      tree: tree.stdout.trim(),
      trackedStatus: status.stdout.trim(),
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      type: os.type(),
      osVersion: os.version(),
    },
    github: {
      sha: process.env.GITHUB_SHA ?? null,
      runId: process.env.GITHUB_RUN_ID ?? null,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
      workflow: process.env.GITHUB_WORKFLOW ?? null,
      workflowRef: process.env.GITHUB_WORKFLOW_REF ?? null,
      workflowSha: process.env.GITHUB_WORKFLOW_SHA ?? null,
      job: process.env.GITHUB_JOB ?? null,
      runnerOs: process.env.RUNNER_OS ?? null,
      runnerArch: process.env.RUNNER_ARCH ?? null,
      runnerEnvironment: process.env.RUNNER_ENVIRONMENT ?? null,
      imageOs: process.env.ImageOS ?? null,
    },
    versions: {
      node: process.version,
      pnpm: pnpmVersion.stdout.trim() || null,
      vitest: vitestVersion.stdout.trim() || null,
    },
    lockfile,
    errors,
  };
}

function walkTree(root, { relative = '' } = {}) {
  const entries = [];
  const errors = [];
  let directoryEntries;
  try {
    directoryEntries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch (error) {
    return { entries, errors: [{ path: relative || '.', error: encodeError(error) }] };
  }
  for (const entry of directoryEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(root, rel);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      errors.push({ path: rel, error: encodeError(error) });
      continue;
    }
    if (stat.isDirectory()) {
      const child = walkTree(root, { relative: rel });
      entries.push(...child.entries);
      errors.push(...child.errors);
      continue;
    }
    if (stat.isSymbolicLink()) {
      try {
        const target = fs.readlinkSync(full);
        const resolved = path.resolve(path.dirname(full), target);
        const relToRoot = path.relative(root, resolved);
        const within = relToRoot === '' || (!relToRoot.startsWith('..') && !path.isAbsolute(relToRoot));
        entries.push({ path: rel, type: 'symlink', target, withinRoot: within, size: stat.size });
      } catch (error) {
        errors.push({ path: rel, error: encodeError(error) });
      }
      continue;
    }
    if (!stat.isFile()) {
      entries.push({ path: rel, type: stat.isFIFO() ? 'fifo' : stat.isSocket() ? 'socket' : 'special', size: stat.size });
      continue;
    }
    try {
      entries.push({ path: rel, type: 'file', size: stat.size, sha256: sha256File(full) });
    } catch (error) {
      errors.push({ path: rel, error: encodeError(error) });
    }
  }
  return { entries, errors };
}

export function buildDistManifest(cwd) {
  const dist = path.join(cwd, 'dist');
  if (!fs.existsSync(dist)) {
    return { schemaVersion: SCHEMA_VERSION, capturedAt: nowIso(), exists: false, entries: [], errors: [] };
  }
  const walked = walkTree(dist);
  return {
    schemaVersion: SCHEMA_VERSION,
    capturedAt: nowIso(),
    exists: true,
    entries: walked.entries,
    errors: walked.errors,
  };
}

export function acceptanceExit({ childCode, childSignal, evidenceErrors, verificationErrors }) {
  if (evidenceErrors.length || verificationErrors.length) return 1;
  if (childSignal !== null) return 1;
  return childCode === 0 ? 0 : (childCode ?? 1);
}

function prepareEmptyDir(dir) {
  if (fs.existsSync(dir)) {
    const entries = fs.readdirSync(dir);
    if (entries.length > 0) {
      throw new Error(`Evidence directory is not empty; refusing to mix runs: ${dir}`);
    }
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const FULL_PROJECTS = ['fast', 'resource', 'isolated', 'arch-compile', 'integration-process', 'integration-io'];

function collectSource(cwd) {
  const errors = [];
  const run = (label, args) => {
    const result = runCommand('git', args, { cwd });
    if (result.error || result.status !== 0) {
      errors.push({ label, ...result });
    }
    return result.stdout.trim();
  };
  const head = run('source-head', ['rev-parse', 'HEAD']);
  const tree = run('source-tree', ['rev-parse', 'HEAD^{tree}']);
  const trackedStatus = run('source-status', ['status', '--porcelain', '--untracked-files=no']);
  return { head, tree, trackedStatus, errors };
}

function newStreamDelivery() {
  return {
    receivedBytes: 0,
    persistedBytes: 0,
    forwardedBytes: 0,
    fileClosed: false,
    forwardSettled: false,
  };
}

function writeAll(fd, bytes, writeSync, onProgress) {
  let offset = 0;
  while (offset < bytes.length) {
    const n = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!Number.isInteger(n) || n <= 0 || n > bytes.length - offset) {
      throw new Error(`invalid write progress: ${n} at ${offset}/${bytes.length}`);
    }
    offset += n;
    onProgress(n);
  }
}

function streamDeliveryComplete(delivery) {
  return delivery.receivedBytes === delivery.persistedBytes
    && delivery.receivedBytes === delivery.forwardedBytes
    && delivery.fileClosed
    && delivery.forwardSettled;
}

function expectedTestRunTokens() {
  return [
    'vitest', 'run', '--config', '.config/vitest.config.ts',
    ...FULL_PROJECTS.map(project => `--project=${project}`),
  ];
}

function testRunShape(script) {
  if (typeof script !== 'string') return { error: 'test:run script must be a string' };
  const expected = expectedTestRunTokens();
  const tokens = script.trim().split(/[ \t\r\n]+/);
  const supported = tokens.length === expected.length
    && tokens.every((token, index) => token === expected[index]);
  if (!supported) return { error: `unsupported test:run shape: ${script}` };
  return { script, tokens, projects: [...FULL_PROJECTS] };
}

function fullProjectSelection(cwd) {
  let bytes;
  try {
    bytes = fs.readFileSync(path.join(cwd, 'package.json'));
  } catch (error) {
    return { error: `cannot read package.json: ${error?.message ?? error}` };
  }
  const beforeSha256 = sha256Buffer(bytes);
  let pkg;
  try {
    pkg = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    return { error: `cannot parse package.json: ${error?.message ?? error}`, bytes, beforeSha256 };
  }
  const script = pkg?.scripts?.['test:run'];
  if (typeof script !== 'string') {
    return { error: 'package.json test:run is missing', bytes, beforeSha256 };
  }
  const shape = testRunShape(script);
  if (shape.error !== undefined) {
    return { error: shape.error, script, bytes, beforeSha256 };
  }
  return { script, projects: shape.projects, bytes, beforeSha256 };
}

export function expectedRunCommand(suite, out) {
  return [pnpmBinary(), ...childCommand(suite, out)];
}

export function expectedScopeCommand(suite, out, projects) {
  return [pnpmBinary(), ...scopeCommand(suite, out, projects)];
}

function childCommand(suite, out) {
  const report = path.join(out, 'report.json');
  if (suite === 'directed') {
    return [
      'exec', 'vitest', 'run', '--config', '.config/vitest.config.ts',
      ...DIRECTED_FILES, '--silent=false', '--no-color',
      ...REPORTER_ARGS, `--outputFile.json=${report}`,
    ];
  }
  return [
    'test:run', '--silent=false', '--no-color',
    ...REPORTER_ARGS, `--outputFile.json=${report}`,
  ];
}

function scopeCommand(suite, out, projects) {
  const files = path.join(out, 'scope-files.json');
  if (suite === 'directed') {
    return [
      'exec', 'vitest', 'list', '--config', '.config/vitest.config.ts',
      ...DIRECTED_FILES, '--filesOnly', `--json=${files}`,
    ];
  }
  return [
    'exec', 'vitest', 'list', '--config', '.config/vitest.config.ts',
    ...projects.map(project => `--project=${project}`),
    '--filesOnly', `--json=${files}`,
  ];
}

function captureChild({
  command,
  args,
  cwd,
  env,
  outDir,
  logPrefix,
  io = {},
  spawnImpl = spawn,
}) {
  const openSync = io.openSync ?? fs.openSync;
  const writeSync = io.writeSync ?? fs.writeSync;
  const closeSync = io.closeSync ?? fs.closeSync;
  const stdoutTarget = io.stdout ?? process.stdout;
  const stderrTarget = io.stderr ?? process.stderr;
  const now = io.now ?? nowIso;
  const evidenceErrors = [];
  const stdoutDelivery = newStreamDelivery();
  const stderrDelivery = newStreamDelivery();
  const startedAt = now();

  return new Promise(resolve => {
    let stdoutFd;
    let stderrFd;
    let finished = false;
    const finalize = async (spawned, code, signal) => {
      if (finished) return;
      finished = true;
      for (const stream of [
        { name: 'stdout', fd: stdoutFd, delivery: stdoutDelivery },
        { name: 'stderr', fd: stderrFd, delivery: stderrDelivery },
      ]) {
        if (typeof stream.fd !== 'number') continue;
        try {
          closeSync(stream.fd);
          stream.delivery.fileClosed = true;
        } catch (error) {
          evidenceErrors.push({ label: `${stream.name}-close`, stream: stream.name, error: encodeError(error) });
        }
      }
      resolve({
        state: spawned ? 'finished' : 'not_started',
        childCode: code,
        childSignal: signal,
        streamDelivery: { stdout: stdoutDelivery, stderr: stderrDelivery },
        evidenceErrors,
        startedAt,
        endedAt: now(),
      });
    };

    try {
      stdoutFd = openSync(path.join(outDir, `${logPrefix}stdout.log`), 'w');
    } catch (error) {
      evidenceErrors.push({ label: 'stdout-open', stream: 'stdout', error: encodeError(error) });
      stdoutFd = undefined;
    }
    try {
      stderrFd = openSync(path.join(outDir, `${logPrefix}stderr.log`), 'w');
    } catch (error) {
      evidenceErrors.push({ label: 'stderr-open', stream: 'stderr', error: encodeError(error) });
      stderrFd = undefined;
    }
    if (typeof stdoutFd !== 'number' || typeof stderrFd !== 'number') {
      if (typeof stdoutFd === 'number') {
        try { closeSync(stdoutFd); stdoutDelivery.fileClosed = true; } catch (error) {
          evidenceErrors.push({ label: 'stdout-close', stream: 'stdout', error: encodeError(error) });
        }
      }
      if (typeof stderrFd === 'number') {
        try { closeSync(stderrFd); stderrDelivery.fileClosed = true; } catch (error) {
          evidenceErrors.push({ label: 'stderr-close', stream: 'stderr', error: encodeError(error) });
        }
      }
      stdoutFd = undefined;
      stderrFd = undefined;
      void finalize(false, null, null);
      return;
    }

    const streams = {
      stdout: { name: 'stdout', fd: stdoutFd, target: stdoutTarget, delivery: stdoutDelivery, pending: [], listener: null, failed: false },
      stderr: { name: 'stderr', fd: stderrFd, target: stderrTarget, delivery: stderrDelivery, pending: [], listener: null, failed: false },
    };
    const failForward = (stream, error) => {
      stream.failed = true;
      evidenceErrors.push({ label: `${stream.name}-forward-error`, stream: stream.name, error: encodeError(error) });
      for (const entry of stream.pending) entry.settle(undefined, true);
    };
    for (const stream of Object.values(streams)) {
      const listener = error => failForward(stream, error);
      stream.listener = listener;
      stream.target.on?.('error', listener);
    }
    const forward = (stream, chunk) => {
      const entry = { settled: false, settle: null, promise: null };
      entry.promise = new Promise(resolve => {
        entry.settle = (error, failedByEvent = false) => {
          if (entry.settled) return;
          entry.settled = true;
          if (error !== undefined && error !== null) {
            evidenceErrors.push({
              label: `${stream.name}-forward`, stream: stream.name,
              error: encodeError(error),
              receivedBytes: stream.delivery.receivedBytes,
              persistedBytes: stream.delivery.persistedBytes,
              forwardedBytes: stream.delivery.forwardedBytes,
            });
          } else if (!failedByEvent && !stream.failed) {
            stream.delivery.forwardedBytes += chunk.length;
          }
          resolve();
        };
        try {
          stream.target.write(chunk, error => entry.settle(error));
        } catch (error) {
          entry.settle(error);
        }
      });
      stream.pending.push(entry);
      return entry.promise;
    };
    const onChunk = (stream, chunk) => {
      stream.delivery.receivedBytes += chunk.length;
      try {
        writeAll(stream.fd, chunk, writeSync, n => { stream.delivery.persistedBytes += n; });
      } catch (error) {
        evidenceErrors.push({
          label: `${stream.name}-persist`, stream: stream.name,
          error: encodeError(error),
          receivedBytes: stream.delivery.receivedBytes,
          persistedBytes: stream.delivery.persistedBytes,
        });
      }
      void forward(stream, chunk);
    };

    let child;
    try {
      child = spawnImpl(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      evidenceErrors.push({ label: 'spawn', error: encodeError(error) });
      void finalize(false, null, null);
      return;
    }
    child.stdout?.on('data', chunk => onChunk(streams.stdout, chunk));
    child.stderr?.on('data', chunk => onChunk(streams.stderr, chunk));
    child.on('error', error => {
      evidenceErrors.push({ label: 'child-error', error: encodeError(error) });
    });
    child.on('close', (code, signal) => {
      void (async () => {
        const all = Object.values(streams).flatMap(stream => stream.pending.map(entry => entry.promise));
        await Promise.all(all);
        for (const stream of Object.values(streams)) {
          stream.target.off?.('error', stream.listener);
          stream.delivery.forwardSettled = stream.pending.every(entry => entry.settled);
        }
        await finalize(true, code, signal);
      })();
    });
  });
}

async function collectScope({
  suite, outDir, cwd, env, io = {}, spawnImpl = spawn, selection = undefined,
}) {
  const scopeFilesPath = path.join(outDir, 'scope-files.json');
  const writeFileSync = io.writeFileSync ?? fs.writeFileSync;
  const errors = [];
  let projects = null;
  let chosen = null;
  if (suite === 'full') {
    chosen = selection ?? fullProjectSelection(cwd);
    if (chosen.error !== undefined) {
      const result = {
        schemaVersion: SCHEMA_VERSION,
        suite,
        command: [],
        projects: null,
        selection: null,
        state: 'not_started',
        startedAt: nowIso(),
        endedAt: nowIso(),
        childCode: null,
        childSignal: null,
        streamDelivery: { stdout: newStreamDelivery(), stderr: newStreamDelivery() },
        evidenceErrors: [{ label: 'scope-selection', error: chosen.error }],
        filesPath: 'scope-files.json',
      };
      try {
        writeJson(path.join(outDir, 'scope-result.json'), result, writeFileSync);
      } catch (error) {
        errors.push({ label: 'scope-result-write', error: encodeError(error) });
      }
      return { ok: false, result, files: [], projects: null, errors };
    }
    projects = chosen.projects;
  }
  const args = scopeCommand(suite, outDir, projects);
  const captured = await captureChild({
    command: pnpmBinary(),
    args,
    cwd,
    env,
    outDir,
    logPrefix: 'scope.',
    io,
    spawnImpl,
  });
  errors.push(...captured.evidenceErrors);
  const streamOk = streamDeliveryComplete(captured.streamDelivery.stdout)
    && streamDeliveryComplete(captured.streamDelivery.stderr);
  if (!streamOk) errors.push({ label: 'scope-stream', error: 'scope logging incomplete' });
  if (captured.state !== 'finished' || captured.childCode !== 0 || captured.childSignal !== null) {
    errors.push({
      label: 'scope-exit', childCode: captured.childCode, childSignal: captured.childSignal,
    });
  }
  let files = [];
  try {
    const parsed = readJson(scopeFilesPath);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('scope-files.json must be a non-empty array');
    }
    files = parsed;
  } catch (error) {
    errors.push({ label: 'scope-files', error: encodeError(error) });
  }
  const result = {
    schemaVersion: SCHEMA_VERSION,
    suite,
    command: [pnpmBinary(), ...args],
    projects,
    selection: suite === 'full'
      ? {
          script: chosen.script,
          projects,
          packageJsonSha256: chosen.beforeSha256,
        }
      : null,
    state: captured.state,
    startedAt: captured.startedAt,
    endedAt: captured.endedAt,
    childCode: captured.childCode,
    childSignal: captured.childSignal,
    streamDelivery: captured.streamDelivery,
    evidenceErrors: errors,
    filesPath: 'scope-files.json',
  };
  try {
    writeJson(path.join(outDir, 'scope-result.json'), result, writeFileSync);
  } catch (error) {
    errors.push({ label: 'scope-result-write', error: encodeError(error) });
  }
  return { ok: errors.length === 0, result, files, projects, errors };
}

export async function runSuite({
  suite,
  out,
  cwd = process.cwd(),
  env = process.env,
  spawnImpl = spawn,
  collectContextImpl = collectContext,
  collectSourceImpl = collectSource,
  collectScopeImpl = collectScope,
  io = {},
}) {
  if (!SUITES.includes(suite)) throw new Error(`Unknown suite: ${suite}`);
  const outDir = path.resolve(out);
  prepareEmptyDir(outDir);
  const writeFileSync = io.writeFileSync ?? fs.writeFileSync;
  const mkdirSync = io.mkdirSync ?? fs.mkdirSync;
  const now = io.now ?? nowIso;

  const evidenceErrors = [];
  const context = collectContextImpl(cwd);
  context.repoRoot = cwd;
  for (const error of context.errors) evidenceErrors.push(error);
  let fullSelection = null;
  let packageAfterSha256 = null;
  if (suite === 'full') {
    fullSelection = fullProjectSelection(cwd);
    if (fullSelection.error !== undefined) {
      evidenceErrors.push({
        label: 'selection_unsupported',
        error: fullSelection.error,
        script: fullSelection.script ?? null,
      });
    }
  }

  const hostTempDir = path.join(outDir, 'host-temp');
  try {
    mkdirSync(hostTempDir, { recursive: true });
  } catch (error) {
    evidenceErrors.push({ label: 'host-temp', error: encodeError(error) });
  }
  const childEnv = { ...env };
  delete childEnv.CHESTNUT_RUN_ROOT;
  delete childEnv.CHESTNUT_INVOCATION_ID;
  delete childEnv.CHESTNUT_KEEP_TEST_TMP;
  childEnv.CHESTNUT_HOST_TMPDIR = hostTempDir;
  if (suite === 'directed') childEnv.CHESTNUT_KEEP_TEST_TMP = '1';

  const args = childCommand(suite, outDir);
  const command = [pnpmBinary(), ...args];
  const startedAt = now();
  let stdoutDelivery = newStreamDelivery();
  let stderrDelivery = newStreamDelivery();
  const sourceAfter = {
    head: context.git.head,
    tree: context.git.tree,
    trackedStatus: context.git.trackedStatus,
    errors: [],
  };
  let state = 'not_started';
  let childCode = null;
  let childSignal = null;
  let endedAt = null;
  let finalWriteSucceeded = false;
  let scope = null;

  const testRunRecord = () => {
    if (suite !== 'full' || fullSelection === null) return null;
    return {
      script: fullSelection.script ?? null,
      projects: fullSelection.projects ?? null,
      packageJson: {
        path: 'package.json',
        beforeSha256: fullSelection.beforeSha256 ?? null,
        afterSha256: packageAfterSha256,
      },
      ...(fullSelection.error !== undefined ? { error: fullSelection.error } : {}),
    };
  };

  const resultBase = () => ({
    schemaVersion: SCHEMA_VERSION,
    suite,
    outDir,
    command,
    keepTestTmp: childEnv.CHESTNUT_KEEP_TEST_TMP === '1',
    hostTempDir,
    startedAt,
    endedAt,
    state,
    childCode,
    childSignal,
    streamDelivery: { stdout: stdoutDelivery, stderr: stderrDelivery },
    sourceAfter,
    scope: scope === null ? null : {
      ok: scope.ok,
      resultPath: 'scope-result.json',
      filesPath: 'scope-files.json',
      fileCount: scope.files?.length ?? 0,
      projects: scope.projects ?? null,
    },
    testRun: testRunRecord(),
    evidenceErrors,
    context,
  });

  const writeRunResult = () => {
    try {
      writeJson(path.join(outDir, 'run-result.json'), resultBase(), writeFileSync);
      return undefined;
    } catch (error) {
      evidenceErrors.push({ label: 'run-result-write', error: encodeError(error) });
      return error;
    }
  };

  const buildBefore = buildDistManifest(cwd);
  try {
    writeJson(path.join(outDir, 'build-before.json'), buildBefore, writeFileSync);
  } catch (error) {
    evidenceErrors.push({ label: 'build-before-write', error: encodeError(error) });
  }
  if (buildBefore.errors.length > 0 || !buildBefore.exists) {
    evidenceErrors.push({ label: 'build-before', error: 'dist manifest is missing or incomplete' });
  }
  if (suite === 'full' && fullSelection !== null && fullSelection.bytes !== undefined) {
    try {
      writeFileSync(path.join(outDir, 'package-before.json'), fullSelection.bytes);
    } catch (error) {
      evidenceErrors.push({ label: 'package-before-write', error: encodeError(error) });
    }
  }
  // Every attempted prerequisite publication failure has been appended to
  // evidenceErrors by this point; this is the single gate for execution.
  const initialStateWritten = writeRunResult() === undefined;
  const preflightOk = initialStateWritten && evidenceErrors.length === 0;

  let captured = null;
  if (preflightOk) {
    scope = await collectScopeImpl({
      suite, outDir, cwd, env: childEnv, io, spawnImpl, selection: fullSelection,
    });
    for (const error of scope.result.evidenceErrors) evidenceErrors.push(error);
    if (!scope.ok) {
      evidenceErrors.push({ label: 'scope', error: 'scope collection failed' });
    } else {
      let selectionIntact = true;
      if (suite === 'full') {
        try {
          const currentSha256 = sha256Buffer(
            fs.readFileSync(path.join(cwd, 'package.json')),
          );
          if (currentSha256 !== fullSelection.beforeSha256) {
            selectionIntact = false;
            evidenceErrors.push({
              label: 'selection_changed_before_test',
              beforeSha256: fullSelection.beforeSha256,
              currentSha256,
            });
          }
        } catch (error) {
          selectionIntact = false;
          evidenceErrors.push({ label: 'package-before-reread', error: encodeError(error) });
        }
      }
      if (selectionIntact) {
        captured = await captureChild({
          command: pnpmBinary(),
          args,
          cwd,
          env: childEnv,
          outDir,
          logPrefix: '',
          io,
          spawnImpl,
        });
        for (const error of captured.evidenceErrors) evidenceErrors.push(error);
        stdoutDelivery = captured.streamDelivery.stdout;
        stderrDelivery = captured.streamDelivery.stderr;
        state = captured.state;
        childCode = captured.childCode;
        childSignal = captured.childSignal;
        endedAt = captured.endedAt;
      }
    }
  }
  if (captured === null) state = 'not_started';

  if (suite === 'full' && fullSelection !== null && fullSelection.beforeSha256 !== undefined) {
    try {
      const afterBytes = fs.readFileSync(path.join(cwd, 'package.json'));
      const afterSha256 = sha256Buffer(afterBytes);
      try {
        writeFileSync(path.join(outDir, 'package-after.json'), afterBytes);
        packageAfterSha256 = afterSha256;
      } catch (error) {
        evidenceErrors.push({ label: 'package-after-write', error: encodeError(error) });
      }
      if (afterSha256 !== fullSelection.beforeSha256) {
        evidenceErrors.push({
          label: 'selection_changed_after_test',
          beforeSha256: fullSelection.beforeSha256,
          afterSha256,
        });
      }
    } catch (error) {
      evidenceErrors.push({ label: 'package-after-read', error: encodeError(error) });
    }
  }

  endedAt = now();
  const buildAfter = buildDistManifest(cwd);
  try {
    writeJson(path.join(outDir, 'build-after.json'), buildAfter, writeFileSync);
  } catch (error) {
    evidenceErrors.push({ label: 'build-after-write', error: encodeError(error) });
  }
  if (buildAfter.errors.length > 0 || !buildAfter.exists) {
    evidenceErrors.push({ label: 'build-after', error: 'dist manifest is missing or incomplete' });
  }
  const after = collectSourceImpl(cwd);
  sourceAfter.head = after.head;
  sourceAfter.tree = after.tree;
  sourceAfter.trackedStatus = after.trackedStatus;
  sourceAfter.errors = after.errors ?? [];
  for (const error of sourceAfter.errors) {
    evidenceErrors.push({ label: 'source-after', ...error });
  }
  if (after.head !== context.git.head || after.tree !== context.git.tree) {
    evidenceErrors.push({ label: 'source-changed', before: context.git, after });
  }
  if (after.trackedStatus !== '') {
    evidenceErrors.push({ label: 'tracked-source-changes', status: after.trackedStatus });
  }
  const finalWriteError = writeRunResult();
  finalWriteSucceeded = finalWriteError === undefined;
  const complete = streamDeliveryComplete(stdoutDelivery) && streamDeliveryComplete(stderrDelivery);
  const exitCode = captured !== null && scope?.ok === true
    && state === 'finished' && complete
    && childCode === 0 && childSignal === null
    && evidenceErrors.length === 0 && finalWriteSucceeded ? 0 : 1;
  return { exitCode, result: resultBase() };
}

function suiteIdentity(runResult) {
  const context = runResult?.context ?? {};
  return {
    sha: context.git?.head ?? null,
    tree: context.git?.tree ?? null,
    platform: normalizePlatform(context.environment?.platform),
    node: context.versions?.node ?? null,
    runId: context.github?.runId ?? null,
    runAttempt: context.github?.runAttempt ?? null,
  };
}

function distChanged(before, after) {
  const map = manifest => new Map(
    (manifest?.entries ?? []).map(entry => [entry.path, `${entry.type ?? 'file'}:${entry.size}:${entry.sha256 ?? entry.target ?? ''}`]),
  );
  const first = map(before);
  const second = map(after);
  const changed = [];
  for (const [key, value] of first) {
    if (second.get(key) !== value) changed.push(key);
  }
  for (const key of second.keys()) {
    if (!first.has(key)) changed.push(key);
  }
  return changed.sort();
}

export function sealRoot(root, { writeFileSyncImpl = fs.writeFileSync } = {}) {
  const rootDir = path.resolve(root);
  const errors = [];
  const metadataPath = path.join(rootDir, 'metadata.json');
  const filesPath = path.join(rootDir, 'files.json');
  if (fs.existsSync(metadataPath) || fs.existsSync(filesPath)) {
    return {
      ok: false,
      errors: [{ label: 'already-sealed', error: `Root already contains metadata.json/files.json: ${rootDir}` }],
      metadataPath,
      filesPath,
    };
  }

  const suites = {};
  const identities = [];
  for (const suite of SUITES) {
    const suiteDir = path.join(rootDir, suite);
    if (!fs.existsSync(suiteDir)) {
      suites[suite] = { present: false };
      continue;
    }
    const requiredFiles = {};
    for (const file of REQUIRED_SUITE_FILES) {
      requiredFiles[file] = fs.existsSync(path.join(suiteDir, file));
      if (!requiredFiles[file]) errors.push({ label: `${suite}-missing`, error: file });
    }
    let runResult = null;
    let report = null;
    let buildBefore = null;
    let buildAfter = null;
    try {
      if (requiredFiles['run-result.json']) runResult = readJson(path.join(suiteDir, 'run-result.json'));
    } catch (error) {
      errors.push({ label: `${suite}-run-result`, error: encodeError(error) });
    }
    try {
      if (requiredFiles['report.json']) report = readJson(path.join(suiteDir, 'report.json'));
    } catch (error) {
      errors.push({ label: `${suite}-report`, error: encodeError(error) });
    }
    try {
      if (requiredFiles['build-before.json']) buildBefore = readJson(path.join(suiteDir, 'build-before.json'));
    } catch (error) {
      errors.push({ label: `${suite}-build-before`, error: encodeError(error) });
    }
    try {
      if (requiredFiles['build-after.json']) buildAfter = readJson(path.join(suiteDir, 'build-after.json'));
    } catch (error) {
      errors.push({ label: `${suite}-build-after`, error: encodeError(error) });
    }
    suites[suite] = {
      present: true,
      requiredFiles,
      runResult,
      reportPresent: report !== null,
      buildBefore,
      buildAfter,
    };
    if (runResult) identities.push({ suite, ...suiteIdentity(runResult) });
  }

  if (identities.length === 0) errors.push({ label: 'identity', error: 'no suite run-result identity' });
  const firstIdentity = identities[0] ?? null;
  for (const identity of identities.slice(1)) {
    for (const key of ['sha', 'tree', 'platform', 'node', 'runId', 'runAttempt']) {
      if (identity[key] !== firstIdentity[key]) {
        errors.push({
          label: 'identity-mismatch',
          error: `${identity.suite}.${key}=${identity[key]} != ${firstIdentity[key]}`,
        });
      }
    }
  }

  const presentSuites = SUITES.filter(suite => suites[suite].present);
  const buildSuites = {};
  const buildChanges = [];
  for (const suite of presentSuites) {
    const before = suites[suite].buildBefore;
    const after = suites[suite].buildAfter;
    buildSuites[suite] = { before, after };
    buildChanges.push(...distChanged(before, after).map(file => `${suite}:${file}`));
  }
  const rootBefore = presentSuites.length > 0 ? suites[presentSuites[0]].buildBefore : null;
  const rootAfter = presentSuites.length > 0 ? suites[presentSuites.at(-1)].buildAfter : null;
  try {
    writeJson(path.join(rootDir, 'build-before.json'), rootBefore, writeFileSyncImpl);
    writeJson(path.join(rootDir, 'build-after.json'), rootAfter, writeFileSyncImpl);
  } catch (error) {
    errors.push({ label: 'build-manifest-write', error: encodeError(error) });
  }

  const readExitCode = name => {
    try {
      const value = Number.parseInt(
        fs.readFileSync(path.join(rootDir, `${name}.exit-code`), 'utf8').trim(),
        10,
      );
      return Number.isInteger(value) ? value : null;
    } catch {
      return null;
    }
  };
  const presteps = ['install', 'build', 'static', 'tooling'].map(name => {
    const logPath = path.join(rootDir, `${name}.log`);
    const exitPath = path.join(rootDir, `${name}.exit-code`);
    const logPresent = fs.existsSync(logPath);
    const exitPresent = fs.existsSync(exitPath);
    if (!logPresent) errors.push({ label: 'prestep-missing', error: `${name}.log` });
    if (!exitPresent) errors.push({ label: 'prestep-missing', error: `${name}.exit-code` });
    return { name, exitCode: readExitCode(name), logPresent, exitPresent };
  });

  let stageStatus = null;
  try {
    stageStatus = readJson(path.join(rootDir, 'stage-status.json'));
  } catch (error) {
    errors.push({ label: 'stage-status', error: 'cannot read stage-status.json', cause: encodeError(error) });
  }
  const metadata = {
    schemaVersion: SCHEMA_VERSION,
    sealedAt: nowIso(),
    root: rootDir,
    identity: firstIdentity,
    suites,
    presteps,
    stageStatus,
    build: {
      suites: buildSuites,
      before: rootBefore,
      after: rootAfter,
      changed: buildChanges,
    },
    errors,
  };
  try {
    writeJson(metadataPath, metadata, writeFileSyncImpl);
  } catch (error) {
    return {
      ok: false,
      errors: [...errors, { label: 'metadata-write', error: encodeError(error) }],
      metadataPath,
      filesPath,
    };
  }

  const walked = walkTree(rootDir);
  const entries = walked.entries.filter(entry => !ROOT_MANIFEST_EXCLUDES.has(entry.path));
  const allErrors = [...errors, ...walked.errors];
  const files = {
    schemaVersion: SCHEMA_VERSION,
    sealedAt: nowIso(),
    complete: allErrors.length === 0,
    errors: allErrors,
    entries,
  };
  try {
    writeJson(filesPath, files, writeFileSyncImpl);
  } catch (error) {
    return {
      ok: false,
      errors: [...allErrors, { label: 'files-write', error: encodeError(error) }],
      metadataPath,
      filesPath,
    };
  }
  return { ok: allErrors.length === 0, errors: allErrors, metadataPath, filesPath };
}

const EVIDENCE_NODE_TYPES = new Set([
  'Object', 'Array', 'Buffer', 'Function',
  'Error', 'AggregateError', 'EvalError', 'RangeError',
  'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
]);
const EVIDENCE_ERROR_TYPES = new Set([
  'Error', 'AggregateError', 'EvalError', 'RangeError',
  'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
]);
const EVIDENCE_NUMBER_VALUES = new Set(['NaN', 'Infinity', '-Infinity', '-0']);
const EVIDENCE_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

class EvidenceDecodeError extends Error {
  constructor(issue) {
    super(`${issue.code} at ${issue.nodePath}: ${issue.detail}`);
    this.name = 'EvidenceDecodeError';
    this.issue = issue;
  }
}

function decodeEncodedEvidence(parsed) {
  if (!isRecordValue(parsed) || parsed.version !== 1 || !Number.isFinite(parsed.atMs)
    || !Array.isArray(parsed.facts) || parsed.facts.length !== 1) {
    throw new EvidenceDecodeError({
      code: 'invalid_shape',
      nodePath: '$',
      detail: 'outer ProcessEvidence must be version 1 with finite atMs and exactly one fact',
    });
  }
  const definitions = new Map();
  const refs = [];
  const fail = (code, nodePath, detail, extra = {}) => {
    throw new EvidenceDecodeError({ code, nodePath, detail, ...extra });
  };
  const define = (id, kind, nodePath, value) => {
    if (!isNonNegativeSafeInteger(id)) {
      fail('invalid_shape', nodePath, 'id must be a non-negative safe integer');
    }
    const existing = definitions.get(id);
    if (existing !== undefined) {
      fail('duplicate_id', nodePath,
        `id ${id} already defined at ${existing.nodePath}`, { nodeId: id });
    }
    definitions.set(id, { kind, nodePath, value });
  };
  const checkKeys = (record, nodePath, required, optional = []) => {
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        fail('invalid_shape', nodePath, `missing field ${key}`);
      }
    }
    for (const key of Object.keys(record)) {
      if (!required.includes(key) && !optional.includes(key)) {
        fail('invalid_shape', nodePath, `unexpected field ${key}`);
      }
    }
  };
  const validate = (value, nodePath) => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail('invalid_shape', nodePath, 'numbers must be finite');
      return;
    }
    if (!isRecordValue(value)) fail('invalid_shape', nodePath, 'unsupported encoded value');
    const type = value.type;
    if (typeof type !== 'string') fail('unknown_node', nodePath, 'encoded value has no type tag');
    if (type === 'undefined') {
      checkKeys(value, nodePath, ['type']);
      return;
    }
    if (type === 'number') {
      checkKeys(value, nodePath, ['type', 'value']);
      if (!EVIDENCE_NUMBER_VALUES.has(value.value)) {
        fail('invalid_shape', nodePath, `unsupported number encoding ${JSON.stringify(value.value)}`);
      }
      return;
    }
    if (type === 'bigint') {
      checkKeys(value, nodePath, ['type', 'decimal']);
      if (typeof value.decimal !== 'string' || !/^(?:0|-?[1-9]\d*)$/.test(value.decimal)) {
        fail('invalid_shape', nodePath, 'bigint decimal must be canonical');
      }
      return;
    }
    if (type === 'symbol') {
      checkKeys(value, nodePath, ['type', 'id', 'description', 'globalKey']);
      define(value.id, 'symbol', nodePath, value);
      if (value.description !== null && typeof value.description !== 'string') {
        fail('invalid_shape', nodePath, 'symbol description must be a string or null');
      }
      if (value.globalKey !== null && typeof value.globalKey !== 'string') {
        fail('invalid_shape', nodePath, 'symbol globalKey must be a string or null');
      }
      return;
    }
    if (type === 'ref') {
      checkKeys(value, nodePath, ['type', 'id']);
      if (!isNonNegativeSafeInteger(value.id)) {
        fail('invalid_shape', nodePath, 'ref id must be a non-negative safe integer');
      }
      refs.push({ nodePath, referencedId: value.id, symbolOnly: false });
      return;
    }
    if (!EVIDENCE_NODE_TYPES.has(type)) fail('unknown_node', nodePath, `unknown node type ${type}`);
    checkKeys(value, nodePath, ['id', 'type', 'properties'], type === 'Buffer' ? ['bytesBase64'] : []);
    define(value.id, 'node', nodePath, value);
    if (type === 'Buffer'
      && (typeof value.bytesBase64 !== 'string' || !EVIDENCE_BASE64.test(value.bytesBase64))) {
      fail('invalid_shape', nodePath, 'Buffer bytesBase64 must be canonical base64');
    }
    if (!Array.isArray(value.properties)) {
      fail('invalid_shape', nodePath, 'properties must be an array');
    }
    for (let index = 0; index < value.properties.length; index += 1) {
      const property = value.properties[index];
      const propertyPath = `${nodePath}.properties[${index}]`;
      if (!isRecordValue(property)) fail('invalid_shape', propertyPath, 'property must be an object');
      checkKeys(property, propertyPath,
        ['key', 'enumerable', 'configurable', 'descriptor'], ['inherited']);
      if (typeof property.enumerable !== 'boolean') {
        fail('invalid_shape', propertyPath, 'enumerable must be boolean');
      }
      if (typeof property.configurable !== 'boolean') {
        fail('invalid_shape', propertyPath, 'configurable must be boolean');
      }
      if (property.inherited !== undefined && typeof property.inherited !== 'boolean') {
        fail('invalid_shape', propertyPath, 'inherited must be boolean');
      }
      const propertyKey = property.key;
      if (!(typeof propertyKey === 'string'
        || (isRecordValue(propertyKey) && (propertyKey.type === 'symbol' || propertyKey.type === 'ref')))) {
        fail('invalid_shape', `${propertyPath}.key`,
          'property key must be a string or encoded symbol/ref');
      }
      const refCount = refs.length;
      validate(propertyKey, `${propertyPath}.key`);
      if (refs.length > refCount) refs.at(-1).symbolOnly = true;
      const descriptor = property.descriptor;
      const descriptorPath = `${propertyPath}.descriptor`;
      if (!isRecordValue(descriptor)) fail('invalid_shape', descriptorPath, 'descriptor must be an object');
      if (descriptor.kind === 'data') {
        checkKeys(descriptor, descriptorPath, ['kind', 'value', 'writable']);
        if (typeof descriptor.writable !== 'boolean') {
          fail('invalid_shape', descriptorPath, 'writable must be boolean');
        }
        validate(descriptor.value, `${descriptorPath}.value`);
      } else if (descriptor.kind === 'accessor') {
        checkKeys(descriptor, descriptorPath, ['kind', 'get', 'set', 'executed']);
        if (descriptor.executed !== false) {
          fail('invalid_shape', descriptorPath, 'accessor must be recorded as not executed');
        }
        validate(descriptor.get, `${descriptorPath}.get`);
        validate(descriptor.set, `${descriptorPath}.set`);
      } else {
        fail('invalid_shape', descriptorPath,
          `unsupported descriptor kind ${JSON.stringify(descriptor.kind)}`);
      }
    }
  };
  validate(parsed.facts[0], 'facts[0]');
  for (const ref of refs) {
    const target = definitions.get(ref.referencedId);
    if (target === undefined) {
      fail('missing_ref', ref.nodePath,
        `ref id ${ref.referencedId} has no definition`, { referencedId: ref.referencedId });
    }
    if (ref.symbolOnly && target.kind !== 'symbol') {
      fail('invalid_shape', ref.nodePath,
        `property key ref id ${ref.referencedId} must resolve to a symbol`,
        { referencedId: ref.referencedId });
    }
  }

  const cache = new Map();
  for (const [id, definition] of definitions) {
    if (definition.kind !== 'node') continue;
    const node = definition.value;
    if (node.type === 'Array') cache.set(id, []);
    else if (node.type === 'Buffer') cache.set(id, { $type: 'Buffer', bytesBase64: node.bytesBase64 ?? null });
    else if (node.type === 'Function') cache.set(id, { $type: 'Function' });
    else if (EVIDENCE_ERROR_TYPES.has(node.type)) cache.set(id, { $type: node.type });
    else cache.set(id, {});
  }
  const symbolLabel = encoded => {
    const symbol = encoded.type === 'ref'
      ? definitions.get(encoded.id).value
      : encoded;
    return `[symbol:${symbol.description ?? ''}]`;
  };
  const decode = value => {
    if (value === null || typeof value !== 'object') return value;
    if (value.type === 'ref') {
      const definition = definitions.get(value.id);
      return definition.kind === 'symbol' ? symbolLabel(definition.value) : cache.get(value.id);
    }
    if (value.type === 'undefined') return undefined;
    if (value.type === 'number') {
      if (value.value === 'NaN') return Number.NaN;
      if (value.value === 'Infinity') return Number.POSITIVE_INFINITY;
      if (value.value === '-Infinity') return Number.NEGATIVE_INFINITY;
      if (value.value === '-0') return -0;
      return Number(value.value);
    }
    if (value.type === 'bigint') return value.decimal;
    if (value.type === 'symbol') return symbolLabel(value);
    const target = cache.get(value.id);
    for (const property of value.properties) {
      const key = typeof property.key === 'string' ? property.key : symbolLabel(property.key);
      if (Array.isArray(target) && (key === 'length' || !/^\d+$/.test(key))) continue;
      const isData = property.descriptor.kind === 'data';
      Object.defineProperty(target, key, {
        value: isData ? decode(property.descriptor.value) : { $type: 'accessor' },
        enumerable: property.enumerable,
        configurable: property.configurable,
        writable: isData ? property.descriptor.writable : false,
      });
    }
    return target;
  };
  return decode(parsed.facts[0]);
}

export function decodeEvidenceRecord(line) {
  const parsed = typeof line === 'string' ? JSON.parse(line) : line;
  return decodeEncodedEvidence(parsed);
}

function normalizedSuffix(value) {
  return String(value ?? '').replaceAll('\\', '/');
}

function findReportFile(results, expected) {
  const normalizedExpected = normalizedSuffix(expected);
  return results.find(result => normalizedSuffix(result?.name).endsWith(normalizedExpected));
}

function assertionStatuses(reportFile) {
  return (reportFile?.assertionResults ?? []).map(assertion => ({
    fullName: assertion.fullName ?? assertion.title ?? '',
    status: assertion.status ?? 'unknown',
  }));
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRelativeSafePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (path.isAbsolute(value)) return false;
  const normalized = value.replaceAll('\\', '/');
  if (normalized.includes('\\')) return false;
  return normalized.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function isSha256Text(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isRecordValue(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectErrorArray(value, check, label, errors) {
  if (!Array.isArray(value)) {
    errors.push({ check, error: `${label} must be an array` });
    return;
  }
  for (const cause of value) {
    errors.push({ check, error: `${label} entry`, cause });
  }
}

function readRequiredJson(root, relative, check, errors) {
  const full = path.join(root, relative);
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) {
      errors.push({ check, error: `${relative} is not a regular file` });
      return null;
    }
    return readJson(full);
  } catch (error) {
    errors.push({ check, error: `cannot read ${relative}`, cause: encodeError(error) });
    return null;
  }
}

function verifyFilesManifest(root) {
  const errors = [];
  let manifest;
  try {
    const stat = fs.lstatSync(path.join(root, 'files.json'));
    if (!stat.isFile()) throw new Error('files.json is not a regular file');
    manifest = readJson(path.join(root, 'files.json'));
  } catch (error) {
    return {
      errors: [{ check: 'files', error: 'cannot read files.json', cause: encodeError(error) }],
      manifest: null,
    };
  }
  if (!isRecordValue(manifest)) {
    return { errors: [{ check: 'files', error: 'files.json must be an object' }], manifest };
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ check: 'files', error: `schemaVersion=${manifest.schemaVersion}` });
  }
  if (manifest.complete !== true) {
    errors.push({ check: 'files', error: 'seal reported an incomplete manifest' });
  }
  collectErrorArray(manifest.errors, 'files', 'files.errors', errors);
  if (!Array.isArray(manifest.entries)) {
    errors.push({ check: 'files', error: 'entries must be an array' });
    return { errors, manifest };
  }
  const seen = new Set();
  const listed = new Map();
  for (const entry of manifest.entries) {
    if (!isRecordValue(entry) || typeof entry.path !== 'string') {
      errors.push({ check: 'files', error: 'invalid manifest entry' });
      continue;
    }
    if (!isRelativeSafePath(entry.path)) {
      errors.push({ check: 'files', error: `unsafe manifest path: ${entry.path}` });
    }
    if (seen.has(entry.path)) {
      errors.push({ check: 'files', error: `duplicate manifest path: ${entry.path}` });
    }
    seen.add(entry.path);
    listed.set(entry.path, entry);
    if (!['file', 'symlink', 'fifo', 'socket', 'special'].includes(entry.type)) {
      errors.push({ check: 'files', error: `invalid entry type: ${entry.path}` });
    }
    if (entry.type === 'file'
      && (!isNonNegativeSafeInteger(entry.size) || !isSha256Text(entry.sha256))) {
      errors.push({ check: 'files', error: `invalid file entry: ${entry.path}` });
    }
    if (entry.type === 'symlink' && typeof entry.target !== 'string') {
      errors.push({ check: 'files', error: `invalid symlink entry: ${entry.path}` });
    }
  }

  const walked = walkTree(root);
  for (const walkError of walked.errors) {
    errors.push({ check: 'files', error: `walk: ${JSON.stringify(walkError)}` });
  }
  const current = new Map(walked.entries
    .filter(entry => !ROOT_MANIFEST_EXCLUDES.has(entry.path))
    .map(entry => [entry.path, entry]));
  for (const [rel, expected] of listed) {
    const actual = current.get(rel);
    if (!actual) {
      errors.push({ check: 'files', error: `missing delivered file: ${rel}` });
      continue;
    }
    if (expected.type === 'file') {
      if (actual.type !== 'file') errors.push({ check: 'files', error: `${rel} is no longer a file` });
      else if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
        errors.push({ check: 'files', error: `tampered file: ${rel}` });
      }
    } else if (expected.type === 'symlink') {
      if (actual.type !== 'symlink' || actual.target !== expected.target) {
        errors.push({ check: 'files', error: `tampered symlink: ${rel}` });
      }
    } else if (actual.type !== expected.type) {
      errors.push({ check: 'files', error: `${rel} type changed` });
    }
  }
  for (const rel of current.keys()) {
    if (!listed.has(rel)) errors.push({ check: 'files', error: `unregistered delivered file: ${rel}` });
  }
  return { errors, manifest };
}

function verifyBuildManifest(manifest, suite, errors) {
  const label = suite ? `${suite}/build` : 'build';
  if (!isRecordValue(manifest)) {
    errors.push({ check: 'build', error: `${label} manifest missing` });
    return;
  }
  if (manifest.exists !== true) errors.push({ check: 'build', error: `${label} dist missing` });
  collectErrorArray(manifest.errors, 'build', `${label}.errors`, errors);
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    errors.push({ check: 'build', error: `${label} entries missing or empty` });
    return;
  }
  const seen = new Set();
  let hasCli = false;
  for (const entry of manifest.entries) {
    if (!isRecordValue(entry) || typeof entry.path !== 'string'
      || !isRelativeSafePath(entry.path)) {
      errors.push({ check: 'build', error: `${label} invalid entry path` });
      continue;
    }
    if (seen.has(entry.path)) errors.push({ check: 'build', error: `${label} duplicate ${entry.path}` });
    seen.add(entry.path);
    if (entry.type !== 'file' && entry.type !== 'symlink') {
      errors.push({ check: 'build', error: `${label} special entry ${entry.path}` });
    }
    if (entry.type === 'file'
      && (!isNonNegativeSafeInteger(entry.size) || !isSha256Text(entry.sha256))) {
      errors.push({ check: 'build', error: `${label} invalid file ${entry.path}` });
    }
    if (entry.path === 'cli.js' || entry.path.endsWith('/cli.js')) hasCli = true;
  }
  if (!hasCli) errors.push({ check: 'build', error: `${label} lacks cli.js` });
}

function verifyStreamDelivery(run, suite, root, errors) {
  const delivery = run.streamDelivery;
  if (!isRecordValue(delivery) || !isRecordValue(delivery.stdout) || !isRecordValue(delivery.stderr)) {
    errors.push({ check: 'stream-delivery', error: `${suite} streamDelivery missing` });
    return;
  }
  for (const name of ['stdout', 'stderr']) {
    const stream = delivery[name];
    for (const field of ['receivedBytes', 'persistedBytes', 'forwardedBytes']) {
      if (!isNonNegativeSafeInteger(stream[field])) {
        errors.push({ check: 'stream-delivery', error: `${suite}.${name}.${field} invalid` });
      }
    }
    if (stream.receivedBytes !== stream.persistedBytes
      || stream.receivedBytes !== stream.forwardedBytes) {
      errors.push({ check: 'stream-delivery', error: `${suite}.${name} byte counts differ` });
    }
    if (stream.fileClosed !== true) {
      errors.push({ check: 'stream-delivery', error: `${suite}.${name} fileClosed=false` });
    }
    if (stream.forwardSettled !== true) {
      errors.push({ check: 'stream-delivery', error: `${suite}.${name} forwardSettled=false` });
    }
    const logPath = path.join(root, suite, `${name}.log`);
    let stat;
    try { stat = fs.lstatSync(logPath); } catch (error) {
      errors.push({ check: 'stream-size', error: `${suite}/${name}.log missing`, cause: encodeError(error) });
      continue;
    }
    if (!stat.isFile()) {
      errors.push({ check: 'stream-size', error: `${suite}/${name}.log is not a regular file` });
    } else if (stat.size !== stream.persistedBytes) {
      errors.push({
        check: 'stream-size',
        error: `${suite}/${name}.log size=${stat.size} != persisted=${stream.persistedBytes}`,
      });
    }
  }
}

function verifyRunIdentity(run, suite, sha, platform, nodeMajor, errors) {
  const context = run.context;
  if (!isRecordValue(context) || !isRecordValue(context.git) || !isRecordValue(context.github)) {
    errors.push({ check: 'identity', error: `${suite} context missing` });
    return;
  }
  const git = context.git;
  const github = context.github;
  if (typeof git.head !== 'string' || git.head.length === 0) {
    errors.push({ check: 'identity', error: `${suite} git.head missing` });
  } else if (git.head !== sha) {
    errors.push({ check: 'identity', error: `${suite} git.head=${git.head} != ${sha}` });
  }
  if (typeof git.tree !== 'string' || git.tree.length === 0) {
    errors.push({ check: 'identity', error: `${suite} git.tree missing` });
  }
  if (git.trackedStatus !== '') {
    errors.push({ check: 'identity', error: `${suite} tracked source changes` });
  }
  if (github.sha !== sha) {
    errors.push({ check: 'identity', error: `${suite} github.sha=${github.sha} != ${sha}` });
  }
  if (typeof github.runId !== 'string' || github.runId.length === 0
    || typeof github.runAttempt !== 'string' || github.runAttempt.length === 0) {
    errors.push({ check: 'identity', error: `${suite} run id/attempt missing` });
  }
  if (normalizePlatform(context.environment?.platform) !== normalizePlatform(platform)) {
    errors.push({ check: 'identity', error: `${suite} platform mismatch` });
  }
  const node = String(context.versions?.node ?? '').replace(/^v/, '').split('.')[0];
  if (node !== String(nodeMajor)) {
    errors.push({ check: 'identity', error: `${suite} node=${context.versions?.node} != ${nodeMajor}` });
  }
  collectErrorArray(context.errors, 'identity', `${suite} context.errors`, errors);

  const after = run.sourceAfter;
  if (!isRecordValue(after)) {
    errors.push({ check: 'identity-after', error: `${suite} sourceAfter missing` });
  } else {
    if (after.head !== git.head || after.tree !== git.tree) {
      errors.push({ check: 'identity-after', error: `${suite} sourceAfter differs from context` });
    }
    if (after.trackedStatus !== '') {
      errors.push({ check: 'identity-after', error: `${suite} sourceAfter tracked changes` });
    }
    collectErrorArray(after.errors, 'identity-after', `${suite} sourceAfter.errors`, errors);
  }
}

function verifyRunResultShape(run, suite, errors) {
  if (!isRecordValue(run)) {
    errors.push({ check: 'run-result', error: `${suite} run-result missing` });
    return;
  }
  if (typeof run.outDir !== 'string' || run.outDir.length === 0) {
    errors.push({ check: suite, error: `${suite} outDir missing` });
  } else if (!Array.isArray(run.command)
    || !isDeepStrictEqual(run.command, expectedRunCommand(suite, run.outDir))) {
    errors.push({ check: suite, error: `${suite} command differs from the fixed run command` });
  }
  if (run.state !== 'finished') errors.push({ check: 'run-result', error: `${suite} state=${run.state}` });
  if (run.childCode !== 0) errors.push({ check: 'run-result', error: `${suite} childCode=${run.childCode}` });
  if (run.childSignal !== null) errors.push({ check: 'run-result', error: `${suite} childSignal=${run.childSignal}` });
  collectErrorArray(run.evidenceErrors, 'run-evidence', `${suite} evidenceErrors`, errors);
}

function verifyPresteps(metadata, root, errors) {
  if (!Array.isArray(metadata?.presteps)) {
    errors.push({ check: 'presteps', error: 'presteps missing' });
    return;
  }
  const names = new Set(['install', 'build', 'static', 'tooling']);
  const seen = new Set();
  for (const step of metadata.presteps) {
    if (!isRecordValue(step) || typeof step.name !== 'string' || !names.has(step.name)) {
      errors.push({ check: 'presteps', error: 'unknown prestep entry' });
      continue;
    }
    if (seen.has(step.name)) errors.push({ check: 'presteps', error: `duplicate ${step.name}` });
    seen.add(step.name);
    const logPath = path.join(root, `${step.name}.log`);
    const exitPath = path.join(root, `${step.name}.exit-code`);
    let logStat;
    try { logStat = fs.lstatSync(logPath); } catch (error) {
      errors.push({ check: 'presteps', error: `${step.name}.log missing`, cause: encodeError(error) });
    }
    if (logStat && (!logStat.isFile() || logStat.size === 0)) {
      errors.push({ check: 'presteps', error: `${step.name}.log empty or not a file` });
    }
    let exitText;
    try {
      const exitStat = fs.lstatSync(exitPath);
      if (!exitStat.isFile()) {
        errors.push({ check: 'presteps', error: `${step.name}.exit-code is not a regular file` });
        continue;
      }
      exitText = fs.readFileSync(exitPath, 'utf8');
    } catch (error) {
      errors.push({ check: 'presteps', error: `${step.name}.exit-code missing`, cause: encodeError(error) });
      continue;
    }
    if (!/^\d+$/.test(exitText.trim())) {
      errors.push({ check: 'presteps', error: `${step.name}.exit-code is not an integer` });
    } else if (Number(exitText.trim()) !== 0) {
      errors.push({ check: 'presteps', error: `${step.name}.exit-code=${exitText.trim()}` });
    }
  }
  for (const name of names) {
    if (!seen.has(name)) errors.push({ check: 'presteps', error: `${name} missing` });
  }
}

function normalizeRepoRelative(repoRoot, file) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  if (typeof file !== 'string' || file.length === 0) return null;
  const relative = path.relative(path.resolve(repoRoot), path.resolve(file))
    .split(path.sep).join('/');
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative;
}

function verifyDeliveryFiles(delivery, root, suite, prefix, errors) {
  if (!isRecordValue(delivery) || !isRecordValue(delivery.stdout) || !isRecordValue(delivery.stderr)) {
    errors.push({ check: 'stream-delivery', error: `${suite} ${prefix}streamDelivery missing` });
    return;
  }
  for (const name of ['stdout', 'stderr']) {
    const stream = delivery[name];
    for (const field of ['receivedBytes', 'persistedBytes', 'forwardedBytes']) {
      if (!isNonNegativeSafeInteger(stream[field])) {
        errors.push({ check: 'stream-delivery', error: `${suite}.${prefix}${name}.${field} invalid` });
      }
    }
    if (stream.receivedBytes !== stream.persistedBytes
      || stream.receivedBytes !== stream.forwardedBytes) {
      errors.push({ check: 'stream-delivery', error: `${suite}.${prefix}${name} byte counts differ` });
    }
    if (stream.fileClosed !== true || stream.forwardSettled !== true) {
      errors.push({ check: 'stream-delivery', error: `${suite}.${prefix}${name} not closed/settled` });
    }
    const logPath = path.join(root, suite, `${prefix}${name}.log`);
    let stat;
    try { stat = fs.lstatSync(logPath); } catch (error) {
      errors.push({ check: 'stream-size', error: `${suite}/${prefix}${name}.log missing`, cause: encodeError(error) });
      continue;
    }
    if (!stat.isFile()) {
      errors.push({ check: 'stream-size', error: `${suite}/${prefix}${name}.log is not a regular file` });
    } else if (stat.size !== stream.persistedBytes) {
      errors.push({
        check: 'stream-size',
        error: `${suite}/${prefix}${name}.log size=${stat.size} != persisted=${stream.persistedBytes}`,
      });
    }
  }
}

function verifyFullPackageOriginals(root, run, errors) {
  const testRun = run?.testRun;
  if (!isRecordValue(testRun)) return;
  const recorded = isRecordValue(testRun.packageJson) ? testRun.packageJson : null;
  for (const name of ['package-before.json', 'package-after.json']) {
    const rel = `full/${name}`;
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(root, rel));
    } catch (error) {
      errors.push({ check: 'selection', error: `cannot read ${rel}`, cause: encodeError(error) });
      continue;
    }
    const expectedSha = name === 'package-before.json'
      ? recorded?.beforeSha256
      : recorded?.afterSha256;
    if (!isSha256Text(expectedSha) || sha256Buffer(bytes) !== expectedSha) {
      errors.push({ check: 'selection', error: `${rel} sha256 differs from testRun.packageJson` });
    }
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      errors.push({ check: 'selection', error: `${rel} is not valid JSON`, cause: encodeError(error) });
      continue;
    }
    const script = parsed?.scripts?.['test:run'];
    const shape = testRunShape(script);
    if (shape.error !== undefined) {
      errors.push({ check: 'selection', error: `${rel} ${shape.error}` });
    } else if (script !== testRun.script) {
      errors.push({ check: 'selection', error: `${rel} script differs from testRun.script` });
    }
  }
}

function verifyScope(root, suite, run, errors) {
  const result = readRequiredJson(root, `${suite}/scope-result.json`, 'scope', errors);
  const filesRaw = readRequiredJson(root, `${suite}/scope-files.json`, 'scope', errors);
  if (!isRecordValue(result) || !Array.isArray(filesRaw)) return null;
  if (result.schemaVersion !== SCHEMA_VERSION) errors.push({ check: 'scope', error: `${suite} scope schemaVersion` });
  if (result.state !== 'finished') errors.push({ check: 'scope', error: `${suite} scope state=${result.state}` });
  if (result.childCode !== 0 || result.childSignal !== null) {
    errors.push({ check: 'scope', error: `${suite} scope exit=${result.childCode}/${result.childSignal}` });
  }
  collectErrorArray(result.evidenceErrors, 'scope', `${suite} scope evidenceErrors`, errors);
  verifyDeliveryFiles(result.streamDelivery, root, suite, 'scope.', errors);
  if (!Array.isArray(result.command) || result.command.length === 0) {
    errors.push({ check: 'scope', error: `${suite} scope command missing` });
  }
  if (typeof result.startedAt !== 'string' || typeof result.endedAt !== 'string') {
    errors.push({ check: 'scope', error: `${suite} scope timestamps missing` });
  }
  if (typeof run.outDir === 'string' && run.outDir.length > 0) {
    const expectedCommand = expectedScopeCommand(
      suite, run.outDir, suite === 'full' ? FULL_PROJECTS : null,
    );
    if (!Array.isArray(result.command) || !isDeepStrictEqual(result.command, expectedCommand)) {
      errors.push({ check: 'scope', error: `${suite} scope command differs from the fixed command` });
    }
  }
  if (suite === 'full') {
    if (!isDeepStrictEqual(result.projects, FULL_PROJECTS)) {
      errors.push({ check: 'scope', error: `${suite} scope projects mismatch` });
    }
    if (!isRecordValue(run.testRun) || !isDeepStrictEqual(run.testRun.projects, FULL_PROJECTS)) {
      errors.push({ check: 'scope', error: `${suite} testRun projects missing` });
    } else {
      const shape = testRunShape(run.testRun.script);
      if (shape.error !== undefined) {
        errors.push({ check: 'scope', error: `${suite} testRun ${shape.error}` });
      }
      const packageJson = run.testRun.packageJson;
      if (!isRecordValue(packageJson) || packageJson.path !== 'package.json'
        || !isSha256Text(packageJson.beforeSha256) || !isSha256Text(packageJson.afterSha256)) {
        errors.push({ check: 'selection', error: `${suite} testRun.packageJson invalid` });
      } else if (packageJson.beforeSha256 !== packageJson.afterSha256) {
        errors.push({ check: 'selection', error: `${suite} package.json changed during acceptance` });
      }
      if (!isRecordValue(result.selection)
        || result.selection.script !== run.testRun.script
        || !isDeepStrictEqual(result.selection.projects, FULL_PROJECTS)
        || !isRecordValue(packageJson)
        || result.selection.packageJsonSha256 !== packageJson.beforeSha256) {
        errors.push({ check: 'scope', error: `${suite} scope selection mismatch` });
      }
    }
    if (Array.isArray(result.command)
      && !FULL_PROJECTS.every(project => result.command.includes(`--project=${project}`))) {
      errors.push({ check: 'scope', error: `${suite} scope command projects missing` });
    }
  } else {
    if (result.projects !== null) errors.push({ check: 'scope', error: `${suite} directed projects must be null` });
    if (result.selection !== null) {
      errors.push({ check: 'scope', error: `${suite} directed selection must be null` });
    }
    if (run.testRun !== null && run.testRun !== undefined) {
      errors.push({ check: 'scope', error: `${suite} directed testRun must be null` });
    }
  }
  const repoRoot = run.context?.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    errors.push({ check: 'scope', error: `${suite} repoRoot missing` });
    return null;
  }
  const files = new Set();
  for (const entry of filesRaw) {
    if (!isRecordValue(entry) || typeof entry.file !== 'string'
      || typeof entry.projectName !== 'string' || entry.projectName.length === 0) {
      errors.push({ check: 'scope', error: `${suite} invalid scope entry` });
      continue;
    }
    const relative = normalizeRepoRelative(repoRoot, entry.file);
    if (relative === null) {
      errors.push({ check: 'scope', error: `${suite} scope path outside repoRoot: ${entry.file}` });
      continue;
    }
    if (files.has(relative)) errors.push({ check: 'scope', error: `${suite} duplicate scope path: ${relative}` });
    files.add(relative);
  }
  if (files.size === 0) errors.push({ check: 'scope', error: `${suite} empty scope` });
  if (suite === 'directed') {
    const expected = new Set(DIRECTED_FILES);
    if (files.size !== expected.size || [...expected].some(file => !files.has(file))) {
      errors.push({ check: 'scope', error: `${suite} scope is not exactly the six files` });
    }
  }
  return files;
}

function verifyReportCoverage(root, suite, run, scope, errors, fullSkips) {
  const report = readRequiredJson(root, `${suite}/report.json`, 'report', errors);
  if (!isRecordValue(report)) return;
  if (report.success !== true) errors.push({ check: 'report', error: `${suite} success=false` });
  if (!isNonNegativeSafeInteger(report.numTotalTests) || report.numTotalTests <= 0) {
    errors.push({ check: 'report', error: `${suite} zero or invalid numTotalTests` });
  }
  if (!isNonNegativeSafeInteger(report.numPassedTests) || report.numPassedTests <= 0) {
    errors.push({ check: 'report', error: `${suite} zero or invalid numPassedTests` });
  }
  if (report.numFailedTests !== 0) errors.push({ check: 'report', error: `${suite} numFailedTests=${report.numFailedTests}` });
  if (report.numFailedTestSuites !== 0) errors.push({ check: 'report', error: `${suite} numFailedTestSuites!=0` });
  if (!isNonNegativeSafeInteger(report.numTotalTestSuites)) {
    errors.push({ check: 'report', error: `${suite} numTotalTestSuites missing` });
  }
  if (!isNonNegativeSafeInteger(report.numPendingTests) || !isNonNegativeSafeInteger(report.numTodoTests)) {
    errors.push({ check: 'report', error: `${suite} pending/todo counts missing` });
  }
  if (!Array.isArray(report.testResults)) {
    errors.push({ check: 'report', error: `${suite} testResults missing` });
    return;
  }
  const repoRoot = run.context?.repoRoot;
  const allowed = new Set(['passed', 'failed', 'pending', 'todo', 'skipped']);
  const files = new Set();
  const counts = { total: 0, passed: 0, failed: 0, pending: 0, todo: 0 };
  const fixtureMatches = [];
  for (const result of report.testResults) {
    if (!isRecordValue(result) || typeof result.name !== 'string') {
      errors.push({ check: 'report', error: `${suite} invalid testResult` });
      continue;
    }
    const relative = normalizeRepoRelative(repoRoot, result.name);
    if (relative === null) {
      errors.push({ check: 'report', error: `${suite} report path outside repoRoot: ${result.name}` });
      continue;
    }
    if (files.has(relative)) errors.push({ check: 'report', error: `${suite} duplicate report path: ${relative}` });
    files.add(relative);
    if (result.status !== 'passed' || result.message !== '') {
      errors.push({ check: 'report', error: `${suite} testResult ${relative} status/message invalid` });
    }
    if (!Array.isArray(result.assertionResults) || result.assertionResults.length === 0) {
      errors.push({ check: 'report', error: `${suite} testResult ${relative} has no assertions` });
      continue;
    }
    for (const assertion of result.assertionResults) {
      if (!isRecordValue(assertion)) {
        errors.push({ check: 'report', error: `${suite} invalid assertion in ${relative}` });
        continue;
      }
      const name = assertion.fullName ?? assertion.title;
      counts.total += 1;
      if (typeof name !== 'string' || name.length === 0) {
        errors.push({ check: 'report', error: `${suite} assertion name missing in ${relative}` });
      }
      if (!Array.isArray(assertion.failureMessages) || assertion.failureMessages.length !== 0) {
        errors.push({ check: 'report', error: `${suite} failureMessages present in ${relative}` });
      }
      if (!allowed.has(assertion.status)) {
        errors.push({ check: 'report', error: `${suite} unknown assertion status=${assertion.status}` });
        continue;
      }
      if (assertion.status === 'passed') counts.passed += 1;
      else if (assertion.status === 'failed') counts.failed += 1;
      else if (assertion.status === 'todo') counts.todo += 1;
      else counts.pending += 1;
      if (typeof name === 'string' && name.includes(OWNED_FIXTURE_TEST)) fixtureMatches.push({ relative, status: assertion.status });
    }
  }
  if (files.size !== scope.size || [...scope].some(file => !files.has(file))) {
    errors.push({ check: 'report', error: `${suite} report files differ from collected scope` });
  }
  if (report.numTotalTests !== counts.total || report.numPassedTests !== counts.passed
    || report.numFailedTests !== counts.failed || report.numPendingTests !== counts.pending
    || report.numTodoTests !== counts.todo) {
    errors.push({ check: 'report', error: `${suite} report counts disagree with assertions` });
  }
  if (counts.total !== counts.passed + counts.failed + counts.pending + counts.todo) {
    errors.push({ check: 'report', error: `${suite} counts do not add up` });
  }
  if (suite === 'directed') {
    if (counts.failed !== 0 || counts.pending !== 0 || counts.todo !== 0) {
      errors.push({ check: 'report', error: `${suite} contains non-passed assertions` });
    }
    if (fixtureMatches.length !== 1 || fixtureMatches[0].relative !== OWNED_FIXTURE_FILE
      || fixtureMatches[0].status !== 'passed') {
      errors.push({ check: 'report', error: `${suite} owned fixture assertion mismatch` });
    }
    if (run.keepTestTmp !== true) errors.push({ check: 'directed', error: 'directed run must set CHESTNUT_KEEP_TEST_TMP' });
    const commandFiles = (run.command ?? []).filter(arg => String(arg).endsWith('.test.ts'))
      .map(normalizedSuffix);
    const expected = DIRECTED_FILES.map(normalizedSuffix);
    if (commandFiles.length !== expected.length || expected.some(file => !commandFiles.includes(file))) {
      errors.push({ check: 'directed', error: 'directed command file scope mismatch' });
    }
    if (run.childCode !== 0 || run.childSignal !== null) {
      errors.push({ check: 'directed', error: `child exit=${run.childCode}/${run.childSignal}` });
    }
  } else {
    if (run.keepTestTmp !== false) errors.push({ check: 'full', error: 'full run inherited keep flag' });
    const fullArgs = run.command ?? [];
    if (!fullArgs.includes('test:run')) errors.push({ check: 'full', error: 'full command does not invoke test:run' });
    if (fullArgs.some(arg => String(arg).endsWith('.test.ts'))) {
      errors.push({ check: 'full', error: 'full command contains explicit test files' });
    }
    if (run.childCode !== 0 || run.childSignal !== null) {
      errors.push({ check: 'full', error: `child exit=${run.childCode}/${run.childSignal}` });
    }
    for (const result of report.testResults) {
      for (const assertion of result.assertionResults ?? []) {
        if (assertion.status === 'passed') continue;
        if (assertion.status === 'failed') {
          errors.push({ check: 'full', error: `failed assertion in ${result.name}` });
          continue;
        }
        const relative = normalizeRepoRelative(repoRoot, result.name);
        if ((relative && DIRECTED_FILES.includes(relative))
          || String(assertion.fullName ?? '').includes(OWNED_FIXTURE_TEST)) {
          errors.push({ check: 'full', error: `target skip in ${result.name}` });
        } else {
          fullSkips.push({ file: result.name, fullName: assertion.fullName ?? '', status: assertion.status });
        }
      }
    }
  }
}

function evidenceErrorDetail(error) {
  return error && typeof error === 'object' && error.issue && typeof error.issue === 'object'
    ? { error: error.message, ...error.issue }
    : { error: error?.message ?? String(error) };
}

function parseActionLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new Error(`action JSON parse failed: ${error.message}`);
  }
  const record = decodeEncodedEvidence(parsed);
  if (!isRecordValue(record)) throw new Error('action fact did not decode to an object');
  const keys = ['ownership', 'step', 'cleanup'].filter(key => Object.prototype.hasOwnProperty.call(record, key));
  if (keys.length !== 1) throw new Error('action fact has unknown record shape');
  return record;
}

function verifyActions(root) {
  const errors = [];
  const hostRoot = path.join(root, 'directed', 'host-temp');
  const walked = walkTree(hostRoot);
  for (const item of walked.errors) {
    errors.push({
      check: 'actions',
      path: item.path === '.' ? 'directed/host-temp' : `directed/host-temp/${item.path}`,
      error: 'cannot scan directed host-temp',
      cause: item.error,
    });
  }
  const files = walked.entries
    .filter(entry => entry.type === 'file' && entry.path.endsWith(ACTIONS_FILE_SUFFIX))
    .map(entry => path.join(hostRoot, entry.path));
  if (files.length !== 1) {
    errors.push({ check: 'actions', error: `expected exactly one ${ACTIONS_FILE_SUFFIX}, found ${files.length}` });
    return { errors, recordCount: 0 };
  }
  let lines;
  try {
    lines = fs.readFileSync(files[0], 'utf8').split('\n');
  } catch (error) {
    errors.push({ check: 'actions', error: 'cannot read actions file', cause: encodeError(error) });
    return { errors, recordCount: 0 };
  }
  const records = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      records.push(parseActionLine(line));
    } catch (error) {
      errors.push({
        check: 'actions-parse', file: files[0], line: index + 1, ...evidenceErrorDetail(error),
      });
    }
  }
  if (errors.some(error => error.check === 'actions-parse')) return { errors, recordCount: records.length };
  const ownershipCount = records.filter(record => record.ownership !== undefined).length;
  const cleanupIndexes = records.map((record, index) => (record.cleanup !== undefined ? index : -1)).filter(index => index >= 0);
  if (ownershipCount !== 1 || records[0]?.ownership === undefined) {
    errors.push({ check: 'actions', error: 'expected one leading ownership record' });
  }
  if (cleanupIndexes.length !== 1 || cleanupIndexes[0] !== records.length - 1) {
    errors.push({ check: 'actions', error: 'expected exactly one trailing cleanup record' });
  }
  const steps = records.filter(record => record.step !== undefined).map(record => record.step);
  if (steps.length === 0) errors.push({ check: 'actions', error: 'no step records' });
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!isRecordValue(step) || typeof step.checkpoint !== 'string' || step.checkpoint.length === 0) {
      errors.push({ check: 'actions', error: `step ${index} checkpoint missing` });
    }
    if (typeof step.kind !== 'string') errors.push({ check: 'actions', error: `step ${index} kind missing` });
    const last = index === steps.length - 1;
    if (last) {
      if (step.kind !== 'complete' || step.outcome !== 'gone') {
        errors.push({ check: 'actions', error: 'last step must be complete/gone' });
      }
    } else if (step.kind !== 'progress') {
      errors.push({ check: 'actions', error: `intermediate step ${index} must be progress` });
    }
  }
  const ownership = records[0]?.ownership;
  if (!isRecordValue(ownership) || !Number.isSafeInteger(ownership.pid) || ownership.pid <= 0
    || typeof ownership.startedAtMs !== 'number' || !Number.isFinite(ownership.startedAtMs)) {
    errors.push({ check: 'actions', error: 'ownership pid/startedAtMs invalid' });
  }
  const cleanup = records.at(-1)?.cleanup;
  if (!isRecordValue(cleanup) || cleanup.kind !== 'confirmed_gone'
    || cleanup.retentionState !== 'pending_completion'
    || cleanup.completionError !== undefined || cleanup.retentionError !== undefined) {
    errors.push({ check: 'actions', error: 'cleanup terminal facts invalid' });
  } else {
    collectErrorArray(cleanup.evidenceErrors, 'actions', 'cleanup.evidenceErrors', errors);
    if (!Array.isArray(cleanup.observations) || cleanup.observations.length === 0) {
      errors.push({ check: 'actions', error: 'cleanup observations missing' });
    } else {
      const lastObservation = cleanup.observations.at(-1);
      if (!isRecordValue(lastObservation) || lastObservation.kind !== 'gone'
        || !isRecordValue(lastObservation.observation)) {
        errors.push({ check: 'actions', error: 'last cleanup observation must retain gone observation' });
      }
    }
    if (!Array.isArray(cleanup.attempts)) errors.push({ check: 'actions', error: 'cleanup attempts missing' });
  }

  let stdout;
  try {
    stdout = fs.readFileSync(path.join(root, 'directed', 'stdout.log'), 'utf8');
  } catch (error) {
    errors.push({ check: 'actions', error: 'cannot read directed stdout', cause: encodeError(error) });
    return { errors, recordCount: records.length };
  }
  const candidates = [];
  const stdoutLines = stdout.split('\n');
  for (let index = 0; index < stdoutLines.length; index += 1) {
    const line = stripVTControlCharacters(stdoutLines[index]).trim();
    if (!line.startsWith('{')) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!isRecordValue(parsed)) continue;
    if (!Array.isArray(parsed.facts) && parsed.version !== 1) continue;
    let fact;
    try {
      fact = decodeEncodedEvidence(parsed);
    } catch (error) {
      errors.push({
        check: 'stdout-evidence-parse',
        file: 'directed/stdout.log',
        line: index + 1,
        ...evidenceErrorDetail(error),
      });
      continue;
    }
    if (isRecordValue(fact) && Array.isArray(fact.fixture) && isRecordValue(fact.cleanup)) {
      candidates.push(fact);
    }
  }
  if (candidates.length !== 1) {
    errors.push({ check: 'actions', error: `expected one stdout terminal fact, found ${candidates.length}` });
    return { errors, recordCount: records.length };
  }
  const final = candidates[0];
  if (!isDeepStrictEqual(final.fixture, records)) {
    errors.push({ check: 'actions', error: 'stdout fixture array differs from action JSONL' });
  }
  if (final.cleanup.kind !== 'confirmed_gone' || final.cleanup.retentionState !== 'completed'
    || final.cleanup.completionError !== undefined || final.cleanup.retentionError !== undefined) {
    errors.push({ check: 'actions', error: 'stdout final cleanup must be completed without errors' });
  }
  if (!Array.isArray(final.cleanup.evidenceErrors) || final.cleanup.evidenceErrors.length !== 0) {
    errors.push({ check: 'actions', error: 'stdout final cleanup evidenceErrors present' });
  }
  if (!isRecordValue(cleanup)) return { errors, recordCount: records.length };
  const expectedFinal = { ...cleanup, retentionState: 'completed' };
  if (!isDeepStrictEqual(final.cleanup, expectedFinal)) {
    errors.push({ check: 'actions', error: 'stdout final cleanup differs from JSONL cleanup' });
  }
  return { errors, recordCount: records.length };
}

function outsideDirectedActionFiles(root) {
  const prefix = 'directed/host-temp/';
  return walkTree(root).entries
    .filter(entry => entry.type === 'file'
      && entry.path.endsWith(ACTIONS_FILE_SUFFIX)
      && !entry.path.startsWith(prefix))
    .map(entry => ({ path: entry.path, code: 'outside-directed-scope' }));
}

function verifyStageStatus(metadata, root, errors) {
  const original = readRequiredJson(root, 'stage-status.json', 'stage-status', errors);
  if (!isRecordValue(original)) return;
  if (metadata.stageStatus !== undefined && !isDeepStrictEqual(original, metadata.stageStatus)) {
    errors.push({ check: 'metadata-original-mismatch', error: 'stage-status.json differs from metadata snapshot' });
  }
  if (original.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ check: 'stage-status', error: `schemaVersion=${original.schemaVersion}` });
  }
  const stages = original.stages;
  if (!isRecordValue(stages)) {
    errors.push({ check: 'stage-status', error: 'stages missing' });
    return;
  }
  const expectedStages = {
    install: [['pnpm', 'install', '--frozen-lockfile']],
    build: [['pnpm', 'run', 'build']],
    static: [
      ['pnpm', 'run', 'typecheck'],
      ['pnpm', 'run', 'lint:arch'],
      ['pnpm', 'run', 'lint:lint'],
    ],
    tooling: [[
      'pnpm', 'exec', 'vitest', 'run', '--config', '.config/vitest.config.ts',
      'tests/design/process-termination-acceptance.test.ts',
      'tests/design/process-termination-acceptance.integration.test.ts',
      '--reporter=default',
    ]],
  };
  const names = Object.keys(expectedStages);
  if (Object.keys(stages).length !== names.length
    || names.some(name => !Object.prototype.hasOwnProperty.call(stages, name))) {
    errors.push({ check: 'stage-status', error: 'stage set mismatch' });
  }
  for (const name of names) {
    const stage = stages[name];
    if (!isRecordValue(stage) || stage.state !== 'finished') {
      errors.push({ check: 'stage-status', error: `${name} not finished` });
      continue;
    }
    if (!Array.isArray(stage.errors)) {
      errors.push({ check: 'stage-status', error: `${name} errors missing` });
    } else {
      for (const cause of stage.errors) errors.push({ check: 'stage-status', error: `${name} error`, cause });
    }
    if (!Array.isArray(stage.commands) || stage.commands.length !== expectedStages[name].length) {
      errors.push({ check: 'stage-status', error: `${name} command count mismatch` });
      continue;
    }
    for (let index = 0; index < stage.commands.length; index += 1) {
      const command = stage.commands[index];
      const expected = expectedStages[name][index];
      if (!isRecordValue(command) || !Array.isArray(command.command)
        || !isDeepStrictEqual(command.command, expected)) {
        errors.push({ check: 'stage-status', error: `${name} command ${index} argv mismatch` });
        continue;
      }
      if (command.state !== 'finished') {
        errors.push({ check: 'stage-status', error: `${name} command ${index} not finished` });
      }
      const started = Date.parse(command.startedAt);
      const ended = Date.parse(command.endedAt);
      if (Number.isNaN(started) || Number.isNaN(ended) || ended < started) {
        errors.push({ check: 'stage-status', error: `${name} command ${index} invalid time` });
      }
      if (command.childExitCode !== 0 || command.logExitCode !== 0) {
        errors.push({ check: 'stage-status', error: `${name} command ${index} exit codes` });
      }
    }
  }
}

export function verifyRoot({ root, sha, platform, nodeMajor }) {
  const rootDir = path.resolve(root);
  const errors = [];
  const checks = [];
  const fullSkips = [];
  const fail = (check, error, extra = {}) => errors.push({ check, error, ...extra });
  const platformName = normalizePlatform(platform);
  const requiredSuites = platformName === 'linux'
    ? ['directed', 'full']
    : platformName === 'darwin' ? ['directed'] : [];
  if (requiredSuites.length === 0) {
    fail('platform', `unsupported platform for required suites: ${platform}`);
  }

  const files = verifyFilesManifest(rootDir);
  errors.push(...files.errors);
  checks.push({ name: 'files-integrity', ok: files.errors.length === 0, detail: `${files.errors.length} error(s)` });

  let metadata = null;
  try {
    const stat = fs.lstatSync(path.join(rootDir, 'metadata.json'));
    if (!stat.isFile()) throw new Error('metadata.json is not a regular file');
    metadata = readJson(path.join(rootDir, 'metadata.json'));
  } catch (error) {
    fail('metadata', 'cannot read metadata.json', { cause: encodeError(error) });
  }
  for (const name of requiredSuites) {
    if (metadata?.suites?.[name]?.present !== true) {
      fail('required-suite', 'missing-or-not-present', { suite: name });
    }
    let stat = null;
    try {
      stat = fs.lstatSync(path.join(rootDir, name));
    } catch (error) {
      fail('required-suite', 'suite directory missing', { suite: name, cause: encodeError(error) });
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      fail('required-suite', 'suite path is not a real directory', { suite: name });
    }
  }
  let identity = {};
  if (isRecordValue(metadata)) {
    if (metadata.schemaVersion !== SCHEMA_VERSION) fail('metadata', `schemaVersion=${metadata.schemaVersion}`);
    collectErrorArray(metadata.errors, 'metadata', 'metadata.errors', errors);
    if (!isRecordValue(metadata.suites)) fail('metadata', 'suites must be an object');
    identity = isRecordValue(metadata.identity) ? metadata.identity : {};
    const identityErrors = [];
    if (identity.sha !== sha) identityErrors.push(`sha=${identity.sha} != ${sha}`);
    if (normalizePlatform(identity.platform) !== normalizePlatform(platform)) {
      identityErrors.push(`platform=${identity.platform} != ${platform}`);
    }
    const node = String(identity.node ?? '').replace(/^v/, '').split('.')[0];
    if (node !== String(nodeMajor)) identityErrors.push(`node=${identity.node} != ${nodeMajor}`);
    if (!identity.runId || !identity.runAttempt) identityErrors.push('run id/attempt missing');
    for (const error of identityErrors) fail('identity', error);
    checks.push({ name: 'metadata-identity', ok: identityErrors.length === 0, detail: identityErrors.join('; ') || 'ok' });
    verifyPresteps(metadata, rootDir, errors);
    verifyStageStatus(metadata, rootDir, errors);

    for (const rel of ['build-before.json', 'build-after.json']) {
      const original = readRequiredJson(rootDir, rel, 'build', errors);
      const copy = rel === 'build-before.json' ? metadata.build?.before : metadata.build?.after;
      if (original && copy && !isDeepStrictEqual(original, copy)) {
        fail('metadata-original-mismatch', `${rel} differs from metadata snapshot`);
      }
    }
    const before = metadata.build?.before ?? null;
    const after = metadata.build?.after ?? null;
    verifyBuildManifest(before, null, errors);
    verifyBuildManifest(after, null, errors);
    const presentSuites = SUITES.filter(name => metadata.suites?.[name]?.present);
    if (presentSuites.length > 0) {
      const first = metadata.suites[presentSuites[0]].buildBefore;
      const last = metadata.suites[presentSuites.at(-1)].buildAfter;
      if (first && !isDeepStrictEqual(before, first)) {
        fail('build', 'root build-before differs from the first suite');
      }
      if (last && !isDeepStrictEqual(after, last)) {
        fail('build', 'root build-after differs from the last suite');
      }
    }
    const recomputedChanges = distChanged(before, after);
    const recordedChanges = Array.isArray(metadata.build?.changed) ? metadata.build.changed : null;
    if (!recordedChanges) fail('build', 'metadata.build.changed missing');
    if (recomputedChanges.length > 0) fail('build', `dist changed during acceptance: ${recomputedChanges.join(',')}`);
    if (recordedChanges && recordedChanges.length > 0) {
      fail('build', `recorded dist changes: ${recordedChanges.join(',')}`);
    }
    for (const name of SUITES) {
      const suite = metadata.suites[name];
      if (!suite?.present) continue;
      if (!isRecordValue(suite.runResult)) {
        fail('run-result', 'metadata run-result snapshot missing', { suite: name });
      }
      const originalRun = readRequiredJson(rootDir, `${name}/run-result.json`, 'run-result', errors);
      const originalBefore = readRequiredJson(rootDir, `${name}/build-before.json`, 'build', errors);
      const originalAfter = readRequiredJson(rootDir, `${name}/build-after.json`, 'build', errors);
      if (originalRun && suite.runResult && !isDeepStrictEqual(originalRun, suite.runResult)) {
        fail('metadata-original-mismatch', `${name}/run-result.json differs from metadata snapshot`);
      }
      if (originalBefore && suite.buildBefore && !isDeepStrictEqual(originalBefore, suite.buildBefore)) {
        fail('metadata-original-mismatch', `${name}/build-before.json differs from metadata snapshot`);
      }
      if (originalAfter && suite.buildAfter && !isDeepStrictEqual(originalAfter, suite.buildAfter)) {
        fail('metadata-original-mismatch', `${name}/build-after.json differs from metadata snapshot`);
      }
      verifyBuildManifest(originalBefore, name, errors);
      verifyBuildManifest(originalAfter, name, errors);
      const suiteChanges = distChanged(originalBefore, originalAfter);
      if (suiteChanges.length > 0) fail('build', `${name} dist changed: ${suiteChanges.join(',')}`);
      if (originalRun) {
        verifyRunResultShape(originalRun, name, errors);
        verifyRunIdentity(originalRun, name, sha, platform, nodeMajor, errors);
        verifyStreamDelivery(originalRun, name, rootDir, errors);
        if (name === 'full') verifyFullPackageOriginals(rootDir, originalRun, errors);
      }
    }
    checks.push({ name: 'presteps', ok: !errors.some(item => item.check === 'presteps'), detail: 'four stages' });
    checks.push({ name: 'build', ok: !errors.some(item => item.check === 'build'), detail: 'dist manifests' });
  }

  const suite = name => metadata?.suites?.[name];
  for (const name of SUITES) {
    const present = suite(name);
    if (!present?.present) continue;
    const run = present.runResult;
    if (!run) continue;
    const scope = verifyScope(rootDir, name, run, errors);
    if (scope !== null) verifyReportCoverage(rootDir, name, run, scope, errors, fullSkips);
  }
  checks.push({
    name: 'scope-report',
    ok: !errors.some(item => item.check === 'scope' || item.check === 'report'),
    detail: 'collected scope and report coverage',
  });
  const actions = verifyActions(rootDir);
  errors.push(...actions.errors);
  checks.push({ name: 'actions', ok: actions.errors.length === 0, detail: `${actions.recordCount} record(s)` });
  const diagnostics = outsideDirectedActionFiles(rootDir);

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: errors.length === 0,
    generatedAt: nowIso(),
    sha,
    platform,
    nodeMajor: String(nodeMajor),
    checks,
    errors,
    fullSkips,
    diagnostics,
    notes: [
      'verify checks delivery facts only; Step E still reviews platform provenance and action semantics.',
      ...(fullSkips.length > 0 ? ['full-suite skips are listed for review; target/fixture skips are rejected.'] : []),
    ],
  };
}

function snapshotArchiveTree(root) {
  const entries = [];
  const excluded = [];
  const errors = [];
  const blocking = [];
  const visit = relative => {
    if (relative !== '') entries.push({ path: relative, type: 'dir' });
    const full = path.join(root, relative);
    let dirents;
    try {
      dirents = fs.readdirSync(full, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      const diagnostic = { path: relative || '.', error: encodeError(error) };
      if (relative === '') blocking.push({ label: 'archive-root', ...diagnostic });
      else errors.push(diagnostic);
      return;
    }
    for (const entry of dirents) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (!isRelativeSafePath(child)) {
        errors.push({ path: child, error: 'unsafe archive path' });
        continue;
      }
      const childFull = path.join(root, child);
      let stat;
      try { stat = fs.lstatSync(childFull); } catch (error) {
        errors.push({ path: child, error: encodeError(error) });
        continue;
      }
      if (stat.isDirectory()) {
        visit(child);
      } else if (stat.isFile()) {
        try {
          entries.push({ path: child, type: 'file', size: stat.size, sha256: sha256File(childFull) });
        } catch (error) {
          errors.push({ path: child, error: encodeError(error) });
        }
      } else if (stat.isSymbolicLink()) {
        let target = null;
        try { target = fs.readlinkSync(childFull); } catch (error) {
          errors.push({ path: child, error: encodeError(error) });
        }
        excluded.push({ path: child, type: 'symlink', target });
        errors.push({ path: child, type: 'symlink', error: 'links are not archived; target retained' });
      } else {
        const type = stat.isFIFO() ? 'fifo' : stat.isSocket() ? 'socket' : 'special';
        excluded.push({ path: child, type });
        errors.push({ path: child, type, error: 'special files are not archived' });
      }
    }
  };
  visit('');
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, excluded, errors, blocking };
}

function archiveFingerprint(entries) {
  return entries.map(entry => `${entry.path}:${entry.type}:${entry.size ?? ''}:${entry.sha256 ?? ''}`).join('\n');
}

function toEvidenceBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.from(String(value), 'utf8');
}

export function archiveRoot({
  root,
  out,
  spawnSyncImpl = spawnSync,
  writeFileSyncImpl = fs.writeFileSync,
}) {
  const rootDir = path.resolve(root);
  const outDir = path.resolve(out);
  const startedAt = nowIso();
  const archivePath = path.join(outDir, 'evidence.tar');
  const listPath = path.join(outDir, 'archive-files.nul');
  const shaPath = path.join(outDir, 'evidence.tar.sha256');
  const resultPath = path.join(outDir, 'archive-result.json');
  const blocking = [];
  const entryErrors = [];
  const tarErrors = [];
  let tarResult = null;
  let sha256 = null;
  let bytes = null;

  const finish = (archiveState, beforeSnapshot = null) => {
    const allErrors = [...blocking, ...entryErrors, ...tarErrors];
    const result = {
      schemaVersion: SCHEMA_VERSION,
      root: rootDir,
      transport: outDir,
      archiveState,
      startedAt,
      endedAt: nowIso(),
      tarCode: tarResult?.status ?? null,
      tarSignal: tarResult?.signal ?? null,
      tarError: tarResult?.error ? encodeError(tarResult.error) : null,
      tarCommand: tarResult === null ? null
        : ['tar', '-cf', archivePath, '--no-recursion', '-C', rootDir, '--null', '-T', listPath],
      sha256,
      bytes,
      blocking,
      errors: allErrors,
      entries: beforeSnapshot?.entries.length ?? 0,
      safeEntries: beforeSnapshot?.entries ?? [],
      excluded: beforeSnapshot?.excluded ?? [],
    };
    const ok = archiveState === 'complete' && allErrors.length === 0;
    return { ok, errors: allErrors, result, archivePath, shaPath, resultPath };
  };

  if (rootDir === outDir || outDir.startsWith(`${rootDir}${path.sep}`)
    || rootDir.startsWith(`${outDir}${path.sep}`)) {
    blocking.push({ label: 'archive', error: 'root and transport directories must be separate' });
    return finish('not_created');
  }
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (error) {
    blocking.push({ label: 'archive-transport', error: encodeError(error) });
    return finish('not_created');
  }

  const beforeSnapshot = snapshotArchiveTree(rootDir);
  blocking.push(...beforeSnapshot.blocking);
  entryErrors.push(...beforeSnapshot.errors);
  const safeEntries = beforeSnapshot.entries;
  if (safeEntries.length === 0) {
    blocking.push({ label: 'archive-empty', error: 'no verified entries can be archived' });
  }
  const listContent = safeEntries.map(entry => entry.path).join('\0')
    + (safeEntries.length > 0 ? '\0' : '');
  try {
    writeFileSyncImpl(listPath, listContent);
  } catch (error) {
    blocking.push({ label: 'archive-list-write', error: encodeError(error) });
  }

  const canAttemptTar = blocking.length === 0 && safeEntries.length > 0;
  let tarSucceeded = false;
  if (canAttemptTar) {
    tarResult = spawnSyncImpl(
      'tar',
      ['-cf', archivePath, '--no-recursion', '-C', rootDir, '--null', '-T', listPath],
      { env: { ...process.env, COPYFILE_DISABLE: '1' } },
    );
    const stdoutBytes = toEvidenceBytes(tarResult.stdout);
    const stderrBytes = toEvidenceBytes(tarResult.stderr);
    if (tarResult.error) tarErrors.push({ label: 'tar-error', error: encodeError(tarResult.error) });
    if (tarResult.signal !== null && tarResult.signal !== undefined) {
      tarErrors.push({ label: 'tar-signal', signal: tarResult.signal });
    }
    if (tarResult.status !== 0) {
      tarErrors.push({
        label: 'tar-exit',
        status: tarResult.status,
        stdoutBytes: stdoutBytes.length,
        stderrBytes: stderrBytes.length,
        stdoutText: stdoutBytes.toString('utf8'),
        stderrText: stderrBytes.toString('utf8'),
      });
    }
    tarSucceeded = !tarResult.error
      && (tarResult.signal === null || tarResult.signal === undefined)
      && tarResult.status === 0;
    for (const [name, content] of [
      ['tar.stdout.log', stdoutBytes],
      ['tar.stderr.log', stderrBytes],
    ]) {
      try {
        writeFileSyncImpl(path.join(outDir, name), content);
      } catch (error) {
        tarErrors.push({ label: `archive-${name}-write`, error: encodeError(error) });
      }
    }
  }

  const afterSnapshot = snapshotArchiveTree(rootDir);
  blocking.push(...afterSnapshot.blocking);
  entryErrors.push(...afterSnapshot.errors);
  if (archiveFingerprint(beforeSnapshot.entries) !== archiveFingerprint(afterSnapshot.entries)) {
    tarErrors.push({ label: 'archive-unstable', error: 'source entries changed during archiving' });
  }

  if (tarSucceeded) {
    try {
      const content = fs.readFileSync(archivePath);
      if (content.length === 0) throw new Error('archive is empty');
      sha256 = sha256Buffer(content);
      bytes = content.length;
      try {
        writeFileSyncImpl(shaPath, `${sha256}  evidence.tar\n`);
      } catch (error) {
        tarErrors.push({ label: 'archive-digest-write', error: encodeError(error) });
      }
    } catch (error) {
      tarErrors.push({ label: 'archive-hash', error: encodeError(error) });
    }
  }

  const allErrors = [...blocking, ...entryErrors, ...tarErrors];
  const archiveState = canAttemptTar && tarSucceeded && sha256 !== null
    ? (allErrors.length === 0 ? 'complete' : 'partial')
    : 'not_created';
  const result = finish(archiveState, beforeSnapshot).result;
  try {
    writeJson(resultPath, result, writeFileSyncImpl);
  } catch (error) {
    result.errors.push({ label: 'archive-result-write', error: encodeError(error) });
    result.archiveState = archiveState === 'complete' ? 'partial' : archiveState;
  }
  const ok = result.archiveState === 'complete' && result.errors.length === 0;
  return { ok, errors: result.errors, result, archivePath, shaPath, resultPath };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    options[key] = value;
    index += 1;
  }
  return { command, options };
}

function writeStream(stream, text) {
  return new Promise(resolve => {
    try {
      stream.write(text, () => resolve());
    } catch {
      resolve();
    }
  });
}

function usage() {
  return [
    'Usage:',
    '  node scripts/process-termination-acceptance.mjs run --suite directed|full --out <dir>',
    '  node scripts/process-termination-acceptance.mjs seal --root <dir>',
    '  node scripts/process-termination-acceptance.mjs verify --root <dir> --sha <sha> --platform <Linux|macOS> --node-major <n>',
    '  node scripts/process-termination-acceptance.mjs archive --root <dir> --out <transport>',
  ].join('\n');
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    await writeStream(process.stderr, `${error.message}\n${usage()}\n`);
    return 2;
  }
  const { command, options } = parsed;
  if (command === 'run') {
    if (!options.suite || !options.out) {
      await writeStream(process.stderr, `${usage()}\n`);
      return 2;
    }
    try {
      const { exitCode, result } = await runSuite({ suite: options.suite, out: options.out });
      await writeStream(process.stdout, `${JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        suite: options.suite,
        exitCode,
        childCode: result.childCode,
        childSignal: result.childSignal,
        evidenceErrors: result.evidenceErrors,
      }, null, 2)}\n`);
      return exitCode;
    } catch (error) {
      await writeStream(process.stderr, `acceptance run failed: ${error?.stack ?? error}\n`);
      return 1;
    }
  }
  if (command === 'seal') {
    if (!options.root) {
      await writeStream(process.stderr, `${usage()}\n`);
      return 2;
    }
    const result = sealRoot(options.root);
    await writeStream(process.stdout, `${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) await writeStream(process.stderr, `seal failed:\n${JSON.stringify(result.errors, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (command === 'archive') {
    if (!options.root || !options.out) {
      await writeStream(process.stderr, `${usage()}\n`);
      return 2;
    }
    const result = archiveRoot({ root: options.root, out: options.out });
    await writeStream(process.stdout, `${JSON.stringify(result.result, null, 2)}\n`);
    if (!result.ok) await writeStream(process.stderr, `archive failed with ${result.errors.length} error(s)\n`);
    return result.ok ? 0 : 1;
  }
  if (command === 'verify') {
    if (!options.root || !options.sha || !options.platform || !options['node-major']) {
      await writeStream(process.stderr, `${usage()}\n`);
      return 2;
    }
    const result = verifyRoot({
      root: options.root,
      sha: options.sha,
      platform: options.platform,
      nodeMajor: options['node-major'],
    });
    await writeStream(process.stdout, `${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) await writeStream(process.stderr, `verify failed with ${result.errors.length} error(s)\n`);
    return result.ok ? 0 : 1;
  }
  await writeStream(process.stderr, `${usage()}\n`);
  return 2;
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().then(code => process.exit(code)).catch(async error => {
    await writeStream(process.stderr, `acceptance command crashed: ${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
