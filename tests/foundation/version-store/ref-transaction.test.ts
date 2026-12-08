import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import {
  guardedRefTransaction,
  isExactRefLock,
} from '../../../src/foundation/version-store/git-ref-transaction.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
const PUBLISHED = 'refs/version/published';
const OPERATION = `refs/version/operations/${'d'.repeat(64)}`;
const ZERO = '0'.repeat(40);
const WORKSPACE = `refs/version/workspace-records/ws-${'a'.repeat(24)}`;

function git(repositoryDir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repositoryDir, env: ENV, encoding: 'utf8' }).trim();
}

async function rejected(pending: Promise<unknown>): Promise<ProcessExecError> {
  let failure: unknown;
  try { await pending; } catch (cause) { failure = cause; }
  expect(failure).toBeInstanceOf(ProcessExecError);
  return failure as ProcessExecError;
}

describe.skipIf(!gitAvailable)('private VersionStore ref transactions', () => {
  let tmpDir: string;
  let repositoryDir: string;
  let realGitDir: string;
  let P: string, O: string, C: string, T: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-ref-transaction-');
    repositoryDir = path.join(tmpDir, 'repo');
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    git(repositoryDir, 'init', '--quiet');
    realGitDir = fsSync.realpathSync(path.join(repositoryDir, '.git'));
    const tree = git(repositoryDir, 'mktree');
    P = git(repositoryDir, 'commit-tree', tree, '-m', 'P');
    O = git(repositoryDir, 'commit-tree', tree, '-m', 'O');
    C = git(repositoryDir, 'commit-tree', tree, '-p', P, '-m', 'C');
    T = git(repositoryDir, 'commit-tree', tree, '-p', O, '-m', 'T');
    git(repositoryDir, 'update-ref', PUBLISHED, P);
    git(repositoryDir, 'update-ref', OPERATION, O);
  });

  afterEach(async () => { await cleanupTempDir(tmpDir); });

  async function transact(
    update: { ref: string; next: string; expected: string },
    guard: { ref: string; expected: string },
  ): Promise<void> {
    await realExec('git', ['--git-dir', realGitDir, 'update-ref', '--stdin'], {
      cwd: repositoryDir,
      env: { GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
      stdin: guardedRefTransaction(update, guard),
    });
  }

  it('C: workspace locator accepts a create-only update guarded by its canonical operation', async () => {
    const update = { ref: WORKSPACE, next: O, expected: ZERO };
    const guard = { ref: OPERATION, expected: O };
    expect(guardedRefTransaction(update, guard).split('\n')).toEqual([
      'start', `verify ${OPERATION} ${O}`, `update ${WORKSPACE} ${O} ${ZERO}`, 'prepare', 'commit', '',
    ]);
    await transact(update, guard);
    expect(git(repositoryDir, 'rev-parse', WORKSPACE)).toBe(O);
    expect(git(repositoryDir, 'rev-parse', OPERATION)).toBe(O);
  });

  it('C: malformed locator suffixes, foreign guards, and same-ref transactions remain invalid', () => {
    expect(() => guardedRefTransaction(
      { ref: `${WORKSPACE}-suffix`, next: O, expected: ZERO }, { ref: OPERATION, expected: O },
    )).toThrow('invalid private VersionStore ref transaction');
    expect(() => guardedRefTransaction(
      { ref: WORKSPACE, next: O, expected: ZERO },
      { ref: `refs/version/workspaces/ws-${'a'.repeat(24)}`, expected: O },
    )).toThrow('invalid private VersionStore ref transaction');
    expect(() => guardedRefTransaction(
      { ref: WORKSPACE, next: O, expected: ZERO }, { ref: WORKSPACE, expected: ZERO },
    )).toThrow('invalid private VersionStore ref transaction');
    expect(git(
      repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/workspace-records/',
    )).toBe('');
  });

  it('C: a real canonical verify failure leaves no workspace locator', async () => {
    const failure = await rejected(transact(
      { ref: WORKSPACE, next: C, expected: ZERO }, { ref: OPERATION, expected: P },
    ));
    expect(failure.exitCode).not.toBe(0);
    expect(git(repositoryDir, 'rev-parse', OPERATION)).toBe(O);
    expect(git(repositoryDir, 'for-each-ref', '--format=%(refname)', WORKSPACE)).toBe('');
  });

  it('publication first makes a terminal transaction with the old published guard fail', async () => {
    await transact({ ref: PUBLISHED, next: C, expected: P }, { ref: OPERATION, expected: O });
    const failure = await rejected(transact(
      { ref: OPERATION, next: T, expected: O }, { ref: PUBLISHED, expected: P },
    ));

    expect(failure.exitCode).not.toBe(0);
    expect(git(repositoryDir, 'rev-parse', PUBLISHED)).toBe(C);
    expect(git(repositoryDir, 'rev-parse', OPERATION)).toBe(O);
  });

  it('terminal first makes a publication with the old operation guard fail', async () => {
    await transact({ ref: OPERATION, next: T, expected: O }, { ref: PUBLISHED, expected: P });
    const failure = await rejected(transact(
      { ref: PUBLISHED, next: C, expected: P }, { ref: OPERATION, expected: O },
    ));

    expect(failure.exitCode).not.toBe(0);
    expect(git(repositoryDir, 'rev-parse', PUBLISHED)).toBe(P);
    expect(git(repositoryDir, 'rev-parse', OPERATION)).toBe(T);
  });

  it.each([PUBLISHED, OPERATION])('an exact verify/update lock at %s blocks the transaction without changing either ref', async locked => {
    const lockPath = path.join(realGitDir, `${locked}.lock`);
    fsSync.mkdirSync(path.dirname(lockPath), { recursive: true });
    fsSync.writeFileSync(lockPath, 'held\n');
    const failure = await rejected(transact(
      { ref: PUBLISHED, next: C, expected: P }, { ref: OPERATION, expected: O },
    ));

    expect(isExactRefLock(failure, realGitDir, [PUBLISHED, OPERATION])).toBe(true);
    expect(git(repositoryDir, 'rev-parse', PUBLISHED)).toBe(P);
    expect(git(repositoryDir, 'rev-parse', OPERATION)).toBe(O);
  });
});
