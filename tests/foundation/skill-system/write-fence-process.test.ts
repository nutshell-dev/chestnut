import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { noopAuditLog } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { acquirePoolFence, inspectPoolFence, type PoolFenceDependencies } from '../../../src/foundation/skill-system/write-fence.js';
import type { SkillPoolBinding } from '../../../src/foundation/skill-system/pool-binding.js';
import { treeFact } from '../version-store/suite/helpers/repository-fixture.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const FIXTURE_SRC = path.resolve(
  process.cwd(), 'tests/foundation/skill-system/fixtures/write-fence-old-writer.ts',
);
const MIGRATION_ID = 'fence-process';
const WAIT_LIMIT_MS = 25_000;
/** Fixture compilation has its own hang bound, independent of Vitest's hook budget. */
const FIXTURE_BUILD_TIMEOUT_MS = 60_000;
/** File-barrier polling cadence; WAIT_LIMIT_MS remains the actual hang bound. */
const BARRIER_POLL_MS = 10;
let bundleDir: string;
let fixtureBundle: string;
let tempDir: string;
const children = new Set<ChildProcess>();

function resolveEsbuildBin(): string {
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  const candidates = fs.readdirSync(pnpmDir).filter(name => name.startsWith('esbuild@')).sort();
  for (const candidate of candidates) {
    const bin = path.join(pnpmDir, candidate, 'node_modules/esbuild/bin/esbuild');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('esbuild bin not found under node_modules/.pnpm');
}

beforeAll(async () => {
  bundleDir = await createTrackedTempDir('skill-write-fence-fixture-build-');
  fixtureBundle = path.join(bundleDir, 'write-fence-old-writer.mjs');
  execFileSync(resolveEsbuildBin(), [
    FIXTURE_SRC,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node20',
    `--outfile=${fixtureBundle}`,
  ], { stdio: 'pipe' });
}, FIXTURE_BUILD_TIMEOUT_MS);

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await Promise.all([...children].map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('close', () => resolve());
  })));
  children.clear();
  if (tempDir) await cleanupTempDir(tempDir);
});

afterAll(async () => {
  await cleanupTempDir(bundleDir);
});

async function waitForFile(pathname: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!fs.existsSync(pathname)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`writer exited before ${pathname}: code=${child.exitCode} signal=${child.signalCode}`);
    }
    if (Date.now() >= deadline) throw new Error(`barrier timeout: ${pathname}`);
    await new Promise<void>(resolve => setTimeout(resolve, BARRIER_POLL_MS));
  }
}

describe('Phase 2336 Step F-2b: current legacy writer subprocess', () => {
  it('rejects amendEditBasis, cancelEdit and beginEdit without changing any archive', async () => {
    tempDir = await createTrackedTempDir('skill-write-fence-process-');
    const clawspace = path.join(tempDir, 'clawspace');
    const barrierDir = path.join(tempDir, 'barrier');
    fs.mkdirSync(barrierDir, { recursive: true });
    const binding: SkillPoolBinding = {
      repositoryDir: path.join(clawspace, 'dispatch-skills'),
      workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
      stateDir: path.join(clawspace, '.dispatch-version-state'),
      routingDir: path.join(clawspace, '.dispatch-pool-routing'),
    };
    const scenario = path.join(barrierDir, 'scenario.json');
    fs.writeFileSync(scenario, JSON.stringify({ ...binding, barrierDir }));
    const child = spawn(process.execPath, [fixtureBundle, scenario], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test' },
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr!.on('data', (data: Buffer) => { stderr += data.toString(); });
    await waitForFile(path.join(barrierDir, 'ready.json'), child);

    const deps: PoolFenceDependencies = {
      fsFactory: (baseDir: string) => new NodeFileSystem({ baseDir }),
      audit: noopAuditLog,
    };
    const acquired = await acquirePoolFence(deps, binding, MIGRATION_ID);
    expect(acquired.status).toBe('fenced');
    const targets = [binding.stateDir, binding.workspaceParent, binding.repositoryDir];
    const archivesBefore = targets.map(live => treeFact(`${live}.migration-${MIGRATION_ID}-archive`));
    fs.writeFileSync(path.join(barrierDir, 'go'), 'go');
    await waitForFile(path.join(barrierDir, 'done.json'), child);

    const outcome = JSON.parse(fs.readFileSync(path.join(barrierDir, 'done.json'), 'utf8')) as {
      results: Array<{ operation: string; ok: boolean; error?: { message?: string } }>;
    };
    expect(outcome.results.map(result => result.operation)).toEqual(['amendEditBasis', 'cancelEdit', 'beginEdit']);
    expect(outcome.results.every(result => !result.ok), JSON.stringify(outcome)).toBe(true);
    expect(child.exitCode, `stdout=${stdout}\nstderr=${stderr}`).toBeNull();
    for (const [index, live] of targets.entries()) {
      expect(fs.lstatSync(live).isFile()).toBe(true);
      expect(treeFact(`${live}.migration-${MIGRATION_ID}-archive`)).toBe(archivesBefore[index]);
    }
    expect((await inspectPoolFence(deps, binding, MIGRATION_ID)).status).toBe('fenced');
    fs.writeFileSync(path.join(barrierDir, 'finish'), 'finish');
    await new Promise<void>((resolve, reject) => {
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`writer exit ${code}: ${stderr}`)));
    });
    children.delete(child);
  });
});
