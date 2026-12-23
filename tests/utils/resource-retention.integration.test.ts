import fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STALE_AGE_MS, type RunManifest } from '../../.config/vitest-global-setup.js';
import { WAIT_FOR_DEFAULT_POLL_MS } from '../helpers/test-timeouts.js';
import {
  beginRetentionScope,
  inspectRetention,
  RETENTION_RECORD_FILENAME,
  RetentionWriteError,
  type RetentionDecision,
} from './resource-retention.js';
import { externalGlobalSetupModuleUrl } from './external-global-setup.js';
import { DEFAULT_TEST_CHILD_EXIT_CONFIRM_MS } from './child-process.js';
import {
  cleanupAllTrackedDirs,
  cleanupTempDir,
  cleanupTempDirSync,
  createScopedTempDirSync,
  createTrackedTempDirSync,
  getTrackedDirs,
  untrackTempDir,
} from './temp.js';

const PROCESS_EXIT_TIMEOUT_MS = 5_000;
const EXTERNAL_PROCESS_TIMEOUT_MS = 10_000;
const hosts: string[] = [];
const processGroups = new Set<number>();
const parentRunRoot = process.env.CHESTNUT_RUN_ROOT;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, message: string, timeoutMs = PROCESS_EXIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(WAIT_FOR_DEFAULT_POLL_MS);
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function makeRunRoot(name: string): string {
  const host = createTrackedTempDirSync('retention-integration-host-');
  hosts.push(host);
  const runRoot = path.join(host, `chestnut-run-${name}`);
  fs.mkdirSync(runRoot);
  process.env.CHESTNUT_RUN_ROOT = runRoot;
  return runRoot;
}

function manifest(runRoot: string, invocationId: string): RunManifest {
  const owner = spawnSync(process.execPath, ['-e', '']);
  expect(owner.status).toBe(0);
  return {
    invocationId,
    pid: owner.pid,
    worktree: path.join(path.dirname(runRoot), `removed-worktree-${invocationId}`),
    startedAt: new Date().toISOString(),
    runRoot,
  };
}

function makeStale(runRoot: string): void {
  const stale = new Date(Date.now() - STALE_AGE_MS * 2);
  fs.utimesSync(runRoot, stale, stale);
}

function retentionUrl(runRoot: string): string {
  if (!fs.statSync(runRoot).isDirectory()) throw new Error(`Missing run root ${runRoot}`);
  return new URL('../tests/utils/resource-retention.js', externalGlobalSetupModuleUrl(runRoot)).href;
}

function externalInspect(runRoot: string, targetPath?: string,
  moduleUrl = retentionUrl(runRoot)): RetentionDecision {
  const source = `import { inspectRetention } from ${JSON.stringify(moduleUrl)};
    process.stdout.write(JSON.stringify(inspectRetention(process.argv[1], process.argv[2])));`;
  const args = ['--input-type=module', '-e', source, runRoot];
  if (targetPath !== undefined) args.push(targetPath);
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: EXTERNAL_PROCESS_TIMEOUT_MS });
  if (result.error) throw result.error;
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as RetentionDecision;
}

function externalTeardown(runRoot: string, expectedStatus: number): string {
  const source = `
    import fs from 'node:fs';
    import { createRunRootTeardown } from ${JSON.stringify(externalGlobalSetupModuleUrl(runRoot))};
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    await createRunRootTeardown(manifest)();
  `;
  const result = spawnSync(process.execPath, [
    '--input-type=module', '-e', source,
    path.join(runRoot, 'manifest.json'),
  ], { encoding: 'utf8', timeout: EXTERNAL_PROCESS_TIMEOUT_MS });
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(expectedStatus);
  return `${result.stdout}\n${result.stderr}`;
}

