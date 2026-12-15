import { afterEach, describe, expect, it, vi } from 'vitest';
import { exec } from '../../src/foundation/process-exec/index.js';
import { cleanupTempDir, createTrackedTempDir } from './temp.js';
import { stripGitFsyncArgs, wrapNoFsyncGitExec } from './no-fsync-git-exec.js';

const cleanupRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanupRoots.length > 0) await cleanupTempDir(cleanupRoots.pop()!);
});

describe('stripGitFsyncArgs', () => {
  it('replaces leading Git fsync policy with core.fsync=none', () => {
    expect(stripGitFsyncArgs([
      '-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync',
      '--git-dir', '/x', 'commit-tree', 'abc',
    ])).toEqual(['-c', 'core.fsync=none', '--git-dir', '/x', 'commit-tree', 'abc']);
  });

  it('passes through non-leading or unrelated arguments unchanged', () => {
    for (const args of [
      ['commit', '-m', '-c core.fsync=all'],
      ['-c', 'user.name=Chestnut', 'commit-tree', 'abc'],
      ['--git-dir', '/x', '-c', 'core.fsync=all', 'commit-tree', 'abc'],
    ]) {
      expect(stripGitFsyncArgs(args)).toEqual(args);
    }
  });
});

describe('wrapNoFsyncGitExec', () => {
  it('passes non-Git processes through unchanged', async () => {
    const baseExec = vi.fn<typeof exec>().mockResolvedValue({
      exitCode: 0, stdout: '', stderr: '', output: '',
    });
    const wrapped = wrapNoFsyncGitExec(baseExec);
    const options = { cwd: '/tmp' };

    await wrapped('node', ['-e', ''], options);

    expect(baseExec).toHaveBeenCalledWith('node', ['-e', ''], options);
  });

  it('keeps the persisted Git config value while disabling physical fsync', async () => {
    const root = await createTrackedTempDir('no-fsync-git-exec-');
    cleanupRoots.push(root);
    await exec('git', ['init', '--quiet'], { cwd: root });
    const wrapped = wrapNoFsyncGitExec(exec);

    await wrapped('git', [
      '-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync',
      'config', '--local', 'core.fsync', 'all',
    ], { cwd: root });
    const configured = await exec('git', ['config', '--local', '--get', 'core.fsync'], { cwd: root });

    expect(configured.stdout.trim()).toBe('all');
  });
});
