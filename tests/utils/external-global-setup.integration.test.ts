import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { externalGlobalSetupModuleUrl } from './external-global-setup.js';
import { cleanupTempDirSync, createScopedTempDirSync } from './temp.js';
import type { RetentionScope } from './resource-retention.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const EXTERNAL_TIMEOUT_MS = 10_000;
const scopes: Array<{ dir: string; retention: RetentionScope }> = [];

type Fixture = {
  host: string;
  runRoot: string;
  evidenceRoot: string;
  moduleUrl: string;
  manifest: Record<string, unknown>;
};

function fixture(runRootName = 'chestnut-run-owned'): Fixture {
  const scoped = createScopedTempDirSync('external-global-setup-');
  scopes.push(scoped);
  const runRoot = path.join(scoped.dir, runRootName);
  fs.mkdirSync(runRoot);
  const manifest = {
    invocationId: 'phase2287-external',
    pid: process.pid,
    worktree: REPO_ROOT,
    startedAt: new Date().toISOString(),
    runRoot,
  };
  fs.writeFileSync(path.join(runRoot, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(runRoot, 'sentinel.bin'), Buffer.from([0, 1, 128, 255]));
  return {
    host: scoped.dir,
    runRoot,
    evidenceRoot: path.join(scoped.dir, 'independent evidence'),
    moduleUrl: externalGlobalSetupModuleUrl(runRoot),
    manifest,
  };
}

function runExternal(
  { runRoot, evidenceRoot, moduleUrl }: Fixture,
  mode: 'clean' | 'archive' | 'blocked' | 'retained',
) {
  const actionModuleUrl = new URL('../tests/utils/process-action-evidence.js', moduleUrl).href;
  const retentionModuleUrl = new URL('../tests/utils/resource-retention.js', moduleUrl).href;
  const source = `
    import fs from 'node:fs';
    import { createRunRootTeardown } from ${JSON.stringify(moduleUrl)};
    import { recordProcessAction } from ${JSON.stringify(actionModuleUrl)};
    import { beginRetentionScope } from ${JSON.stringify(retentionModuleUrl)};
    const [mode, runRoot] = process.argv.slice(1);
    const manifest = JSON.parse(fs.readFileSync(runRoot + '/manifest.json', 'utf8'));
    if (mode === 'archive' || mode === 'blocked') {
      recordProcessAction(manifest, {
        action: 'phase2287-probe', target: { kind: 'workspace', root: runRoot }, outcome: 'observed',
      });
    }
    if (mode === 'retained') {
      beginRetentionScope({ runRoot, protectedPaths: [runRoot], label: 'phase2287 retained' })
        .retain({ code: 'test_failed', error: new Error('controlled retained failure') });
    }
    await createRunRootTeardown(manifest)();
  `;
  const env = { ...process.env, CHESTNUT_TEST_EVIDENCE_DIR: evidenceRoot };
  delete env.CHESTNUT_KEEP_TEST_TMP;
  return spawnSync(process.execPath, ['--input-type=module', '-e', source, mode, runRoot], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: EXTERNAL_TIMEOUT_MS,
  });
}

afterEach(() => {
  for (const scoped of scopes.splice(0)) {
    scoped.retention.complete();
    cleanupTempDirSync(scoped.dir);
  }
});

describe('external global setup dependency snapshot', () => {
  it('cleans an ordinary successful run without process actions', () => {
    const current = fixture();
    const result = runExternal(current, 'clean');
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.existsSync(current.runRoot)).toBe(false);
  });

  it('archives the original ledgers before removing a run with actions', () => {
    const current = fixture("chestnut-run-owned root's archive");
    const result = runExternal(current, 'archive');
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const archive = path.join(current.evidenceRoot, 'phase2287-external');
    expect(fs.existsSync(current.runRoot)).toBe(false);
    expect(fs.readFileSync(path.join(archive, 'manifest.json')))
      .toEqual(Buffer.from(JSON.stringify(current.manifest)));
    const actions = JSON.parse(fs.readFileSync(path.join(archive, 'process-actions.jsonl'), 'utf8')) as Record<string, any>;
    expect(actions).toMatchObject({
      runId: 'phase2287-external', action: 'phase2287-probe', outcome: 'observed',
    });
    const metadata = JSON.parse(fs.readFileSync(path.join(archive, 'metadata.json'), 'utf8')) as Record<string, any>;
    expect(metadata.run).toEqual(current.manifest);
  });

  it('keeps retained bytes through teardown and a later stale reclaim', () => {
    const current = fixture();
    const original = fs.readFileSync(path.join(current.runRoot, 'sentinel.bin'));
    const teardown = runExternal(current, 'retained');
    expect(teardown.status, `${teardown.stdout}\n${teardown.stderr}`).toBe(1);
    expect(teardown.stderr).toContain('test_failed');
    expect(fs.readFileSync(path.join(current.runRoot, 'sentinel.bin'))).toEqual(original);

    fs.writeFileSync(path.join(current.runRoot, 'manifest.json'), JSON.stringify({
      ...current.manifest,
      pid: 2_147_483_647,
      worktree: path.join(current.host, 'missing-owner'),
    }));
    const stale = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(current.runRoot, stale, stale);
    const reclaim = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { reclaimStaleRunRoots } from ${JSON.stringify(current.moduleUrl)};
      reclaimStaleRunRoots(process.argv[1], 'next-invocation');
    `, current.host], { encoding: 'utf8', timeout: EXTERNAL_TIMEOUT_MS });
    expect(reclaim.status, `${reclaim.stdout}\n${reclaim.stderr}`).toBe(0);
    expect(fs.readFileSync(path.join(current.runRoot, 'sentinel.bin'))).toEqual(original);
  });

  it('distinguishes archive failure and preserves the source root', () => {
    const current = fixture();
    fs.writeFileSync(current.evidenceRoot, 'archive target is a regular file');
    const original = fs.readFileSync(path.join(current.runRoot, 'sentinel.bin'));
    const result = runExternal(current, 'blocked');
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain('Process evidence archive incomplete');
    expect(result.stderr).toContain('ENOTDIR');
    expect(fs.existsSync(current.runRoot)).toBe(true);
    expect(fs.readFileSync(path.join(current.runRoot, 'sentinel.bin'))).toEqual(original);
    expect(fs.existsSync(path.join(current.runRoot, 'process-actions.jsonl'))).toBe(true);
  });

  it('fails independent loading when a real dependency is removed', () => {
    const current = fixture("chestnut-run-owned root's missing-dependency");
    const missing = path.join(
      current.runRoot, '.config', 'external-global-setup',
      'tests', 'utils', 'process-action-evidence.js',
    );
    fs.rmSync(missing);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createRunRootTeardown } from ${JSON.stringify(current.moduleUrl)};
      await createRunRootTeardown(JSON.parse(process.argv[1]))();
    `, JSON.stringify(current.manifest)], { encoding: 'utf8', timeout: EXTERNAL_TIMEOUT_MS });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('process-action-evidence');
    expect(fs.existsSync(current.runRoot)).toBe(true);
    expect(fs.existsSync(path.join(current.runRoot, 'sentinel.bin'))).toBe(true);
  });
});