function externalReclaim(runRoot: string): void {
  const source = `
    import { reclaimStaleRunRoots } from ${JSON.stringify(externalGlobalSetupModuleUrl(runRoot))};
    reclaimStaleRunRoots(process.argv[1], 'next-invocation');
  `;
  const result = spawnSync(process.execPath, [
    '--input-type=module', '-e', source, path.dirname(runRoot),
  ], { encoding: 'utf8', timeout: EXTERNAL_PROCESS_TIMEOUT_MS });
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const pgid of processGroups) {
    if (groupAlive(pgid)) {
      try { process.kill(-pgid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    await waitFor(() => !groupAlive(pgid), `process group ${pgid} did not exit`);
  }
  processGroups.clear();
  if (parentRunRoot === undefined) delete process.env.CHESTNUT_RUN_ROOT;
  else process.env.CHESTNUT_RUN_ROOT = parentRunRoot;
  while (hosts.length > 0) {
    const host = hosts.pop()!;
    for (const tracked of [...getTrackedDirs()]) {
      if (tracked === host || tracked.startsWith(`${host}${path.sep}`)) untrackTempDir(tracked);
    }
    fs.rmSync(host, { recursive: true, force: true });
  }
});

describe('resource retention integration', () => {
  it('ordinary failure survives cleanup teardown and reclaim', async () => {
    const runRoot = makeRunRoot('ordinary-failure');
    const { dir, retention } = createScopedTempDirSync('sample evidence-');
    const sample = path.join(dir, 'sample.bin');
    const bytes = Buffer.from([0, 1, 2, 127, 128, 254, 255]);
    fs.writeFileSync(sample, bytes);
    const primary = new Error('ordinary non-zero sample');
    retention.retain({ code: 'test_failed', error: primary, evidence: { status: 7 } });
    const control = path.join(runRoot, 'unprotected-control');
    fs.mkdirSync(control);
    const controlSample = path.join(control, 'sample.bin');
    fs.writeFileSync(controlSample, bytes);

    await cleanupTempDir(dir);
    expect(fs.readFileSync(sample)).toEqual(bytes);
    cleanupTempDirSync(dir);
    expect(fs.readFileSync(sample)).toEqual(bytes);

    untrackTempDir(path.dirname(runRoot));
    const batch = ['tracked-batch-1-', 'tracked-batch-2-'].map(prefix =>
      createScopedTempDirSync(prefix));
    for (const item of batch) {
      item.retention.complete();
      expect(fs.existsSync(item.dir)).toBe(true);
      expect(getTrackedDirs().has(item.dir)).toBe(true);
    }
    const before = new Set(getTrackedDirs());
    expect(before.has(dir)).toBe(true);
    const marker = path.join(runRoot, RETENTION_RECORD_FILENAME);
    const recorded = fs.readFileSync(marker);
    await cleanupAllTrackedDirs();
    for (const item of batch) {
      expect(fs.existsSync(item.dir)).toBe(false);
      expect(getTrackedDirs().has(item.dir)).toBe(false);
      before.delete(item.dir);
    }
    expect(new Set(getTrackedDirs())).toEqual(before);
    expect(fs.readFileSync(sample)).toEqual(bytes);
    expect(fs.readFileSync(marker)).toEqual(recorded);
    await cleanupTempDir(control);
    expect(fs.existsSync(controlSample)).toBe(false);

    const runManifest = manifest(runRoot, 'ordinary-failure');
    fs.writeFileSync(path.join(runRoot, 'manifest.json'), JSON.stringify(runManifest));
    expect(externalTeardown(runRoot, 1)).toContain('test_failed');
    expect(externalInspect(runRoot, dir)).toMatchObject({ kind: 'preserve', reasons: ['test_failed'] });
    makeStale(runRoot);
    externalReclaim(runRoot);
    expect(fs.readFileSync(sample)).toEqual(bytes);
  });

  it('unconfirmed group preserves its live cwd', async () => {
    const runRoot = makeRunRoot('unconfirmed-group');
    const { dir, retention } = createScopedTempDirSync('group-cwd-');
    const readyPath = path.join(runRoot, 'ready.json');
    const exitedPath = path.join(runRoot, 'exited.json');
    const fixture = path.resolve(__dirname, '../fixtures/resource-retention-child.mjs');
    const wrapper = spawn(process.execPath, [fixture, readyPath, exitedPath, dir, '5000'], {
      cwd: dir,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (wrapper.pid === undefined) throw new Error('group wrapper did not publish a PID');
    processGroups.add(wrapper.pid);
    let stdout = '';
    let stderr = '';
    wrapper.stdout.setEncoding('utf8');
    wrapper.stderr.setEncoding('utf8');
    wrapper.stdout.on('data', chunk => { stdout += chunk; });
    wrapper.stderr.on('data', chunk => { stderr += chunk; });
    const wrapperExited = new Promise<void>((resolve, reject) => {
      wrapper.once('exit', () => resolve());
      wrapper.once('error', reject);
    });
    await waitFor(() => fs.existsSync(readyPath), `group child was not ready: ${stderr}`);
    await wrapperExited;
    const ready = JSON.parse(fs.readFileSync(readyPath, 'utf8')) as {
      wrapperPid: number;
      processGroupId: number;
      groupChildPid: number;
      cwd: string;
    };
    expect(ready.wrapperPid).toBe(wrapper.pid);
    expect(ready.processGroupId).toBe(wrapper.pid);
    expect(fs.realpathSync(ready.cwd)).toBe(fs.realpathSync(dir));
    expect(stdout).toContain('"groupChildPid"');
    expect(groupAlive(ready.processGroupId)).toBe(true);

    retention.retain({
      code: 'unconfirmed_process_group',
      evidence: {
        identity: { wrapperPid: ready.wrapperPid, processGroupId: ready.processGroupId },
        outcome: { wrapper: 'exited', processGroup: 'alive', groupChildPid: ready.groupChildPid },
      },
    });
    expect(inspectRetention(runRoot, dir)).toMatchObject({
      kind: 'preserve',
      scopeIds: [retention.id],
      reasons: ['unconfirmed_process_group'],
    });
    await cleanupTempDir(dir);
    expect(fs.existsSync(dir)).toBe(true);
    const raw = fs.readFileSync(path.join(runRoot, RETENTION_RECORD_FILENAME), 'utf8');
    expect(raw).toContain('unconfirmed_process_group');
    expect(raw).not.toContain('unconfirmed_direct_child');

    process.kill(-ready.processGroupId, 'SIGTERM');
    await waitFor(() => fs.existsSync(exitedPath), 'finite group child did not acknowledge termination');
    await waitFor(() => !groupAlive(ready.processGroupId), 'process group remained alive after SIGTERM');
    processGroups.delete(ready.processGroupId);
    expect(JSON.parse(fs.readFileSync(exitedPath, 'utf8'))).toMatchObject({ pid: ready.groupChildPid });
  });

  it('failed retention append leaves pending scope protected', async () => {
    const runRoot = makeRunRoot('failed-append');
    const { dir, retention } = createScopedTempDirSync('pending-after-write-failure-');
    fs.writeFileSync(path.join(dir, 'evidence'), 'original bytes');
    const primary = new Error('primary assertion');
    vi.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
    let recording: unknown;
    try {
      retention.retain({ code: 'test_failed', error: primary });
    } catch (error) {
      recording = error;
    }
    expect(recording).toBeInstanceOf(RetentionWriteError);
    expect(recording).toMatchObject({ publication: 'indeterminate' });
    const combined = new AggregateError(
      [primary, recording],
      'Test and retention recording failed',
      { cause: primary },
    );
    expect(combined.errors).toEqual([primary, recording]);
    expect(combined.cause).toBe(primary);
    vi.restoreAllMocks();

    const url = retentionUrl(runRoot);
    expect(externalInspect(runRoot, dir, url)).toMatchObject({ kind: 'preserve', reasons: ['scope_pending'] });
    expect(externalInspect(runRoot, undefined, url)).toMatchObject({
      kind: 'preserve', scopeIds: [retention.id], reasons: ['scope_pending'],
    });
    expect(externalInspect(runRoot, path.join(runRoot, 'unrelated'), url)).toEqual({ kind: 'allow' });
    await cleanupTempDir(dir);
    expect(fs.readFileSync(path.join(dir, 'evidence'), 'utf8')).toBe('original bytes');
  });

  it('empty retained scope preserves local fixtures and the run root', async () => {
    const runRoot = makeRunRoot('empty-retained-scope');
    const fixture = path.join(runRoot, 'unlocated-child-cwd');
    fs.mkdirSync(fixture);
    const sample = path.join(fixture, 'sample.bin');
    const bytes = Buffer.from([0, 1, 254, 255]);
    fs.writeFileSync(sample, bytes);
    const pending = beginRetentionScope({
      runRoot,
      protectedPaths: [],
      label: 'pending unlocated direct child',
    });
    expect(pending.id).not.toBe('');
    const pendingControl = path.join(runRoot, 'pending-local-control');
    fs.mkdirSync(pendingControl);
    await cleanupTempDir(pendingControl);
    expect(fs.existsSync(pendingControl)).toBe(false);

    const retention = beginRetentionScope({
      runRoot,
      protectedPaths: [],
      label: 'unlocated direct child',
    });
    retention.retain({ code: 'unconfirmed_direct_child' });

    await cleanupTempDir(fixture);
    expect(fs.readFileSync(sample)).toEqual(bytes);
    const runManifest = manifest(runRoot, 'empty-retained-scope');
    fs.writeFileSync(path.join(runRoot, 'manifest.json'), JSON.stringify(runManifest));
    expect(externalTeardown(runRoot, 1)).toContain('unconfirmed_direct_child');
    makeStale(runRoot);
    externalReclaim(runRoot);
    expect(fs.readFileSync(sample)).toEqual(bytes);
  });

  it('dangling marker preserves the run root during teardown and reclaim', async () => {
    const runRoot = makeRunRoot('dangling-marker');
    const sample = path.join(runRoot, 'sample.bin');
    const bytes = Buffer.from([0, 1, 254, 255]);
    fs.writeFileSync(sample, bytes);
    fs.symlinkSync('missing-retention-target', path.join(runRoot, RETENTION_RECORD_FILENAME));
    const runManifest = manifest(runRoot, 'dangling-marker');
    fs.writeFileSync(path.join(runRoot, 'manifest.json'), JSON.stringify(runManifest));

    expect(externalTeardown(runRoot, 1)).toContain('dangling symlink');
    expect(fs.readFileSync(sample)).toEqual(bytes);
    makeStale(runRoot);
    externalReclaim(runRoot);
    expect(fs.readFileSync(sample)).toEqual(bytes);
  });

  it('completed success is cleaned across all consumers', async () => {
    const runRoot = makeRunRoot('completed-success');
    const asyncScope = createScopedTempDirSync('async-success-');
    const syncScope = createScopedTempDirSync('sync-success-');
    const allScope = createScopedTempDirSync('all-success-');
    for (const scope of [asyncScope, syncScope, allScope]) scope.retention.complete();
    untrackTempDir(path.dirname(runRoot));

    await cleanupTempDir(asyncScope.dir);
    cleanupTempDirSync(syncScope.dir);
    await cleanupAllTrackedDirs();
    expect(fs.existsSync(asyncScope.dir)).toBe(false);
    expect(fs.existsSync(syncScope.dir)).toBe(false);
    expect(fs.existsSync(allScope.dir)).toBe(false);
    const runManifest = manifest(runRoot, 'completed-success');
    fs.writeFileSync(path.join(runRoot, 'manifest.json'), JSON.stringify(runManifest));
    externalTeardown(runRoot, 0);
    expect(fs.existsSync(runRoot)).toBe(false);
  });

  it('keeps concurrent completed streams valid and a later truncation conservative', async () => {
    const runRoot = makeRunRoot('multi-writer');
    const moduleUrl = retentionUrl(runRoot);
    const writerSource = `import { beginRetentionScope } from ${JSON.stringify(moduleUrl)};
      const [runRoot, label] = process.argv.slice(1);
      beginRetentionScope({ runRoot, label, protectedPaths: [label] }).complete();`;
    const labels = Array.from({ length: 4 }, (_, index) => path.join(runRoot, `writer-${index}`));
    const results = await Promise.allSettled(labels.map(async label => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', writerSource, runRoot, label], {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: EXTERNAL_PROCESS_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
      let stderr = '';
      const errors: Error[] = [];
      child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
      child.on('error', error => errors.push(error));
      child.stderr.on('error', error => errors.push(error));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.stderr.destroy();
          child.unref();
          reject(new AggregateError(errors, `${label} close unconfirmed pid=${child.pid} ${stderr}`));
        }, EXTERNAL_PROCESS_TIMEOUT_MS + DEFAULT_TEST_CHILD_EXIT_CONFIRM_MS);
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          if (code === 0 && signal === null && !errors.length) resolve();
          else reject(new AggregateError(errors, `${label} exit=${code} signal=${signal} ${stderr}`));
        });
      });
    }));
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) {
      const host = path.dirname(runRoot);
      const index = hosts.indexOf(host);
      if (index >= 0) hosts.splice(index, 1);
      const cause = new AggregateError(failures, `retention writers failed ${host}`);
      try {
        if (!parentRunRoot) throw new Error('missing outer run root');
        beginRetentionScope({ runRoot: parentRunRoot, protectedPaths: [host], label: host })
          .retain({ code: 'test_failed', error: cause });
      } catch (recording) {
        throw new AggregateError([cause, recording], 'writer failure and retention error', { cause });
      }
      throw cause;
    }
    expect(externalInspect(runRoot, undefined, moduleUrl)).toEqual({ kind: 'allow' });
    const record = path.join(runRoot, RETENTION_RECORD_FILENAME);
    const before = fs.readFileSync(record);
    const events = before.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as {
      type: string;
      id: string;
      label?: string;
    });
    const begins = events.flatMap((event, index) => event.type === 'scope_begin' ? [{ event, index }] : []);
    expect(begins.map(({ event }) => event.label).sort()).toEqual([...labels].sort());
    expect(new Set(begins.map(({ event }) => event.id)).size).toBe(4);
    for (const { event, index } of begins) {
      const completions = events.flatMap((candidate, candidateIndex) =>
        candidate.type === 'scope_completed' && candidate.id === event.id ? [candidateIndex] : []);
      expect(completions).toHaveLength(1);
      expect(completions[0]).toBeGreaterThan(index);
    }
    fs.appendFileSync(record, '{"version":1,"type":"scope_begin"');
    expect(externalInspect(runRoot, undefined, moduleUrl).kind).toBe('indeterminate');
    expect(fs.readFileSync(record).subarray(0, before.length)).toEqual(before);
  });

  it('protects only the matching scope when a sibling prefix is cleaned', async () => {
    const runRoot = makeRunRoot('path-scope');
    const retained = beginRetentionScope({
      runRoot,
      protectedPaths: [path.join(runRoot, 'sample')],
      label: 'retained sample',
    });
    retained.retain({ code: 'test_failed' });
    const sibling = path.join(runRoot, 'sample-other');
    fs.mkdirSync(sibling);
    await cleanupTempDir(sibling);
    expect(fs.existsSync(sibling)).toBe(false);
    expect(inspectRetention(runRoot)).toMatchObject({ kind: 'preserve', scopeIds: [retained.id] });
  });
});
