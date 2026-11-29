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
import { pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 1;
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

function childCommand(suite, out) {
  const report = path.join(out, 'report.json');
  if (suite === 'directed') {
    return [
      'exec', 'vitest', 'run', '--config', '.config/vitest.config.ts',
      ...DIRECTED_FILES, ...REPORTER_ARGS, `--outputFile.json=${report}`,
    ];
  }
  return ['test:run', ...REPORTER_ARGS, `--outputFile.json=${report}`];
}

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

export function runSuite({
  suite,
  out,
  cwd = process.cwd(),
  env = process.env,
  spawnImpl = spawn,
  collectContextImpl = collectContext,
  collectSourceImpl = collectSource,
  io = {},
}) {
  if (!SUITES.includes(suite)) throw new Error(`Unknown suite: ${suite}`);
  const outDir = path.resolve(out);
  prepareEmptyDir(outDir);
  const openSync = io.openSync ?? fs.openSync;
  const writeSync = io.writeSync ?? fs.writeSync;
  const closeSync = io.closeSync ?? fs.closeSync;
  const writeFileSync = io.writeFileSync ?? fs.writeFileSync;
  const stdoutTarget = io.stdout ?? process.stdout;
  const stderrTarget = io.stderr ?? process.stderr;
  const now = io.now ?? nowIso;

  const evidenceErrors = [];
  const context = collectContextImpl(cwd);
  for (const error of context.errors) evidenceErrors.push(error);

  const hostTempDir = path.join(outDir, 'host-temp');
  fs.mkdirSync(hostTempDir, { recursive: true });
  const childEnv = { ...env };
  delete childEnv.CHESTNUT_RUN_ROOT;
  delete childEnv.CHESTNUT_INVOCATION_ID;
  delete childEnv.CHESTNUT_KEEP_TEST_TMP;
  childEnv.CHESTNUT_HOST_TMPDIR = hostTempDir;
  if (suite === 'directed') childEnv.CHESTNUT_KEEP_TEST_TMP = '1';

  const args = childCommand(suite, outDir);
  const command = [pnpmBinary(), ...args];
  const startedAt = now();
  const stdoutDelivery = newStreamDelivery();
  const stderrDelivery = newStreamDelivery();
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
  const initialStateWritten = writeRunResult() === undefined;
  const preSpawnBlocked = !initialStateWritten
    || context.errors.length > 0
    || buildBefore.errors.length > 0
    || !buildBefore.exists;

  return new Promise(resolve => {
    let stdoutFd;
    let stderrFd;
    let finished = false;

    const finalize = async (spawned, code, signal) => {
      if (finished) return;
      finished = true;
      childCode = code;
      childSignal = signal;
      if (spawned) state = 'finished';
      endedAt = now();
      const openStreams = [];
      if (typeof stdoutFd === 'number') openStreams.push({ name: 'stdout', fd: stdoutFd, delivery: stdoutDelivery });
      if (typeof stderrFd === 'number') openStreams.push({ name: 'stderr', fd: stderrFd, delivery: stderrDelivery });
      for (const stream of openStreams) {
        try {
          closeSync(stream.fd);
          stream.delivery.fileClosed = true;
        } catch (error) {
          evidenceErrors.push({ label: `${stream.name}-close`, stream: stream.name, error: encodeError(error) });
        }
      }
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
      if (!spawned) state = 'not_started';
      const finalWriteError = writeRunResult();
      finalWriteSucceeded = finalWriteError === undefined;
      const complete = streamDeliveryComplete(stdoutDelivery) && streamDeliveryComplete(stderrDelivery);
      const exitCode = spawned && state === 'finished' && complete
        && childCode === 0 && childSignal === null
        && evidenceErrors.length === 0 && finalWriteSucceeded ? 0 : 1;
      resolve({ exitCode, result: resultBase() });
    };

    try {
      stdoutFd = openSync(path.join(outDir, 'stdout.log'), 'w');
    } catch (error) {
      evidenceErrors.push({ label: 'stdout-open', stream: 'stdout', error: encodeError(error) });
      stdoutFd = undefined;
    }
    try {
      stderrFd = openSync(path.join(outDir, 'stderr.log'), 'w');
    } catch (error) {
      evidenceErrors.push({ label: 'stderr-open', stream: 'stderr', error: encodeError(error) });
      stderrFd = undefined;
    }
    if (preSpawnBlocked || typeof stdoutFd !== 'number' || typeof stderrFd !== 'number') {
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
      child = spawnImpl(command[0], args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const presteps = ['install', 'build', 'static', 'tooling'].map(name => ({
    name,
    exitCode: readExitCode(name),
    logPresent: fs.existsSync(path.join(rootDir, `${name}.log`)),
  }));

  const metadata = {
    schemaVersion: SCHEMA_VERSION,
    sealedAt: nowIso(),
    root: rootDir,
    identity: firstIdentity,
    suites,
    presteps,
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
  const files = {
    schemaVersion: SCHEMA_VERSION,
    sealedAt: nowIso(),
    complete: errors.length === 0 && walked.errors.length === 0,
    errors: [...walked.errors, ...errors],
    entries,
  };
  try {
    writeJson(filesPath, files, writeFileSyncImpl);
  } catch (error) {
    return {
      ok: false,
      errors: [...errors, { label: 'files-write', error: encodeError(error) }],
      metadataPath,
      filesPath,
    };
  }
  return { ok: errors.length === 0, errors, metadataPath, filesPath };
}

function decodeEncodedEvidence(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.version !== 1 || !Array.isArray(parsed.facts)) {
    return parsed;
  }
  const nodes = new Map();
  const collect = value => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (typeof value.id === 'number' && typeof value.type === 'string'
      && Array.isArray(value.properties)) {
      nodes.set(value.id, value);
    }
    for (const key of Reflect.ownKeys(value)) {
      const item = value[key];
      if (Array.isArray(item)) {
        for (const child of item) {
          collect(child);
          if (child && typeof child === 'object') {
            if (child.key) collect(child.key);
            if (child.descriptor) {
              collect(child.descriptor.value);
              collect(child.descriptor.get);
              collect(child.descriptor.set);
            }
          }
        }
      } else {
        collect(item);
      }
    }
  };
  collect(parsed.facts);
  const cache = new Map();
  for (const [id, node] of nodes) {
    if (node.type === 'Array') cache.set(id, []);
    else if (node.type === 'Buffer') cache.set(id, { $type: 'Buffer', bytesBase64: node.bytesBase64 ?? null });
    else if (node.type === 'Function') cache.set(id, { $type: 'Function' });
    else if (node.type === 'Error' || node.type === 'AggregateError') cache.set(id, { $type: node.type });
    else cache.set(id, {});
  }
  const decode = value => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(decode);
    if (typeof value.id === 'number' && typeof value.type === 'string'
      && Array.isArray(value.properties)) {
      const target = cache.get(value.id) ?? {};
      cache.set(value.id, target);
      for (const prop of value.properties) {
        const key = typeof prop.key === 'string'
          ? prop.key
          : (prop.key && prop.key.type === 'symbol' ? `[symbol:${prop.key.description ?? ''}]` : null);
        if (key === null) continue;
        if (Array.isArray(target) && (key === 'length' || !/^\d+$/.test(key))) continue;
        if (prop.descriptor?.kind === 'data') target[key] = decode(prop.descriptor.value);
        else target[key] = { $type: 'accessor' };
      }
      return target;
    }
    if (value.type === 'ref') return cache.get(value.id) ?? { $ref: value.id };
    if (value.type === 'undefined') return undefined;
    if (value.type === 'number') {
      if (value.value === 'NaN') return Number.NaN;
      if (value.value === 'Infinity') return Number.POSITIVE_INFINITY;
      if (value.value === '-Infinity') return Number.NEGATIVE_INFINITY;
      if (value.value === '-0') return -0;
      return Number(value.value);
    }
    if (value.type === 'bigint') return value.decimal;
    if (value.type === 'symbol') return `[symbol:${value.description ?? ''}]`;
    return value;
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

function parseActionRecords(root) {
  const files = walkTree(root).entries
    .filter(entry => entry.type === 'file' && entry.path.endsWith(ACTIONS_FILE_SUFFIX))
    .map(entry => entry.path);
  const records = [];
  const errors = [];
  for (const file of files) {
    const full = path.join(root, file);
    let lines;
    try {
      lines = fs.readFileSync(full, 'utf8').split('\n');
    } catch (error) {
      errors.push({ file, error: encodeError(error) });
      continue;
    }
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line) continue;
      try {
        records.push({ file, line: index + 1, record: decodeEvidenceRecord(line) });
      } catch (error) {
        errors.push({ file, line: index + 1, error: encodeError(error) });
      }
    }
  }
  return { files, records, errors };
}

function verifyActionEvidence(root) {
  const errors = [];
  const { files, records } = parseActionRecords(root);
  if (files.length === 0) {
    errors.push({ check: 'actions', error: `missing ${ACTIONS_FILE_SUFFIX}` });
    return { errors, records: [] };
  }
  const ownership = records.find(item => item.record && typeof item.record === 'object' && item.record.ownership);
  if (!ownership || typeof ownership.record.ownership.pid !== 'number') {
    errors.push({ check: 'actions', error: 'missing ownership record with numeric pid' });
  }
  const complete = records.find(item => item.record?.step?.kind === 'complete'
    && item.record.step.outcome === 'gone');
  if (!complete) errors.push({ check: 'actions', error: 'missing complete/gone step record' });
  const cleanup = records.find(item => item.record?.cleanup?.kind === 'confirmed_gone');
  if (!cleanup) {
    errors.push({ check: 'actions', error: 'missing confirmed_gone cleanup record' });
  } else {
    const value = cleanup.record.cleanup;
    // The artifact record is written before retention.complete; the returned
    // fixture result (and its passed assertion) proves the final completed state.
    if (value.retentionState !== 'completed' && value.retentionState !== 'pending_completion') {
      errors.push({ check: 'actions', error: `cleanup retentionState=${value.retentionState}` });
    }
    if (value.completionError !== undefined) {
      errors.push({ check: 'actions', error: 'cleanup completionError present' });
    }
    if (value.retentionError !== undefined) {
      errors.push({ check: 'actions', error: 'cleanup retentionError present' });
    }
    if (!Array.isArray(value.evidenceErrors) || value.evidenceErrors.length !== 0) {
      errors.push({ check: 'actions', error: 'cleanup evidenceErrors present' });
    }
  }
  return { errors, records };
}

function verifyFilesManifest(root) {
  const errors = [];
  const filesPath = path.join(root, 'files.json');
  let manifest;
  try {
    manifest = readJson(filesPath);
  } catch (error) {
    return { errors: [{ check: 'files', error: `cannot read files.json: ${String(error)}` }], manifest: null };
  }
  if (manifest?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(manifest.entries)) {
    return { errors: [{ check: 'files', error: 'invalid files.json schema' }], manifest };
  }
  if (manifest.complete !== true) errors.push({ check: 'files', error: 'seal reported an incomplete manifest' });
  const listed = new Map(manifest.entries.map(entry => [entry.path, entry]));
  const walked = walkTree(root);
  for (const error of walked.errors) errors.push({ check: 'files', error: `walk: ${JSON.stringify(error)}` });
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

export function verifyRoot({ root, sha, platform, nodeMajor }) {
  const rootDir = path.resolve(root);
  const errors = [];
  const checks = [];
  const fullSkips = [];
  const addCheck = (name, ok, detail) => checks.push({ name, ok, detail });
  const fail = (check, error) => errors.push({ check, error });

  const files = verifyFilesManifest(rootDir);
  errors.push(...files.errors);
  addCheck('files-integrity', files.errors.length === 0, `${files.errors.length} error(s)`);

  let metadata = null;
  try {
    metadata = readJson(path.join(rootDir, 'metadata.json'));
  } catch (error) {
    fail('metadata', `cannot read metadata.json: ${String(error)}`);
  }
  if (metadata !== null) {
    if (metadata.schemaVersion !== SCHEMA_VERSION) fail('metadata', 'invalid schemaVersion');
    if (Array.isArray(metadata.errors) && metadata.errors.length > 0) {
      fail('metadata', `seal recorded ${metadata.errors.length} error(s)`);
    }
    const identity = metadata.identity ?? {};
    const identityErrors = [];
    if (identity.sha !== sha) identityErrors.push(`sha=${identity.sha} != ${sha}`);
    if (normalizePlatform(identity.platform) !== normalizePlatform(platform)) {
      identityErrors.push(`platform=${identity.platform} != ${platform}`);
    }
    const node = String(identity.node ?? '').replace(/^v/, '').split('.')[0];
    if (node !== String(nodeMajor)) identityErrors.push(`node=${identity.node} != major ${nodeMajor}`);
    if (!identity.runId || !identity.runAttempt) identityErrors.push('missing run id/attempt');
    if (identity.trackedStatus) identityErrors.push('tracked source tree was dirty');
    if (identityErrors.length > 0) fail('identity', identityErrors.join('; '));
    addCheck('metadata-identity', identityErrors.length === 0,
      `sha=${identity.sha} platform=${identity.platform} node=${identity.node}`);
    for (const name of SUITES) {
      const runResult = metadata.suites?.[name]?.runResult;
      if (!runResult) continue;
      const suiteIdentityValue = suiteIdentity(runResult);
      for (const key of ['sha', 'tree', 'platform', 'node', 'runId', 'runAttempt']) {
        if (suiteIdentityValue[key] !== identity[key]) {
          fail('identity', `${name}.${key}=${suiteIdentityValue[key]} != ${identity[key]}`);
        }
      }
      const trackedStatus = runResult.context?.git?.trackedStatus ?? '';
      if (trackedStatus !== '') fail('identity', `${name} tracked source changes present`);
      const githubSha = runResult.context?.github?.sha;
      if (githubSha !== null && githubSha !== undefined && githubSha !== sha) {
        fail('identity', `${name} GITHUB_SHA=${githubSha} != ${sha}`);
      }
    }
    const badPresteps = (metadata.presteps ?? []).filter(
      step => step.exitCode !== null && step.exitCode !== 0,
    );
    if (badPresteps.length > 0) {
      fail('presteps', badPresteps.map(step => `${step.name}=${step.exitCode}`).join(','));
    }
    addCheck('presteps', badPresteps.length === 0, `${metadata.presteps?.length ?? 0} recorded`);
  }

  const suite = name => metadata?.suites?.[name];
  const directed = suite('directed');
  if (!directed?.present) {
    fail('directed', 'missing directed suite');
  } else {
    const run = directed.runResult;
    const report = directed.reportPresent ? (() => {
      try { return readJson(path.join(rootDir, 'directed', 'report.json')); } catch { return null; }
    })() : null;
    if (!run) fail('directed', 'missing run-result.json');
    if (!report) fail('directed', 'missing report.json');
    if (run) {
      if (run.keepTestTmp !== true) fail('directed', 'directed run must set CHESTNUT_KEEP_TEST_TMP');
      const childOk = run.childCode === 0 && run.childSignal === null;
      if (!childOk) fail('directed', `childCode=${run.childCode} childSignal=${run.childSignal}`);
      const commandFiles = (run.command ?? []).filter(arg => String(arg).endsWith('.test.ts'))
        .map(normalizedSuffix);
      const expected = DIRECTED_FILES.map(normalizedSuffix);
      if (commandFiles.length !== expected.length
        || expected.some(file => !commandFiles.includes(file))) {
        fail('directed', `command file scope mismatch: ${JSON.stringify(commandFiles)}`);
      }
      if (report) {
        if (report.success !== childOk) fail('directed', 'report success disagrees with child exit');
        if (report.numFailedTests !== 0) fail('directed', `numFailedTests=${report.numFailedTests}`);
        if ((report.numPendingTests ?? 0) + (report.numTodoTests ?? 0) !== 0) {
          fail('directed', 'report contains skipped tests');
        }
        const results = Array.isArray(report.testResults) ? report.testResults : [];
        for (const file of DIRECTED_FILES) {
          const result = findReportFile(results, file);
          if (!result) {
            fail('directed', `report missing ${file}`);
            continue;
          }
          for (const assertion of assertionStatuses(result)) {
            if (assertion.status !== 'passed') {
              fail('directed', `non-passed ${file}: ${assertion.fullName} (${assertion.status})`);
            }
          }
        }
        const fixtureResult = findReportFile(results, OWNED_FIXTURE_FILE);
        const fixtureAssertions = fixtureResult ? assertionStatuses(fixtureResult) : [];
        const fixture = fixtureAssertions.find(assertion =>
          assertion.fullName.includes(OWNED_FIXTURE_TEST));
        if (!fixture) fail('directed', 'owned fixture test not collected');
        else if (fixture.status !== 'passed') fail('directed', `owned fixture status=${fixture.status}`);
      }
    }
    addCheck('directed', errors.filter(item => item.check === 'directed').length === 0, 'six files + owned fixture');
  }

  const platformName = normalizePlatform(platform);
  const full = suite('full');
  if (platformName === 'linux' && !full?.present) {
    fail('full', 'linux acceptance requires the full suite');
  }
  if (full?.present) {
    const run = full.runResult;
    let report = null;
    try { report = readJson(path.join(rootDir, 'full', 'report.json')); } catch { /* recorded below */ }
    if (!run) fail('full', 'missing run-result.json');
    if (!report) fail('full', 'missing report.json');
    if (run) {
      if (run.keepTestTmp !== false) fail('full', 'full run must not inherit CHESTNUT_KEEP_TEST_TMP');
      const childOk = run.childCode === 0 && run.childSignal === null;
      if (!childOk) fail('full', `childCode=${run.childCode} childSignal=${run.childSignal}`);
      const fullArgs = run.command ?? [];
      if (!fullArgs.includes('test:run')) fail('full', 'full command does not invoke test:run');
      if (fullArgs.some(arg => String(arg).endsWith('.test.ts'))) {
        fail('full', 'full command contains explicit test files');
      }
      if (report) {
        if (report.success !== childOk) fail('full', 'report success disagrees with child exit');
        if (report.numFailedTests !== 0) fail('full', `numFailedTests=${report.numFailedTests}`);
        const results = Array.isArray(report.testResults) ? report.testResults : [];
        for (const result of results) {
          for (const assertion of assertionStatuses(result)) {
            if (assertion.status === 'passed') continue;
            if (assertion.status === 'failed') {
              fail('full', `failed ${result.name}: ${assertion.fullName}`);
              continue;
            }
            const file = normalizedSuffix(result.name);
            if (DIRECTED_FILES.some(expected => file.endsWith(expected))
              || assertion.fullName.includes(OWNED_FIXTURE_TEST)) {
              fail('full', `target skip: ${result.name}: ${assertion.fullName} (${assertion.status})`);
            } else {
              fullSkips.push({ file: result.name, fullName: assertion.fullName, status: assertion.status });
            }
          }
        }
      }
    }
    addCheck('full', errors.filter(item => item.check === 'full').length === 0,
      `full skips require review: ${fullSkips.length}`);
  }

  const before = metadata?.build?.before ?? null;
  const after = metadata?.build?.after ?? null;
  const recordedBuildChanges = [...(metadata?.build?.changed ?? [])];
  const recomputedBuildChanges = distChanged(before, after);
  if (!before?.exists || (before.entries?.length ?? 0) === 0) {
    fail('build', 'missing or empty build-before manifest');
  }
  if (!after?.exists || (after.entries?.length ?? 0) === 0) {
    fail('build', 'missing or empty build-after manifest');
  }
  if (recomputedBuildChanges.length > 0) {
    fail('build', `dist changed during acceptance: ${recomputedBuildChanges.join(',')}`);
  }
  if (recordedBuildChanges.length !== recomputedBuildChanges.length) {
    fail('build', 'recorded and recomputed dist changes disagree');
  }
  addCheck('build', !errors.some(item => item.check === 'build'), 'dist before/after manifests');

  const actions = verifyActionEvidence(rootDir);
  errors.push(...actions.errors);
  addCheck('actions', actions.errors.length === 0, `${actions.records.length} record(s)`);

  const result = {
    schemaVersion: SCHEMA_VERSION,
    ok: errors.length === 0,
    generatedAt: nowIso(),
    sha,
    platform,
    nodeMajor: String(nodeMajor),
    checks,
    errors,
    fullSkips,
    notes: [
      'verify checks delivery facts only; Step E still reviews platform provenance and action semantics.',
      ...(fullSkips.length > 0 ? ['full-suite skips are listed for review; target/fixture skips are rejected.'] : []),
    ],
  };
  return result;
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
